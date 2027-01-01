"use strict";

const config = require('../../config');
const { metrics } = require('../observability/metrics.service');
const { logEvent } = require('../observability/observability.service');
const { buildFollowups } = require('./rag-followups.service');
const faithfulnessGate = require('./faithfulness-gate.service');
const { buildEvidenceReport, revisionOf } = require('../campus/evidence.service');

function generationError(error) {
  if (error.name === 'AbortError' || ['INCOMPLETE_STREAM', 'AI_NOT_CONFIGURED', 'AI_DEMO_MODE'].includes(error.code)) return error;
  return Object.assign(new Error('问答生成服务暂时不可用，请稍后重试或联系管理员。这不代表资料不足。', { cause: error }), {
    code: 'AI_GENERATION_FAILED', status: 503, retryable: error.retryable !== false,
  });
}

function answerEvidence(reply, card, pipeline, gate) {
  if (gate?.action === 'block') return null;
  const sources = (pipeline.evidenceSources || []).filter(source => (
    pipeline.context.slice(source.start, source.start + source.text.length) === source.text
  ));
  if (!sources.length) return null;
  return { ...buildEvidenceReport({ answer: reply, card, sources }), contextRevision: revisionOf(pipeline.context) };
}

/**
 * RAG 生成层：prompt 组装、非流式/流式 LLM 生成、失败降级与收尾旁路
 * （process 步骤卡片 / grounding 引用校验 / usage / 追问建议）。
 * 从 rag.service 拆出；函数第一个参数为 RagService 实例（svc），
 * 内部仍通过 svc 派发（如 svc.isProcessQuestion），保证测试 mock 与运行时覆盖行为不变。
 */

/**
 * 按问题类型组装 prompt：流程类问题走结构化 JSON 步骤卡片 prompt
 *
 * 优先走结构化 messages（system 指令 + user 参考资料/问题），避免整段拼成
 * 单条消息后被上下文边界按单条上限截断——用户问题在拼接串末尾，截断会切掉问题。
 * 兼容仅提供字符串 prompt 方法的测试 mock / 旧调用方。
 *
 * @returns {{ prompt: string, systemPrompt: string, isProcess: boolean }}
 */
function buildPrompt(svc, message, context) {
  const isProcess = svc.isProcessQuestion(message);
  if (typeof svc.buildPromptMessages === 'function') {
    const parts = svc.buildPromptMessages(message, context, isProcess);
    return { prompt: parts.user, systemPrompt: parts.system || '', isProcess };
  }
  const prompt = isProcess
    ? svc.buildProcessPrompt(message, context)
    : svc.buildParentChildPrompt(message, context);
  return { prompt, systemPrompt: '', isProcess };
}

/**
 * 非流式生成（localSearchChat 路径）：服务故障上抛，空上下文返回资料不足提示；
 * 正常回答再执行 grounding 校验，演示内容不参与证据判断。
 *
 * @returns {Promise<{ reply: string, aiLatency: number, llmUsage: Object|null,
 *   llmModel: string, processCard: Object|null, grounding: Object|null }>}
 */
async function generateAnswer(svc, { message, history, pipeline, tracer, options = {} }) {
  let reply = '';
  let aiLatency = 0;
  let llmUsage = null;
  let llmModel = config.ai.model || config.DEFAULT_AI_MODEL;
  let processCard = null;
  if (pipeline.context) {
    const aiStart = Date.now();
    try {
      const { prompt, systemPrompt, isProcess } = buildPrompt(svc, message, pipeline.context);
      const llmOpts = {
        ...options,
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(tracer?.traceId ? { traceId: tracer.traceId } : {}),
      };
      const llmResult = await svc.aiService.getCompletion(prompt, history, llmOpts);
      if (llmResult.isMock) throw Object.assign(new Error(llmResult.content), { code: 'AI_DEMO_MODE', status: 503, retryable: false });
      aiLatency = Date.now() - aiStart;
      svc._recordTraceStage(tracer, 'llm', aiStart, true, {
        model: config.ai.model || config.DEFAULT_AI_MODEL,
        isMock: !!llmResult.isMock,
        outputChars: (llmResult.content || '').length,
        usage: llmResult.usage || null,
      });
      reply = llmResult.content;
      llmUsage = llmResult.usage || null;
      llmModel = llmResult.model || llmModel;
      if (isProcess) processCard = svc.parseProcessCard(reply);
    } catch (err) {
      aiLatency = svc._recordTraceStage(tracer, 'llm', aiStart, false, { model: config.ai.model || config.DEFAULT_AI_MODEL }, err);
      logEvent('warn', 'rag_generation_failed', { error: err.message });
      throw generationError(err);
    }
  } else {
    reply = svc._buildNoReliableSourcesReply();
  }

  if (tracer && pipeline.retrieval) tracer.setRetrieval(pipeline.retrieval);
  // 运行时引用校验：生成完成后对照上下文逐句检查（旁路，不阻断）
  const groundingStart = Date.now();
  const grounding = svc._groundingCheck(reply, pipeline.context);
  if (grounding) {
    svc._recordTraceStage(tracer, 'grounding', groundingStart, true, {
      coverage: grounding.coverage,
      level: grounding.level,
      unsupportedCount: grounding.unsupportedCount,
    });
  }

  // faithfulness 硬门禁：enforce 模式下低溯源回答替换为拒答文案（未过校验不返给调用方）
  const gate = faithfulnessGate.evaluateAndLog(grounding, { traceId: tracer?.traceId });
  if (gate) {
    svc._recordTraceStage(tracer, 'faithfulness_gate', groundingStart, true, {
      action: gate.action,
      coverage: gate.coverage,
      minCoverage: gate.minCoverage,
    });
    if (gate.action === 'block') reply = gate.refusalText;
  }

  const evidence = answerEvidence(reply, processCard, pipeline, gate);
  return { reply, aiLatency, llmUsage, llmModel, processCard, grounding, faithfulnessGate: gate || null, evidence };
}

