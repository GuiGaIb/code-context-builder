import { memo, useEffect, useState } from 'react';
import { maxInspectTextBytes } from '@ccb/core/fileInspector';
import { formatByteSize, formatTokenEstimate } from '@ccb/core/format';
import {
  activeReadError,
  descriptionError,
  draftHasIssue,
  draftTokens,
  fileLimitState,
  gitignoreBlocks,
  modeAllowed,
  unmatchedDriftBlocks,
  type FileDraft,
  type FileLimitView,
} from '@ccb/core/outputState';
import { toDisplayRelPath } from '@ccb/core/treeRenderer';
import type {
  OutputMode,
  RedactionOccurrence,
  SizeLimits,
} from '@ccb/core/types';
import { comparisonRef, noChangesMessage } from '@ccb/core/unifiedDiff';
import { RangeEditor } from './RangeEditor';
import { Badge } from './ui/Badge';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from './ui/Collapsible';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './ui/DropdownMenu';
import { Tooltip } from './ui/Tooltip';
import { SecretMaskPopover } from './RedactionPreview';

interface FileConfigCardProps {
  draft: FileDraft;
  customRoot: string;
  limits: SizeLimits;
  limitView?: FileLimitView;
  respectGitignore: boolean;
  isFocused?: boolean;
  splitPartTitle?: string;
  availableParts?: readonly { id: string; title: string }[];
  activePartId?: string;
  onMoveToPart?: (path: string, targetPartId: string) => void;
  onUncheck: (path: string) => void;
  onMode: (path: string, mode: OutputMode) => void;
  onSensitive: (path: string, sensitive: boolean) => void;
  onDescription: (path: string, description: string) => void;
  onPrepended: (path: string, text: string) => void;
  onRanges: (path: string, rows: FileDraft['rangeRows']) => void;
  onMergeRanges: (path: string) => void;
  onAckSize: (path: string) => void;
  onAckGitignore: (path: string) => void;
  onAckDrift: (path: string) => void;
  onSkip: (path: string) => void;
  onResetSensitive: (path: string) => void;
  onOpenFile: (path: string) => void;
  onPickRelated: (path: string) => void;
  onRelocate: (path: string, rowId: string) => void;
  onRequestContent: (path: string) => void;
  /** False disables Diff when the workspace has no Git repository. */
  gitAvailable?: boolean;
  /** Changes when the tree focuses this file again, even if it was already focused. */
  focusSeq?: number;
  /** 0 hides the share. Callers pass 0 for a single selected file. */
  sharePercent: number;
  redactedMatchCount: number;
  redactionOccurrences?: readonly RedactionOccurrence[];
}

