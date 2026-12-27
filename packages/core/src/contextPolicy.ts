import { classifyFileLimit } from './fileInspector';
import { formatByteSize } from './format';
import { classifyTotalLimit } from './markdownGenerator';
import type { LimitLevel, SizeLimits } from './types';

export const BINARY_DESCRIPTION = '_Binary file omitted_';
export const SENSITIVE_MANUAL_MESSAGE =
  'This file has been marked as sensitive';
export const TOTAL_HARD_LIMIT_BLOCKER =
  'The document exceeds the hard size limit.';
export const TOTAL_SOFT_LIMIT_BLOCKER = 'Acknowledge the total size warning.';
export const TOTAL_SOFT_LIMIT_WARNING =
  'The document exceeds the soft size limit.';

export type ContextPolicyMode = 'active' | 'stateless';

export function hardSkipMessage(bytes: number): string {
  return `_Skipped: File size (${formatByteSize(bytes)}) exceeds hard limit_`;
}

export function softSkipMessage(bytes: number): string {
  return `_Skipped: File size (${formatByteSize(bytes)}) exceeds warning threshold_`;
}

export function fileHardLimitBlocker(label: string): string {
  return `Resolve the hard size limit on ${label}.`;
}

export function fileSoftLimitBlocker(label: string): string {
  return `Acknowledge the size warning on ${label}, or suppress all warnings.`;
}

export function fileSoftLimitWarning(label: string): string {
  return `Size warning on ${label}.`;
}

export function gitignoreBlocker(label: string): string {
  return `Acknowledge the .gitignore warning on ${label}, or skip the file.`;
}

export function gitignoreWarning(label: string): string {
  return `Gitignored file included: ${label}.`;
}

export function unmatchedDriftBlocker(label: string): string {
  return `Acknowledge or relocate the drifted line range on ${label}.`;
}

export function missingDescriptionMessage(label?: string): string {
  return label === undefined
    ? 'Enter a custom description.'
    : `Enter a custom description (${label}).`;
}

/**
 * Resolve whether a file is sensitive and which description to emit.
 * Under `active`, `explicitSensitive === false` opts out of a glob match.
 * `stateless` ignores that opt-out so headless MCP/preset renders stay redacted.
 */
export function resolveEffectiveSensitivity(input: {
  policy: ContextPolicyMode;
  explicitSensitive?: boolean;
  matchedSensitiveMessage?: string;
  callerDescription?: string;
}): { sensitive: boolean; description: string } {
  const optedOut =
    input.policy === 'active' && input.explicitSensitive === false;
  const sensitive =
    input.explicitSensitive === true ||
    (input.matchedSensitiveMessage !== undefined && !optedOut);
  if (!sensitive) {
    return {
      sensitive: false,
      description: input.callerDescription?.trim() ?? '',
    };
  }
  const trimmed = input.callerDescription?.trim() ?? '';
  return {
    sensitive: true,
    description:
      trimmed !== ''
        ? trimmed
        : (input.matchedSensitiveMessage ?? SENSITIVE_MANUAL_MESSAGE),
  };
}

export function shouldWarnOrBlockGitignore(input: {
  respectGitignore: boolean;
  ignored: boolean;
  policy: ContextPolicyMode;
  gitignoreAck?: boolean;
}): boolean {
  if (!input.respectGitignore || !input.ignored) {
    return false;
  }
  if (input.policy === 'active' && input.gitignoreAck === true) {
    return false;
  }
  return true;
}

export function shouldBlockUnmatchedDrift(input: {
  policy: ContextPolicyMode;
  hasUnmatchedDrift: boolean;
  driftAck?: boolean;
}): boolean {
  if (input.policy !== 'active' || !input.hasUnmatchedDrift) {
    return false;
  }
  return input.driftAck !== true;
}

export function evaluateFileByteLimit(
  payloadBytes: number,
  limits: Pick<SizeLimits, 'fileSoftLimitKB' | 'fileHardLimitKB'>,
  policy: ContextPolicyMode,
  sizeWarningAck?: boolean,
): { level: LimitLevel; unacknowledgedSoft: boolean } {
  const level = classifyFileLimit(
    payloadBytes,
    limits.fileSoftLimitKB,
    limits.fileHardLimitKB,
  );
  return {
    level,
    unacknowledgedSoft:
      level === 'soft' && !(policy === 'active' && sizeWarningAck === true),
  };
}

export function evaluateTotalByteLimit(
  totalDocBytes: number,
  limits: Pick<SizeLimits, 'totalSoftLimitKB' | 'totalHardLimitKB'>,
  policy: ContextPolicyMode,
  totalSizeAck?: boolean,
): { level: LimitLevel; unacknowledgedSoft: boolean } {
  const level = classifyTotalLimit(
    totalDocBytes,
    limits.totalSoftLimitKB,
    limits.totalHardLimitKB,
  );
  return {
    level,
    unacknowledgedSoft:
      level === 'soft' && !(policy === 'active' && totalSizeAck === true),
  };
}
