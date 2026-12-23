import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GlobRulePreview } from '@ccb/core/globPreview';
import {
  SETTINGS_CATALOG,
  SETTINGS_CATEGORIES,
  type SettingCatalogEntry,
  type SettingsCategoryId,
} from '@ccb/core/settingsCatalog';
import type {
  InspectedSettingValue,
  SettingsHostToWebviewMessage,
  SettingsQuickActionId,
  SettingsScopeTab,
  SettingsStatePayload,
  SettingsWebviewToHostMessage,
} from '@ccb/core/settingsProtocol';
import { GlobMapEditor } from './components/settings/GlobMapEditor';
import { RegexListEditor } from './components/settings/RegexListEditor';
import { ToggleSwitch } from './components/settings/ToggleSwitch';
import { vscode } from './vscode';
import './styles/settings.css';

interface GlobPreviewState {
  rules: readonly GlobRulePreview[];
  totalScannedPaths: number;
}

interface LimitPreset {
  id: string;
  label: string;
  subtitle: string;
  values: {
    fileSoftLimitKB: number;
    fileHardLimitKB: number;
    totalSoftLimitKB: number;
    totalHardLimitKB: number;
  };
}

const SIZE_LIMIT_PRESETS: readonly LimitPreset[] = [
  {
    id: 'agent-slice',
    label: 'Agent Slice',
    subtitle: '32k / Compact (40 / 120 / 96 / 256 KB)',
    values: {
      fileSoftLimitKB: 40,
      fileHardLimitKB: 120,
      totalSoftLimitKB: 96,
      totalHardLimitKB: 256,
    },
  },
  {
    id: 'web-chat',
    label: 'Web Chat Upload',
    subtitle: '190 KB Split Friendly (80 / 250 / 190 / 2048 KB)',
    values: {
      fileSoftLimitKB: 80,
      fileHardLimitKB: 250,
      totalSoftLimitKB: 190,
      totalHardLimitKB: 2048,
    },
  },
  {
    id: 'large-review',
    label: 'Large Architectural Review',
    subtitle: 'High Budget (150 / 500 / 512 / 4096 KB)',
    values: {
      fileSoftLimitKB: 150,
      fileHardLimitKB: 500,
      totalSoftLimitKB: 512,
      totalHardLimitKB: 4096,
    },
  },
];

interface QuickActionRowDef {
  category: SettingsCategoryId;
  title: string;
  description: string;
  buttonLabel: string;
  icon: string;
  action: SettingsQuickActionId;
}

const QUICK_ACTION_ROWS: readonly QuickActionRowDef[] = [
  {
    category: 'security',
    title: 'Egress Audit Log',
    description:
      'Open the local SHA-256 egress log stored in VS Code workspace storage.',
    buttonLabel: 'Open Audit Log',
    icon: 'codicon-output',
    action: 'openEgressLog',
  },
  {
    category: 'presets',
    title: 'Legacy .vscode/code-context-presets.json',
    description: 'Convert legacy JSON presets into shareable *.ctx.yaml files.',
    buttonLabel: 'Migrate to YAML',
    icon: 'codicon-arrow-swap',
    action: 'migrateLegacyPresets',
  },
  {
    category: 'presets',
    title: 'Legacy .code-context/ Folder',
    description:
      'Move presets and snapshots from .code-context/ into .ccb/presets and .ccb/snapshots.',
    buttonLabel: 'Move Legacy .code-context/ Files to .ccb/...',
    icon: 'codicon-folder-opened',
    action: 'migrateCodeContextDir',
  },
  {
    category: 'mcp',
    title: 'IDE MCP JSON Config',
    description:
      'Copy the loopback MCP server JSON snippet for Cursor, VS Code, or Windsurf.',
    buttonLabel: 'Copy MCP Config',
    icon: 'codicon-copy',
    action: 'copyMcpConfig',
  },
  {
    category: 'mcp',
    title: 'Claude Code Terminal Attach',
    description:
      'Copy the `claude mcp add` CLI command for the active local server.',
    buttonLabel: 'Copy CLI Command',
    icon: 'codicon-terminal',
    action: 'copyMcpCli',
  },
  {
    category: 'mcp',
    title: 'Workspace Agent Skills (SKILL.md & Rules)',
    description:
      'Install workspace agent skills and slash commands for your AI coding assistant.',
    buttonLabel: 'Install Skills...',
    icon: 'codicon-sparkle',
    action: 'installWorkspaceSkills',
  },
  {
    category: 'mcp',
    title: 'Loopback MCP Server',
    description:
      'Restart the local 127.0.0.1 MCP server and refresh IDE registration.',
    buttonLabel: 'Restart Server',
    icon: 'codicon-debug-restart',
    action: 'restartMcpServer',
  },
];

