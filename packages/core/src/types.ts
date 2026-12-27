export type OutputMode = 'full' | 'ranges' | 'outline' | 'diff' | 'description';

export type OutputFormat = 'markdown' | 'xml';

export type TreeStyle = 'unicode' | 'ascii';

export type LimitLevel = 'ok' | 'soft' | 'hard';

/** A validated, 1-based inclusive line range. `header` is `L15` or `L1:4`. */
export interface ParsedRange {
  start: number;
  end: number;
  header: string;
  prependedText?: string;
  /** Set when this span was loaded without the rest of the file. */
  content?: string;
  /**
   * Present when a host-sliced range straddled a multi-line secret boundary
   * and was pre-masked on the host.
   */
  redacted?: {
    matchCount: number;
    occurrences: readonly RedactionOccurrence[];
  };
}

export interface SelectedFile {
  workspaceRelPath: string;
  displayRelPath: string;
  mode: OutputMode;
  content: string;
  languageId: string;
  ranges?: ParsedRange[];
  description?: string;
  prependedFileText?: string;
  /** When true, XML emits `redacted="true"`. Markdown ignores this flag. */
  redacted?: boolean;
  /** Git ref for `diff` mode. `HEAD` is the uncommitted comparison. */
  diffBaseRef?: string;
}

export interface SizeLimits {
  fileSoftLimitKB: number;
  fileHardLimitKB: number;
  totalSoftLimitKB: number;
  totalHardLimitKB: number;
}

export interface SplitPartMeta {
  partIndex: number;
  totalParts: number;
  parentTitle: string;
  sharedPreamble?: string;
}

export interface MarkdownDocument {
  documentTitle: string;
  /** Optional overview rendered between the H1 and `## File Tree`. */
  documentPreamble?: string;
  /** Optional prompt/task instructions rendered at the end of the bundle. */
  taskInstructions?: string;
  /** Template id associated with `taskInstructions` (e.g. `review`, `custom`). */
  taskTemplateId?: string;
  /** Workspace-relative custom root. `""` or `"."` means the workspace root. */
  customRootRelToWorkspace: string;
  treeStyle: TreeStyle;
  files: SelectedFile[];
  /** Omitted means Markdown, the historical document shape. */
  outputFormat?: OutputFormat;
  /** Present when rendering one part of a split context bundle. */
  splitPartMeta?: SplitPartMeta;
}

/** One masked match. `maskedPreview` never contains the raw secret. */
export interface RedactionOccurrence {
  /** 1-based line in the file, or in the diff text for diff mode. */
  line: number;
  /** Rule category such as `JWT` or `Custom Pattern`. */
  rule: string;
  /** Surrounding non-secret text with the match replaced by `<REDACTED>`. */
  maskedPreview: string;
}

/** Stored previews per file. Further matches still increment `redactedMatchCount`. */
export const MAX_REDACTION_OCCURRENCES = 25;

/** One rendered file's inline secret replacements, in tree order. */
export interface FileRedactionCount {
  /** Path used by the Markdown heading and the XML `path` attribute. */
  displayRelPath: string;
  redactedMatchCount: number;
  /** Capped at {@link MAX_REDACTION_OCCURRENCES}. Omitted when nothing was masked. */
  occurrences?: readonly RedactionOccurrence[];
}

export interface GeneratedMarkdown {
  /** Markdown, or XML when `outputFormat` is `xml`. */
  markdown: string;
  totalDocBytes: number;
  estimatedTokens: number;
  redactedMatchCount: number;
  redactedMatchesByFile: readonly FileRedactionCount[];
}
