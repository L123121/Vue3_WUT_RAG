import { describe, it, expect } from 'vitest';
import { normalizeBlockSyntax } from '../utils/markdownConfig.js';

/**
 * normalizeBlockSyntax：模型偶发"粘连 Markdown"的渲染前修复
 * （2026-12-21 实测：廉价模型流式输出把表格行/粗体/列表项挤在同一行）
 */
describe('normalizeBlockSyntax 粘连修复', () => {
  it('中文标点后紧跟标题：补空行', () => {
    expect(normalizeBlockSyntax('整理如下：## 一、基本信息')).toContain('：\n\n## 一、');
  });

  it('中文标点后紧跟表格起始行：补空行', () => {
    const out = normalizeBlockSyntax('根据【文档 1】：| 项目 | 内容 |\n|------|------|');
    expect(out).toContain('：\n\n| 项目 | 内容 |');
  });

  it('表格行粘连（行尾 | 与下一行行首 | 挤成 ||）：拆成两行', () => {
    const out = normalizeBlockSyntax('| **专业名称** | 软件工程 || **主干学科** | 软件工程 |');
    expect(out).toContain('| **专业名称** | 软件工程 |\n| **主干学科** | 软件工程 |');
  });

  it('加粗块粘连（**…****…**）：拆成两段', () => {
    const out = normalizeBlockSyntax('**军用计算机技术国防特色学科****学科定位**：软件工程是');
    expect(out).toContain('**军用计算机技术国防特色学科**\n\n**学科定位**');
  });

  it('中文后紧跟带粗体的列表项：补空行', () => {
    const out = normalizeBlockSyntax('专业申报获批- **2019 年**：获批');
    expect(out).toContain('获批\n\n- **2019 年**');
  });

  it('行首无序列表符缺空格：补空格', () => {
    expect(normalizeBlockSyntax('-拥有**软件工程一级学科硕士点**')).toBe('- 拥有**软件工程一级学科硕士点**');
  });

  it('行首标题缺空格：补空格', () => {
    expect(normalizeBlockSyntax('#软件工程培养方案\n正文')).toBe('# 软件工程培养方案\n正文');
  });

  it('代码块内容不受影响', () => {
    const code = '```\nconst a = "：## x";\nconst b = "a || b";\n```';
    expect(normalizeBlockSyntax(code)).toBe(code);
  });

  it('正常 Markdown 原样保留', () => {
    const normal = '## 标题\n\n- 列表项\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n**加粗** 文本';
    expect(normalizeBlockSyntax(normal)).toBe(normal);
  });
});
