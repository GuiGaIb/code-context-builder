import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const vsceBin = require.resolve('@vscode/vsce/vsce');
const manifestPath = fileURLToPath(new URL('./package.json', import.meta.url));
const original = readFileSync(manifestPath, 'utf8');
const manifest = JSON.parse(original);

// vsce copies package.json into the VSIX verbatim. Workspace specifiers are a
// local install detail and are not valid Marketplace dependency versions.
delete manifest.dependencies;
delete manifest.devDependencies;
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

try {
  const result = spawnSync(
    process.execPath,
    [vsceBin, 'package', '--no-dependencies'],
    { stdio: 'inherit' },
  );
  if (result.error) {
    console.error(result.error);
  }
  process.exitCode = result.status ?? 1;
} finally {
  writeFileSync(manifestPath, original);
}
