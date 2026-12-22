import * as vscode from 'vscode';
import {
  SETTINGS_CATALOG,
  SETTINGS_CATALOG_BY_KEY,
  type SettingCatalogEntry,
} from '@ccb/core/settingsCatalog';
import type {
  InspectedSettingValue,
  SettingsScopeTab,
  SettingsStatePayload,
} from '@ccb/core/settingsProtocol';

const CONFIG_SECTION = 'codeContextBuilder';

export function inspectAllExtensionSettings(
  hasWorkspace: boolean,
  isTrusted: boolean,
  workspaceLabel: string,
  workspaceFileCount: number,
): SettingsStatePayload {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const settings: Record<string, InspectedSettingValue> = {};

  for (const entry of SETTINGS_CATALOG) {
    const info = cfg.inspect(entry.key);
    const defaultValue = info?.defaultValue;
    const userValue = info?.globalValue;
    const workspaceValue = info?.workspaceValue;
    const hasUserOverride = userValue !== undefined;
    const hasWorkspaceOverride =
      !entry.isMachineScoped && workspaceValue !== undefined;
    const effectiveUserValue =
      userValue !== undefined ? userValue : defaultValue;
    const effectiveWorkspaceValue = hasWorkspaceOverride
      ? workspaceValue
      : effectiveUserValue;

    settings[entry.key] = {
      key: entry.key,
      defaultValue,
      ...(userValue !== undefined ? { userValue } : {}),
      ...(workspaceValue !== undefined ? { workspaceValue } : {}),
      effectiveUserValue,
      effectiveWorkspaceValue,
      hasUserOverride,
      hasWorkspaceOverride,
      isMachineScoped: entry.isMachineScoped,
      isRestrictedInUntrusted: entry.isRestrictedInUntrusted,
    };
  }

  return {
    hasWorkspace,
    workspaceLabel,
    isTrusted,
    workspaceFileCount,
    settings,
  };
}

export async function writeExtensionSetting(
  scope: SettingsScopeTab,
  key: string,
  value: unknown,
): Promise<void> {
  const entry = requireCatalogEntry(key);
  const target = resolveWriteTarget(scope, entry);
  const validated = validateSettingValue(entry, value);
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  await cfg.update(entry.key, validated, target);
}

export async function resetExtensionSetting(
  scope: SettingsScopeTab,
  key: string,
): Promise<void> {
  const entry = requireCatalogEntry(key);
  const target = resolveWriteTarget(scope, entry);
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  await cfg.update(entry.key, undefined, target);
}

function requireCatalogEntry(key: string): SettingCatalogEntry {
  const entry = SETTINGS_CATALOG_BY_KEY.get(key);
  if (entry === undefined) {
    throw new Error(`Unknown setting key "${key}".`);
  }
  return entry;
}

function resolveWriteTarget(
  scope: SettingsScopeTab,
  entry: SettingCatalogEntry,
): vscode.ConfigurationTarget {
  if (scope === 'workspace') {
    if ((vscode.workspace.workspaceFolders?.length ?? 0) === 0) {
      throw new Error(
        'Open a folder or workspace before modifying Workspace settings.',
      );
    }
    if (entry.isMachineScoped) {
      throw new Error(
        `${entry.fullId} is machine-scoped and can only be modified in User settings.`,
      );
    }
    if (!vscode.workspace.isTrusted && entry.isRestrictedInUntrusted) {
      throw new Error(`Workspace Trust is required to modify ${entry.fullId}.`);
    }
    return vscode.ConfigurationTarget.Workspace;
  }
  return vscode.ConfigurationTarget.Global;
}

function validateSettingValue(
  entry: SettingCatalogEntry,
  value: unknown,
): unknown {
  switch (entry.control) {
    case 'boolean': {
      if (typeof value !== 'boolean') {
        throw new Error(`${entry.fullId} expects a boolean value.`);
      }
      return value;
    }
    case 'string': {
      if (typeof value !== 'string') {
        throw new Error(`${entry.fullId} expects a string value.`);
      }
      return value;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${entry.fullId} expects a finite number.`);
      }
      let next = value;
      if (entry.min !== undefined && next < entry.min) {
        next = entry.min;
      }
      if (entry.max !== undefined && next > entry.max) {
        next = entry.max;
      }
      return next;
    }
    case 'enum': {
      if (typeof value !== 'string') {
        throw new Error(`${entry.fullId} expects a string enum value.`);
      }
      const allowed = entry.enumOptions?.map((option) => option.value) ?? [];
      if (!allowed.includes(value)) {
        throw new Error(
          `${entry.fullId} received unsupported enum value "${value}".`,
        );
      }
      return value;
    }
    case 'regexList':
    case 'directoryList': {
      if (
        !Array.isArray(value) ||
        !value.every((item) => typeof item === 'string')
      ) {
        throw new Error(`${entry.fullId} expects an array of strings.`);
      }
      return [...value];
    }
    case 'globStringMap':
    case 'stringMap': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(
          `${entry.fullId} expects a string-to-string object map.`,
        );
      }
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v !== 'string') {
          throw new Error(
            `${entry.fullId} map value for "${k}" must be a string.`,
          );
        }
        result[k] = v;
      }
      return result;
    }
  }
}
