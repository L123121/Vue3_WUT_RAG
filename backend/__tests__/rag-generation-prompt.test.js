import { describe, it, expect, vi } from 'vitest';

const { generateAnswer } = require('../src/services/rag/rag-generation.service');
const { buildPromptMessages, isProcessQuestion } = require('../src/services/rag/rag-prompt.service');

describe('RAG 生成层结构化 Prompt 接入', () => {
  it('长参考资料拆成 systemPrompt + user 消息，用户问题完整保留在末尾', async () => {
    const context = '资料内容'.repeat(1500); // 6000 字符
    let captured = null;
    const svc = {
      isProcessQuestion,
      buildPromptMessages,
      buildParentChildPrompt: () => { throw new Error('不应回退旧字符串 prompt'); },
      buildProcessPrompt: () => { throw new Error('不应回退旧字符串 prompt'); },
      parseProcessCard: () => null,
      _recordTraceStage: vi.fn(),
      _groundingCheck: () => null,
      aiService: {
        getCompletion: vi.fn(async (message, history, opts) => {
          captured = { message, history, opts };
          return { content: '回答', model: 'test', usage: null };
        }),
      },
    };
    const pipeline = { context, sources: [], topChunks: [], evidenceSources: [] };

    const result = await generateAnswer(svc, {
      message: '推免保研需要准备哪些材料？',
      history: [],
      pipeline,
      tracer: {},
      options: {},
    });

    expect(result.reply).toBe('回答');
    expect(captured.opts.systemPrompt).toContain('你是武汉理工大学校园知识助手');
    expect(captured.message.length).toBeGreaterThan(6000);
    expect(captured.message).toContain(context);
    expect(captured.message.endsWith('用户问题：推免保研需要准备哪些材料？')).toBe(true);
    expect(captured.message).not.toContain('你是武汉理工大学校园知识助手');
  });
});
