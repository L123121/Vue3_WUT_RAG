"use strict";

const fs = require('fs');
const path = require('path');

/**
 * 本地 ONNX 权重变体解析。
 *
 * 背景（2026-12-19 本地环境事故）：加载器固定请求 `dtype: 'q8'`（对应
 * `onnx/model_quantized.onnx`），但缓存目录里只放了 `onnx/model_uint8.onnx`
 * （266MB，同一模型的另一种 uint8 量化）。文件名不匹配 → 加载失败 →
 * reranker 静默 fallback 到原始排序（分数全为 0），检索质量塌陷而健康检查看不出异常。
 * 这与第 22 轮生产事故（模型缺失导致 embedding 静默降级）是同一类问题：
 * **缺的不是模型，而是"按实际存在的权重文件选 dtype"这一步**。
 *
 * 因此这里按 transformers.js v3 的 dtype↔文件名映射，挑选缓存中真实存在的变体；
 * 优先用调用方指定的 dtype（可用环境变量覆盖），缺失时才按下面的顺序回退，
 * 一个都不存在则原样返回调用方指定的 dtype —— 让加载器如实报错，不静默改变行为。
 */

// transformers.js v3：dtype → ONNX 文件名后缀
const DTYPE_FILE_SUFFIX = Object.freeze({
  fp32: '',
  fp16: '_fp16',
  q8: '_quantized',
  int8: '_int8',
  uint8: '_uint8',
  q4: '_q4',
  bnb4: '_bnb4',
  q4f16: '_q4f16',
});

// 回退顺序：体积与质量折中（int8/uint8 量化优先，尽量避免直接退回 fp32）
const FALLBACK_ORDER = Object.freeze(['q8', 'uint8', 'int8', 'q4', 'q4f16', 'fp16', 'bnb4', 'fp32']);

function onnxFileName(dtype) {
  return `model${DTYPE_FILE_SUFFIX[dtype] ?? ''}.onnx`;
}

/**
 * 在本地缓存里挑选实际存在的 ONNX 权重变体。
 *
 * @param {string} modelDir 模型目录（如 <cache>/Xenova/bge-reranker-base）
 * @param {string} [preferred='q8'] 调用方期望的 dtype
 * @returns {{ dtype: string, file: string|null, fallback: boolean }}
 *          file 为 null 表示该模型目录下没有任何已知变体（交由加载器报错）
 */
function resolveOnnxDtype(modelDir, preferred = 'q8') {
  const wanted = String(preferred || 'q8');
  const order = [wanted, ...FALLBACK_ORDER.filter((dtype) => dtype !== wanted)];
  for (const dtype of order) {
    const file = path.join(modelDir, 'onnx', onnxFileName(dtype));
    try {
      if (fs.existsSync(file)) {
        return { dtype, file, fallback: dtype !== wanted };
      }
    } catch {
      // 目录不可读按"不存在"处理，继续尝试下一个变体
    }
  }
  return { dtype: wanted, file: null, fallback: false };
}

module.exports = { resolveOnnxDtype, onnxFileName, DTYPE_FILE_SUFFIX, FALLBACK_ORDER };
