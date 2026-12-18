// 后端测试分套共享定义：集成（重型/依赖真实模型或外部服务）文件清单与基础环境。
// fast / integration / backend 三份配置共用，避免多份手工清单漂移。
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
};
