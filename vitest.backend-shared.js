// 后端测试分套共享定义：集成（重型/依赖真实模型或外部服务）文件清单与基础环境。
// fast / integration / backend 三份配置共用，避免多份手工清单漂移。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

/**
 * 只读取 backend/.env 里的 AI_* 三项，供需要真实 LLM 的集成测试使用。
 *
 * 为什么不直接注入整份 .env：BACKEND_TEST_ENV 把 embedding 锁在本地 512 维，
 * 正是为了避免开发机 .env 的远程配置让测试打真实网络；全量注入会破坏这层隔离。
 * dotenv 默认按 process.cwd() 找 .env，而 vitest 的 cwd 是项目根目录，
 * 所以 backend/.env 在测试里原本根本读不到（CI 则是靠 env: 显式注入）。
 */
function readLocalAiEnv() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const envPath = resolve(here, 'backend/.env');
    const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
    const picked = {};
    for (const line of lines) {
      const match = /^(AI_API_KEY|AI_BASE_URL|AI_MODEL)=(.*)$/.exec(line.trim());
      if (match && !(match[1] in process.env)) picked[match[1]] = match[2].trim();
    }
    // 没有可用 Key 就保持原样：相关用例会走演示模式并显式失败，而不是静默假绿
    return picked;
  } catch {
    return {};
  }
}

export const INTEGRATION_TEST_FILES = [
  'backend/__tests__/document.service.test.js',
  'backend/__tests__/embedding.service.test.js',
  'backend/__tests__/table-detect.test.js',
  'backend/__tests__/vector-store-qdrant.test.js',
  'backend/__tests__/agent-tools.test.js',
  'backend/__tests__/chat.controller.test.js',
  'backend/__tests__/rag-pipeline.e2e.test.js',
];

export const BACKEND_TEST_ENV = {
  DATABASE_BACKEND: 'sqlite',
  // 测试默认锁定本地 512 维实现，避免开发机 backend/.env 的远程配置触发真实网络请求。
  EMBEDDING_PROVIDER: 'local',
  EMBEDDING_MODEL: 'Xenova/bge-small-zh-v1.5',
  EMBEDDING_DIMENSIONS: '512',
  QDRANT_COLLECTION: 'wuli_elf_chunks',
  // 仅 AI_* 三项从 backend/.env 透传（见 readLocalAiEnv 注释）
  ...readLocalAiEnv(),
};
