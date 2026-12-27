import { Buffer } from 'node:buffer';
import * as vscode from 'vscode';
import {
  extractModuleSpecifiers,
  mergeRelatedCandidates,
  scanImports,
  type RelatedFileCandidate,
} from '@ccb/core/importScanner';
import {
  BINARY_SAMPLE_BYTES,
  isBinary,
  isBinaryPath,
  MAX_RANGED_FILE_BYTES,
  normalizeLineEndings,
} from '@ccb/core/fileInspector';
import { matchSensitiveFile } from '@ccb/core/globResolver';
import {
  findReverseImporters,
  invalidateRelatedFilesCache as invalidateReverseImportCache,
  isReverseIndexConfigPath,
  MAX_INDEXED_FILE_BYTES,
  type ReverseImportSource,
} from '@ccb/core/reverseImportIndex';
import {
  aliasRulesForSource,
  clearWorkspaceAliasCache,
  collectWorkspaceAliasScopes,
  readBoundedUtf8Text,
} from '@ccb/core/tsconfigAliases';
import type { WorkspaceNode } from '@ccb/core/workspaceScanner';
import {
  workspacePathFromUri,
  type VscodeWorkspaceAccess,
} from './vscodeWorkspaceFs';

export type {
  RelatedFileCandidate,
  RelatedRelationship,
} from '@ccb/core/importScanner';

const DEFAULT_TIMEOUT_MS = 1500;
const MAX_SYMBOL_QUERIES = 15;
const MAX_IMPORT_POSITIONS = 32;

export { collectWorkspaceAliasScopes };

export interface FindRelatedFilesOptions {
  customRoot?: string;
  timeoutMs?: number;
  sensitiveFiles?: Readonly<Record<string, string>>;
  /**
   * Reverse-index and tsconfig memo key. Defaults to the source folder URI.
   * Unified mode passes its own key so a composite tree does not collide with
   * a single-folder index for `folders[0]`.
   */
  cacheKey?: string;
  /**
   * Map a language-server URI onto a workspace-relative path.
   * Unified mode maps every mounted folder into `<alias>/...` paths.
   */
  uriToRelPath?: (uri: vscode.Uri) => string | undefined;
}

