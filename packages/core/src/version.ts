declare global {
  /** Extension version injected at build and test time from `apps/extension/package.json`. */
  const __CCB_VERSION__: string;
}

export const KB_MULTI_ROOT_MESSAGE =
  'Knowledge Bases currently require a single-folder workspace.';
