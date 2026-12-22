import { useEffect, useMemo, useRef, useState } from 'react';
import { coveredLineNumbers, findPeekLine } from '@ccb/core/codePeek';
import { splitLines } from '@ccb/core/fileInspector';
import type { RangeRow } from '@ccb/core/outputState';
import { useVirtualWindow } from '../hooks/useVirtualWindow';

const ROW_HEIGHT = 20;
const VIEWPORT_HEIGHT = 240;
const OVERSCAN = 3;

interface CodePeekPickerProps {
  content: string | undefined;
  rangeRows: readonly RangeRow[];
  onAddRange: (spec: string) => void;
  onRequestContent: () => void;
  /** When set, the peek does not request file text. */
  unavailable?: string;
}

export function CodePeekPicker(props: CodePeekPickerProps) {
  const lines = useMemo(
    () => (props.content === undefined ? [] : splitLines(props.content)),
    [props.content],
  );
  const lastLineRef = useRef<number | undefined>(undefined);
  const [hoverLine, setHoverLine] = useState<number | undefined>(undefined);
  const [anchor, setAnchor] = useState<number | undefined>(undefined);
  const [query, setQuery] = useState('');
  const matchIndex = useRef(0);
  const lastQuery = useRef('');
  const searchTimer = useRef<
    ReturnType<typeof globalThis.setTimeout> | undefined
  >(undefined);
  const requestContent = useRef(props.onRequestContent);
  requestContent.current = props.onRequestContent;
  const window = useVirtualWindow({
    count: lines.length,
    rowHeight: ROW_HEIGHT,
    overscan: OVERSCAN,
    initialHeight: VIEWPORT_HEIGHT,
  });

  useEffect(() => {
    setAnchor(undefined);
  }, [props.content]);

  useEffect(() => {
    if (props.unavailable !== undefined || props.content !== undefined) {
      return;
    }
    requestContent.current();
  }, [props.content, props.unavailable]);

  useEffect(() => {
    return () => {
      if (searchTimer.current !== undefined) {
        globalThis.clearTimeout(searchTimer.current);
      }
    };
  }, []);

  const covered = useMemo(
    () =>
      coveredLineNumbers(
        props.rangeRows.map((row) => row.spec),
        lines.length,
      ),
    [lines.length, props.rangeRows],
  );

  function reveal(line: number): void {
    window.reveal(line - 1);
  }

  function jump(raw: string, fromLine: number): void {
    const text = raw.trim();
    if (text === '' || lines.length === 0) {
      return;
    }
    lastQuery.current = text;
    if (/^[1-9]\d*$/.test(text)) {
      reveal(Math.min(lines.length, Number(text)));
      matchIndex.current = 0;
      return;
    }
    const found = findPeekLine(lines, text, fromLine);
    if (found === 0) {
      return;
    }
    matchIndex.current = found;
    reveal(found);
  }

  function handleLineClick(lineNumber: number, shiftKey: boolean): void {
    if (shiftKey && anchor === undefined && lastLineRef.current !== undefined) {
      const start = Math.min(lastLineRef.current, lineNumber);
      const end = Math.max(lastLineRef.current, lineNumber);
      props.onAddRange(formatRangeSpec(start, end));
      lastLineRef.current = lineNumber;
      return;
    }
    if (anchor === undefined) {
      setAnchor(lineNumber);
      lastLineRef.current = lineNumber;
      return;
    }
    const start = Math.min(anchor, lineNumber);
    const end = Math.max(anchor, lineNumber);
    props.onAddRange(formatRangeSpec(start, end));
    lastLineRef.current = lineNumber;
    setAnchor(undefined);
    setHoverLine(undefined);
  }

  return (
    <div className="peek-drawer">
      <input
        aria-label="Jump to line or search in file"
        placeholder="Jump to line / Search in file..."
        value={query}
        onChange={(event) => {
          const next = event.target.value;
          setQuery(next);
          if (searchTimer.current !== undefined) {
            globalThis.clearTimeout(searchTimer.current);
          }
          searchTimer.current = globalThis.setTimeout(() => {
            jump(next, 1);
          }, 100);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setAnchor(undefined);
            return;
          }
          if (event.key !== 'Enter') {
            return;
          }
          event.preventDefault();
          if (searchTimer.current !== undefined) {
            globalThis.clearTimeout(searchTimer.current);
            searchTimer.current = undefined;
          }
          const text = query.trim();
          if (/^[1-9]\d*$/.test(text)) {
            jump(text, 1);
            return;
          }
          const from = lastQuery.current === text ? matchIndex.current + 1 : 1;
          jump(text, from);
        }}
      />
      {anchor !== undefined ? (
        <div className="peek-anchor">
          <span>
            Anchor L{anchor} — Click another line (or Shift+Click) to add range,
            or click "+ Add L{anchor}"
          </span>
          <button
            type="button"
            onClick={() => {
              setAnchor(undefined);
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => {
              props.onAddRange(formatRangeSpec(anchor, anchor));
              setAnchor(undefined);
            }}
          >
            + Add L{anchor}
          </button>
        </div>
      ) : null}
      {props.unavailable !== undefined ? (
        <p className="hint">{props.unavailable}</p>
      ) : props.content === undefined ? (
        <p className="hint">Loading file lines…</p>
      ) : lines.length === 0 ? (
        <p className="hint">This file has no lines.</p>
      ) : (
        <div
          className="peek-scroll"
          ref={window.ref}
          onScroll={window.onScroll}
          style={{ height: VIEWPORT_HEIGHT }}
          role="listbox"
          aria-label="Inline code peek"
        >
          <div className="peek-spacer" style={{ height: window.totalHeight }}>
            <div
              className="peek-window"
              style={{ transform: `translateY(${window.offset}px)` }}
            >
              {lines.slice(window.start, window.end).map((line, offset) => {
                const lineNumber = window.start + offset + 1;
                const selected = anchor === lineNumber;
                const inPreviewSpan =
                  anchor !== undefined &&
                  hoverLine !== undefined &&
                  lineNumber >= Math.min(anchor, hoverLine) &&
                  lineNumber <= Math.max(anchor, hoverLine);
                return (
                  <div
                    key={lineNumber}
                    className={`peek-row${selected ? ' is-anchor' : ''}${inPreviewSpan ? ' is-preview-span' : ''}`}
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => {
                      if (anchor !== undefined) {
                        setHoverLine(lineNumber);
                      }
                    }}
                    onClick={(event) => {
                      handleLineClick(lineNumber, event.shiftKey);
                    }}
                  >
                    <span
                      className={`peek-gutter${covered.has(lineNumber) ? ' is-covered' : ''}`}
                    />
                    <span className="peek-number">{lineNumber}</span>
                    <span className="peek-text">
                      {line.length === 0 ? ' ' : line}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function formatRangeSpec(start: number, end: number): string {
  return start === end ? `L${start}` : `L${start}:${end}`;
}
