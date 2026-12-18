'use strict';

/**
 * 文件解析 Worker 线程入口。
 *
 * PDF(pdf-parse/mupdf 渲染)/DOCX(mammoth)/PPTX(JSZip) 等解析是 CPU 密集操作，
 * 放在主线程会阻塞事件循环（上传期间的聊天 SSE 与健康探针一起卡住）。
 * 主进程每次解析启动一个独立 worker，解析完成后主进程 terminate 回收。
 */

const { parentPort } = require('worker_threads');
const { parseFile } = require('./file-parser.service');

if (!parentPort) {
  process.exit(1);
}

parentPort.once('message', async (msg) => {
  const id = msg?.id ?? 1;
  try {
    const result = await parseFile(msg.filePath, msg.originalName);
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      id,
      ok: false,
      error: {
        message: error?.message || String(error),
        code: error?.code || undefined,
      },
    });
  }
});
