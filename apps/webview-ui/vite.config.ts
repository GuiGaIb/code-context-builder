import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const webviewRoot = fileURLToPath(new URL('.', import.meta.url));
const webviewOutDir = fileURLToPath(
  new URL('../extension/dist/webview', import.meta.url),
);

export default defineConfig({
  plugins: [react()],
  root: webviewRoot,
  cacheDir: '../../node_modules/.vite/apps/webview-ui',
  base: './',
  resolve: {
    conditions: ['@ccb/source', 'module', 'browser', 'development|production'],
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
  },
});
