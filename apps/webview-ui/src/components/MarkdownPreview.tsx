import { useMemo } from 'react';
import { useVirtualWindow } from '../hooks/useVirtualWindow';

const ROW_HEIGHT = 18;
const OVERSCAN = 12;
const VIRTUAL_LINE_LIMIT = 1_500;

export function MarkdownPreview(props: {
  markdown: string;
  label?: string;
  onCopy: () => void;
  copyDisabled: boolean;
  copyReason: string;
  copied: boolean;
}) {
  const lines = useMemo(() => props.markdown.split('\n'), [props.markdown]);
  if (lines.length < VIRTUAL_LINE_LIMIT) {
    return (
      <pre
        className="preview"
        tabIndex={0}
        aria-label={props.label ?? 'Markdown preview'}
      >
        {props.markdown}
      </pre>
    );
  }
  return (
    <VirtualPreview
      lines={lines}
      label={props.label}
      onCopy={props.onCopy}
      copyDisabled={props.copyDisabled}
      copyReason={props.copyReason}
      copied={props.copied}
    />
  );
}

function VirtualPreview(props: {
  lines: readonly string[];
  label?: string;
  onCopy: () => void;
  copyDisabled: boolean;
  copyReason: string;
  copied: boolean;
}) {
  const window = useVirtualWindow({
    count: props.lines.length,
    rowHeight: ROW_HEIGHT,
    overscan: OVERSCAN,
    initialHeight: 320,
  });
  const visible = props.lines.slice(window.start, window.end);
  return (
    <div className="preview-virtual">
      <button
        type="button"
        className="tiny"
        onClick={props.onCopy}
        disabled={props.copyDisabled}
        title={props.copyReason}
      >
        {props.copied ? 'Copied' : 'Copy Preview Text'}
      </button>
      <div
        className="preview preview-window"
        tabIndex={0}
        aria-label={props.label ?? 'Markdown preview'}
        ref={window.ref}
        onScroll={window.onScroll}
      >
        <div style={{ height: window.totalHeight, position: 'relative' }}>
          <pre
            style={{ transform: `translateY(${window.offset}px)`, margin: 0 }}
          >
            {visible.map((line, index) => (
              <div key={window.start + index} className="preview-line">
                {line.length === 0 ? ' ' : line}
              </div>
            ))}
          </pre>
        </div>
      </div>
    </div>
  );
}
