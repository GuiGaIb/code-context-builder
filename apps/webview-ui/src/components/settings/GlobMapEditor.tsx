import { useEffect, useRef, useState } from 'react';
import type { GlobRulePreview } from '@ccb/core/globPreview';
import { decideExternalRowSync } from './externalRowSync';

interface MapRow {
  id: number;
  key: string;
  value: string;
}

let nextRowId = 1;
function createRow(key: string, value: string): MapRow {
  const row = { id: nextRowId, key, value };
  nextRowId += 1;
  return row;
}

export interface GlobMapEditorProps {
  mode: 'globMap' | 'stringMap' | 'directoryList';
  settingKey: string;
  /** Map value for `globMap`/`stringMap`, or string[] for `directoryList`. */
  value: Record<string, string> | readonly string[];
  disabled?: boolean;
  isInherited?: boolean;
  hasWorkspace?: boolean;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  previewRules?: readonly GlobRulePreview[];
  totalScannedPaths?: number;
  onRequestPreview?: (patterns: string[]) => void;
  onChange: (next: Record<string, string> | string[]) => void;
}

function toRows(
  mode: GlobMapEditorProps['mode'],
  value: Record<string, string> | readonly string[],
): MapRow[] {
  if (mode === 'directoryList') {
    const list = Array.isArray(value) ? value : [];
    return list.map((entry) => createRow(String(entry), ''));
  }
  const map =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value
      : {};
  return Object.entries(map).map(([k, v]) => createRow(k, String(v)));
}

function fromRowsToValue(
  mode: GlobMapEditorProps['mode'],
  rows: readonly MapRow[],
): Record<string, string> | string[] {
  if (mode === 'directoryList') {
    return rows
      .map((row) => row.key.trim())
      .filter((entry) => entry.length > 0);
  }
  const result: Record<string, string> = {};
  for (const row of rows) {
    const k = row.key.trim();
    if (k.length === 0) {
      continue;
    }
    result[k] = row.value;
  }
  return result;
}

function toPairs(
  mode: GlobMapEditorProps['mode'],
  value: Record<string, string> | readonly string[],
): { key: string; value: string }[] {
  if (mode === 'directoryList') {
    const list = Array.isArray(value) ? value : [];
    return list.map((entry) => ({ key: String(entry), value: '' }));
  }
  const map =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value
      : {};
  return Object.entries(map).map(([key, entry]) => ({
    key,
    value: String(entry),
  }));
}

function valueSignature(
  mode: GlobMapEditorProps['mode'],
  value: Record<string, string> | readonly string[],
): string {
  return JSON.stringify(toPairs(mode, value));
}

function adoptRows(
  mode: GlobMapEditorProps['mode'],
  value: Record<string, string> | readonly string[],
  current: readonly MapRow[],
): MapRow[] {
  return toPairs(mode, value).map((pair, index) => {
    const existing = current[index];
    if (existing !== undefined) {
      return { id: existing.id, key: pair.key, value: pair.value };
    }
    return createRow(pair.key, pair.value);
  });
}

function valuesMatch(
  mode: GlobMapEditorProps['mode'],
  a: Record<string, string> | readonly string[],
  b: Record<string, string> | readonly string[],
): boolean {
  if (mode === 'directoryList') {
    const la = Array.isArray(a) ? a : [];
    const lb = Array.isArray(b) ? b : [];
    return la.length === lb.length && la.every((item, idx) => item === lb[idx]);
  }
  const ea = Object.entries(
    typeof a === 'object' && a !== null && !Array.isArray(a) ? a : {},
  );
  const eb = Object.entries(
    typeof b === 'object' && b !== null && !Array.isArray(b) ? b : {},
  );
  return (
    ea.length === eb.length &&
    ea.every(([k, v], idx) => eb[idx]?.[0] === k && eb[idx]?.[1] === v)
  );
}

