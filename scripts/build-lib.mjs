import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const workspaceRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const pkgArg = process.argv[2];
if (!pkgArg) {
  console.error('Usage: node scripts/build-lib.mjs <package-dir>');
  process.exit(1);
}

const pkgDir = path.resolve(workspaceRoot, pkgArg);
const srcDir = path.join(pkgDir, 'src');
const distDir = path.join(pkgDir, 'dist');
const tsconfigLib = path.join(pkgDir, 'tsconfig.lib.json');

const extPkg = JSON.parse(
  readFileSync(
    path.join(workspaceRoot, 'apps/extension/package.json'),
    'utf8',
  ),
);
const version = String(extPkg.version);

const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');

// 1. Emit declaration files (.d.ts, .d.ts.map) and tsbuildinfo via tsc -b.
const tscResult = spawnSync(process.execPath, [tscBin, '-b', tsconfigLib], {
  cwd: workspaceRoot,
  stdio: 'inherit',
});
if (tscResult.status !== 0) {
  process.exit(tscResult.status ?? 1);
}

// 2. Emit ESM JavaScript for every non-declaration .ts source file.
const entryPoints = [];
const dtsFiles = [];
function collectSources(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      collectSources(full);
    } else if (entry.endsWith('.d.ts')) {
      dtsFiles.push(full);
    } else if (entry.endsWith('.ts')) {
      entryPoints.push(full);
    }
  }
}
collectSources(srcDir);

await esbuild.build({
  entryPoints,
  outdir: distDir,
  outbase: srcDir,
  bundle: false,
  format: 'esm',
  target: 'es2022',
  sourcemap: true,
  define: {
    __CCB_VERSION__: JSON.stringify(version),
  },
});

// Copy hand-authored .d.ts files (e.g. ideApis.d.ts) into dist/ so published types resolve.
for (const dtsFile of dtsFiles) {
  const rel = path.relative(srcDir, dtsFile);
  const dest = path.join(distDir, rel);
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(dtsFile, dest);
}

// 3. Rewrite extensionless relative specifiers in emitted ESM .js files to explicit .js
// so native Node ESM (`await import('@ccb/core')`, `await import('@ccb/node-core')`) succeeds.
const RELATIVE_SPECIFIER =
  /((?:import|export)\s+(?:[^'"]*?\s+from\s+)?|import\s*\(\s*)(['"])(\.\.?\/[^'"]+)\2/g;

function rewriteJsFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      rewriteJsFiles(full);
      continue;
    }
    if (!entry.endsWith('.js')) {
      continue;
    }
    const content = readFileSync(full, 'utf8');
    const rewritten = content.replace(
      RELATIVE_SPECIFIER,
      (match, prefix, quote, specifier) => {
        if (/\.(?:[cm]?js|json|node)$/.test(specifier)) {
          return match;
        }
        return `${prefix}${quote}${specifier}.js${quote}`;
      },
    );
    if (rewritten !== content) {
      writeFileSync(full, rewritten, 'utf8');
    }
  }
}
rewriteJsFiles(distDir);
