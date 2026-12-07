import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';

// 这是 CJS 后端：用原生 require 加载，保证配置/注册表与 AgentService 内部是同一实例。
// 混用动态 import 会经过 Vitest 的 ESM 互操作层，可能拿到另一份模块副本，导致
// 对 config / toolRegistry 的修改不生效。
const require = createRequire(import.meta.url);
const config = require('../src/config');
const agentTools = require('../src/services/agent/agent-tools.service');
const { AgentService } = require('../src/services/agent/agent.service');

// enforce 模式：低溯源回答必须被拦截，便于断言
config.rag = config.rag || {};
config.rag.groundingEnabled = true;
config.rag.groundingMinSupport = 0.35;
config.rag.faithfulnessGateMode = 'enforce';
config.rag.faithfulnessGateMinCoverage = 0.35;
config.ai = config.ai || {};
config.ai.model = 'test-model';
config.agent = config.agent || {};
config.agent.maxToolRounds = 2;
config.agent.maxToolCallsPerRound = 4;
config.agent.selfRepairEnabled = true;
config.agent.selfRepairMaxRounds = 1;

const RETRIEVAL_CONTENT =
  '检索结果：\n食堂开放时间为早上六点到晚上九点，地点在第一食堂二楼。\n来源：校园生活手册';

// 单测聚焦 Agent 收尾逻辑，跳过工具权限中心（策略判定由 agent-runtime 测试覆盖）
agentTools.toolRegistry.authorize = async () => ({ effect: 'allow' });

// 直接替换注册表中的检索工具：Agent 调度仍走真实的超时/参数校验/合并来源逻辑
const searchTool = agentTools.toolRegistry.getTool('search_knowledge_base');
const defaultSearchHandler = async () => ({
  content: RETRIEVAL_CONTENT,
  uiSummary: '知识库检索完成，命中 1 个来源',
  data: { sources: [{ title: '校园生活手册' }] },
});
searchTool.handler = defaultSearchHandler;

afterEach(() => {
  searchTool.handler = defaultSearchHandler;
});

function makeAiService(rounds) {
  let round = 0;
  return {
    getCompletionStream: async function* () {
      const chunks = rounds[round] || [];
      round += 1;
      for (const chunk of chunks) yield chunk;
    },
  };
}

function toolCallRound(args = { query: '食堂开放时间' }) {
  return [{
    done: true,
    tool_calls: [{
      id: 'call_1',
      type: 'function',
      function: { name: 'search_knowledge_base', arguments: JSON.stringify(args) },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 2 },
  }];
}

function answerRound(text) {
  return [
    { content: text, done: false },
    { done: true, usage: { total_tokens: 30 } },
  ];
}

async function collect(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('Agent 收尾 grounding 校验', () => {
  it('检索后低溯源的最终回答会下发 grounding 与 block 门禁事件', async () => {
    const service = new AgentService(makeAiService([
      toolCallRound(),
      answerRound('火星殖民计划将于 2050 年正式启动。'),
    ]));

    const events = await collect(service.chatStream('食堂几点开门？', [], {}));

    const groundingEvent = events.find((event) => event.type === 'grounding');
    expect(groundingEvent).toBeTruthy();
    expect(groundingEvent.grounding.level).toBe('low');

    const gateEvent = events.find((event) => event.type === 'faithfulness_gate');
    expect(gateEvent).toBeTruthy();
    expect(gateEvent.gate.action).toBe('block');

    const trace = events.find((event) => event.type === 'trace').trace;
    expect(trace.grounding.coverage).toBeLessThan(0.35);
    expect(trace.faithfulnessGate).toMatchObject({ action: 'block' });
    // 回答已经流给用户，不能重写：自修复跳过，交给门禁拦截
    expect(trace.selfRepair).toMatchObject({ accepted: false, skipped: 'streamed_answer' });
    expect(trace.selfRepair.reasons).toContain('low_grounding');

    expect(events.at(-1)).toMatchObject({ type: 'content', done: true });
  });

  it('非流式 chat() 在 enforce 模式下把低溯源回答替换为拒答文案', async () => {
    const service = new AgentService(makeAiService([
      toolCallRound(),
      answerRound('火星殖民计划将于 2050 年正式启动。'),
    ]));

    const result = await service.chat('食堂几点开门？', [], {});

    expect(result.reply).toContain('未通过引用校验');
    expect(result.faithfulnessGate?.action).toBe('block');
    expect(result.grounding?.level).toBe('low');
  });

  it('最终回答可从检索上下文溯源时不触发门禁', async () => {
    const service = new AgentService(makeAiService([
      toolCallRound(),
      answerRound('食堂开放时间为早上六点到晚上九点，地点在第一食堂二楼。'),
    ]));

    const events = await collect(service.chatStream('食堂几点开门？', [], {}));

    expect(events.find((event) => event.type === 'grounding')).toBeTruthy();
    expect(events.find((event) => event.type === 'faithfulness_gate')).toBeUndefined();
    expect(events.find((event) => event.type === 'trace').trace.grounding.level).toBe('high');
  });

  it('未调用检索工具的直接回答不做 grounding 校验', async () => {
    const service = new AgentService(makeAiService([
      [{ content: '你好，有什么可以帮你？', done: false }, { done: true }],
    ]));

    const events = await collect(service.chatStream('你好', [], {}));

    expect(events.find((event) => event.type === 'grounding')).toBeUndefined();
    expect(events.find((event) => event.type === 'faithfulness_gate')).toBeUndefined();
  });

  it('非流式入口在低溯源时采用可溯源的重写回答', async () => {
    const service = new AgentService(makeAiService([
      toolCallRound(),
      answerRound('火星殖民计划将于 2050 年正式启动。'),
      answerRound('食堂开放时间为早上六点到晚上九点，地点在第一食堂二楼。'),
    ]));

    const result = await service.chat('食堂几点开门？', [], {});

    expect(result.reply).toContain('食堂开放时间');
    expect(result.grounding.level).not.toBe('low');
    expect(result.faithfulnessGate).toBeNull();
    expect(result.trace.selfRepair).toMatchObject({ accepted: true, rounds: 1 });
  });

  it('工具全部失败时缓冲回答并重写，不把道歉文案直接流给用户', async () => {
    searchTool.handler = async () => ({
      ok: false,
      content: '检索失败：向量库不可用',
      data: null,
    });

    const service = new AgentService(makeAiService([
      toolCallRound(),
      answerRound('抱歉，检索工具暂时不可用。'),
      answerRound('暂时无法获取准确的开放时间，请以学校官网通知为准。'),
    ]));

    const events = await collect(service.chatStream('食堂几点开门？', [], {}));
    const content = events
      .filter((event) => event.type === 'content' && !event.done)
      .map((event) => event.content)
      .join('');

    expect(content).toContain('请以学校官网通知为准');
    expect(content).not.toContain('抱歉，检索工具暂时不可用');
    expect(events.find((event) => event.type === 'trace').trace.selfRepair).toMatchObject({
      accepted: true,
      reasons: expect.arrayContaining(['all_tools_failed']),
    });
    expect(events.find((event) => event.type === 'faithfulness_gate')).toBeUndefined();
  });
});
