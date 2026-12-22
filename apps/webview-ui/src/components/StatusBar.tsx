import {
  formatByteSize,
  formatTokenEstimate,
  TOKEN_ESTIMATE_TOOLTIP,
} from '@ccb/core/format';
import type {
  FileRedactionCount,
  LimitLevel,
  OutputFormat,
} from '@ccb/core/types';
import type { PresetMode } from '@ccb/core/protocol';
import { SecretMaskPopover } from './RedactionPreview';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/DropdownMenu';

interface StatusBarProps {
  presetMode: PresetMode;
  partCount: number;
  fileCount: number;
  totalBytes: number;
  softBytes: number;
  hardBytes: number;
  tokens: number;
  level: LimitLevel;
  /** True when the active part or any split part is over the soft total limit. */
  showTotalSoftAck: boolean;
  totalAck: boolean;
  warningCount: number;
  copied: boolean;
  saved: boolean;
  copyDisabled: boolean;
  copyReason: string;
  batchDisabled: boolean;
  batchReason: string;
  mcpActive: boolean;
  outputFormat: OutputFormat;
  redactedMatchCount: number;
  redactedMatchesByFile: readonly FileRedactionCount[];
  onCopyMcpConfig: () => void;
  onSuppressAll: () => void;
  onTotalAck: (value: boolean) => void;
  onSave: () => void;
  onCrystallize: () => void;
  onBatchExportSplit: () => void;
  onCopy: () => void;
}

export function StatusBar(props: StatusBarProps) {
  const ratio =
    props.hardBytes <= 0
      ? props.totalBytes > 0
        ? 1
        : 0
      : Math.min(1, props.totalBytes / props.hardBytes);
  const saveLabel = props.saved
    ? '✓ Saved!'
    : props.outputFormat === 'xml'
      ? 'Save .xml...'
      : 'Save .md...';

  return (
    <footer className="status">
      <div className="status-metrics">
        <span>
          {props.fileCount} file{props.fileCount === 1 ? '' : 's'}
          {props.presetMode === 'split'
            ? ` (${props.partCount} parts)`
            : ' selected'}
        </span>
        <div className="meter" aria-hidden="true">
          <div
            className={`meter-fill meter-${props.level}`}
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
        <span>
          {formatByteSize(props.totalBytes)} / {formatByteSize(props.softBytes)}{' '}
          soft | {formatByteSize(props.hardBytes)} hard
        </span>
        <span className="tokens" title={TOKEN_ESTIMATE_TOOLTIP}>
          <span className="codicon codicon-info" />~
          {formatTokenEstimate(props.tokens)} tokens est.
        </span>
        {props.redactedMatchCount > 0 ? (
          <SecretMaskPopover
            count={props.redactedMatchCount}
            files={props.redactedMatchesByFile}
          >
            <button
              type="button"
              className="tokens pill-shield"
              aria-label="Show masked secrets"
            >
              <span className="codicon codicon-shield" />
              {props.redactedMatchCount} secret
              {props.redactedMatchCount === 1 ? '' : 's'} masked
            </button>
          </SecretMaskPopover>
        ) : null}
        {props.mcpActive ? (
          <button
            type="button"
            className="mcp-pill"
            title="Copy the MCP client config for this window."
            onClick={props.onCopyMcpConfig}
          >
            MCP: Active
          </button>
        ) : null}
        {props.showTotalSoftAck ? (
          <label className="total-ack">
            <input
              type="checkbox"
              checked={props.totalAck}
              onChange={(event) => props.onTotalAck(event.target.checked)}
            />
            Suppress total size warning
          </label>
        ) : null}
        {props.level === 'hard' ? (
          <span className="total-hard">
            Document exceeds the hard size limit.
          </span>
        ) : null}
      </div>

      <div className="status-actions">
        {props.presetMode === 'standalone' &&
        props.copyDisabled &&
        props.copyReason.length > 0 ? (
          <span className="copy-reason">{props.copyReason}</span>
        ) : null}
        {props.presetMode === 'split' &&
        props.batchDisabled &&
        props.batchReason.length > 0 ? (
          <span className="copy-reason">{props.batchReason}</span>
        ) : null}
        {props.warningCount > 0 ? (
          <button type="button" onClick={props.onSuppressAll}>
            Suppress All Warnings ({props.warningCount})
          </button>
        ) : null}

        {props.presetMode === 'standalone' ? (
          <>
            <div className="split-button">
              <button
                type="button"
                disabled={props.copyDisabled}
                title={props.copyReason}
                onClick={props.onSave}
              >
                {saveLabel}
              </button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    disabled={props.copyDisabled}
                    aria-label="Save or crystallize options"
                  >
                    <span
                      className="codicon codicon-chevron-down"
                      aria-hidden="true"
                    />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={props.onSave}>
                    <span>
                      {props.outputFormat === 'xml'
                        ? 'Save .xml...'
                        : 'Save .md...'}
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={props.onCrystallize}>
                    <span>Crystallize Snapshot</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <button
              type="button"
              className="primary"
              disabled={props.copyDisabled}
              title={props.copyReason}
              onClick={props.onCopy}
            >
              {props.copied
                ? '✓ Copied!'
                : props.outputFormat === 'xml'
                  ? 'Copy to Clipboard'
                  : 'Copy Markdown to Clipboard'}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              disabled={props.copyDisabled}
              title={props.copyReason}
              onClick={props.onCopy}
            >
              {props.copied ? '✓ Copied!' : 'Copy Active Part'}
            </button>
            <button
              type="button"
              disabled={props.batchDisabled}
              title={props.batchReason}
              onClick={props.onCrystallize}
            >
              Crystallize Split Snapshot
            </button>
            <button
              type="button"
              className="primary"
              disabled={props.batchDisabled}
              title={props.batchReason}
              onClick={props.onBatchExportSplit}
            >
              {props.saved
                ? '✓ Exported!'
                : `Batch Export All Parts (${props.partCount})...`}
            </button>
          </>
        )}
      </div>
    </footer>
  );
}
