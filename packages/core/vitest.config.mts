import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/packages/core',
  resolve: {
    conditions: ['@ccb/source', 'module', 'browser', 'development|production'],
  },
  test: {
    name: 'core',
    watch: false,
    globals: false,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    passWithNoTests: true,
  },
});