export async function findRelatedFiles(
  folder: vscode.WorkspaceFolder,
  tree: WorkspaceNode,
  access: VscodeWorkspaceAccess,
  sourceRelPath: string,
  options: FindRelatedFilesOptions = {},
): Promise<RelatedFileCandidate[]> {
  const candidates: RelatedFileCandidate[] = [];
  if (
    isBinaryPath(sourceRelPath) ||
    matchSensitiveFile(
      sourceRelPath,
      options.sensitiveFiles ?? {},
      access.innerRelPath?.(sourceRelPath),
    ) !== undefined
  ) {
    return [];
  }

  let text = '';
  try {
    const size = await access.fileSize(sourceRelPath);
    if (size <= MAX_RANGED_FILE_BYTES) {
      const sample = await access.readFileSample(
        sourceRelPath,
        BINARY_SAMPLE_BYTES,
      );
      if (!isBinary(sourceRelPath, sample)) {
        const bytes =
          size <= sample.byteLength
            ? sample
            : await access.readFileBytes(sourceRelPath);
        text = normalizeLineEndings(Buffer.from(bytes).toString('utf8'));
      }
    }
  } catch {
    return [];
  }

  const folderKey = options.cacheKey ?? folder.uri.toString();
  const sensitiveFiles = options.sensitiveFiles ?? {};
  const aliasRules = await aliasRulesForSource(
    folderKey,
    tree,
    access,
    sourceRelPath,
  );
  if (text !== '') {
    candidates.push(...scanImports(tree, sourceRelPath, text, aliasRules));
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sourceUri = access.toUri(sourceRelPath);
  const uriToRelPath =
    options.uriToRelPath ??
    ((uri: vscode.Uri): string | undefined => {
      const rel = workspacePathFromUri(folder, uri);
      return rel === undefined || rel === '' ? undefined : rel;
    });
  const reverseSource: ReverseImportSource = {
    tree,
    readText: (relPath) => readIndexedSource(access, relPath),
    fileByteLength: async (relPath) => {
      try {
        return await access.fileSize(relPath);
      } catch {
        return undefined;
      }
    },
    aliasRulesForFile: (relPath) =>
      aliasRulesForSource(folderKey, tree, access, relPath),
    acceptFile: (relPath) =>
      matchSensitiveFile(
        relPath,
        sensitiveFiles,
        access.innerRelPath?.(relPath),
      ) === undefined && !isBinaryPath(relPath),
  };
  const [importedBy, lspCandidates] = await Promise.all([
    findReverseImporters(folderKey, reverseSource, sourceRelPath),
    withTimeout(
      collectLspRelatedCandidates(sourceUri, text, uriToRelPath),
      timeoutMs,
      [],
    ),
  ]);
  candidates.push(...importedBy, ...lspCandidates);

  return mergeRelatedCandidates(
    tree,
    sourceRelPath,
    candidates,
    options.customRoot ?? '',
  );
}

async function collectLspRelatedCandidates(
  sourceUri: vscode.Uri,
  text: string,
  uriToRelPath: (uri: vscode.Uri) => string | undefined,
): Promise<RelatedFileCandidate[]> {
  const found: RelatedFileCandidate[] = [];
  const positions = importSpecifierPositions(text);

  let symbols: (vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined;
  try {
    symbols = await vscode.commands.executeCommand<
      (vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined
    >('vscode.executeDocumentSymbolProvider', sourceUri);
  } catch {
    symbols = undefined;
  }

  const symbolPositions: vscode.Position[] = [];
  if (symbols !== undefined) {
    for (const sym of symbols) {
      if (symbolPositions.length >= MAX_SYMBOL_QUERIES) {
        break;
      }
      if ('selectionRange' in sym) {
        symbolPositions.push(sym.selectionRange.start);
      } else {
        symbolPositions.push(sym.location.range.start);
      }
    }
  }

  const definitionTasks = positions.map(async (pos) => {
    try {
      const defs = await vscode.commands.executeCommand<
        (vscode.Location | vscode.LocationLink)[] | undefined
      >('vscode.executeDefinitionProvider', sourceUri, pos);
      for (const def of defs ?? []) {
        const uri = 'targetUri' in def ? def.targetUri : def.uri;
        const rel = uriToRelPath(uri);
        if (rel !== undefined && rel !== '') {
          found.push({ workspaceRelPath: rel, relationship: 'definition' });
        }
      }
    } catch {
      // Ignore language server failures for individual positions.
    }
  });

  const referenceTasks = symbolPositions.map(async (pos) => {
    try {
      const refs = await vscode.commands.executeCommand<
        vscode.Location[] | undefined
      >('vscode.executeReferenceProvider', sourceUri, pos);
      for (const ref of refs ?? []) {
        const rel = uriToRelPath(ref.uri);
        if (rel !== undefined && rel !== '') {
          found.push({ workspaceRelPath: rel, relationship: 'reference' });
        }
      }
    } catch {
      // Ignore language server failures for individual symbols.
    }
  });

  await Promise.all([...definitionTasks, ...referenceTasks]);
  return found;
}

function importSpecifierPositions(text: string): vscode.Position[] {
  if (text === '') {
    return [];
  }
  const positions: vscode.Position[] = [];
  for (const spec of extractModuleSpecifiers(text)) {
    if (positions.length >= MAX_IMPORT_POSITIONS) {
      break;
    }
    positions.push(new vscode.Position(spec.line, spec.character));
  }
  return positions;
}

/**
 * Drop cached path aliases and the reverse-import index for a workspace.
 * A single source-file edit rewrites only that file's edges.
 */
export function invalidateRelatedFilesCache(
  folderUri: string,
  changedRelPath?: string,
): void {
  if (
    changedRelPath === undefined ||
    isReverseIndexConfigPath(changedRelPath)
  ) {
    clearWorkspaceAliasCache(folderUri);
  }
  invalidateReverseImportCache(folderUri, changedRelPath);
}

async function readIndexedSource(
  access: VscodeWorkspaceAccess,
  relPath: string,
): Promise<string | undefined> {
  return readBoundedUtf8Text(access, relPath, MAX_INDEXED_FILE_BYTES);
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, timeoutMs);
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      },
    );
  });
}
