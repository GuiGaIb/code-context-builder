import { useEffect, useRef, useState } from 'react';
import { normalizePartMaxKB } from '@ccb/core/guards';
import { KB_MULTI_ROOT_MESSAGE } from '@ccb/core/knowledgeBase';
import {
  BUILT_IN_TASK_TEMPLATES,
  getTaskTemplateDefinition,
  parseTaskTemplateId,
  type BuiltInTaskTemplateId,
} from '@ccb/core/taskTemplates';
import type { OutputFormat } from '@ccb/core/types';
import type {
  ContextPreset,
  KnowledgeBaseSummary,
  PresetMode,
  PresetScope,
  WorkspaceScopeOption,
} from '@ccb/core/protocol';
import { Badge } from './ui/Badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/DropdownMenu';
import { Popover, PopoverContent, PopoverTrigger } from './ui/Popover';
import { Tooltip } from './ui/Tooltip';

interface ScrubRow {
  id: number;
  from: string;
  to: string;
}

let nextScrubRowId = 1;

function allocateScrubRow(from: string, to: string): ScrubRow {
  const row = { id: nextScrubRowId, from, to };
  nextScrubRowId += 1;
  return row;
}

interface AppHeaderProps {
  title: string;
  preamble: string;
  taskTemplateId: BuiltInTaskTemplateId;
  taskCustomText: string;
  scrubReplacements: Readonly<Record<string, string>>;
  /** Workspace-configured rules. An emptied session passes `{}` so these do not come back. */
  workspaceScrubReplacements?: Readonly<Record<string, string>>;
  overviewOpen: boolean;
  onOverviewOpenChange: (open: boolean) => void;
  presetMode: PresetMode;
  partCount: number;
  presets: readonly ContextPreset[];
  canSavePreset: boolean;
  activePresetName?: string;
  activePresetScope?: PresetScope;
  presetDirty?: boolean;
  outputFormat: OutputFormat;
  targetPartMaxKB: number;
  onTitle: (title: string) => void;
  onPreamble: (preamble: string) => void;
  onTaskTemplate: (templateId: BuiltInTaskTemplateId) => void;
  onTaskCustomText: (text: string) => void;
  onScrubReplacements: (
    replacements: Record<string, string> | undefined,
  ) => void;
  onPresetMode: (mode: PresetMode) => void;
  onFormat: (format: OutputFormat) => void;
  onTargetPartMaxKB: (value: number) => void;
  onApplyPreset: (preset: ContextPreset) => void;
  onRevertPreset?: () => void;
  onUpdatePreset: () => void;
  onSavePresetAs: () => void;
  onDeleteActivePreset: () => void;
  onMigrateLegacy: () => void;
  onOpenSettings?: () => void;
  workspaceScopes?: readonly WorkspaceScopeOption[];
  activeWorkspaceScopeId?: string;
  onSelectWorkspaceScope?: (scopeId: string) => void;
  kbSupported: boolean;
  knowledgeBases: readonly KnowledgeBaseSummary[];
  canSaveKbDescriptions: boolean;
  onApplyKbSummaries: (kbDir?: string) => void;
  onSaveKbDescriptions: () => void;
}

