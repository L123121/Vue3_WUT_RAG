import { describe, expect, it, vi } from 'vitest';

const { ConversationOrchestrator } = require('../src/services/conversation/conversation-orchestrator.service');

describe('ConversationOrchestrator', () => {
  it('JEV graph 路由把图谱开关与决策元数据传给 RAG', async () => {
    const ragService = {
      chat: vi.fn(async () => ({ reply: '图谱回答', sources: [], model: 'graph' })),
      async *chatStream() {
        yield { type: 'retrieval', retrieval: { mode: 'graph_navigation' } };
        yield { type: 'content', content: '图谱回答', done: false };
        yield { type: 'content', content: '', done: true };
      },
    };
    const decisionModel = {
      mode: 'enforce',
      enabled: true,
      shouldEvaluate: vi.fn(() => true),
      decideRoute: vi.fn(async () => ({
        intent: 'graph_query',
        route: 'graph',
        confidence: 0.93,
        decision: { provider: 'jev', status: 'success' },
      })),
    };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService,
      agentService: { enabled: false },
      memoryService: { buildMemoryContext: vi.fn(async () => ''), saveChatMemory: vi.fn() },
      decisionModel,
      intentRoutingEnabled: true,
    });
    const context = { userId: 'u1', traceId: 'trace-graph' };

    await orchestrator.chat('进程与线程的区别', [], context);
    expect(ragService.chat).toHaveBeenCalledWith('进程与线程的区别', [], expect.objectContaining({
      traceId: 'trace-graph',
      route: 'graph',
      graphGate: true,
      graphRoute: expect.objectContaining({ provider: 'jev', intent: 'graph_query', confidence: 0.93 }),
    }));
    expect(JSON.stringify(ragService.chat.mock.calls[0][2].graphRoute)).toContain('jev');

    const events = [];
    for await (const event of orchestrator.chatStream('进程与线程的区别', [], context)) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'decision', decision: expect.objectContaining({ status: 'applied' }) }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'intent', intent: expect.objectContaining({ route: 'graph' }) }));
    expect(events.some((event) => event.type === 'retrieval' && event.retrieval.mode === 'graph_navigation')).toBe(true);
  });

  it('JEV 失败时回退既有规则路由，不强制开启图谱', async () => {
    const ragService = {
      chat: vi.fn(async () => ({ reply: 'Qdrant 回答', sources: [], model: 'rag' })),
    };
    const decisionModel = {
      mode: 'enforce',
      enabled: true,
      shouldEvaluate: vi.fn(() => true),
      decideRoute: vi.fn(async () => { throw Object.assign(new Error('timeout'), { code: 'JEV_TIMEOUT' }); }),
    };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService,
      agentService: { enabled: false },
      memoryService: { buildMemoryContext: vi.fn(async () => ''), saveChatMemory: vi.fn() },
      intentRouter: { route: vi.fn(async () => ({ intent: 'knowledge_query', route: 'rag', confidence: 0.9 })) },
      decisionModel,
      intentRoutingEnabled: true,
    });
    const context = { userId: 'u2' };

    const result = await orchestrator.chat('图书馆几点开门', [], context);
    expect(result.intent).toMatchObject({ route: 'rag', decision: { status: 'fallback', fallbackReason: 'JEV_TIMEOUT' } });
    expect(ragService.chat).toHaveBeenCalledWith('图书馆几点开门', [], expect.objectContaining({
      route: 'rag',
      graphGate: false,
    }));
  });

  it('JEV 选择 rag 时强制关闭图谱，原文问题不会被图谱 found 短路', async () => {
    const ragService = { chat: vi.fn(async () => ({ reply: '原文回答', sources: [], model: 'rag' })) };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService,
      agentService: { enabled: false },
      memoryService: { buildMemoryContext: vi.fn(async () => ''), saveChatMemory: vi.fn() },
      decisionModel: {
        mode: 'enforce',
        enabled: true,
        shouldEvaluate: () => true,
        decideRoute: async () => ({
          intent: 'knowledge_query', route: 'rag', confidence: 0.9,
          decision: { provider: 'jev', status: 'success' },
        }),
      },
      intentRoutingEnabled: true,
    });

    await orchestrator.chat('请给出学生手册第 20 页宿舍用电规定的原文', [], { userId: 'u3' });
    expect(ragService.chat).toHaveBeenCalledWith(
      '请给出学生手册第 20 页宿舍用电规定的原文',
      [],
      expect.objectContaining({ route: 'rag', graphGate: false }),
    );
  });

  it('读取持久记忆并作为 system history 注入 chat 链路', async () => {
    const aiService = {
      getCompletion: vi.fn(async (_message, history) => ({ content: history[1].content, model: 'test' })),
    };
    const memoryService = {
      buildMemoryContext: vi.fn(async () => '[用户信息]\n- major: 软件工程'),
      saveChatMemory: vi.fn(),
    };
    const orchestrator = new ConversationOrchestrator({
      aiService,
      memoryService,
      intentRouter: { route: vi.fn(async () => ({ intent: 'general_chat', route: 'chat', confidence: 1, reason: 'test' })) },
      ragService: {},
      agentService: { enabled: false },
      intentRoutingEnabled: true,
    });

    const result = await orchestrator.chat('你好', [], { userId: 'u1' });
    expect(result.reply).toContain('经用户授权保存的历史信息');
    expect(memoryService.buildMemoryContext).toHaveBeenCalledWith('u1', '你好');
    expect(memoryService.saveChatMemory).toHaveBeenCalledWith('u1', '你好', result.reply);
  });

  it('Agent 决策失败时在同一编排链路降级 RAG', async () => {
    const ragService = {
      async *chatStream() {
        yield { type: 'content', content: 'RAG 回答', done: false };
        yield { type: 'content', content: '', done: true };
      },
    };
    const agentService = {
      enabled: true,
      async *chatStream() {
        yield { type: 'error', error: Object.assign(new Error('agent failed'), { agentShouldFallback: true }) };
      },
    };
    const memoryService = { buildMemoryContext: vi.fn(async () => ''), saveChatMemory: vi.fn() };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService,
      agentService,
      memoryService,
      intentRouter: { route: vi.fn(async () => ({ intent: 'complex_task', route: 'agent', confidence: 0.9, reason: 'test' })) },
      intentRoutingEnabled: true,
    });

    const events = [];
    for await (const event of orchestrator.chatStream('制定计划', [], { userId: 'u1' })) events.push(event);
    expect(events.some(event => event.type === 'intent' && event.intent.route === 'rag')).toBe(true);
    expect(events.some(event => event.type === 'content' && event.content === 'RAG 回答')).toBe(true);
    expect(memoryService.saveChatMemory).toHaveBeenCalledWith('u1', '制定计划', 'RAG 回答');
  });

  it('知识库路由进入 RagService，编排层不再分叉 Agentic RAG', async () => {
    const ragService = {
      chat: vi.fn(async () => ({ reply: 'RAG 回答', sources: [], model: 'rag' })),
      async *chatStream() {
        yield { type: 'trace', channel: 'agentic_rag', trace: { traceId: 'agentic-1', rounds: 1 } };
        yield { type: 'content', content: 'RAG 回答', done: false };
        yield { type: 'content', content: '', done: true };
      },
    };
    const memoryService = { buildMemoryContext: vi.fn(async () => ''), saveChatMemory: vi.fn() };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService,
      agentService: { enabled: false },
      memoryService,
      intentRouter: { route: vi.fn(async () => ({ intent: 'knowledge_query', route: 'rag', confidence: 0.9, reason: 'test' })) },
      intentRoutingEnabled: true,
    });

    const result = await orchestrator.chat('图书馆几点开门', [], { userId: 'u1' });
    expect(result.reply).toBe('RAG 回答');
    expect(ragService.chat).toHaveBeenCalledOnce();

    const events = [];
    for await (const event of orchestrator.chatStream('图书馆几点开门', [], { userId: 'u1' })) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'trace', channel: 'agentic_rag' }));
    expect(memoryService.saveChatMemory).toHaveBeenCalledWith('u1', '图书馆几点开门', 'RAG 回答');
  });

  it('Agent 路由不自动注入历史记忆（改由 search_memory 按需拉取）', async () => {
    const seenHistories = [];
    const seenContexts = [];
    const agentService = {
      enabled: true,
      async *chatStream(_message, history, ctx) {
        seenHistories.push(history);
        seenContexts.push(ctx);
        yield { type: 'content', content: 'Agent 回答', done: false };
        yield { type: 'content', content: '', done: true };
      },
    };
    const memoryService = {
      buildMemoryContext: vi.fn(async () => '[用户信息]\n- major: 软件工程\n\n[相关记忆]\n- 喜欢简洁'),
      saveChatMemory: vi.fn(),
    };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService: {},
      agentService,
      memoryService,
      intentRouter: { route: vi.fn(async () => ({ intent: 'complex_task', route: 'agent', confidence: 0.9, reason: 'test' })) },
      intentRoutingEnabled: true,
    });

    const events = [];
    for await (const event of orchestrator.chatStream('帮我规划一下', [{ role: 'user', content: '旧消息' }], { userId: 'u1' })) events.push(event);
    expect(seenHistories[0]).toEqual([{ role: 'user', content: '旧消息' }]);
    // 画像（小而稳定）通过动态后缀进入 Agent；长期记忆/短期摘要仍走工具按需拉取
    expect(seenContexts[0].memoryProfile).toContain('[用户信息]');
    expect(seenContexts[0].memoryProfile).toContain('软件工程');
    expect(seenContexts[0].memoryProfile).not.toContain('[相关记忆]');
    // 正常收尾仍然只落一次记忆
    expect(memoryService.saveChatMemory).toHaveBeenCalledTimes(1);
    expect(memoryService.saveChatMemory).toHaveBeenCalledWith('u1', '帮我规划一下', 'Agent 回答');
  });

  it('Agent 降级回 RAG 时补回完整记忆注入', async () => {
    const ragHistories = [];
    const ragService = {
      async *chatStream(_message, history) {
        ragHistories.push(history);
        yield { type: 'content', content: 'RAG 降级回答', done: false };
        yield { type: 'content', content: '', done: true };
      },
    };
    const agentService = {
      enabled: true,
      async *chatStream() {
        yield { type: 'error', error: Object.assign(new Error('agent failed'), { agentShouldFallback: true }) };
      },
    };
    const memoryService = {
      buildMemoryContext: vi.fn(async () => '[用户信息]\n- major: 软件工程\n\n[相关记忆]\n- 喜欢简洁'),
      saveChatMemory: vi.fn(),
    };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService,
      agentService,
      memoryService,
      intentRouter: { route: vi.fn(async () => ({ intent: 'complex_task', route: 'agent', confidence: 0.9, reason: 'test' })) },
      intentRoutingEnabled: true,
    });

    const events = [];
    for await (const event of orchestrator.chatStream('制定计划', [], { userId: 'u1' })) events.push(event);
    expect(ragHistories[0][0].role).toBe('system');
    expect(ragHistories[0][0].content).toContain('经用户授权保存的历史信息');
    expect(ragHistories[0][0].content).toContain('喜欢简洁');
  });

  it('流式 RAG 只在 history 中注入一次记忆，不重复包裹', async () => {
    const ragHistories = [];
    const ragService = {
      async *chatStream(_message, history) {
        ragHistories.push(history);
        yield { type: 'content', content: 'RAG 回答', done: false };
        yield { type: 'content', content: '', done: true };
      },
    };
    const memoryService = {
      buildMemoryContext: vi.fn(async () => '[用户信息]\n- major: 软件工程'),
      saveChatMemory: vi.fn(),
    };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService,
      agentService: { enabled: false },
      memoryService,
      intentRouter: { route: vi.fn(async () => ({ intent: 'knowledge_query', route: 'rag', confidence: 0.9, reason: 'test' })) },
      intentRoutingEnabled: true,
    });

    for await (const _event of orchestrator.chatStream('学校食堂在哪', [], { userId: 'u1' })) { /* drain */ }
    const memorySystems = ragHistories[0]
      .filter((item) => item.role === 'system' && item.content.includes('经用户授权保存的历史信息'));
    expect(memorySystems).toHaveLength(1);
  });

  it('流式链路异常中断：已输出的半截回答仍落记忆（Finalize 收敛保证）', async () => {
    const ragService = {
      async *chatStream() {
        yield { type: 'content', content: '部分回答', done: false };
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      },
    };
    const memoryService = { buildMemoryContext: vi.fn(async () => ''), saveChatMemory: vi.fn() };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService,
      agentService: { enabled: false },
      memoryService,
      intentRouter: { route: vi.fn(async () => ({ intent: 'knowledge_query', route: 'rag', confidence: 0.9, reason: 'test' })) },
      intentRoutingEnabled: true,
    });

    await expect((async () => {
      for await (const _event of orchestrator.chatStream('图书馆几点开门', [], { userId: 'u1' })) {
        // drain
      }
    })()).rejects.toThrow('aborted');
    expect(memoryService.saveChatMemory).toHaveBeenCalledTimes(1);
    expect(memoryService.saveChatMemory).toHaveBeenCalledWith('u1', '图书馆几点开门', '部分回答');
  });

  it('客户端提前断开（生成器提前 return）：已输出内容仍落记忆', async () => {
    const ragService = {
      async *chatStream() {
        yield { type: 'content', content: '第一段', done: false };
        yield { type: 'content', content: '第二段', done: false };
        yield { type: 'content', content: '', done: true };
      },
    };
    const memoryService = { buildMemoryContext: vi.fn(async () => ''), saveChatMemory: vi.fn() };
    const orchestrator = new ConversationOrchestrator({
      aiService: {},
      ragService,
      agentService: { enabled: false },
      memoryService,
      intentRouter: { route: vi.fn(async () => ({ intent: 'knowledge_query', route: 'rag', confidence: 0.9, reason: 'test' })) },
      intentRoutingEnabled: true,
    });

    for await (const event of orchestrator.chatStream('问题', [], { userId: 'u1' })) {
      if (event.type === 'content' && event.content) break;
    }
    expect(memoryService.saveChatMemory).toHaveBeenCalledTimes(1);
    expect(memoryService.saveChatMemory).toHaveBeenCalledWith('u1', '问题', '第一段');
  });
});