function postSettings(message: SettingsWebviewToHostMessage): void {
  vscode.postMessage(message);
}

let previewRequestCounter = 1;

export function SettingsApp() {
  const [payload, setPayload] = useState<SettingsStatePayload | undefined>(
    undefined,
  );
  const [activeCategory, setActiveCategory] =
    useState<SettingsCategoryId>('general');
  const [activeScope, setActiveScope] = useState<SettingsScopeTab>('user');
  const [searchQuery, setSearchQuery] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | undefined>(
    undefined,
  );
  const [globPreviews, setGlobPreviews] = useState<
    Record<string, GlobPreviewState>
  >({});
  const latestRequestIdsRef = useRef<Record<string, string>>({});
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent<SettingsHostToWebviewMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') {
        return;
      }
      switch (msg.type) {
        case 'SETTINGS_STATE': {
          setPayload(msg.payload);
          setErrorMessage(undefined);
          if (!msg.payload.hasWorkspace) {
            setActiveScope('user');
          }
          break;
        }
        case 'GLOB_PREVIEW_RESULT': {
          if (latestRequestIdsRef.current[msg.settingKey] === msg.requestId) {
            setGlobPreviews((prev) => ({
              ...prev,
              [msg.settingKey]: {
                rules: msg.rules,
                totalScannedPaths: msg.totalScannedPaths,
              },
            }));
          }
          break;
        }
        case 'SETTINGS_ERROR': {
          setErrorMessage(msg.message);
          break;
        }
      }
    };
    window.addEventListener('message', onMessage);
    postSettings({ type: 'SETTINGS_READY' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Ctrl+F / Cmd+F focuses the search box; Escape clears when focused.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const workspaceOverrideCount = useMemo(() => {
    if (!payload) {
      return 0;
    }
    return Object.values(payload.settings).filter(
      (item) => item.hasWorkspaceOverride,
    ).length;
  }, [payload]);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;

  const visibleEntries = useMemo(() => {
    if (!isSearching) {
      return SETTINGS_CATALOG.filter(
        (entry) => entry.category === activeCategory,
      );
    }
    return SETTINGS_CATALOG.filter((entry) => {
      const haystack =
        `${entry.title} ${entry.description} ${entry.key} ${entry.fullId} ${entry.groupTitle}`.toLowerCase();
      return haystack.includes(trimmedQuery);
    });
  }, [activeCategory, isSearching, trimmedQuery]);

  const groupedEntries = useMemo(() => {
    const groups: { title: string; entries: SettingCatalogEntry[] }[] = [];
    const byTitle = new Map<string, SettingCatalogEntry[]>();
    for (const entry of visibleEntries) {
      let bucket = byTitle.get(entry.groupTitle);
      if (!bucket) {
        bucket = [];
        byTitle.set(entry.groupTitle, bucket);
        groups.push({ title: entry.groupTitle, entries: bucket });
      }
      bucket.push(entry);
    }
    return groups;
  }, [visibleEntries]);

  const handleUpdateSetting = useCallback(
    (key: string, value: unknown) => {
      setErrorMessage(undefined);
      postSettings({ type: 'UPDATE_SETTING', scope: activeScope, key, value });
    },
    [activeScope],
  );

  const handleResetSetting = useCallback(
    (key: string) => {
      setErrorMessage(undefined);
      postSettings({ type: 'RESET_SETTING', scope: activeScope, key });
    },
    [activeScope],
  );

  const handleRequestPreview = useCallback(
    (
      settingKey: string,
      patterns: string[],
      targetKind: 'files' | 'directories',
    ) => {
      const requestId = `req-${previewRequestCounter}`;
      previewRequestCounter += 1;
      latestRequestIdsRef.current[settingKey] = requestId;
      postSettings({
        type: 'PREVIEW_GLOB_RULES',
        requestId,
        settingKey,
        patterns,
        targetKind,
      });
    },
    [],
  );

  const applyLimitPreset = useCallback(
    (preset: LimitPreset) => {
      setErrorMessage(undefined);
      postSettings({
        type: 'UPDATE_SETTINGS',
        scope: activeScope,
        updates: Object.entries(preset.values).map(([key, value]) => ({
          key,
          value,
        })),
      });
    },
    [activeScope],
  );

  const activeCategoryMeta =
    SETTINGS_CATEGORIES.find((category) => category.id === activeCategory) ??
    SETTINGS_CATEGORIES[0]!;

  const categoryQuickActions = isSearching
    ? []
    : QUICK_ACTION_ROWS.filter((row) => row.category === activeCategory);

  return (
    <div className="settings-layout">
      <aside className="settings-sidebar" aria-label="Settings categories">
        <div className="settings-sidebar-header">
          <div className="settings-brand">
            <span
              className="codicon codicon-settings-gear"
              aria-hidden="true"
            />
            <span>Code Context Settings</span>
          </div>
          <div className="settings-search-box">
            <span className="codicon codicon-search" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              aria-label="Search settings"
              placeholder="Search settings..."
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && searchQuery.length > 0) {
                  event.preventDefault();
                  setSearchQuery('');
                }
              }}
            />
            {searchQuery.length > 0 ? (
              <button
                type="button"
                className="settings-search-clear"
                aria-label="Clear search"
                onClick={() => setSearchQuery('')}
              >
                <span className="codicon codicon-close" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <nav className="settings-nav">
          {SETTINGS_CATEGORIES.map((category) => {
            const isActive = !isSearching && activeCategory === category.id;
            return (
              <button
                key={category.id}
                type="button"
                className={`settings-nav-item ${isActive ? 'is-active' : ''}`}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => {
                  setSearchQuery('');
                  setActiveCategory(category.id);
                }}
              >
                <span
                  className={`codicon ${category.icon}`}
                  aria-hidden="true"
                />
                <span>{category.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="settings-sidebar-footer">
          <button
            type="button"
            className="settings-json-link"
            onClick={() =>
              postSettings({ type: 'OPEN_SETTINGS_JSON', scope: activeScope })
            }
          >
            <span className="codicon codicon-json" aria-hidden="true" />
            <span>Open settings.json ↗</span>
          </button>
        </div>
      </aside>

      <main className="settings-main">
        <header className="settings-sticky-header">
          <div className="settings-sticky-header-inner">
            <div className="settings-heading-group">
              <h1>
                {isSearching
                  ? `Search Results (${visibleEntries.length})`
                  : activeCategoryMeta.label}
              </h1>
              {payload?.hasWorkspace && activeScope === 'workspace' ? (
                <span
                  className="settings-workspace-chip"
                  title={payload.workspaceLabel}
                >
                  <span className="codicon codicon-folder" aria-hidden="true" />
                  <span>{payload.workspaceLabel}</span>
                </span>
              ) : null}
            </div>

            <div
              className="settings-scope-tabs"
              role="tablist"
              aria-label="Settings scope"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeScope === 'user'}
                className={`settings-scope-tab ${activeScope === 'user' ? 'is-active' : ''}`}
                onClick={() => setActiveScope('user')}
              >
                User
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeScope === 'workspace'}
                disabled={!payload?.hasWorkspace}
                title={
                  payload?.hasWorkspace
                    ? `Configure settings for ${payload.workspaceLabel}`
                    : 'Open a folder or workspace to configure Workspace settings'
                }
                className={`settings-scope-tab ${activeScope === 'workspace' ? 'is-active' : ''}`}
                onClick={() => {
                  if (payload?.hasWorkspace) {
                    setActiveScope('workspace');
                  }
                }}
              >
                <span>Workspace</span>
                {workspaceOverrideCount > 0 ? (
                  <span className="settings-scope-count">
                    • {workspaceOverrideCount}
                  </span>
                ) : null}
              </button>
            </div>
          </div>
        </header>

        <div className="settings-content">
          {errorMessage ? (
            <div className="settings-error-banner" role="alert">
              <span className="codicon codicon-error" aria-hidden="true" />
              <span>{errorMessage}</span>
              <button
                type="button"
                className="setting-icon-btn"
                aria-label="Dismiss error"
                onClick={() => setErrorMessage(undefined)}
              >
                <span className="codicon codicon-close" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {!payload ? (
            <div className="settings-loading">Loading settings...</div>
          ) : (
            <>
              {!isSearching && activeCategory === 'limits' ? (
                <section
                  className="settings-preset-bar"
                  aria-label="Quick size limit presets"
                >
                  <div className="settings-preset-bar-label">
                    Quick Budget Presets
                  </div>
                  <div className="settings-preset-grid">
                    {SIZE_LIMIT_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className="settings-preset-card"
                        onClick={() => applyLimitPreset(preset)}
                      >
                        <span className="settings-preset-title">
                          {preset.label}
                        </span>
                        <span className="settings-preset-subtitle">
                          {preset.subtitle}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              ) : null}

              {groupedEntries.length === 0 ? (
                <div className="settings-empty-search">
                  No settings match &ldquo;{searchQuery}&rdquo;.
                </div>
              ) : (
                groupedEntries.map((group) => (
                  <section key={group.title} className="settings-section">
                    <h2 className="settings-group-title">{group.title}</h2>
                    <div className="settings-card">
                      {group.entries.map((entry) => {
                        const inspected = payload.settings[entry.key];
                        if (!inspected) {
                          return null;
                        }
                        return (
                          <SettingRow
                            key={entry.key}
                            entry={entry}
                            inspected={inspected}
                            activeScope={activeScope}
                            hasWorkspace={payload.hasWorkspace}
                            isTrusted={payload.isTrusted}
                            preview={globPreviews[entry.key]}
                            onUpdate={handleUpdateSetting}
                            onReset={handleResetSetting}
                            onSwitchScope={setActiveScope}
                            onRequestPreview={handleRequestPreview}
                          />
                        );
                      })}
                    </div>
                  </section>
                ))
              )}

              {categoryQuickActions.length > 0 ? (
                <section className="settings-section">
                  <h2 className="settings-group-title">Actions</h2>
                  <div className="settings-card">
                    {categoryQuickActions.map((row) => (
                      <div key={row.action} className="setting-row">
                        <div className="setting-row-header">
                          <div className="setting-row-info">
                            <div className="setting-title">{row.title}</div>
                            <div className="setting-description">
                              {row.description}
                            </div>
                          </div>
                          <div className="setting-row-control">
                            <button
                              type="button"
                              className="setting-action-btn"
                              onClick={() =>
                                postSettings({
                                  type: 'RUN_QUICK_ACTION',
                                  action: row.action,
                                })
                              }
                            >
                              <span
                                className={`codicon ${row.icon}`}
                                aria-hidden="true"
                              />
                              <span>{row.buttonLabel}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}
            </>
          )}
        </div>
      </main>
    </div>
  );
}

interface SettingRowProps {
  entry: SettingCatalogEntry;
  inspected: InspectedSettingValue;
  activeScope: SettingsScopeTab;
  hasWorkspace: boolean;
  isTrusted: boolean;
  preview?: GlobPreviewState;
  onUpdate: (key: string, value: unknown) => void;
  onReset: (key: string) => void;
  onSwitchScope: (scope: SettingsScopeTab) => void;
  onRequestPreview: (
    settingKey: string,
    patterns: string[],
    targetKind: 'files' | 'directories',
  ) => void;
}

function SettingRow(props: SettingRowProps) {
  const { entry, inspected, activeScope } = props;
  const isWorkspace = activeScope === 'workspace';
  const disabledByMachineScope = isWorkspace && entry.isMachineScoped;
  const disabledByUntrusted =
    isWorkspace &&
    !disabledByMachineScope &&
    !props.isTrusted &&
    entry.isRestrictedInUntrusted;
  const isDisabled = disabledByMachineScope || disabledByUntrusted;

  const hasOverride = isWorkspace
    ? inspected.hasWorkspaceOverride
    : inspected.hasUserOverride;
  const effectiveValue = isWorkspace
    ? inspected.effectiveWorkspaceValue
    : inspected.effectiveUserValue;
  const isInheritedInWorkspace = isWorkspace && !inspected.hasWorkspaceOverride;

  const isStackedControl =
    entry.control === 'globStringMap' ||
    entry.control === 'stringMap' ||
    entry.control === 'regexList' ||
    entry.control === 'directoryList';

  return (
    <div className={`setting-row ${isDisabled ? 'is-scope-disabled' : ''}`}>
      <div className="setting-row-header">
        <div className="setting-row-info">
          <div className="setting-title-line">
            <span className="setting-title">{entry.title}</span>
            {hasOverride && !isDisabled ? (
              <span className="setting-override-indicator">
                <span
                  className="setting-override-dot"
                  title="Modified in this scope"
                />
                <button
                  type="button"
                  className="setting-reset-link"
                  onClick={() => props.onReset(entry.key)}
                >
                  Reset
                </button>
              </span>
            ) : null}
          </div>
          <div className="setting-description">{entry.description}</div>

          {disabledByMachineScope ? (
            <div className="setting-disabled-reason" role="note">
              <span className="codicon codicon-lock" aria-hidden="true" />
              <span>
                User-level setting only (<code>scope: machine</code>) — cannot
                be overridden per workspace.
              </span>
              <button
                type="button"
                className="setting-inline-link"
                onClick={() => props.onSwitchScope('user')}
              >
                Edit in User Settings →
              </button>
            </div>
          ) : null}

          {disabledByUntrusted ? (
            <div className="setting-disabled-reason is-untrusted" role="note">
              <span className="codicon codicon-shield" aria-hidden="true" />
              <span>
                Disabled because this workspace is Untrusted. Grant Workspace
                Trust in VS Code/Cursor to edit security and MCP settings.
              </span>
            </div>
          ) : null}
        </div>

        {!isStackedControl ? (
          <div className="setting-row-control">
            <InlineControl
              entry={entry}
              value={effectiveValue}
              disabled={isDisabled}
              onChange={(next) => props.onUpdate(entry.key, next)}
            />
          </div>
        ) : null}
      </div>

      {isStackedControl ? (
        <div className="setting-row-body">
          {entry.control === 'globStringMap' ? (
            <GlobMapEditor
              key={`${activeScope}:${entry.key}`}
              mode="globMap"
              settingKey={entry.key}
              value={(effectiveValue as Record<string, string>) ?? {}}
              disabled={isDisabled}
              isInherited={isInheritedInWorkspace}
              hasWorkspace={props.hasWorkspace}
              keyPlaceholder={entry.keyPlaceholder}
              valuePlaceholder={entry.valuePlaceholder}
              previewRules={props.preview?.rules}
              totalScannedPaths={props.preview?.totalScannedPaths}
              onRequestPreview={(patterns) =>
                props.onRequestPreview(entry.key, patterns, 'files')
              }
              onChange={(next) => props.onUpdate(entry.key, next)}
            />
          ) : entry.control === 'stringMap' ? (
            <GlobMapEditor
              key={`${activeScope}:${entry.key}`}
              mode="stringMap"
              settingKey={entry.key}
              value={(effectiveValue as Record<string, string>) ?? {}}
              disabled={isDisabled}
              isInherited={isInheritedInWorkspace}
              hasWorkspace={props.hasWorkspace}
              keyPlaceholder={entry.keyPlaceholder}
              valuePlaceholder={entry.valuePlaceholder}
              onChange={(next) => props.onUpdate(entry.key, next)}
            />
          ) : entry.control === 'directoryList' ? (
            <GlobMapEditor
              key={`${activeScope}:${entry.key}`}
              mode="directoryList"
              settingKey={entry.key}
              value={
                Array.isArray(effectiveValue)
                  ? (effectiveValue as string[])
                  : []
              }
              disabled={isDisabled}
              isInherited={isInheritedInWorkspace}
              hasWorkspace={props.hasWorkspace}
              keyPlaceholder={entry.keyPlaceholder}
              previewRules={props.preview?.rules}
              totalScannedPaths={props.preview?.totalScannedPaths}
              onRequestPreview={(patterns) =>
                props.onRequestPreview(entry.key, patterns, 'directories')
              }
              onChange={(next) => props.onUpdate(entry.key, next)}
            />
          ) : (
            <RegexListEditor
              key={`${activeScope}:${entry.key}`}
              value={
                Array.isArray(effectiveValue)
                  ? (effectiveValue as string[])
                  : []
              }
              disabled={isDisabled}
              isInherited={isInheritedInWorkspace}
              placeholder={entry.keyPlaceholder}
              onChange={(next) => props.onUpdate(entry.key, next)}
            />
          )}
        </div>
      ) : null}
    </div>
  );
}

function InlineControl(props: {
  entry: SettingCatalogEntry;
  value: unknown;
  disabled: boolean;
  onChange: (next: unknown) => void;
}) {
  const { entry, disabled } = props;
  const [textDraft, setTextDraft] = useState(() => String(props.value ?? ''));

  useEffect(() => {
    setTextDraft(String(props.value ?? ''));
  }, [props.value]);

  if (entry.control === 'boolean') {
    return (
      <ToggleSwitch
        checked={Boolean(props.value)}
        disabled={disabled}
        ariaLabel={entry.title}
        onChange={(next) => props.onChange(next)}
      />
    );
  }

  if (entry.control === 'enum') {
    return (
      <select
        className="setting-select"
        aria-label={entry.title}
        value={String(props.value ?? entry.enumOptions?.[0]?.value ?? '')}
        disabled={disabled}
        onChange={(event) => props.onChange(event.target.value)}
      >
        {(entry.enumOptions ?? []).map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  }

  if (entry.control === 'number') {
    const commitNumber = (): void => {
      const parsed = Number(textDraft);
      if (!Number.isFinite(parsed)) {
        setTextDraft(String(props.value ?? 0));
        return;
      }
      const withMin =
        entry.min !== undefined ? Math.max(entry.min, parsed) : parsed;
      const clamped =
        entry.max !== undefined ? Math.min(entry.max, withMin) : withMin;
      if (clamped !== props.value) {
        props.onChange(clamped);
      } else {
        setTextDraft(String(clamped));
      }
    };
    return (
      <div className="setting-number-group">
        <input
          type="number"
          className="setting-number-input"
          aria-label={entry.title}
          min={entry.min}
          max={entry.max}
          disabled={disabled}
          value={textDraft}
          onChange={(event) => setTextDraft(event.target.value)}
          onBlur={commitNumber}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              commitNumber();
            }
          }}
        />
        {entry.unitLabel ? (
          <span className="setting-unit-badge">{entry.unitLabel}</span>
        ) : null}
      </div>
    );
  }

  const commitString = (): void => {
    if (textDraft !== props.value) {
      props.onChange(textDraft);
    }
  };
  return (
    <input
      type="text"
      className="setting-text-input setting-inline-text"
      aria-label={entry.title}
      disabled={disabled}
      value={textDraft}
      onChange={(event) => setTextDraft(event.target.value)}
      onBlur={commitString}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          commitString();
        }
      }}
    />
  );
}