export const FileConfigCard = memo(function FileConfigCard(
  props: FileConfigCardProps,
) {
  const path = props.draft.workspaceRelPath;
  const hasIssue = draftHasIssue(
    props.draft,
    props.limits,
    props.respectGitignore,
  );
  const [open, setOpen] = useState<boolean>(
    () => props.isFocused === true || hasIssue,
  );
  const [noteOpen, setNoteOpen] = useState(false);

  useEffect(() => {
    if (hasIssue || props.isFocused === true) {
      setOpen(true);
    }
  }, [hasIssue, props.isFocused, props.focusSeq]);

  const display =
    toDisplayRelPath(props.draft.workspaceRelPath, props.customRoot) ??
    props.draft.workspaceRelPath;
  const limit = props.limitView ?? fileLimitState(props.draft, props.limits);
  const binary = props.draft.metadata?.isBinary === true;
  const rangesDisabled = !modeAllowed(props.draft, 'ranges');
  const fullDisabled = !modeAllowed(props.draft, 'full');
  const outlineDisabled = !modeAllowed(props.draft, 'outline');
  const gitAvailable = props.gitAvailable !== false;
  const diffDisabled = !modeAllowed(props.draft, 'diff', gitAvailable);
  const sensitiveLocked = props.draft.sensitive && !binary;
  const sensitiveTitle = 'Uncheck Sensitive to include file contents or diffs';
  const showNote = noteOpen || props.draft.prependedFileText.length > 0;
  const tokens = draftTokens(props.draft);
  const shareAccent = props.sharePercent >= 25;
  const descriptionIssue = descriptionError(props.draft);
  const soft = limit.level === 'soft' && !props.draft.sizeWarningAck;
  const hard = limit.level === 'hard';
  const git = gitignoreBlocks(props.draft, props.respectGitignore);
  const driftBlocked = unmatchedDriftBlocks(props.draft);
  const readFailure = activeReadError(props.draft);
  const language = props.draft.metadata?.languageId;
  const sizeTone = hard
    ? 'danger'
    : soft
      ? 'warning'
      : shareAccent
        ? 'accent'
        : 'neutral';

  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <article
        className={`file-card${hasIssue ? ' has-issue' : ''}`}
        id={cardId(props.draft.workspaceRelPath)}
      >
        <header className="file-card-header">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="file-card-trigger"
              aria-expanded={open}
            >
              <span
                className={`codicon ${open ? 'codicon-chevron-down' : 'codicon-chevron-right'}`}
                aria-hidden="true"
              />
              <code className="card-path" title={display}>
                {display}
              </code>
            </button>
          </CollapsibleTrigger>

          <div className="file-card-badges">
            <Badge tone="neutral">{modeLabel(props.draft.mode)}</Badge>
            {props.splitPartTitle !== undefined ? (
              <Badge tone="part" title={`Assigned to ${props.splitPartTitle}`}>
                {props.splitPartTitle}
              </Badge>
            ) : null}
            <Badge tone={sizeTone}>
              {formatByteSize(limit.effectiveBytes)} • ~
              {formatTokenEstimate(tokens)} tok
              {props.sharePercent > 0 ? ` (${props.sharePercent}%)` : ''}
            </Badge>
            {props.redactedMatchCount > 0 ? (
              <SecretMaskPopover
                count={props.redactedMatchCount}
                files={[
                  {
                    displayRelPath: display,
                    redactedMatchCount: props.redactedMatchCount,
                    ...(props.redactionOccurrences !== undefined
                      ? { occurrences: props.redactionOccurrences }
                      : {}),
                  },
                ]}
              >
                <button
                  type="button"
                  className="shield-badge"
                  aria-label={`${props.redactedMatchCount} secrets masked in ${display}`}
                >
                  <Badge tone="warning">
                    <span
                      className="codicon codicon-shield"
                      aria-hidden="true"
                    />
                    {props.redactedMatchCount}
                  </Badge>
                </button>
              </SecretMaskPopover>
            ) : null}
            {hasIssue ? (
              <Tooltip content="Requires attention (size, gitignore, range drift, or description error)">
                <span
                  className="codicon codicon-warning"
                  aria-label="File has issue"
                />
              </Tooltip>
            ) : null}

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="icon-btn-sm"
                  aria-label={`More actions for ${display}`}
                >
                  <span
                    className="codicon codicon-ellipsis"
                    aria-hidden="true"
                  />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => props.onOpenFile(path)}>
                  <span>Open in Editor</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => props.onPickRelated(path)}>
                  <span>Add Related Files...</span>
                </DropdownMenuItem>
                {props.availableParts !== undefined &&
                props.availableParts.length > 1 &&
                props.onMoveToPart !== undefined ? (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      Move to Part
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      {props.availableParts.map((part) => (
                        <DropdownMenuItem
                          key={part.id}
                          disabled={part.id === props.activePartId}
                          onSelect={() => props.onMoveToPart?.(path, part.id)}
                        >
                          <span>{part.title}</span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => props.onResetSensitive(path)}>
                  <span>Reset to Sensitive Default</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => props.onSkip(path)}>
                  <span>Mark as Size Skipped</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <Tooltip content="Remove from selection">
              <button
                type="button"
                className="icon-btn-sm"
                aria-label={`Remove ${display}`}
                onClick={() => props.onUncheck(path)}
              >
                <span className="codicon codicon-close" aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        </header>

        <CollapsibleContent className="file-card-body">
          <div className="mode-row">
            <div
              className="segmented"
              role="group"
              aria-label={`Output mode for ${display}`}
            >
              <button
                type="button"
                aria-pressed={props.draft.mode === 'full'}
                disabled={fullDisabled}
                title={
                  sensitiveLocked
                    ? sensitiveTitle
                    : fullDisabled
                      ? 'Binary files cannot be rendered as text or line ranges'
                      : undefined
                }
                onClick={() => props.onMode(path, 'full')}
              >
                Full File
              </button>
              <button
                type="button"
                aria-pressed={props.draft.mode === 'ranges'}
                disabled={rangesDisabled}
                title={
                  binary
                    ? 'Binary files cannot be rendered as text or line ranges'
                    : sensitiveLocked
                      ? sensitiveTitle
                      : rangesDisabled
                        ? 'Single-line files do not support line range selection.'
                        : undefined
                }
                onClick={() => props.onMode(path, 'ranges')}
              >
                Line Ranges
              </button>
              <button
                type="button"
                aria-pressed={props.draft.mode === 'outline'}
                disabled={outlineDisabled}
                title={
                  sensitiveLocked
                    ? sensitiveTitle
                    : outlineDisabled
                      ? 'Binary files cannot be outlined'
                      : undefined
                }
                onClick={() => props.onMode(path, 'outline')}
              >
                Outline
              </button>
              <button
                type="button"
                aria-pressed={props.draft.mode === 'diff'}
                disabled={diffDisabled}
                title={
                  sensitiveLocked
                    ? sensitiveTitle
                    : !gitAvailable
                      ? 'Diff mode needs a Git repository'
                      : diffDisabled
                        ? 'Binary files cannot be rendered as a diff'
                        : undefined
                }
                onClick={() => props.onMode(path, 'diff')}
              >
                Diff
              </button>
              <button
                type="button"
                aria-pressed={props.draft.mode === 'description'}
                onClick={() => props.onMode(path, 'description')}
              >
                Custom Description
              </button>
            </div>
            <label className="sensitive-toggle">
              <input
                type="checkbox"
                checked={props.draft.sensitive}
                onChange={(event) =>
                  props.onSensitive(path, event.target.checked)
                }
              />
              Sensitive
            </label>
            {language !== undefined && language.length > 0 ? (
              <Badge tone="neutral">{language}</Badge>
            ) : null}
          </div>

          {hard ? (
            <div className="banner banner-error">
              <span>
                File exceeds the hard limit (
                {formatByteSize(limit.effectiveBytes)}).
              </span>
              {rangesDisabled ? null : (
                <button
                  type="button"
                  onClick={() => props.onMode(path, 'ranges')}
                >
                  Switch to Ranges
                </button>
              )}
              <button type="button" onClick={() => props.onSkip(path)}>
                Use Skip Message
              </button>
              <button type="button" onClick={() => props.onUncheck(path)}>
                Uncheck File
              </button>
            </div>
          ) : null}

          {soft ? (
            <div className="banner banner-warning">
              <span>
                File exceeds the soft limit (
                {formatByteSize(limit.effectiveBytes)}).
              </span>
              <button type="button" onClick={() => props.onAckSize(path)}>
                Suppress Warning
              </button>
              {rangesDisabled ? null : (
                <button
                  type="button"
                  onClick={() => props.onMode(path, 'ranges')}
                >
                  Switch to Ranges
                </button>
              )}
              <button type="button" onClick={() => props.onSkip(path)}>
                Use Skip Message
              </button>
              <button type="button" onClick={() => props.onUncheck(path)}>
                Uncheck File
              </button>
            </div>
          ) : null}

          {git ? (
            <div className="banner banner-warning">
              <span>This file is gitignored.</span>
              <button type="button" onClick={() => props.onAckGitignore(path)}>
                Suppress Warning
              </button>
              <button type="button" onClick={() => props.onUncheck(path)}>
                Skip File
              </button>
            </div>
          ) : null}

          {driftBlocked ? (
            <div className="banner banner-warning">
              <span>
                One or more saved line ranges could not be matched to current
                file lines.
              </span>
              <button type="button" onClick={() => props.onAckDrift(path)}>
                Acknowledge Drift
              </button>
            </div>
          ) : null}

          {readFailure !== undefined ? (
            <div className="banner banner-error">
              <span>{readFailure}</span>
              <button type="button" onClick={() => props.onSkip(path)}>
                Use Skip Message
              </button>
              <button type="button" onClick={() => props.onUncheck(path)}>
                Uncheck File
              </button>
            </div>
          ) : null}

          {props.draft.mode !== 'description' ? (
            showNote ? (
              <textarea
                aria-label="Prepended file note"
                placeholder="Prepended file note"
                value={props.draft.prependedFileText}
                rows={props.draft.mode === 'full' ? 3 : 2}
                onChange={(event) =>
                  props.onPrepended(path, event.target.value)
                }
              />
            ) : (
              <button
                type="button"
                className="linkish"
                onClick={() => setNoteOpen(true)}
              >
                + Add prepended file note
              </button>
            )
          ) : null}

          {props.draft.mode === 'ranges' ? (
            rangesDisabled ? (
              <p className="hint">
                Single-line files do not support line range selection.
              </p>
            ) : (
              <RangeEditor
                draft={props.draft}
                onChange={(rows) => props.onRanges(path, rows)}
                onMergeRanges={() => props.onMergeRanges(path)}
                onOpenFile={() => props.onOpenFile(path)}
                onRelocate={(rowId) => props.onRelocate(path, rowId)}
                onAckDrift={() => props.onAckDrift(path)}
                onRequestContent={() => props.onRequestContent(path)}
                peekUnavailable={peekUnavailable(props.draft, props.limits)}
              />
            )
          ) : null}

          {props.draft.mode === 'diff' &&
          props.draft.diffText === noChangesMessage(props.draft.diffBaseRef) ? (
            <p className="hint">
              No changes relative to{' '}
              {comparisonRef(props.draft.diffBaseRef).label}
            </p>
          ) : null}

          {props.draft.mode === 'description' ? (
            <>
              <textarea
                aria-label="Custom description"
                placeholder="Enter custom Markdown description..."
                value={props.draft.description}
                rows={4}
                onChange={(event) =>
                  props.onDescription(path, event.target.value)
                }
              />
              {descriptionIssue !== undefined ? (
                <p className="field-error">{descriptionIssue}</p>
              ) : null}
            </>
          ) : null}
        </CollapsibleContent>
      </article>
    </Collapsible>
  );
});

export function cardId(workspaceRelPath: string): string {
  return `card-${encodeURIComponent(workspaceRelPath)}`;
}

function modeLabel(mode: OutputMode): string {
  switch (mode) {
    case 'full':
      return 'Full';
    case 'ranges':
      return 'Ranges';
    case 'outline':
      return 'Outline';
    case 'diff':
      return 'Diff';
    case 'description':
      return 'Desc';
    default: {
      const unreachable: never = mode;
      return unreachable;
    }
  }
}

function peekUnavailable(
  draft: FileDraft,
  limits: SizeLimits,
): string | undefined {
  if (draft.sensitive) {
    return 'Sensitive files stay out of Inline Code Peek. Uncheck Sensitive to load lines.';
  }
  const bytes = draft.metadata?.byteSize ?? 0;
  const peekLimitBytes = maxInspectTextBytes(limits.fileHardLimitKB);
  if (bytes > peekLimitBytes) {
    return `This file is over ${formatByteSize(peekLimitBytes)}, so Inline Code Peek cannot load it. Open the file in the editor to view line numbers.`;
  }
  return undefined;
}
