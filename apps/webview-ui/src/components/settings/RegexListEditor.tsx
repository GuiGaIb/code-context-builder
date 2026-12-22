import { useEffect, useRef, useState } from 'react';
import { isSafeCustomRegex } from '@ccb/core/secretRedactor';
import { decideExternalRowSync } from './externalRowSync';

interface RegexRow {
  id: number;
  pattern: string;
  error?: string;
}

let nextRegexRowId = 1;
function createRegexRow(pattern: string): RegexRow {
  const row: RegexRow = { id: nextRegexRowId, pattern };
  nextRegexRowId += 1;
  return row;
}

function validateRegexPattern(pattern: string): string | undefined {
  if (pattern.length === 0) {
    return 'Pattern cannot be empty.';
  }
  if (!isSafeCustomRegex(pattern)) {
    return 'Unsafe pattern: rejected for ReDoS risk (nested quantifiers, quantified alternation, backreference, or > 512 chars).';
  }
  try {
    new RegExp(pattern, 'g');
  } catch (err) {
    return err instanceof Error
      ? `Invalid regex: ${err.message}`
      : 'Invalid regular expression.';
  }
  return undefined;
}

export interface RegexListEditorProps {
  value: readonly string[];
  disabled?: boolean;
  isInherited?: boolean;
  placeholder?: string;
  onChange: (next: string[]) => void;
}

function validPatterns(rows: readonly RegexRow[]): string[] {
  return rows
    .filter((row) => row.pattern.length > 0 && row.error === undefined)
    .map((row) => row.pattern);
}

function patternsMatch(
  rows: readonly RegexRow[],
  saved: readonly string[],
): boolean {
  if (rows.some((row) => row.error !== undefined)) {
    return false;
  }
  const clean = validPatterns(rows);
  return (
    clean.length === saved.length &&
    clean.every((item, index) => item === saved[index])
  );
}

function patternSignature(patterns: readonly string[]): string {
  return JSON.stringify(patterns);
}

function adoptRegexRows(
  patterns: readonly string[],
  current: readonly RegexRow[],
): RegexRow[] {
  return patterns.map((pattern, index) => {
    const existing = current[index];
    if (existing !== undefined) {
      return { id: existing.id, pattern, error: undefined };
    }
    return createRegexRow(pattern);
  });
}

export function RegexListEditor(props: RegexListEditorProps) {
  const [rows, setRows] = useState<RegexRow[]>(() =>
    props.value.map(createRegexRow),
  );
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState<string | undefined>(undefined);
  const rowsRef = useRef(rows);
  const focusedRef = useRef(false);
  const dirtyRef = useRef(false);
  const pendingSigRef = useRef<string | undefined>(undefined);
  const inflightRef = useRef<string[]>([]);

  const replaceRows = (next: RegexRow[]): void => {
    rowsRef.current = next;
    setRows(next);
  };

  useEffect(() => {
    const current = rowsRef.current;
    const decision = decideExternalRowSync({
      matches: patternsMatch(current, props.value),
      focused: focusedRef.current,
      dirty: dirtyRef.current,
      propsSignature: patternSignature(props.value),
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
    replaceRows(adoptRegexRows(props.value, current));
  }, [props.value]);

  const commitValid = (nextRows: RegexRow[], force = false): void => {
    replaceRows(nextRows);
    const invalid = nextRows.some((row) => row.error !== undefined);
    if (invalid && !force) {
      dirtyRef.current = true;
      return;
    }
    const valid = validPatterns(nextRows);
    const unchanged =
      valid.length === props.value.length &&
      valid.every((item, index) => item === props.value[index]);
    if (unchanged) {
      dirtyRef.current = invalid;
      return;
    }
    const signature = patternSignature(valid);
    pendingSigRef.current = signature;
    if (!inflightRef.current.includes(signature)) {
      inflightRef.current.push(signature);
      if (inflightRef.current.length > 8) {
        inflightRef.current.shift();
      }
    }
    dirtyRef.current = invalid;
    props.onChange(valid);
  };

  const editRow = (nextRows: RegexRow[]): void => {
    dirtyRef.current = true;
    replaceRows(nextRows);
  };

  const handleAddDraft = (): void => {
    const err = validateRegexPattern(draft);
    if (err !== undefined) {
      setDraftError(err);
      return;
    }
    const nextRows = [...rowsRef.current, createRegexRow(draft)];
    setDraft('');
    setDraftError(undefined);
    commitValid(nextRows, true);
  };

  return (
    <div className="setting-editor-block">
      {props.isInherited ? (
        <div className="setting-editor-toolbar">
          <span className="setting-inherited-pill">
            Inherited from User / Default
          </span>
        </div>
      ) : null}

      {rows.length > 0 ? (
        <div className="regex-rule-list">
          {rows.map((row, index) => (
            <div key={row.id} className="regex-rule-item">
              <div className="regex-rule-row">
                <input
                  type="text"
                  className={`setting-text-input is-mono ${row.error ? 'is-invalid' : ''}`}
                  aria-label={`Custom redaction regex ${index + 1}`}
                  value={row.pattern}
                  disabled={props.disabled}
                  onFocus={() => {
                    focusedRef.current = true;
                  }}
                  onBlur={() => {
                    focusedRef.current = false;
                    commitValid(rowsRef.current);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !props.disabled) {
                      event.preventDefault();
                      commitValid(rowsRef.current);
                    }
                  }}
                  onChange={(event) => {
                    const nextPattern = event.target.value;
                    const err = validateRegexPattern(nextPattern);
                    editRow(
                      rowsRef.current.map((entry, idx) =>
                        idx === index
                          ? { ...entry, pattern: nextPattern, error: err }
                          : entry,
                      ),
                    );
                  }}
                />
                <button
                  type="button"
                  className="setting-icon-btn is-danger"
                  aria-label={`Remove regex ${index + 1}`}
                  title="Remove pattern"
                  disabled={props.disabled}
                  onClick={() =>
                    commitValid(
                      rowsRef.current.filter((_, idx) => idx !== index),
                      true,
                    )
                  }
                >
                  <span className="codicon codicon-trash" aria-hidden="true" />
                </button>
              </div>
              {row.error ? (
                <div className="setting-inline-error" role="alert">
                  <span className="codicon codicon-error" aria-hidden="true" />
                  <span>{row.error}</span>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <div className="regex-add-row">
        <input
          type="text"
          className={`setting-text-input is-mono ${draftError ? 'is-invalid' : ''}`}
          aria-label="New custom redaction regex"
          placeholder={props.placeholder ?? 'ACME_SECRET_[A-Z0-9]{16}'}
          value={draft}
          disabled={props.disabled}
          onChange={(event) => {
            const next = event.target.value;
            setDraft(next);
            setDraftError(
              next.length > 0 ? validateRegexPattern(next) : undefined,
            );
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !props.disabled) {
              event.preventDefault();
              handleAddDraft();
            }
          }}
        />
        <button
          type="button"
          className="setting-secondary-btn"
          disabled={
            props.disabled || draft.length === 0 || draftError !== undefined
          }
          onClick={handleAddDraft}
        >
          + Add Regex
        </button>
      </div>
      {draftError ? (
        <div className="setting-inline-error" role="alert">
          <span className="codicon codicon-error" aria-hidden="true" />
          <span>{draftError}</span>
        </div>
      ) : null}
    </div>
  );
}
