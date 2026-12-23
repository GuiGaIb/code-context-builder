import { describe, expect, it } from 'vitest';
import type { HostToWebviewMessage } from '@ccb/core/protocol';
import { isHostMessage } from '../src/state/hostMessage';

const HOST_MESSAGE_TYPES: Record<HostToWebviewMessage['type'], true> = {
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

describe('isHostMessage', () => {
  it('accepts every host-to-webview message type', () => {
    for (const type of Object.keys(HOST_MESSAGE_TYPES)) {
      expect(isHostMessage({ type })).toBe(true);
    }
  });

  it('accepts Knowledge Base host messages with their payloads', () => {
    expect(
      isHostMessage({
        type: 'KNOWLEDGE_BASES_UPDATED',
        kbSupported: true,
        knowledgeBases: [],
      }),
    ).toBe(true);
    expect(
      isHostMessage({
        type: 'INIT_STATE',
        kbSupported: false,
        knowledgeBases: [],
      }),
    ).toBe(true);
    expect(
      isHostMessage({
        type: 'SESSION_META',
        kbSupported: true,
        knowledgeBases: [],
      }),
    ).toBe(true);
  });

  it('does not treat webview-to-host Knowledge Base messages as host messages', () => {
    expect(isHostMessage({ type: 'REQUEST_KNOWLEDGE_BASES' })).toBe(false);
    expect(
      isHostMessage({
        type: 'SAVE_DESCRIPTIONS_TO_KB',
        payload: { createNew: false, kbDir: '.ccb/kb/default', entries: [] },
      }),
    ).toBe(false);
  });

  it('rejects primitives, null, a missing type, prototype keys, and unknown types', () => {
    expect(isHostMessage(null)).toBe(false);
    expect(isHostMessage(undefined)).toBe(false);
    expect(isHostMessage('INIT_STATE')).toBe(false);
    expect(isHostMessage(1)).toBe(false);
    expect(isHostMessage(true)).toBe(false);
    expect(isHostMessage({})).toBe(false);
    expect(isHostMessage({ type: 'NOT_A_MESSAGE' })).toBe(false);
    expect(isHostMessage({ type: 'toString' })).toBe(false);
    expect(isHostMessage({ type: 'constructor' })).toBe(false);
  });
});
