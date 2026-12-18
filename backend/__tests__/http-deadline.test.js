import { describe, it, expect } from 'vitest';

const { request, requestStream } = require('../src/utils/httpClient');

describe('httpClient 总 deadline', () => {
  it('deadline 已过时立即失败，不再发起请求或重试', async () => {
    const options = {
      hostname: '127.0.0.1',
      port: 1,
      path: '/',
      method: 'POST',
      timeout: 60000,
      retries: 2,
      deadlineAt: Date.now() - 1,
    };
    await expect(request(options, '{}')).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
    await expect(requestStream(options, '{}')).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
  });
});
