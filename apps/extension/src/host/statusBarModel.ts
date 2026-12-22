import { formatByteSize, formatStatusTokenEstimate } from '@ccb/core/format';
import type { SessionTelemetry } from '@ccb/core/protocol';

export type StatusBackground = 'error' | 'warning';

export interface StatusBarView {
  text: string;
  background?: StatusBackground;
  tooltipLines: string[];
}

export interface StatusBundleView {
  ok: boolean;
  totalDocBytes: number;
  estimatedTokens: number;
  redactedMatchCount: number;
  copyBlockers: readonly string[];
  errors: readonly string[];
  warnings: readonly string[];
}

/** Text, tint, and tooltip for the native status item. The bearer token is never included. */
export function presentStatusBar(input: {
  folderName: string | undefined;
  fileCount: number;
  presetName: string | undefined;
  totalSoftLimitKB: number;
  totalHardLimitKB: number;
  mcpActive: boolean;
  mcpPort: number | undefined;
  telemetry?: SessionTelemetry;
  bundle?: StatusBundleView;
  problem?: string;
}): StatusBarView {
  const count = input.fileCount;
  const summary =
    count === 0
      ? undefined
      : (input.telemetry ?? bundleTelemetry(input.bundle));
  const blocked = summary?.blocker !== undefined || input.problem !== undefined;
  const tokens =
    summary !== undefined && !blocked
      ? ` (${formatStatusTokenEstimate(summary.estimatedTokens)} tok)`
      : '';
  const masked =
    summary !== undefined && !blocked ? summary.redactedMatchCount : 0;
  const shield = masked > 0 ? ` $(shield) ${masked} masked` : '';
  const text =
    count === 0
      ? '$(files) Context Builder'
      : `$(files) Context: ${fileLabel(count)}${tokens}${shield}`;
  const background = statusBackground(summary, input.bundle, input.problem);
  return {
    text,
    ...(background !== undefined ? { background } : {}),
    tooltipLines: tooltipLines(input, summary, blocked),
  };
}

function bundleTelemetry(
  bundle: StatusBundleView | undefined,
): SessionTelemetry | undefined {
  if (bundle === undefined || !bundle.ok) {
    const blocker = bundle?.copyBlockers[0] ?? bundle?.errors[0];
    if (bundle === undefined || blocker === undefined) {
      return undefined;
    }
    return {
      totalDocBytes: 0,
      estimatedTokens: 0,
      redactedMatchCount: 0,
      hasSoftWarning: false,
      blocker,
    };
  }
  return {
    totalDocBytes: bundle.totalDocBytes,
    estimatedTokens: bundle.estimatedTokens,
    redactedMatchCount: bundle.redactedMatchCount,
    hasSoftWarning: bundle.warnings.some((warning) => hasSoft(warning)),
    ...(bundle.copyBlockers[0] !== undefined
      ? { blocker: bundle.copyBlockers[0] }
      : {}),
  };
}

function statusBackground(
  summary: SessionTelemetry | undefined,
  bundle: StatusBundleView | undefined,
  problem: string | undefined,
): StatusBackground | undefined {
  if (problem !== undefined) {
    return 'warning';
  }
  if (summary?.blocker !== undefined) {
    return 'error';
  }
  if (
    bundle !== undefined &&
    (bundle.errors.length > 0 || bundle.copyBlockers.length > 0)
  ) {
    return 'error';
  }
  if (summary?.hasSoftWarning === true) {
    return 'warning';
  }
  if (bundle?.warnings.some((warning) => hasSoft(warning))) {
    return 'warning';
  }
  return undefined;
}

function tooltipLines(
  input: {
    folderName: string | undefined;
    fileCount: number;
    presetName: string | undefined;
    totalSoftLimitKB: number;
    totalHardLimitKB: number;
    mcpActive: boolean;
    mcpPort: number | undefined;
    problem?: string;
  },
  summary: SessionTelemetry | undefined,
  blocked: boolean,
): string[] {
  const lines = [
    `**${sanitizeTooltipText(input.folderName ?? 'No workspace folder')}**`,
    fileLabel(input.fileCount),
  ];
  if (summary !== undefined && !blocked && summary.blocker === undefined) {
    lines.push(
      `${formatByteSize(summary.totalDocBytes)} (soft ${input.totalSoftLimitKB} KB, hard ${input.totalHardLimitKB} KB)`,
    );
  }
  if (input.presetName !== undefined && input.presetName !== '') {
    lines.push(`Preset: ${sanitizeTooltipText(input.presetName)}`);
  }
  if (summary?.blocker !== undefined) {
    lines.push(sanitizeTooltipText(summary.blocker));
  }
  if (input.problem !== undefined) {
    lines.push(sanitizeTooltipText(input.problem));
  }
  lines.push(
    input.mcpActive && input.mcpPort !== undefined
      ? `MCP: Active on 127.0.0.1:${input.mcpPort}`
      : 'MCP: Disabled',
  );
  lines.push(
    '[Open Builder](command:codeContextBuilder.open) | [Quick Copy Bundle](command:codeContextBuilder.copyActiveContext) | [Copy MCP Config](command:codeContextBuilder.copyMcpConfig)',
  );
  return lines;
}

const hasSoft = (warning: string): boolean =>
  warning.includes('soft') ||
  warning.includes('Size warning') ||
  warning.includes('targetPartMaxKB');

function fileLabel(count: number): string {
  return count === 1 ? '1 file' : `${count} files`;
}

/** Escape Markdown link and emphasis markers so untrusted names cannot inject command links. */
export function sanitizeTooltipText(value: string): string {
  return value.replace(/[\\`*[\]()<>]/g, '\\$&').replace(/\r?\n/g, ' ');
}
