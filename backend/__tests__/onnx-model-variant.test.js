import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolveOnnxDtype, onnxFileName } = require('../src/utils/onnx-model-variant');

// 背景：加载器固定 dtype:'q8'（onnx/model_quantized.onnx），若缓存里只有其它量化变体
// （如 model_uint8.onnx）就会加载失败并静默降级（reranker 退原始排序 / embedding 退 n-gram）。
// 这里按"缓存中实际存在的权重文件"选 dtype，并保证变体齐全时行为不变。

let tmpDir;
const writeVariant = (model, dtype) => {
  const dir = path.join(tmpDir, model, 'onnx');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, onnxFileName(dtype)), 'stub');
};

beforeAll(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onnx-variant-')); });
afterAll(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

describe('resolveOnnxDtype 本地 ONNX 权重变体选择', () => {
  it('dtype↔文件名映射符合 transformers.js v3 约定', () => {
    expect(onnxFileName('q8')).toBe('model_quantized.onnx');
    expect(onnxFileName('uint8')).toBe('model_uint8.onnx');
    expect(onnxFileName('int8')).toBe('model_int8.onnx');
    expect(onnxFileName('fp32')).toBe('model.onnx');
    expect(onnxFileName('q4f16')).toBe('model_q4f16.onnx');
  });

  it('请求的 dtype 存在时原样采用，不触发回退', () => {
    writeVariant('m-q8', 'q8');
    writeVariant('m-q8', 'uint8'); // 同时存在时仍优先 q8
    const r = resolveOnnxDtype(path.join(tmpDir, 'm-q8'), 'q8');
    expect(r.dtype).toBe('q8');
    expect(r.fallback).toBe(false);
    expect(r.file).toMatch(/model_quantized\.onnx$/);
  });

  it('请求的 dtype 缺失但有其它变体时回退并标记 fallback（本轮 reranker 事故场景）', () => {
    writeVariant('m-uint8-only', 'uint8');
    const r = resolveOnnxDtype(path.join(tmpDir, 'm-uint8-only'), 'q8');
    expect(r.dtype).toBe('uint8');
    expect(r.fallback).toBe(true);
    expect(r.file).toMatch(/model_uint8\.onnx$/);
  });

  it('多个变体同时存在时按回退顺序取质量更高的量化档', () => {
    writeVariant('m-many', 'fp32');
    writeVariant('m-many', 'int8');
    writeVariant('m-many', 'q4');
    const r = resolveOnnxDtype(path.join(tmpDir, 'm-many'), 'q8');
    expect(r.dtype).toBe('int8'); // q8 缺失 → uint8 缺失 → int8 命中（优于 q4/fp32）
  });

  it('没有任何已知变体时保持请求的 dtype 且 file 为 null（交由加载器如实报错，不静默改行为）', () => {
    fs.mkdirSync(path.join(tmpDir, 'm-empty'), { recursive: true });
    const r = resolveOnnxDtype(path.join(tmpDir, 'm-empty'), 'q8');
    expect(r).toEqual({ dtype: 'q8', file: null, fallback: false });
  });

  it('目录不存在时不抛异常', () => {
    expect(() => resolveOnnxDtype(path.join(tmpDir, 'no-such-model'), 'q8')).not.toThrow();
  });
});
