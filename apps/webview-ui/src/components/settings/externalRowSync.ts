export interface ExternalRowSyncInput {
  /** Local rows already describe the same saved value, ignoring in-progress blank rows. */
  matches: boolean;
  focused: boolean;
  dirty: boolean;
  propsSignature: string;
  pendingSignature: string | undefined;
  inflightSignatures: readonly string[];
}

export type ExternalRowSyncDecision =
  | { action: 'keep'; clearPending: boolean }
  | { action: 'adopt' };

/**
 * Decide whether an echoed settings value may replace the rows on screen.
 * Stale echoes of an earlier keystroke stay out of the way. A value this editor
 * did not write, such as Reset, is adopted once the field is idle.
 */
export function decideExternalRowSync(
  input: ExternalRowSyncInput,
): ExternalRowSyncDecision {
  if (input.matches) {
    const clearPending =
      input.pendingSignature === undefined ||
      input.pendingSignature === input.propsSignature;
    return { action: 'keep', clearPending };
  }
  if (input.focused || input.dirty) {
    return { action: 'keep', clearPending: false };
  }
  if (
    input.inflightSignatures.includes(input.propsSignature) &&
    input.propsSignature !== input.pendingSignature
  ) {
    return { action: 'keep', clearPending: false };
  }
  return { action: 'adopt' };
}
