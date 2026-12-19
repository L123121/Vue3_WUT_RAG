"use strict";

const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { Worker } = require('worker_threads');
const config = require('../../config');
const { logEvent } = require('../observability/observability.service');
// 纯文件解析逻辑已拆到 file-parser.service.js（主进程与 Worker 线程共用）
const fileParser = require('./file-parser.service');
const {
  detectTablePages,
  isTableLikePage,
  replaceTablePages,
  isValidImageSignature,
} = fileParser;

// 配置文件上传
const uploadDir = path.join(__dirname, '../../uploads');
// 媒体附件目录（图片等）
const mediaDir = path.join(__dirname, '../../media');

const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.doc', '.pptx', '.txt', '.md']);
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const MIME_TYPES_BY_EXTENSION = {
  // PDF 同时放行 application/octet-stream：程序化客户端（评测/重入库脚本、curl --data-binary）
  // 构造 multipart 时不带 MIME，浏览器与大多数 SDK 才是 application/pdf；
  // 与 docx/pptx/txt 的口径一致，否则同一份语料"手工上传成功、脚本上传 400"（2026-12-19 实踩）
  '.pdf': new Set(['application/pdf', 'application/octet-stream']),
  '.docx': new Set([
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/zip',
    'application/octet-stream',
  ]),
  '.doc': new Set(['application/msword', 'application/octet-stream']),
  '.pptx': new Set([
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/zip',
    'application/octet-stream',
  ]),
  '.txt': new Set(['text/plain', 'application/octet-stream']),
  '.md': new Set(['text/markdown', 'text/plain', 'application/octet-stream']),
  '.jpg': new Set(['image/jpeg']),
  '.jpeg': new Set(['image/jpeg']),
  '.png': new Set(['image/png']),
  '.gif': new Set(['image/gif']),
  '.webp': new Set(['image/webp']),
};

/**
 * 构造"文件被闸门拒绝"的具体原因。
 *
 * multer 的 fileFilter 用 `cb(null, false)` 静默跳过被拒文件，控制器只看到 `req.file` 为空，
 * 一律回 "请上传文件" —— 用户与脚本都拿不到真实原因（是类型不支持？MIME 不符？）。
 * 这里把原因挂到 req 上供控制器原样返回（2026-12-19 PDF 上传事故的可诊断性修复）。
 */
function buildUploadRejectionReason(file) {
  const ext = path.extname(String(file?.originalname || '')).toLowerCase();
  const mimetype = String(file?.mimetype || '').toLowerCase() || '未知';
  const supported = [...DOCUMENT_EXTENSIONS].join('/');
  if (!DOCUMENT_EXTENSIONS.has(ext) && !IMAGE_EXTENSIONS.has(ext)) {
    return `不支持的文件类型：${ext || '无扩展名'}（支持 ${supported}）`;
  }
  return `文件 MIME 类型不被接受：${mimetype}（${ext} 需与文件真实类型一致）`;
}

function isAllowedUpload(file, includeImages = false) {
  const ext = path.extname(file.originalname).toLowerCase();
  const allowedExtensions = includeImages
    ? new Set([...DOCUMENT_EXTENSIONS, ...IMAGE_EXTENSIONS])
    : DOCUMENT_EXTENSIONS;

  if (!allowedExtensions.has(ext)) return false;

  const allowedMimeTypes = MIME_TYPES_BY_EXTENSION[ext];
  const mimetype = String(file.mimetype || '').toLowerCase();
  return !!allowedMimeTypes && allowedMimeTypes.has(mimetype);
}

// 确保上传目录存在
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// 确保 media 目录存在（DOCX 提取的图片落盘目录；Worker 解析同样写这里）
if (!fs.existsSync(mediaDir)) {
  fs.mkdirSync(mediaDir, { recursive: true });
}

