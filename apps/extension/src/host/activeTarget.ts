export interface ActiveTargetInput {
  folderKeys: readonly string[];
  /** Open panel folder. When set, no other folder is considered. */
  panelKey?: string;
  /** `undefined` means that folder has no builder session. */
  fileCount(key: string): number | undefined;
}

/**
 * Open panel, otherwise the only workspace folder that has a session,
 * otherwise the only session that has selected files.
 */
export function selectActiveTargetKey(
  input: ActiveTargetInput,
): string | undefined {
  if (input.panelKey !== undefined) {
    return input.fileCount(input.panelKey) === undefined
      ? undefined
      : input.panelKey;
  }
  const only = input.folderKeys.length === 1 ? input.folderKeys[0] : undefined;
  if (only !== undefined) {
    return input.fileCount(only) === undefined ? undefined : only;
  }
  const withFiles = input.folderKeys.filter((key) => {
    const count = input.fileCount(key);
    return count !== undefined && count > 0;
  });
  return withFiles.length === 1 ? withFiles[0] : undefined;
}

/** Folder keys whose session has at least one selected file. */
export function targetKeysWithFiles(
  folderKeys: readonly string[],
  fileCount: (key: string) => number | undefined,
): string[] {
  return folderKeys.filter((key) => {
    const count = fileCount(key);
    return count !== undefined && count > 0;
  });
}
