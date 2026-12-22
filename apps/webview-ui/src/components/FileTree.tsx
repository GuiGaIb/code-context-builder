import { memo, useEffect, useMemo, useRef } from 'react';
import { useVirtualWindow } from '../hooks/useVirtualWindow';
import {
  gitignoreBlocks,
  type FileDraft,
  type FileLimitView,
} from '@ccb/core/outputState';
import { isBinaryPath } from '@ccb/core/fileInspector';
import { formatByteSize } from '@ccb/core/format';
import {
  computeFolderCheckStates,
  type CheckState,
} from '@ccb/core/treeSelection';
import {
  isInsideCustomRoot,
  type VisibleRow,
  type VisibleTreeNode,
} from '@ccb/core/visibleTree';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/DropdownMenu';
import { Tooltip } from './ui/Tooltip';

const ROW_HEIGHT = 28;
const OVERSCAN = 8;

interface FileTreeProps {
  rows: readonly VisibleRow[];
  tree: VisibleTreeNode;
  drafts: ReadonlyMap<string, FileDraft>;
  selected: ReadonlySet<string>;
  focusedPath?: string;
  customRoot: string;
  rootLabel: string;
  filter: string;
  canSetDiff: boolean;
  diffTitle: string;
  respectGitignore: boolean;
  limitsByPath: ReadonlyMap<string, FileLimitView>;
  onFilter: (filter: string) => void;
  onPickRoot: () => void;
  onResetRoot: () => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onSelectVisible: () => void;
  onSelectOpenTabs: () => void;
  onSelectGitChanges: () => void;
  onPickGitRef: () => void;
  onSetSelectedDiff: () => void;
  onClearSelection: () => void;
  onToggleFile: (path: string) => void;
  onToggleFolder: (path: string) => void;
  onToggleExpand: (path: string) => void;
  onFocus: (path: string) => void;
  onAllow: (path: string) => void;
}

