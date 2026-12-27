import { COMMON_SKIP_DIRS } from '@ccb/core/paths';

/** True when any path segment is a noisy build/cache directory skipped by watchers. */
export function isNoisyWatchPath(workspaceRelPath: string): boolean {
  return workspaceRelPath
    .split('/')
    .some((segment) => COMMON_SKIP_DIRS.has(segment));
}
