import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const extPkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8'),
) as { version: string };

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/apps/extension',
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
    name: 'extension',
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