export const FileTree = memo(function FileTree(props: FileTreeProps) {
  const window = useVirtualWindow({
    count: props.rows.length,
    rowHeight: ROW_HEIGHT,
    overscan: OVERSCAN,
    initialHeight: 320,
  });
  const visible = props.rows.slice(window.start, window.end);
  const folderStates = useMemo(
    () =>
      computeFolderCheckStates(
        props.tree,
        props.selected,
        props.respectGitignore,
        (path) => isInsideCustomRoot(path, props.customRoot),
      ),
    [props.tree, props.selected, props.respectGitignore, props.customRoot],
  );
  return (
    <section className="pane pane-tree" aria-label="Workspace files">
      <header className="tree-header">
        <div className="tree-header-row">
          <input
            className="filter-input"
            aria-label="Filter filenames"
            placeholder="Filter files..."
            value={props.filter}
            onChange={(event) => props.onFilter(event.target.value)}
          />
          {props.filter !== '' ? (
            <Tooltip content="Clear filter">
              <button
                type="button"
                className="icon-btn-sm"
                aria-label="Clear filter"
                onClick={() => props.onFilter('')}
              >
                <span className="codicon codicon-close" aria-hidden="true" />
              </button>
            </Tooltip>
          ) : null}
          <Tooltip content="Expand all folders">
            <button
              type="button"
              className="icon-btn-sm"
              aria-label="Expand All"
              onClick={props.onExpandAll}
            >
              <span className="codicon codicon-expand-all" aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip content="Collapse all folders">
            <button
              type="button"
              className="icon-btn-sm"
              aria-label="Collapse All"
              onClick={props.onCollapseAll}
            >
              <span
                className="codicon codicon-collapse-all"
                aria-hidden="true"
              />
            </button>
          </Tooltip>
        </div>
        <div className="tree-header-row">
          <div className="root-chip-group">
            <Tooltip
              content={`Custom root: ${props.rootLabel} (click to change)`}
            >
              <button
                type="button"
                className="root-chip"
                onClick={props.onPickRoot}
              >
                <span className="codicon codicon-folder" aria-hidden="true" />
                <span className="root-chip-text">
                  Root: {props.customRoot === '' ? '.' : props.customRoot}
                </span>
              </button>
            </Tooltip>
            {props.customRoot !== '' ? (
              <Tooltip content="Reset root to workspace root">
                <button
                  type="button"
                  className="icon-btn-sm"
                  aria-label="Reset root"
                  onClick={props.onResetRoot}
                >
                  <span className="codicon codicon-close" aria-hidden="true" />
                </button>
              </Tooltip>
            ) : null}
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="header-trigger">
                <span>Quick Select</span>
                <span
                  className="codicon codicon-chevron-down"
                  aria-hidden="true"
                />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={props.onSelectOpenTabs}>
                <span>Select Open Tabs</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={props.onSelectGitChanges}>
                <span>Select Git Changes</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={props.onPickGitRef}>
                <span>Select vs. Git Ref...</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!props.canSetDiff}
                onSelect={props.onSetSelectedDiff}
              >
                <span>Set Selected to Diff ({props.diffTitle})</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={props.onSelectVisible}>
                <span>Select All Visible</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={props.selected.size === 0}
                onSelect={props.onClearSelection}
              >
                <span>Clear Selection</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      <div className="tree-scroll" ref={window.ref} onScroll={window.onScroll}>
        {props.rows.length === 0 ? (
          <p className="empty">No matching files.</p>
        ) : (
          <div className="tree-spacer" style={{ height: window.totalHeight }}>
            <div
              className="tree-window"
              style={{ transform: `translateY(${window.offset}px)` }}
            >
              {visible.map((row) => (
                <TreeRow
                  key={row.workspaceRelPath}
                  row={row}
                  draft={props.drafts.get(row.workspaceRelPath)}
                  limit={props.limitsByPath.get(row.workspaceRelPath)}
                  checked={props.selected.has(row.workspaceRelPath)}
                  checkState={
                    row.kind === 'file'
                      ? props.selected.has(row.workspaceRelPath)
                        ? 'checked'
                        : 'unchecked'
                      : (folderStates.get(row.workspaceRelPath) ?? 'unchecked')
                  }
                  focused={props.focusedPath === row.workspaceRelPath}
                  respectGitignore={props.respectGitignore}
                  onToggleFile={props.onToggleFile}
                  onToggleFolder={props.onToggleFolder}
                  onToggleExpand={props.onToggleExpand}
                  onFocus={props.onFocus}
                  onAllow={props.onAllow}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
});

interface TreeRowProps {
  row: VisibleRow;
  draft?: FileDraft;
  limit?: FileLimitView;
  checked: boolean;
  checkState: CheckState;
  focused: boolean;
  respectGitignore: boolean;
  onToggleFile: (path: string) => void;
  onToggleFolder: (path: string) => void;
  onToggleExpand: (path: string) => void;
  onFocus: (path: string) => void;
  onAllow: (path: string) => void;
}

const TreeRow = memo(function TreeRow(props: TreeRowProps) {
  const { row, draft, limit } = props;
  const checked = props.checked;
  const gitWarning =
    props.respectGitignore &&
    checked &&
    draft !== undefined &&
    gitignoreBlocks(draft, true);
  const soft =
    limit?.level === 'soft' && draft !== undefined && !draft.sizeWarningAck;
  const hard = limit?.level === 'hard';
  const sensitive =
    draft?.sensitive === true ||
    draft?.metadata?.sensitiveMessage !== undefined;
  const binary =
    draft?.metadata?.isBinary === true ||
    (draft === undefined && isBinaryPath(row.workspaceRelPath));
  const checkState = props.checkState;
  const className = [
    'tree-row',
    row.ignored ? 'is-ignored' : '',
    hard ? 'is-hard' : '',
    soft ? 'is-soft' : '',
    props.focused ? 'is-focused' : '',
  ]
    .filter((entry) => entry.length > 0)
    .join(' ');

  return (
    <div
      className={className}
      style={{ paddingLeft: `${row.depth * 14 + 4}px` }}
      role="treeitem"
      aria-expanded={row.kind === 'directory' ? row.expanded : undefined}
      aria-selected={props.focused}
      onClick={() => {
        if (row.kind === 'directory') {
          props.onToggleExpand(row.workspaceRelPath);
          return;
        }
        if (checked) {
          props.onFocus(row.workspaceRelPath);
        }
      }}
    >
      {row.kind === 'directory' ? (
        <button
          type="button"
          className="chevron"
          aria-label={
            row.expanded ? `Collapse ${row.name}` : `Expand ${row.name}`
          }
          onClick={(event) => {
            event.stopPropagation();
            props.onToggleExpand(row.workspaceRelPath);
          }}
        >
          <span
            className={`codicon ${row.expanded ? 'codicon-chevron-down' : 'codicon-chevron-right'}`}
          />
        </button>
      ) : (
        <span className="chevron-spacer" />
      )}
      <TriCheckbox
        state={checkState}
        label={`${checked ? 'Unselect' : 'Select'} ${row.name}`}
        onToggle={() => {
          if (row.kind === 'directory') {
            props.onToggleFolder(row.workspaceRelPath);
            return;
          }
          props.onToggleFile(row.workspaceRelPath);
        }}
      />
      <span
        className={`codicon ${row.kind === 'directory' ? (row.expanded ? 'codicon-folder-opened' : 'codicon-folder') : 'codicon-file'}`}
      />
      <span className="tree-name">{row.name}</span>
      {row.ignored ? <span className="tag">gitignored</span> : null}
      {sensitive ? (
        <span className="codicon codicon-lock" title="Sensitive file" />
      ) : null}
      {binary ? (
        <span className="codicon codicon-file-binary" title="Binary file" />
      ) : null}
      {gitWarning ? (
        <span
          className="codicon codicon-warning"
          title="Selected gitignored file"
        />
      ) : null}
      {soft ? (
        <span
          className="codicon codicon-warning"
          title="Over the soft size limit"
        />
      ) : null}
      {hard ? (
        <span
          className="codicon codicon-error"
          title="Over the hard size limit"
        />
      ) : null}
      {limit !== undefined && (soft || hard) ? (
        <span className={`size-pill${hard ? ' pill-hard' : ''}`}>
          {formatByteSize(limit.effectiveBytes)}
        </span>
      ) : null}
      {soft ? (
        <button
          type="button"
          className="tiny"
          onClick={(event) => {
            event.stopPropagation();
            props.onAllow(row.workspaceRelPath);
          }}
        >
          Allow
        </button>
      ) : null}
    </div>
  );
});

function TriCheckbox(props: {
  state: CheckState;
  label: string;
  onToggle: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current !== null) {
      ref.current.indeterminate = props.state === 'indeterminate';
    }
  }, [props.state]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="check"
      checked={props.state === 'checked'}
      aria-label={props.label}
      onClick={(event) => {
        event.stopPropagation();
      }}
      onChange={() => {
        props.onToggle();
      }}
    />
  );
}