export function AppHeader(props: AppHeaderProps) {
  const [budgetInput, setBudgetInput] = useState(() =>
    String(props.targetPartMaxKB),
  );
  const lastCommittedBudget = useRef(props.targetPartMaxKB);
  const [scrubRows, setScrubRows] = useState<ScrubRow[]>(() =>
    toScrubRows(props.scrubReplacements),
  );
  const [settingsPopoverOpen, setSettingsPopoverOpen] = useState(false);
  useEffect(() => {
    lastCommittedBudget.current = props.targetPartMaxKB;
    setBudgetInput(String(props.targetPartMaxKB));
  }, [props.targetPartMaxKB]);

  function commitBudgetInput(raw: string): void {
    const result = commitPartMaxKBInput(raw, lastCommittedBudget.current);
    setBudgetInput(result.display);
    if (result.next !== undefined) {
      lastCommittedBudget.current = result.next;
      props.onTargetPartMaxKB(result.next);
    }
  }
  useEffect(() => {
    setScrubRows((current) => {
      const incoming = toScrubRows(props.scrubReplacements);
      const currentClean = toScrubRows(fromScrubRows(current));
      if (
        currentClean.length === incoming.length &&
        currentClean.every(
          (row, idx) =>
            row.from === incoming[idx]?.from && row.to === incoming[idx]?.to,
        )
      ) {
        return current;
      }
      return incoming;
    });
  }, [props.scrubReplacements]);

  const hasOverview =
    props.preamble.trim().length > 0 || props.taskTemplateId !== 'none';
  const activeScrubCount = Object.entries(props.scrubReplacements).filter(
    ([needle, replacement]) =>
      needle.trim().length >= 2 && needle.trim() !== replacement,
  ).length;
  const activeName = props.activePresetName?.trim() ?? '';
  const hasActivePreset =
    activeName !== '' && props.activePresetScope !== undefined;
  const sharedPresets = props.presets.filter(
    (preset) => preset.scope === 'shared',
  );
  const localPresets = props.presets.filter(
    (preset) => preset.scope === 'local',
  );
  const seenSharedNames = new Set<string>();
  const duplicateSharedNames = new Set<string>();
  for (const preset of sharedPresets) {
    if (seenSharedNames.has(preset.name)) {
      duplicateSharedNames.add(preset.name);
    } else {
      seenSharedNames.add(preset.name);
    }
  }
  const taskBody =
    props.taskTemplateId === 'none'
      ? ''
      : props.taskCustomText !== ''
        ? props.taskCustomText
        : (getTaskTemplateDefinition(props.taskTemplateId)?.body ?? '');

  const commitScrubRows = (nextRows: ScrubRow[]): void => {
    setScrubRows(nextRows);
    const map = fromScrubRows(nextRows);
    if (Object.keys(map).length > 0) {
      props.onScrubReplacements(map);
      return;
    }
    const configured = props.workspaceScrubReplacements;
    const hasWorkspaceRules =
      configured !== undefined && Object.keys(configured).length > 0;
    props.onScrubReplacements(hasWorkspaceRules ? {} : undefined);
  };

  return (
    <header className="app-header">
      <div className="app-header-left">
        {(props.workspaceScopes?.length ?? 0) > 1 ? (
          <WorkspaceScopeMenu
            scopes={props.workspaceScopes ?? []}
            activeId={props.activeWorkspaceScopeId ?? ''}
            onSelect={props.onSelectWorkspaceScope}
          />
        ) : null}
        <input
          className="title-input"
          aria-label="Document title"
          value={props.title}
          onChange={(event) => props.onTitle(event.target.value)}
        />
        <Popover
          open={props.overviewOpen}
          onOpenChange={props.onOverviewOpenChange}
        >
          <Tooltip content="Document overview and task instructions rendered in the bundle">
            <PopoverTrigger asChild>
              <button
                type="button"
                className={`header-trigger${hasOverview ? ' has-indicator' : ''}`}
                aria-expanded={props.overviewOpen}
              >
                <span className="codicon codicon-note" aria-hidden="true" />
                {hasOverview ? 'Overview' : '+ Overview'}
              </button>
            </PopoverTrigger>
          </Tooltip>
          <PopoverContent align="start" style={{ width: '360px' }}>
            <div className="popover-field">
              <span className="popover-field-label">
                Document Overview (Prompt Preamble)
              </span>
              <textarea
                aria-label="Document overview"
                rows={4}
                placeholder="Optional architectural summary or context notes rendered below # Title..."
                value={props.preamble}
                onChange={(event) => props.onPreamble(event.target.value)}
              />
            </div>
            <div className="popover-field">
              <label
                className="popover-field-label"
                htmlFor="task-template-select"
              >
                Task / Prompt Instructions
              </label>
              <select
                id="task-template-select"
                aria-label="Task template"
                value={props.taskTemplateId}
                onChange={(event) => {
                  const parsed = parseTaskTemplateId(event.target.value);
                  if (parsed !== undefined) {
                    props.onTaskTemplate(parsed);
                  }
                }}
              >
                <option value="none">None</option>
                {BUILT_IN_TASK_TEMPLATES.map((template) => (
                  <option key={template.id} value={template.id}>
                    {template.label}
                  </option>
                ))}
                <option value="custom">Custom Instructions</option>
              </select>
            </div>
            {props.taskTemplateId !== 'none' ? (
              <div className="popover-field">
                <textarea
                  aria-label="Task instructions text"
                  rows={3}
                  placeholder="Enter instructions appended at the end of the bundle..."
                  value={taskBody}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (
                      props.taskTemplateId !== 'none' &&
                      props.taskTemplateId !== 'custom'
                    ) {
                      props.onTaskTemplate('custom');
                    }
                    props.onTaskCustomText(next);
                  }}
                />
              </div>
            ) : null}
          </PopoverContent>
        </Popover>
      </div>

      <div className="app-header-right">
        <div className="mode-switcher" role="group" aria-label="Context mode">
          <button
            type="button"
            aria-pressed={props.presetMode === 'standalone'}
            onClick={() => props.onPresetMode('standalone')}
          >
            Standalone
          </button>
          <button
            type="button"
            aria-pressed={props.presetMode === 'split'}
            onClick={() => props.onPresetMode('split')}
          >
            Split Parts ({Math.max(1, props.partCount)})
          </button>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="header-trigger"
              aria-label="Presets menu"
            >
              <span className="codicon codicon-bookmark" aria-hidden="true" />
              <span>
                {hasActivePreset ? `Preset: ${activeName}` : 'Presets'}
              </span>
              {hasActivePreset && props.presetDirty ? (
                <span
                  className="preset-dirty-dot"
                  title="Modified since loading preset"
                  aria-label="Unsaved preset changes"
                >
                  •
                </span>
              ) : null}
              {hasActivePreset ? (
                <Badge tone="neutral">
                  {props.activePresetScope === 'local' ? 'Local' : 'YAML'}
                </Badge>
              ) : null}
              <span
                className="codicon codicon-chevron-down"
                aria-hidden="true"
              />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              disabled={!hasActivePreset || !props.canSavePreset}
              onSelect={props.onUpdatePreset}
            >
              <span>Save Active Preset</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!props.presetDirty || !props.onRevertPreset}
              onSelect={() => props.onRevertPreset?.()}
            >
              <span>Revert to Saved Preset</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!props.canSavePreset}
              onSelect={props.onSavePresetAs}
            >
              <span>Save As...</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!hasActivePreset}
              onSelect={props.onDeleteActivePreset}
            >
              <span>Delete Active Preset</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={props.onMigrateLegacy}>
              <span>Migrate Legacy JSON...</span>
            </DropdownMenuItem>

            {sharedPresets.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Shared (*.ctx.yaml)</DropdownMenuLabel>
                {sharedPresets.map((preset) => (
                  <DropdownMenuItem
                    key={`${preset.ownerFolderKey ?? ''}:${preset.filePath ?? `shared:${preset.name}`}`}
                    onSelect={() => props.onApplyPreset(preset)}
                  >
                    <span>{preset.name}</span>
                    {duplicateSharedNames.has(preset.name) &&
                    preset.filePath !== undefined ? (
                      <span className="preset-path-hint">
                        {preset.ownerAlias !== undefined
                          ? `${preset.ownerAlias}/${parentDirectory(preset.filePath)}`
                          : parentDirectory(preset.filePath)}
                      </span>
                    ) : preset.ownerAlias !== undefined ? (
                      <span className="preset-path-hint">
                        {preset.ownerAlias}
                      </span>
                    ) : null}
                    {preset.mode === 'split' ? (
                      <Badge tone="part">{preset.parts?.length ?? 0}p</Badge>
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </>
            ) : null}

            {localPresets.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Local (Workspace)</DropdownMenuLabel>
                {localPresets.map((preset) => (
                  <DropdownMenuItem
                    key={`local:${preset.name}`}
                    onSelect={() => props.onApplyPreset(preset)}
                  >
                    <span>{preset.name}</span>
                    {preset.mode === 'split' ? (
                      <Badge tone="part">{preset.parts?.length ?? 0}p</Badge>
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>

        <KnowledgeBaseMenu
          kbSupported={props.kbSupported}
          knowledgeBases={props.knowledgeBases}
          canSaveKbDescriptions={props.canSaveKbDescriptions}
          onApplyKbSummaries={props.onApplyKbSummaries}
          onSaveKbDescriptions={props.onSaveKbDescriptions}
        />

        <Popover
          open={settingsPopoverOpen}
          onOpenChange={setSettingsPopoverOpen}
        >
          <Tooltip content="Output format, split part budget, and client/name scrubbing">
            <PopoverTrigger asChild>
              <button
                type="button"
                className="header-trigger"
                aria-label="Format and settings"
              >
                <span
                  className="codicon codicon-settings-gear"
                  aria-hidden="true"
                />
                <span>{props.outputFormat === 'xml' ? 'XML' : 'MD'}</span>
                {props.presetMode === 'split' ? (
                  <Badge tone="neutral">{props.targetPartMaxKB} KB</Badge>
                ) : null}
                {activeScrubCount > 0 ? (
                  <Badge tone="accent">{activeScrubCount} scrub</Badge>
                ) : null}
              </button>
            </PopoverTrigger>
          </Tooltip>
          <PopoverContent align="end" style={{ width: '310px' }}>
            <div className="popover-field">
              <span className="popover-field-label">Output Format</span>
              <div
                className="segmented"
                role="group"
                aria-label="Output format"
              >
                <button
                  type="button"
                  aria-pressed={props.outputFormat === 'markdown'}
                  onClick={() => props.onFormat('markdown')}
                >
                  Markdown
                </button>
                <button
                  type="button"
                  aria-pressed={props.outputFormat === 'xml'}
                  onClick={() => props.onFormat('xml')}
                >
                  XML
                </button>
              </div>
            </div>
            <div className="popover-field">
              <label
                className="popover-field-label"
                htmlFor="target-part-max-kb"
              >
                Target Part Max KB (Split / Auto-Pack)
              </label>
              <input
                id="target-part-max-kb"
                type="number"
                min={1}
                step={10}
                value={budgetInput}
                onChange={(event) => {
                  setBudgetInput(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    commitBudgetInput(event.currentTarget.value);
                  }
                }}
                onBlur={(event) => {
                  commitBudgetInput(event.currentTarget.value);
                }}
              />
            </div>

            <div className="popover-field">
              <div className="scrub-header">
                <span className="popover-field-label">
                  Client / Name Scrubbing
                </span>
                <button
                  type="button"
                  className="tiny"
                  onClick={() =>
                    setScrubRows((current) => [
                      ...current,
                      allocateScrubRow('', ''),
                    ])
                  }
                >
                  + Add Rule
                </button>
              </div>
              {scrubRows.length === 0 ? (
                <span className="hint">
                  Replace client, org, or domain names across paths, trees,
                  notes, and code.
                </span>
              ) : (
                <div className="scrub-rows">
                  {scrubRows.map((row, index) => (
                    <div key={row.id} className="scrub-row">
                      <input
                        type="text"
                        aria-label={`Scrub target ${index + 1}`}
                        placeholder="ClientName"
                        value={row.from}
                        onChange={(event) => {
                          const next = scrubRows.map((entry, idx) =>
                            idx === index
                              ? { ...entry, from: event.target.value }
                              : entry,
                          );
                          commitScrubRows(next);
                        }}
                      />
                      <span aria-hidden="true">→</span>
                      <input
                        type="text"
                        aria-label={`Scrub replacement ${index + 1}`}
                        placeholder="ClientOrg"
                        value={row.to}
                        onChange={(event) => {
                          const next = scrubRows.map((entry, idx) =>
                            idx === index
                              ? { ...entry, to: event.target.value }
                              : entry,
                          );
                          commitScrubRows(next);
                        }}
                      />
                      <button
                        type="button"
                        className="icon-btn-sm"
                        aria-label={`Remove scrub rule ${index + 1}`}
                        onClick={() =>
                          commitScrubRows(
                            scrubRows.filter((_, idx) => idx !== index),
                          )
                        }
                      >
                        <span
                          className="codicon codicon-close"
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {props.onOpenSettings ? (
              <div className="popover-footer">
                <button
                  type="button"
                  className="popover-footer-btn"
                  onClick={() => {
                    setSettingsPopoverOpen(false);
                    props.onOpenSettings?.();
                  }}
                >
                  <span
                    className="codicon codicon-settings-gear"
                    aria-hidden="true"
                  />
                  <span>Manage Extension Settings...</span>
                </button>
              </div>
            ) : null}
          </PopoverContent>
        </Popover>
      </div>
    </header>
  );
}

function KnowledgeBaseMenu(props: {
  kbSupported: boolean;
  knowledgeBases: readonly KnowledgeBaseSummary[];
  canSaveKbDescriptions: boolean;
  onApplyKbSummaries: (kbDir?: string) => void;
  onSaveKbDescriptions: () => void;
}) {
  if (!props.kbSupported) {
    return (
      <Tooltip content={KB_MULTI_ROOT_MESSAGE}>
        <span>
          <button
            type="button"
            className="header-trigger"
            aria-label="Knowledge Bases"
            disabled
          >
            <span className="codicon codicon-book" aria-hidden="true" />
            <span>KB</span>
            <span className="codicon codicon-chevron-down" aria-hidden="true" />
          </button>
        </span>
      </Tooltip>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="header-trigger"
          aria-label="Knowledge Bases menu"
        >
          <span className="codicon codicon-book" aria-hidden="true" />
          <span>KB</span>
          {props.knowledgeBases.length > 0 ? (
            <Badge tone="neutral">{props.knowledgeBases.length}</Badge>
          ) : null}
          <span className="codicon codicon-chevron-down" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          disabled={props.knowledgeBases.length === 0}
          onSelect={() => props.onApplyKbSummaries()}
        >
          <span>Apply KB Summaries...</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!props.canSaveKbDescriptions}
          title={
            props.canSaveKbDescriptions
              ? undefined
              : 'Switch one or more files to Custom Description mode first'
          }
          onSelect={props.onSaveKbDescriptions}
        >
          <span>Save Descriptions to KB...</span>
        </DropdownMenuItem>
        {props.knowledgeBases.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Knowledge Bases</DropdownMenuLabel>
            {props.knowledgeBases.map((kb) => (
              <DropdownMenuItem
                key={kb.kbDir}
                onSelect={() => props.onApplyKbSummaries(kb.kbDir)}
              >
                <span>{kb.name}</span>
                <span className="preset-path-hint">{kb.kbDir}</span>
                {kb.staleCount > 0 ? (
                  <Badge tone="warning">{kb.staleCount} stale</Badge>
                ) : null}
              </DropdownMenuItem>
            ))}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function WorkspaceScopeMenu(props: {
  scopes: readonly WorkspaceScopeOption[];
  activeId: string;
  onSelect?: (scopeId: string) => void;
}) {
  const active =
    props.scopes.find((scope) => scope.id === props.activeId) ??
    props.scopes[0];
  const [all, ...folders] = props.scopes;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="header-trigger"
          aria-label="Workspace scope"
        >
          <span className="codicon codicon-root-folder" aria-hidden="true" />
          <span>{active?.label ?? 'Workspace'}</span>
          <span className="codicon codicon-chevron-down" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {all !== undefined ? (
          <DropdownMenuItem
            onSelect={() => {
              if (all.id !== props.activeId) {
                props.onSelect?.(all.id);
              }
            }}
          >
            <ScopeCheck active={all.id === props.activeId} />
            <span>{all.label}</span>
          </DropdownMenuItem>
        ) : null}
        {folders.length > 0 ? <DropdownMenuSeparator /> : null}
        {folders.map((scope) => (
          <DropdownMenuItem
            key={scope.id}
            onSelect={() => {
              if (scope.id !== props.activeId) {
                props.onSelect?.(scope.id);
              }
            }}
          >
            <ScopeCheck active={scope.id === props.activeId} />
            <span>{scope.label}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ScopeCheck(props: { active: boolean }) {
  return (
    <span
      className="codicon codicon-check"
      aria-hidden="true"
      style={{ visibility: props.active ? 'visible' : 'hidden' }}
    />
  );
}

function toScrubRows(
  replacements: Readonly<Record<string, string>>,
): ScrubRow[] {
  return Object.entries(replacements).map(([from, to]) =>
    allocateScrubRow(from, to),
  );
}

function fromScrubRows(rows: readonly ScrubRow[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const row of rows) {
    const key = row.from.trim();
    if (key === '') {
      continue;
    }
    result[key] = row.to;
  }
  return result;
}

function parentDirectory(filePath: string): string {
  const slash = filePath.lastIndexOf('/');
  return slash === -1 ? filePath : filePath.slice(0, slash);
}

/** Validate and commit a split-part budget input on blur or Enter. */
export function commitPartMaxKBInput(
  raw: string,
  current: number,
): { display: string; next?: number } {
  const trimmed = raw.trim();
  const normalized =
    trimmed === '' ? undefined : normalizePartMaxKB(Number(trimmed));
  if (normalized === undefined) {
    return { display: String(current) };
  }
  return normalized === current
    ? { display: String(normalized) }
    : { display: String(normalized), next: normalized };
}
