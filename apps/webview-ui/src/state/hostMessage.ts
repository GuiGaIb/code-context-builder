import type { HostToWebviewMessage } from '@ccb/core/protocol';

const HOST_TYPES: Record<HostToWebviewMessage['type'], true> = {
  INIT_STATE: true,
  CONFIG_UPDATED: true,
  FS_UPDATED: true,
  FILE_DATA_RESULT: true,
  FILE_SLICE_RESULT: true,
  FILE_SLICE_RESULTS: true,
  CUSTOM_ROOT_UPDATED: true,
  COPY_SUCCESS: true,
  SAVE_SUCCESS: true,
  HOST_ERROR: true,
  ADD_SELECTED_PATHS: true,
  FILE_DIFF_BASE_RESULT: true,
  FILE_DIFF_BASE_RESULTS: true,
  FILE_OUTLINE_RESULTS: true,
  UPSERT_FILE_RANGES: true,
  PRESETS_UPDATED: true,
  TOAST_INFO: true,
  APPLY_CURATED_SELECTION: true,
  MCP_STATUS: true,
  FOCUS_ISSUES: true,
  SESSION_META: true,
  KNOWLEDGE_BASES_UPDATED: true,
  PRESET_OVERWRITTEN: true,
  GIT_STATE_CHANGED: true,
};

export function isHostMessage(value: unknown): value is HostToWebviewMessage {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    return false;
  }
  const type = (value as { type: unknown }).type;
  return (
    typeof type === 'string' &&
    Object.prototype.hasOwnProperty.call(HOST_TYPES, type)
  );
}
