import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const webviewRoot = fileURLToPath(new URL('.', import.meta.url));
const webviewOutDir = fileURLToPath(
  new URL('../extension/dist/webview', import.meta.url),
);
const extPkg = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../extension/package.json', import.meta.url)),
    'utf8',
  ),
) as { version: string };

export default defineConfig({
  plugins: [react()],
  root: webviewRoot,
  cacheDir: '../../node_modules/.vite/apps/webview-ui',
  base: './',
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
  worker: {
    format: 'es',
  },
  build: {
    outDir: webviewOutDir,
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
  test: {
    name: 'webview-ui',
    watch: false,
    globals: false,
    environment: 'node',
    include: ['test/**/*.{test,spec}.{ts,tsx}'],
    passWithNoTests: true,
    server: {
      deps: {
        inline: [/^@ccb\//],
      },
    },
  },
});
