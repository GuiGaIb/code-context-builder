import * as esbuild from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const extRoot = path.dirname(fileURLToPath(import.meta.url));
const extPkg = JSON.parse(
  readFileSync(path.join(extRoot, 'package.json'), 'utf8'),
);
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const extension = {
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  conditions: ['@ccb/source'],
  sourcemap: true,
  minify: !watch,
  logLevel: 'info',
  absWorkingDir: extRoot,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.cjs',
  external: ['vscode'],
  define: {
    __CCB_VERSION__: JSON.stringify(String(extPkg.version)),
  },
};

if (watch) {
  const ctx = await esbuild.context(extension);
  await ctx.watch();
} else {
  await esbuild.build(extension);
}
