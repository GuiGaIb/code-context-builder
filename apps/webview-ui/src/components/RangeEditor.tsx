import { useState, type ReactNode } from 'react';
import {
  canMergeAdjacentRanges,
  createRangeRow,
  describeRangeDrift,
  hydrateRangeRows,
  rangeValidation,
  type FileDraft,
  type RangeRow,
} from '@ccb/core/outputState';
import { canonicalRangeSpec, parseRangeSpec } from '@ccb/core/rangeParser';
import { CodePeekPicker } from './CodePeekPicker';
import { Badge } from './ui/Badge';

interface RangeEditorProps {
  draft: FileDraft;
  onChange: (rows: RangeRow[]) => void;
  onOpenFile: () => void;
  onRelocate: (rowId: string) => void;
  onAckDrift?: () => void;
  onRequestContent: () => void;
  onMergeRanges: () => void;
  peekUnavailable?: string;
}

export function RangeEditor(props: RangeEditorProps) {
  const [quick, setQuick] = useState('');
  const [quickError, setQuickError] = useState<string | undefined>(undefined);
  const [peekOpen, setPeekOpen] = useState(false);
  const [editing, setEditing] = useState<
    { id: string; value: string } | undefined
  >(undefined);
  const totalLines = props.draft.metadata?.totalLines ?? 0;
  const deferred =
    props.draft.metadata?.linesDeferred === true && totalLines === 0;
  const parseTotal = deferred ? Number.MAX_SAFE_INTEGER : totalLines;
  const disabled = props.draft.metadata === undefined;
  const canMerge = canMergeAdjacentRanges(props.draft.rangeRows, parseTotal);

  function addSpec(spec: string): void {
    const canonical = canonicalRangeSpec(spec);
    if (
      canonical === '' ||
      props.draft.rangeRows.some(
        (row) => canonicalRangeSpec(row.spec) === canonical,
      )
    ) {
      return;
    }
    props.onChange([...props.draft.rangeRows, createRangeRow(canonical)]);
  }

  function openCodePeek(): void {
    setPeekOpen(true);
    if (
      props.peekUnavailable === undefined &&
      props.draft.content === undefined &&
      props.draft.peekContent === undefined
    ) {
      props.onRequestContent();
    }
  }

  return (
    <div className="range-editor">
      <p className="hint">
        {props.draft.metadata === undefined
          ? 'Loading line count…'
          : deferred
            ? 'Line count loads once a range is requested.'
            : `File has ${totalLines} line${totalLines === 1 ? '' : 's'}.`}
      </p>
      <div className="inline-fields">
        <input
          aria-label="Quick range spec"
          placeholder="L1:4, L15"
          value={quick}
          disabled={disabled}
          onChange={(event) => {
            setQuick(event.target.value);
          }}
        />
        <button
          type="button"
          disabled={disabled || quick.trim().length === 0}
          onClick={() => {
            const parsed = hydrateRangeRows(quick, parseTotal);
            if (parsed.errors.length > 0) {
              setQuickError(parsed.errors.join(' '));
              return;
            }
            setQuickError(undefined);
            setQuick('');
            props.onChange(parsed.rows);
          }}
        >
          Apply
        </button>
        <button type="button" onClick={props.onOpenFile}>
          Preview File Lines
        </button>
        <button
          type="button"
          className={peekOpen ? 'pressed' : ''}
          aria-pressed={peekOpen}
          onClick={() => {
            if (peekOpen) {
              setPeekOpen(false);
              return;
            }
            openCodePeek();
          }}
        >
          Inline Code Peek
        </button>
      </div>
      {quickError !== undefined ? (
        <p className="field-error">{quickError}</p>
      ) : null}
      {peekOpen ? (
        <CodePeekPicker
          content={props.draft.content ?? props.draft.peekContent}
          rangeRows={props.draft.rangeRows}
          onAddRange={addSpec}
          onRequestContent={props.onRequestContent}
          unavailable={props.peekUnavailable}
        />
      ) : null}
      {props.draft.rangeRows.map((row, index) => {
        const displaySpec = editing?.id === row.id ? editing.value : row.spec;
        const parsed = parseRangeSpec(displaySpec, parseTotal);
        const notice = describeRangeDrift(row);
        const isGuardedDrift =
          notice !== undefined &&
          (notice.status === 'drifted_unmatched' ||
            notice.status === 'out_of_bounds') &&
          !notice.canRelocate;
        return (
          <div className="range-row" key={row.id}>
            <div className="inline-fields">
              <input
                aria-label={`Range ${index + 1}`}
                value={displaySpec}
                onFocus={() => {
                  setEditing({ id: row.id, value: row.spec });
                }}
                onChange={(event) => {
                  const raw = event.target.value;
                  setEditing({ id: row.id, value: raw });
                  const canonical = canonicalRangeSpec(raw);
                  const collides =
                    canonical !== '' &&
                    props.draft.rangeRows.some(
                      (entry) =>
                        entry.id !== row.id &&
                        canonicalRangeSpec(entry.spec) === canonical,
                    );
                  if (collides) {
                    return;
                  }
                  props.onChange(
                    props.draft.rangeRows.map((entry) =>
                      entry.id === row.id
                        ? {
                            id: entry.id,
                            spec: raw,
                            prependedText: entry.prependedText,
                          }
                        : entry,
                    ),
                  );
                }}
                onBlur={(event) => {
                  const canonical = canonicalRangeSpec(event.target.value);
                  setEditing((current) =>
                    current?.id === row.id ? undefined : current,
                  );
                  props.onChange(
                    props.draft.rangeRows.map((entry) =>
                      entry.id === row.id
                        ? {
                            id: entry.id,
                            spec: canonical,
                            prependedText: entry.prependedText,
                            ...(entry.spec === canonical &&
                            entry.anchor !== undefined
                              ? { anchor: entry.anchor }
                              : {}),
                          }
                        : entry,
                    ),
                  );
                }}
              />
              <button
                type="button"
                onClick={() => {
                  props.onChange(
                    props.draft.rangeRows.filter(
                      (entry) => entry.id !== row.id,
                    ),
                  );
                }}
              >
                Remove
              </button>
            </div>
            {parsed.ok ? null : (
              <p className="field-error">
                {parsed.errors.map((error) => error.message).join(' ')}
              </p>
            )}
            {notice !== undefined && !isGuardedDrift ? (
              <div className="inline-fields">
                <span className="pill pill-drift">{notice.label}</span>
                {notice.canRelocate ? (
                  <button
                    type="button"
                    onClick={() => {
                      props.onRelocate(row.id);
                    }}
                  >
                    {notice.action}
                  </button>
                ) : null}
              </div>
            ) : null}
            {notice !== undefined && isGuardedDrift ? (
              <div className="drift-box" role="status">
                <div className="drift-box-header">
                  <span
                    className="codicon codicon-warning"
                    aria-hidden="true"
                  />
                  <span>{notice.label}</span>
                  {notice.status === 'drifted_unmatched' &&
                  props.draft.driftAck ? (
                    <Badge tone="neutral">Acknowledged</Badge>
                  ) : null}
                </div>
                {notice.anchorPreview !== undefined ? (
                  <div
                    className="drift-anchor-preview"
                    title="Saved anchor fingerprint"
                  >
                    <code>{notice.anchorPreview.headLine}</code>
                    {notice.anchorPreview.spanLength > 2 ? (
                      <span>... ({notice.anchorPreview.spanLength} lines)</span>
                    ) : null}
                    {notice.anchorPreview.spanLength > 1 ? (
                      <code>{notice.anchorPreview.tailLine}</code>
                    ) : null}
                  </div>
                ) : null}
                <div className="inline-fields">
                  <button type="button" onClick={openCodePeek}>
                    Pick in Code Peek
                  </button>
                  {notice.status === 'drifted_unmatched' &&
                  !props.draft.driftAck &&
                  props.onAckDrift !== undefined ? (
                    <button type="button" onClick={props.onAckDrift}>
                      Acknowledge Drift
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            <textarea
              aria-label={`Note for range ${index + 1}`}
              placeholder="Prepended range note"
              value={row.prependedText}
              rows={2}
              onChange={(event) => {
                props.onChange(
                  props.draft.rangeRows.map((entry) =>
                    entry.id === row.id
                      ? { ...entry, prependedText: event.target.value }
                      : entry,
                  ),
                );
              }}
            />
          </div>
        );
      })}
      <div className="inline-fields">
        <button
          type="button"
          onClick={() => {
            props.onChange([...props.draft.rangeRows, createRangeRow()]);
          }}
        >
          + Add Range
        </button>
        {canMerge ? (
          <button type="button" onClick={props.onMergeRanges}>
            Merge Overlapping
          </button>
        ) : null}
      </div>
      {emptyRangeError(props.draft)}
    </div>
  );
}

function emptyRangeError(draft: FileDraft): ReactNode {
  if (draft.rangeRows.length > 0) {
    return null;
  }
  const message = rangeValidation(draft).errors[0];
  return message === undefined ? null : (
    <p className="field-error">{message}</p>
  );
}
