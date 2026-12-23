import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/packages/node-core',
  resolve: {
    conditions: ['@ccb/source', 'module', 'browser', 'development|production'],
  },
  ssr: {
    resolve: {
      conditions: ['@ccb/source', 'node', 'development|production'],
    },
  },
  test: {
    name: 'node-core',
    watch: false,
    globals: false,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    passWithNoTests: true,
    server: {
      deps: {
        inline: [/^@ccb\//],
      },
    },
  },
});
