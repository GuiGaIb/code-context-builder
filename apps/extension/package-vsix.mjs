import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const vsceBin = require.resolve('@vscode/vsce/vsce');
const extDir = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(extDir, 'package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

// Never mutate the tracked apps/extension/package.json. Copy all packaged files
// into an isolated temporary staging folder, strip workspace dependencies there,
// and run vsce from the staging folder.
const stageDir = mkdtempSync(path.join(os.tmpdir(), 'ccb-vsix-stage-'));
let cleaned = false;
function cleanup() {
  if (cleaned) {
    return;
  }
  cleaned = true;
  rmSync(stageDir, { recursive: true, force: true });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanup();
    process.exit(130);
  });
}

try {
  const stagedManifest = { ...manifest };
  delete stagedManifest.dependencies;
  delete stagedManifest.devDependencies;
  writeFileSync(
    path.join(stageDir, 'package.json'),
    `${JSON.stringify(stagedManifest, null, 2)}\n`,
  );

  const itemsToCopy = [
    'dist',
    'assets',
    'schemas',
    'README.md',
    'CHANGELOG.md',
    'LICENSE',
    '.vscodeignore',
  ];
  for (const item of itemsToCopy) {
    const src = path.join(extDir, item);
    if (!existsSync(src)) {
      throw new Error(`Required VSIX asset is missing: ${src}`);
    }
    cpSync(src, path.join(stageDir, item), { recursive: true });
  }

  const outFile = path.join(extDir, `${manifest.name}-${manifest.version}.vsix`);
  const result = spawnSync(
    process.execPath,
    [vsceBin, 'package', '--no-dependencies', '--out', outFile],
    {
      cwd: stageDir,
      stdio: 'inherit',
    },
  );
  if (result.error) {
    console.error(result.error);
  }
  process.exitCode = result.status ?? 1;
} finally {
  cleanup();
}
