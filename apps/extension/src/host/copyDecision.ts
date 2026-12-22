import type { BundleResult } from '@ccb/node-core/headlessBundler';

export type CopyDecision =
  | { kind: 'no-workspace'; message: string }
  | { kind: 'empty'; message: string }
  | { kind: 'blocked'; message: string }
  | {
      kind: 'copied';
      message: string;
      markdown: string;
      fileCount: number;
      totalDocBytes: number;
      estimatedTokens: number;
    };

const EMPTY_MESSAGE = 'No files are selected in Code Context Builder.';
const NO_WORKSPACE =
  'Open a workspace folder before using Code Context Builder.';

/** What Quick Re-Copy should do after a fresh bundle. Does not touch the clipboard. */
export function decideCopy(input: {
  hasWorkspace: boolean;
  fileCount: number;
  bundle?: BundleResult;
}): CopyDecision {
  if (!input.hasWorkspace) {
    return { kind: 'no-workspace', message: NO_WORKSPACE };
  }
  if (input.fileCount === 0 || input.bundle === undefined) {
    return { kind: 'empty', message: EMPTY_MESSAGE };
  }
  const blocker = input.bundle.copyBlockers[0] ?? input.bundle.errors[0];
  if (blocker !== undefined || input.bundle.markdown === undefined) {
    return {
      kind: 'blocked',
      message: `Cannot copy: ${blocker ?? 'the current selection cannot be rendered.'}`,
    };
  }
  const files =
    input.bundle.fileCount === 1 ? '1 file' : `${input.bundle.fileCount} files`;
  return {
    kind: 'copied',
    markdown: input.bundle.markdown,
    fileCount: input.bundle.fileCount,
    totalDocBytes: input.bundle.totalDocBytes,
    estimatedTokens: input.bundle.estimatedTokens,
    message: `Re-copied fresh Code Context (${files}, ${input.bundle.totalDocBytes} bytes, ~${input.bundle.estimatedTokens} est. tokens)`,
  };
}
