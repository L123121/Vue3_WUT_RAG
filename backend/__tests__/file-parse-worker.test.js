import { describe, it, expect, afterEach } from 'vitest';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDirs = [];
const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-parse-worker-'));
  tmpDirs.push(dir);
  return dir;
};

function loadService() {
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/services/knowledge/file-upload.service')];
  return require('../src/services/knowledge/file-upload.service');
}

afterEach(() => {
  delete process.env.FILE_PARSE_WORKER;
  delete process.env.FILE_PARSE_TIMEOUT_MS;
  while (tmpDirs.length) {
    try { fs.rmSync(tmpDirs.pop(), { recursive: true, force: true }); } catch { /* Windows 文件占用可忽略 */ }
  }
});

describe('上传解析 Worker 线程调度', () => {
  it('默认经 Worker 线程解析文本文件并返回内容', async () => {
    const { parseFile } = loadService();
    const dir = makeTempDir();
    const filePath = path.join(dir, 'note.md');
    const content = '# 校园手册\n\n图书馆开放时间。';
    fs.writeFileSync(filePath, content, 'utf-8');

    await expect(parseFile(filePath, 'note.md')).resolves.toBe(content);
  });

  it('Worker 内解析错误原样回传（如旧版 .doc）', async () => {
    const { parseFile } = loadService();
    await expect(parseFile('whatever.doc', 'legacy.doc')).rejects.toThrow('另存为 .docx');
  });

  it('解析超时终止 Worker 并返回明确错误码', async () => {
    const { parseFile } = loadService();
    const config = require('../src/config');
    const previousTimeout = config.upload.parseTimeoutMs;
    config.upload.parseTimeoutMs = 1; // 绕过 env 下限钳制，直接验证超时分支
    const dir = makeTempDir();
    const filePath = path.join(dir, 'slow.md');
    fs.writeFileSync(filePath, '内容', 'utf-8');

    try {
      await expect(parseFile(filePath, 'slow.md')).rejects.toMatchObject({ code: 'FILE_PARSE_TIMEOUT' });
    } finally {
      config.upload.parseTimeoutMs = previousTimeout;
    }
  });

  it('FILE_PARSE_WORKER=false 时回退主线程解析', async () => {
    process.env.FILE_PARSE_WORKER = 'false';
    const { parseFile } = loadService();
    const dir = makeTempDir();
    const filePath = path.join(dir, 'note.txt');
    fs.writeFileSync(filePath, '主线程回退解析', 'utf-8');

    await expect(parseFile(filePath, 'note.txt')).resolves.toBe('主线程回退解析');
  });
});