// multer 配置
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const timestamp = Date.now();
    const random = Math.round(Math.random() * 1E9);
    cb(null, `upload-${timestamp}-${random}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB
  },
  fileFilter: (req, file, cb) => {
    const allowed = isAllowedUpload(file);
    if (!allowed) req.uploadRejectionReason = buildUploadRejectionReason(file);
    cb(null, allowed);
  }
});

// 聊天文件上传（允许图片 + 文档）
const chatUpload = multer({
  storage,
  limits: {
    fileSize: 20 * 1024 * 1024 // 20MB
  },
  fileFilter: (req, file, cb) => {
    const allowed = isAllowedUpload(file, true);
    if (!allowed) req.uploadRejectionReason = buildUploadRejectionReason(file);
    cb(null, allowed);
  }
});

// ==================== 解析调度（Worker 线程） ====================

const FILE_PARSE_WORKER_SCRIPT = path.join(__dirname, 'file-parse.worker.js');

/**
 * 在独立 Worker 线程中解析上传文件（pdf/docx/pptx/图片 OCR）。
 * 每次解析一个 worker，结果/错误返回后立即 terminate，隔离内存与异常。
 */
function parseFileInWorker(filePath, originalName) {
  const timeoutMs = config.upload?.parseTimeoutMs ?? 120000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let worker = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (worker) {
        worker.removeAllListeners();
        worker.terminate().catch(() => {});
        worker = null;
      }
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(result);
    };

    try {
      worker = new Worker(FILE_PARSE_WORKER_SCRIPT, { env: process.env });
    } catch (err) {
      logEvent('warn', 'file_parse_worker_spawn_failed', {
        message: '解析 Worker 创建失败，回退主线程解析',
        error: err.message,
      });
      fileParser.parseFile(filePath, originalName).then(
        (result) => finish(null, result),
        (error) => finish(error),
      );
      return;
    }

    timer = setTimeout(() => {
      const error = new Error('文件解析超时，请稍后重试');
      error.code = 'FILE_PARSE_TIMEOUT';
      logEvent('warn', 'file_parse_worker_timeout', { timeoutMs, file: originalName });
      finish(error);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    worker.once('message', (msg) => {
      if (!msg || msg.id !== 1) return;
      if (msg.ok) return finish(null, msg.result);
      const error = new Error(msg.error?.message || '文件解析失败');
      if (msg.error?.code) error.code = msg.error.code;
      finish(error);
    });
    worker.once('error', (err) => {
      logEvent('warn', 'file_parse_worker_error', { error: err.message });
      finish(new Error('文件解析失败，请稍后重试'));
    });
    worker.once('exit', (code) => {
      if (settled) return;
      finish(new Error(code === 0 ? '文件解析未返回结果' : '文件解析进程异常退出'));
    });

    worker.postMessage({ id: 1, filePath, originalName });
  });
}

/**
 * 解析文件内容（默认在 Worker 线程中执行，FILE_PARSE_WORKER=false 可回退主线程）
 */
async function parseFile(filePath, originalName) {
  if (config.upload?.parseWorkerEnabled === false) {
    return fileParser.parseFile(filePath, originalName);
  }
  return parseFileInWorker(filePath, originalName);
}

/**
 * 清理上传的文件
 */
function cleanupFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (error) {
    logEvent('warn', 'file_upload_cleanup_file_failed', { error: error.message });
  }
}

// ==================== 上传目录定期清理 ====================
// 聊天上传的文件由 attachment.service 记录用户/会话归属并设置 TTL；
// RAG 文档上传解析后即 cleanupFile 删除。此任务定期清除残留文件和元数据。

const UPLOADS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
const UPLOADS_CLEAN_INTERVAL_MS = 24 * 60 * 60 * 1000; // 每天一次
let uploadsCleanupTimer = null;

async function cleanOldUploads() {
  try {
    if (!fs.existsSync(uploadDir)) return;
    const now = Date.now();
    let removed = 0;
    for (const name of fs.readdirSync(uploadDir)) {
      const fullPath = path.join(uploadDir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && now - stat.mtimeMs > UPLOADS_MAX_AGE_MS) {
          fs.unlinkSync(fullPath);
          removed++;
        }
      } catch (err) {
        logEvent('warn', 'file_upload_cleanup_entry_failed', { file: name, error: err.message });
      }
    }
    if (removed > 0) logEvent('info', 'file_upload_cleanup_done', { removed });
    // DOCX 解析落盘的图片同样按天清理：只删超龄且未被任何文档正文引用的孤儿文件
    await cleanOldMediaFiles();
    const metadataRemoved = await require('./attachment.service').attachmentService.cleanupExpired();
    if (metadataRemoved > 0) logEvent('info', 'attachment_metadata_cleanup_done', { removed: metadataRemoved });
  } catch (error) {
    logEvent('warn', 'file_upload_cleanup_failed', { error: error.message });
    throw error;
  }
}

/**
 * 清理 media 目录中超龄且未被任何文档引用的图片（避免误删正文仍在引用的资源）
 */
async function cleanOldMediaFiles() {
  try {
    if (!fs.existsSync(mediaDir)) return 0;
    const { DocumentService } = require('./document.service');
    const documentService = new DocumentService();
    const docs = await documentService._allDocs();
    const referenced = new Set();
    const mediaRefRe = /media\/([A-Za-z0-9._-]+)/g;
    for (const doc of docs || []) {
      const content = String(doc?.content || '');
      let match;
      while ((match = mediaRefRe.exec(content)) !== null) referenced.add(match[1]);
    }
    const now = Date.now();
    let removed = 0;
    for (const name of fs.readdirSync(mediaDir)) {
      if (referenced.has(name)) continue;
      const fullPath = path.join(mediaDir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && now - stat.mtimeMs > UPLOADS_MAX_AGE_MS) {
          fs.unlinkSync(fullPath);
          removed++;
        }
      } catch (err) {
        logEvent('warn', 'file_upload_media_cleanup_entry_failed', { file: name, error: err.message });
      }
    }
    if (removed > 0) logEvent('info', 'file_upload_media_cleanup_done', { removed });
    return removed;
  } catch (error) {
    // 文档清单读取失败时保守跳过，避免误删仍被引用的图片
    logEvent('warn', 'file_upload_media_cleanup_skipped', { error: error.message });
    return 0;
  }
}

/**
 * 启动上传目录定期清理：按日创建幂等 Job；任务系统不可用时直接清理兜底。
 */
function startUploadsCleanup() {
  if (uploadsCleanupTimer) return uploadsCleanupTimer;
  const enqueueCleanup = () => {
    try {
      const { enqueueJob } = require('../jobs/job.service');
      const dayKey = new Date().toISOString().slice(0, 10);
      Promise.resolve(enqueueJob('uploads.cleanup', {}, { idempotencyKey: `uploads-cleanup:${dayKey}` }))
        .catch((error) => logEvent('warn', 'file_upload_cleanup_job_enqueue_failed', { error: error.message }));
    } catch (error) {
      logEvent('warn', 'file_upload_cleanup_job_enqueue_failed_fallback_direct', { error: error.message });
      void cleanOldUploads().catch((cleanupError) => logEvent('warn', 'file_upload_direct_cleanup_fallback_failed', { error: cleanupError.message }));
    }
  };
  enqueueCleanup();
  uploadsCleanupTimer = setInterval(enqueueCleanup, UPLOADS_CLEAN_INTERVAL_MS);
  uploadsCleanupTimer.unref();
  return uploadsCleanupTimer;
}

function stopUploadsCleanup() {
  if (!uploadsCleanupTimer) return;
  clearInterval(uploadsCleanupTimer);
  uploadsCleanupTimer = null;
}

module.exports = {
  upload,
  chatUpload,
  parseFile,
  parseFileInWorker,
  parseFileLocal: fileParser.parseFile,
  cleanupFile,
  isAllowedUpload,
  buildUploadRejectionReason,
  isValidImageSignature,
  cleanOldMediaFiles,
  detectTablePages,
  isTableLikePage,
  replaceTablePages,
  startUploadsCleanup,
  stopUploadsCleanup,
  cleanOldUploads,
};
