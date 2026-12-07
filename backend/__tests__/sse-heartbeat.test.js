import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startSseHeartbeat } = require('../src/utils/sse-events');

function fakeRes(overrides = {}) {
  return {
    writableEnded: false,
    destroyed: false,
    write: vi.fn(),
    ...overrides,
  };
}

describe('startSseHeartbeat', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('按间隔写入注释心跳，停止后不再写入', () => {
    vi.useFakeTimers();
    const res = fakeRes();

    const stop = startSseHeartbeat(res, 1000);
    vi.advanceTimersByTime(2500);

    expect(res.write).toHaveBeenCalledTimes(2);
    expect(res.write).toHaveBeenCalledWith(': keepalive\n\n');

    stop();
    vi.advanceTimersByTime(3000);
    expect(res.write).toHaveBeenCalledTimes(2);
  });

  it('响应已结束或连接已销毁时不再写入', () => {
    vi.useFakeTimers();
    const res = fakeRes({ writableEnded: true });

    const stop = startSseHeartbeat(res, 1000);
    vi.advanceTimersByTime(3000);
    expect(res.write).not.toHaveBeenCalled();

    stop();
  });

  it('间隔为 0、负数或非法值时关闭心跳', () => {
    vi.useFakeTimers();
    const res = fakeRes();

    const stops = [
      startSseHeartbeat(res, 0),
      startSseHeartbeat(res, -1000),
      startSseHeartbeat(res, 'not-a-number'),
    ];
    vi.advanceTimersByTime(5000);

    expect(res.write).not.toHaveBeenCalled();
    stops.forEach((stop) => stop());
  });

  it('写入抛错不会中断后续心跳', () => {
    vi.useFakeTimers();
    const res = fakeRes();
    res.write.mockImplementationOnce(() => { throw new Error('socket closed'); });

    const stop = startSseHeartbeat(res, 1000);
    vi.advanceTimersByTime(2500);

    expect(res.write).toHaveBeenCalledTimes(2);
    stop();
  });
});
