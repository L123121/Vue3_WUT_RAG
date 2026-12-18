import { describe, it, expect } from 'vitest';

const { CACHE_BOUNDARY, assemblePromptLayers } = require('../src/services/llm/prompt-layers.service');
const { buildParentChildPrompt, buildProcessPrompt, buildPromptMessages } = require('../src/services/rag/rag-prompt.service');

describe('prompt-layers（稳定前缀 + 动态后缀）', () => {
  it('稳定段在前、边界居中、动态段在后', () => {
    const out = assemblePromptLayers({
      stable: ['平台守则', '工具清单'],
      dynamic: ['会话记忆', '检索上下文'],
    });
    expect(out.hasDynamic).toBe(true);
    expect(out.stablePrefix).toBe('平台守则\n\n工具清单');
    expect(out.dynamicSuffix).toBe('会话记忆\n\n检索上下文');
    expect(out.text).toBe(`平台守则\n\n工具清单${CACHE_BOUNDARY}会话记忆\n\n检索上下文`);
    expect(out.text.indexOf('平台守则')).toBeLessThan(out.text.indexOf(CACHE_BOUNDARY));
    expect(out.text.indexOf(CACHE_BOUNDARY)).toBeLessThan(out.text.indexOf('会话记忆'));
  });

  it('无动态段时不插入边界标记', () => {
    const out = assemblePromptLayers({ stable: ['只有稳定段'], dynamic: ['', '   '] });
    expect(out.hasDynamic).toBe(false);
    expect(out.text).toBe('只有稳定段');
    expect(out.text).not.toContain(CACHE_BOUNDARY);
  });
});

describe('RAG prompt 分层（稳定指令与动态资料分离）', () => {
  it('buildParentChildPrompt：不同问题的稳定前缀完全一致（可前缀缓存）', () => {
    const p1 = buildParentChildPrompt('图书馆几点开门', '图书馆开放时间：8:00-22:00');
    const p2 = buildParentChildPrompt('食堂在哪', '食堂位于南湖校区');
    expect(p1).toContain(CACHE_BOUNDARY);
    const prefix1 = p1.slice(0, p1.indexOf(CACHE_BOUNDARY));
    const prefix2 = p2.slice(0, p2.indexOf(CACHE_BOUNDARY));
    expect(prefix1).toBe(prefix2);
    expect(prefix1).toContain('你是武汉理工大学校园知识助手');
    const suffix = p1.slice(p1.indexOf(CACHE_BOUNDARY) + CACHE_BOUNDARY.length);
    expect(suffix).toContain('图书馆开放时间：8:00-22:00');
    expect(suffix).toContain('用户问题：图书馆几点开门');
  });

  it('buildProcessPrompt：同样按稳定 JSON 指令 + 动态资料分层', () => {
    const p1 = buildProcessPrompt('补办校园卡', '资料A');
    const p2 = buildProcessPrompt('申请奖学金', '资料B');
    expect(p1).toContain(CACHE_BOUNDARY);
    const prefix1 = p1.slice(0, p1.indexOf(CACHE_BOUNDARY));
    const prefix2 = p2.slice(0, p2.indexOf(CACHE_BOUNDARY));
    expect(prefix1).toBe(prefix2);
    expect(prefix1).toContain('输出严格 JSON');
    expect(p1.slice(p1.indexOf(CACHE_BOUNDARY) + CACHE_BOUNDARY.length)).toContain('资料A');
  });

  it('无上下文时保持原有兜底：直接返回问题原文', () => {
    expect(buildParentChildPrompt('问题', '')).toBe('问题');
    expect(buildProcessPrompt('问题', null)).toBe('问题');
  });
});

describe('RAG prompt 结构化拆分（system 指令 + user 资料/问题）', () => {
  it('长参考资料与用户问题保留在同一条 user 消息中且末尾问题完整', () => {
    const context = '资料内容'.repeat(1500); // 6000 字符
    const query = '推免保研需要准备哪些材料？';
    const parts = buildPromptMessages(query, context, false);
    expect(parts.system).toContain('你是武汉理工大学校园知识助手');
    expect(parts.user).toContain(context);
    expect(parts.user.endsWith(`用户问题：${query}`)).toBe(true);
    expect(parts.user.length).toBeGreaterThan(6000);
  });

  it('流程类问题使用严格 JSON 指令', () => {
    const parts = buildPromptMessages('补办校园卡', '资料A', true);
    expect(parts.system).toContain('输出严格 JSON');
    expect(parts.user).toContain('资料A');
  });
});
