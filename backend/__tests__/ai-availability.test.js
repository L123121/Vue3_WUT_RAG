import { afterEach, describe, expect, it, vi } from 'vitest';

const { AiService } = require('../src/services/llm/ai.service');
const { generateAnswer, streamAnswer } = require('../src/services/rag/rag-generation.service');
const { drainChat } = require('../src/services/rag/rag-chat-drain.service');

const withoutKey = () => Object.assign(Object.create(AiService.prototype), { primary: { apiKey: '' }, fallback: null });
const makeSvc = () => ({
  isProcessQuestion: () => false,
  buildParentChildPrompt: (_message, context) => context,
  _recordTraceStage: vi.fn(),
  _groundingCheck: vi.fn(() => null),
  _buildNoReliableSourcesReply: vi.fn(() => '资料不足'),
  aiService: { getCompletion: vi.fn() },
});
const pipeline = { context: '办理事项的引用原文', sources: [], topChunks: [] };
const streamOptions = () => ({ message: '怎么办理', history: [], options: {}, pipeline, tracer: { markError: vi.fn(), finish: vi.fn() }, totalStart: Date.now(), pipelineMeta: () => pipeline });

afterEach(() => vi.unstubAllEnvs());

describe('AI availability boundaries', () => {
  it('rejects missing configuration before any production mock content is emitted', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const svc = withoutKey();
    await expect(svc.getCompletion('问题')).rejects.toMatchObject({ code: 'AI_NOT_CONFIGURED', status: 503, retryable: false });
    await expect(svc.getCompletionStream('问题').next()).rejects.toMatchObject({ code: 'AI_NOT_CONFIGURED' });
    expect(() => svc.getMockResponse()).toThrow('尚未配置');
  });

  it('labels development responses without echoing the complete prompt', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const svc = withoutKey();
    const result = await svc.getCompletion('不应回显的完整检索提示词');
    expect(result).toMatchObject({ isMock: true, model: 'mock' });
    expect(result.content).toContain('演示模式');
    expect(result.content).not.toContain('不应回显');
    const chunks = [];
    for await (const chunk of svc.getCompletionStream('问题')) chunks.push(chunk);
    expect(chunks).toHaveLength(2);
    expect(chunks.every(chunk => chunk.isMock && chunk.model === 'mock')).toBe(true);
    expect(chunks.at(-1).done).toBe(true);
  });

  it('does not misreport model failure as insufficient sources', async () => {
    const svc = makeSvc();
    svc.aiService.getCompletion.mockRejectedValue(new Error('provider unavailable'));
    await expect(generateAnswer(svc, { message: '问题', pipeline, tracer: {} })).rejects.toMatchObject({ code: 'AI_GENERATION_FAILED', status: 503 });
    expect(svc._buildNoReliableSourcesReply).not.toHaveBeenCalled();
    expect(svc._groundingCheck).not.toHaveBeenCalled();
  });

  it('does not treat development mock text as evidence-backed content', async () => {
    const svc = makeSvc();
    svc.aiService.getCompletion.mockResolvedValue({ isMock: true, content: '【演示模式】没有真实回答' });
    await expect(generateAnswer(svc, { message: '问题', pipeline, tracer: {} })).rejects.toMatchObject({ code: 'AI_DEMO_MODE', retryable: false });
    expect(svc._groundingCheck).not.toHaveBeenCalled();
  });

  it.each([false, true])('does not retry without RAG context or complete a failed stream (partial=%s)', async partial => {
    const svc = makeSvc();
    svc.aiService.getCompletionStream = vi.fn(async function* () {
      if (partial) yield { content: '半截回答', done: false };
      throw new Error('provider unavailable');
    });
    const events = [];
    const consume = async () => { for await (const event of streamAnswer(svc, streamOptions())) events.push(event); };
    await expect(consume()).rejects.toMatchObject({ code: 'AI_GENERATION_FAILED' });
    expect(svc.aiService.getCompletionStream).toHaveBeenCalledOnce();
    expect(events.some(event => event.done)).toBe(false);
    expect(events.map(event => event.content).join('')).toBe(partial ? '半截回答' : '');
  });

  it.each(['AI_NOT_CONFIGURED', 'AI_GENERATION_FAILED', 'AI_DEMO_MODE'])('keeps %s intact through non-streaming aggregation', async code => {
    const failure = Object.assign(new Error('service unavailable'), { code });
    const svc = { chatStream: async function* () { throw failure; }, aiService: { getCompletion: vi.fn() } };
    await expect(drainChat(svc, '问题')).rejects.toBe(failure);
    expect(svc.aiService.getCompletion).not.toHaveBeenCalled();
  });
});
