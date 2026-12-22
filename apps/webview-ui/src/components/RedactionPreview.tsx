import type { ReactNode } from 'react';
import type { FileRedactionCount } from '@ccb/core/types';
import { Popover, PopoverContent, PopoverTrigger } from './ui/Popover';

interface SecretMaskPopoverProps {
  count: number;
  files: readonly FileRedactionCount[];
  children: ReactNode;
}

/** Click a shield badge to see which lines were masked. Previews never include the raw secret. */
export function SecretMaskPopover(props: SecretMaskPopoverProps) {
  const files = props.files.filter((file) => file.redactedMatchCount > 0);
  return (
    <Popover>
      <PopoverTrigger asChild>{props.children}</PopoverTrigger>
      <PopoverContent align="end" className="redaction-popover">
        <p className="redaction-preview-title">
          {props.count} secret{props.count === 1 ? '' : 's'} masked
        </p>
        <div className="redaction-preview-list">
          {files.length === 0 ? (
            <p className="redaction-preview-meta">
              Masked secrets are not listed for this bundle.
            </p>
          ) : (
            files.map((file) => (
              <FileOccurrences key={file.displayRelPath} file={file} />
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function FileOccurrences(props: { file: FileRedactionCount }) {
  const occurrences = props.file.occurrences ?? [];
  const hidden = props.file.redactedMatchCount - occurrences.length;
  return (
    <section className="redaction-preview-file">
      <code
        className="redaction-preview-path"
        title={props.file.displayRelPath}
      >
        {props.file.displayRelPath}
      </code>
      {occurrences.map((occurrence, index) => (
        <div
          className="redaction-preview-line"
          key={`${occurrence.line}-${occurrence.rule}-${index}`}
        >
          <span className="redaction-preview-meta">
            L{occurrence.line} · {occurrence.rule}
          </span>
          <code>{occurrence.maskedPreview}</code>
        </div>
      ))}
      {hidden > 0 ? (
        <span className="redaction-preview-meta">
          {hidden} more match{hidden === 1 ? '' : 'es'} not shown
        </span>
      ) : null}
    </section>
  );
}
