import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const http = require('http');

const { request, requestStream } = require('../src/utils/httpClient');

// 本机明文网关（Magpie 等）走 http://127.0.0.1，httpClient 原先写死 https.request
// 会直接报协议错误。这里用真实 http 服务验证 protocol:'http:' 能正确选传输层，
// 且未声明 protocol 时仍按 https（不会因 baseUrl 写错而静默降级到明文）。

let server;
let base;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, via: 'http' }));
    }
    if (req.url === '/v1/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"delta":"a"}\n\n');
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

const parsed = () => new URL(base);
const httpOptions = (path, extra = {}) => {
  const u = parsed();
  return {
    protocol: 'http:',
    hostname: u.hostname,
    port: Number(u.port),
    path,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...extra,
  };
};

describe('httpClient 协议选择', () => {
  it('protocol=http: 时走明文 http 并正确返回', async () => {
    const result = await request(httpOptions('/v1/chat/completions', { body: '{}' }));
    expect(result.statusCode).toBe(200);
    expect(result.data).toEqual({ ok: true, via: 'http' });
  });

  it('protocol=http: 的流式请求同样可用', async () => {
    const res = await requestStream(httpOptions('/v1/stream'));
    expect(res.statusCode).toBe(200);
    let text = '';
    for await (const chunk of res) text += chunk;
    expect(text).toContain('[DONE]');
    res.destroy();
  });

  it('未声明 protocol 时保持 https（对 http 端口发起会失败而不是静默明文）', async () => {
    const u = parsed();
    await expect(request({
      hostname: u.hostname,
      port: Number(u.port),
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {},
      body: '{}',
      retries: 0,
      timeout: 1500,
    })).rejects.toThrow();
  });
});
