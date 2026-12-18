import { describe, it, expect } from 'vitest';

const { isValidImageSignature } = require('../src/services/knowledge/file-upload.service');

describe('文件上传图片签名校验', () => {
  it('识别合法 PNG / JPEG / GIF / WEBP 文件头', () => {
    expect(isValidImageSignature(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0]), 'png')).toBe(true);
    expect(isValidImageSignature(Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), 'jpg')).toBe(true);
    expect(isValidImageSignature(Buffer.from('GIF89a'), 'gif')).toBe(true);
    expect(isValidImageSignature(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]), 'webp')).toBe(true);
  });

  it('拒绝伪造扩展名、未知类型与空数据', () => {
    expect(isValidImageSignature(Buffer.from('<svg onload=alert(1)>'), 'png')).toBe(false);
    expect(isValidImageSignature(Buffer.from([0xFF, 0xD8, 0xFF]), 'svg')).toBe(false);
    expect(isValidImageSignature(Buffer.alloc(0), 'png')).toBe(false);
    expect(isValidImageSignature(null, 'png')).toBe(false);
  });
});
