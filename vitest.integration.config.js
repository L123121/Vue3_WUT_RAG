import { defineConfig } from 'vitest/config';
import { INTEGRATION_TEST_FILES, BACKEND_TEST_ENV } from './vitest.backend-shared.js';

export default defineConfig({
  test: {
    include: INTEGRATION_TEST_FILES,
    environment: 'node',
    env: { ...BACKEND_TEST_ENV },
    pool: 'forks',
    maxWorkers: 1,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
