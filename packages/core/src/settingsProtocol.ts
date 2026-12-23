import type { GlobRulePreview } from './globPreview';

export type SettingsScopeTab = 'user' | 'workspace';

export interface InspectedSettingValue<T = unknown> {
  key: string;
  defaultValue: T;
  userValue?: T;
  workspaceValue?: T;
  /** Value active at User scope (userValue ?? defaultValue). */
  effectiveUserValue: T;
  /** Value active in current Workspace (workspaceValue ?? userValue ?? defaultValue). */
  effectiveWorkspaceValue: T;
  hasUserOverride: boolean;
  hasWorkspaceOverride: boolean;
  isMachineScoped: boolean;
  isRestrictedInUntrusted: boolean;
}

export interface SettingsStatePayload {
  hasWorkspace: boolean;
  workspaceLabel: string;
  isTrusted: boolean;
  workspaceFileCount: number;
  settings: Record<string, InspectedSettingValue>;
}

export type SettingsQuickActionId =
  | 'openEgressLog'
  | 'migrateLegacyPresets'
  | 'migrateCodeContextDir'
  | 'copyMcpConfig'
  | 'copyMcpCli'
  | 'restartMcpServer'
  | 'installWorkspaceSkills';

export interface SettingsUpdate {
  key: string;
  value: unknown;
}

export type SettingsWebviewToHostMessage =
  | { type: 'SETTINGS_READY' }
  | {
      type: 'UPDATE_SETTING';
      scope: SettingsScopeTab;
      key: string;
      value: unknown;
    }
  | {
      type: 'UPDATE_SETTINGS';
      scope: SettingsScopeTab;
      updates: SettingsUpdate[];
    }
  | { type: 'RESET_SETTING'; scope: SettingsScopeTab; key: string }
  | {
      type: 'PREVIEW_GLOB_RULES';
      requestId: string;
      settingKey: string;
      patterns: string[];
      targetKind: 'files' | 'directories';
    }
  | { type: 'OPEN_SETTINGS_JSON'; scope: SettingsScopeTab }
  | { type: 'RUN_QUICK_ACTION'; action: SettingsQuickActionId };

export type SettingsHostToWebviewMessage =
  | { type: 'SETTINGS_STATE'; payload: SettingsStatePayload }
  | {
      type: 'GLOB_PREVIEW_RESULT';
      requestId: string;
      settingKey: string;
      rules: GlobRulePreview[];
      totalScannedPaths: number;
    }
  | { type: 'SETTINGS_ERROR'; message: string };