/**
 * 流式生成（chatStream 路径，通过 yield* 委托）：
 * 始终保留 RAG 上下文，服务失败或输出中断交给上层以失败终态收敛。
 */
async function* streamAnswer(svc, { message, history, options, pipeline, tracer, totalStart, pipelineMeta }) {
  if (tracer && pipeline.retrieval) tracer.setRetrieval(pipeline.retrieval);
  // 流式生成
  const aiStart = Date.now();
  const { prompt: enhancedPrompt, systemPrompt, isProcess } = buildPrompt(svc, message, pipeline.context);
  let outputChars = 0;
  let fullReply = '';

  try {
    const streamOpts = {
      signal: options.signal,
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(tracer?.traceId ? { traceId: tracer.traceId } : {}),
    };
    for await (const chunk of svc.aiService.getCompletionStream(enhancedPrompt, history, streamOpts)) {
      if (chunk.isMock) throw Object.assign(new Error(chunk.content || '【演示模式】当前未生成真实回答。'), { code: 'AI_DEMO_MODE', status: 503, retryable: false });
      if (chunk.done) {
        metrics.recordLatency('ai', Date.now() - aiStart);
        svc._recordTraceStage(tracer, 'llm', aiStart, true, {
          model: config.ai.model || config.DEFAULT_AI_MODEL,
          stream: true,
          outputChars,
          usage: chunk.usage || null,
        });

        // token 用量随收尾下发（前端逐条消息展示成本）
        if (chunk.usage) {
          yield { type: 'usage', usage: chunk.usage };
        }

        // 流程类问题：解析步骤卡片并下发给前端
        let processCard = null;
        if (isProcess) processCard = svc.parseProcessCard(fullReply);
        if (processCard) {
          yield { type: 'process', processCard };
        }

        // 运行时引用校验：流式收尾时对照上下文逐句检查（旁路，不阻断）
        const groundingStart = Date.now();
        const grounding = svc._groundingCheck(fullReply, pipeline.context);
        if (grounding) {
          svc._recordTraceStage(tracer, 'grounding', groundingStart, true, {
            coverage: grounding.coverage,
            level: grounding.level,
            unsupportedCount: grounding.unsupportedCount,
          });
          yield { type: 'grounding', grounding };
        }

        // faithfulness 硬门禁：低溯源回答按模式 warn/enforce 下发 gate 事件
        //（enforce 时前端把气泡文案替换为拒答说明；drain 路径直接替换 reply）
        const gate = faithfulnessGate.evaluateAndLog(grounding, { traceId: tracer?.traceId });
        if (gate) {
          svc._recordTraceStage(tracer, 'faithfulness_gate', groundingStart, true, {
            action: gate.action,
            coverage: gate.coverage,
            minCoverage: gate.minCoverage,
          });
          yield { type: 'faithfulness_gate', gate, traceId: tracer?.traceId };
        }
        const evidence = answerEvidence(fullReply, processCard, pipeline, gate);
        if (evidence) yield { type: 'evidence', evidence };

        metrics.recordLatency('total', Date.now() - totalStart);
        svc._recordTraceStage(tracer, 'total', totalStart, true, {
          usedRag: true,
          matchedDocs: pipeline.sources.length,
          retrievedChunks: pipeline.topChunks.length,
        });

        // 追问建议：从引用文档/章节标题零成本生成（无模型调用）
        const followups = buildFollowups({
          sources: pipeline.sources,
          chunks: pipeline.topChunks,
          question: message,
        });
        if (followups.length > 0) {
          yield { type: 'followups', items: followups };
        }
        tracer.finish({
          usedRag: true,
          usedParentChild: true,
          sourceKind: pipeline.sourceKind || null,
          graphState: pipeline.graphGate?.state || null,
          graphAnchor: pipeline.graphGate?.anchor || null,
          matchedDocs: pipeline.sources.length,
          retrievedChunks: pipeline.topChunks.length,
          questionType: pipeline.questionType,
          rewrittenQuery: pipeline.rewrittenQuery,
        });
        yield { type: 'trace', trace: tracer.toSummary() };
        yield { type: 'content', content: '', done: true, pipeline: pipelineMeta() };
        return;
      }
      outputChars += (chunk.content || '').length;
      fullReply += chunk.content || '';
      yield { type: 'content', content: chunk.content, done: false };
    }
  } catch (err) {
    const failure = generationError(err);
    svc._recordTraceStage(tracer, 'llm', aiStart, false, { model: config.ai.model || config.DEFAULT_AI_MODEL }, err);
    svc._recordTraceStage(tracer, 'total', totalStart, false, { usedRag: true }, err);
    logEvent('warn', 'rag_generation_stream_failed', { error: err.message, code: failure.code });
    tracer?.markError?.(failure);
    tracer?.finish?.({ usedRag: true, usedParentChild: true, outputChars });
    throw failure;
  }
}

module.exports = { buildPrompt, generateAnswer, streamAnswer };
