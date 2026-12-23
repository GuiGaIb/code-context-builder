import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const extPkg = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL('../../apps/extension/package.json', import.meta.url),
    ),
    'utf8',
  ),
) as { version: string };

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/packages/node-core',
  define: {
    __CCB_VERSION__: JSON.stringify(extPkg.version),
  },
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