export function GlobMapEditor(props: GlobMapEditorProps) {
  const [rows, setRows] = useState<MapRow[]>(() =>
    toRows(props.mode, props.value),
  );
  const [expandedRowIds, setExpandedRowIds] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const previewTimerRef = useRef<number | undefined>(undefined);
  const rowsRef = useRef(rows);
  const focusedRef = useRef(false);
  const dirtyRef = useRef(false);
  const pendingSigRef = useRef<string | undefined>(undefined);
  const inflightRef = useRef<string[]>([]);
  const supportsPreview =
    props.mode === 'globMap' || props.mode === 'directoryList';
  const supportsReorder =
    props.mode === 'globMap' || props.mode === 'directoryList';
  const isPairMode = props.mode !== 'directoryList';

  const replaceRows = (next: MapRow[]): void => {
    rowsRef.current = next;
    setRows(next);
  };

  // Adopt scope switches and resets. Ignore a stale echo while a field is mid-edit.
  useEffect(() => {
    const current = rowsRef.current;
    const currentVal = fromRowsToValue(props.mode, current);
    const decision = decideExternalRowSync({
      matches: valuesMatch(props.mode, currentVal, props.value),
      focused: focusedRef.current,
      dirty: dirtyRef.current,
      propsSignature: valueSignature(props.mode, props.value),
      pendingSignature: pendingSigRef.current,
      inflightSignatures: inflightRef.current,
    });
    if (decision.action === 'keep') {
      if (decision.clearPending) {
        pendingSigRef.current = undefined;
        inflightRef.current = [];
        if (!focusedRef.current) {
          dirtyRef.current = false;
        }
      }
      return;
    }
    pendingSigRef.current = undefined;
    inflightRef.current = [];
    dirtyRef.current = false;
    replaceRows(adoptRows(props.mode, props.value, current));
  }, [props.mode, props.value]);

  // Debounced live glob match preview (120 ms).
  const patternSignature = rows.map((row) => row.key).join('\0');
  useEffect(() => {
    if (!supportsPreview || !props.onRequestPreview || !props.hasWorkspace) {
      return undefined;
    }
    const patterns = rows.map((row) => row.key);
    if (previewTimerRef.current !== undefined) {
      window.clearTimeout(previewTimerRef.current);
    }
    previewTimerRef.current = window.setTimeout(() => {
      props.onRequestPreview?.(patterns);
    }, 120);
    return () => {
      if (previewTimerRef.current !== undefined) {
        window.clearTimeout(previewTimerRef.current);
      }
    };
  }, [patternSignature, supportsPreview, props.hasWorkspace, props.settingKey]);

  const commit = (nextRows: MapRow[]): void => {
    replaceRows(nextRows);
    const nextVal = fromRowsToValue(props.mode, nextRows);
    if (valuesMatch(props.mode, nextVal, props.value)) {
      dirtyRef.current = false;
      return;
    }
    const signature = valueSignature(props.mode, nextVal);
    pendingSigRef.current = signature;
    if (!inflightRef.current.includes(signature)) {
      inflightRef.current.push(signature);
      if (inflightRef.current.length > 8) {
        inflightRef.current.shift();
      }
    }
    dirtyRef.current = false;
    props.onChange(nextVal);
  };

  const editRows = (nextRows: MapRow[]): void => {
    dirtyRef.current = true;
    replaceRows(nextRows);
  };

  const moveRow = (index: number, delta: -1 | 1): void => {
    const current = rowsRef.current;
    const target = index + delta;
    if (target < 0 || target >= current.length) {
      return;
    }
    const next = [...current];
    const [moved] = next.splice(index, 1);
    if (moved !== undefined) {
      next.splice(target, 0, moved);
      commit(next);
    }
  };

  const toggleDrawer = (rowId: number): void => {
    setExpandedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) {
        next.delete(rowId);
      } else {
        next.add(rowId);
      }
      return next;
    });
  };

  const addButtonLabel =
    props.mode === 'directoryList'
      ? '+ Add Directory'
      : props.mode === 'globMap'
        ? '+ Add Glob Rule'
        : '+ Add Replacement';

  const unitWord = props.mode === 'directoryList' ? 'directories' : 'files';

  return (
    <div className="setting-editor-block">
      <div className="setting-editor-toolbar">
        {props.isInherited ? (
          <span className="setting-inherited-pill">
            Inherited from User / Default
          </span>
        ) : (
          <span className="setting-editor-meta">
            {supportsPreview &&
            props.hasWorkspace &&
            props.totalScannedPaths !== undefined
              ? `Previewing against ${props.totalScannedPaths.toLocaleString()} workspace ${unitWord}`
              : `${rows.length} ${rows.length === 1 ? 'rule' : 'rules'}`}
          </span>
        )}
        <button
          type="button"
          className="setting-secondary-btn"
          disabled={props.disabled}
          onClick={() => replaceRows([...rowsRef.current, createRow('', '')])}
        >
          {addButtonLabel}
        </button>
      </div>

      {rows.length === 0 ? (
        <div className="setting-empty-hint">
          No entries configured. Click "{addButtonLabel}" to add one.
        </div>
      ) : (
        <div className="glob-rule-list">
          {rows.map((row, index) => {
            const preview = supportsPreview
              ? props.previewRules?.[index]
              : undefined;
            const isOpen = expandedRowIds.has(row.id);

            return (
              <div key={row.id} className="glob-rule-item">
                <div
                  className={`glob-rule-row ${isPairMode ? 'is-pair' : 'is-single'} ${
                    supportsReorder ? 'has-reorder' : ''
                  }`}
                >
                  {supportsReorder ? (
                    <div className="glob-order-controls">
                      <button
                        type="button"
                        className="setting-icon-btn"
                        aria-label={`Move rule ${index + 1} up`}
                        title="Move up (higher priority)"
                        disabled={props.disabled || index === 0}
                        onClick={() => moveRow(index, -1)}
                      >
                        <span
                          className="codicon codicon-arrow-up"
                          aria-hidden="true"
                        />
                      </button>
                      <button
                        type="button"
                        className="setting-icon-btn"
                        aria-label={`Move rule ${index + 1} down`}
                        title="Move down (lower priority)"
                        disabled={props.disabled || index === rows.length - 1}
                        onClick={() => moveRow(index, 1)}
                      >
                        <span
                          className="codicon codicon-arrow-down"
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                  ) : null}

                  <input
                    type="text"
                    className="setting-text-input is-mono"
                    aria-label={`${props.settingKey} pattern ${index + 1}`}
                    placeholder={props.keyPlaceholder ?? 'Pattern'}
                    value={row.key}
                    disabled={props.disabled}
                    onFocus={() => {
                      focusedRef.current = true;
                    }}
                    onBlur={() => {
                      focusedRef.current = false;
                      commit(rowsRef.current);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        commit(rowsRef.current);
                      }
                    }}
                    onChange={(event) => {
                      const nextKey = event.target.value;
                      editRows(
                        rowsRef.current.map((entry, idx) =>
                          idx === index ? { ...entry, key: nextKey } : entry,
                        ),
                      );
                    }}
                  />

                  {isPairMode ? (
                    <input
                      type="text"
                      className="setting-text-input"
                      aria-label={`${props.settingKey} value ${index + 1}`}
                      placeholder={props.valuePlaceholder ?? 'Value'}
                      value={row.value}
                      disabled={props.disabled}
                      onFocus={() => {
                        focusedRef.current = true;
                      }}
                      onBlur={() => {
                        focusedRef.current = false;
                        commit(rowsRef.current);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          commit(rowsRef.current);
                        }
                      }}
                      onChange={(event) => {
                        const nextVal = event.target.value;
                        editRows(
                          rowsRef.current.map((entry, idx) =>
                            idx === index
                              ? { ...entry, value: nextVal }
                              : entry,
                          ),
                        );
                      }}
                    />
                  ) : null}

                  {supportsPreview &&
                  props.hasWorkspace &&
                  preview !== undefined ? (
                    preview.invalidPattern ? (
                      <span
                        className="glob-preview-badge is-error"
                        title="Invalid or empty glob pattern"
                      >
                        <span
                          className="codicon codicon-error"
                          aria-hidden="true"
                        />
                        <span>Invalid glob</span>
                      </span>
                    ) : preview.shadowedByEarlier ? (
                      <button
                        type="button"
                        className="glob-preview-badge is-warning"
                        aria-expanded={isOpen}
                        title={`All ${preview.rawMatchCount} matching file(s) are already matched by an earlier rule above.`}
                        onClick={() => toggleDrawer(row.id)}
                      >
                        <span
                          className="codicon codicon-warning"
                          aria-hidden="true"
                        />
                        <span>Shadowed (0/{preview.rawMatchCount})</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`glob-preview-badge ${
                          preview.effectiveMatchCount > 0 ? 'has-matches' : ''
                        }`}
                        aria-expanded={isOpen}
                        title={`Click to inspect matched workspace ${unitWord}`}
                        onClick={() => toggleDrawer(row.id)}
                      >
                        <span
                          className="codicon codicon-eye"
                          aria-hidden="true"
                        />
                        <span>Matched ({preview.effectiveMatchCount})</span>
                      </button>
                    )
                  ) : null}

                  <button
                    type="button"
                    className="setting-icon-btn is-danger"
                    aria-label={`Remove rule ${index + 1}`}
                    title="Remove rule"
                    disabled={props.disabled}
                    onClick={() =>
                      commit(rowsRef.current.filter((_, idx) => idx !== index))
                    }
                  >
                    <span
                      className="codicon codicon-trash"
                      aria-hidden="true"
                    />
                  </button>
                </div>

                {supportsPreview &&
                isOpen &&
                preview !== undefined &&
                !preview.invalidPattern ? (
                  <div className="glob-matched-drawer">
                    {preview.shadowedByEarlier ? (
                      <div className="glob-drawer-note is-warning">
                        All {preview.rawMatchCount} matching {unitWord} are
                        claimed by an earlier rule above. Move this rule up if
                        it should take precedence.
                      </div>
                    ) : preview.effectiveMatchCount === 0 ? (
                      <div className="glob-drawer-note">
                        No {unitWord} in the current workspace match this
                        pattern.
                      </div>
                    ) : (
                      <>
                        <ul className="glob-sample-list">
                          {preview.samplePaths.map((samplePath) => (
                            <li key={samplePath}>{samplePath}</li>
                          ))}
                        </ul>
                        {preview.effectiveMatchCount >
                        preview.samplePaths.length ? (
                          <div className="glob-drawer-more">
                            ...and{' '}
                            {preview.effectiveMatchCount -
                              preview.samplePaths.length}{' '}
                            more matched {unitWord}
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
