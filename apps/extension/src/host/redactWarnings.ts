import * as vscode from 'vscode';
import { invalidRedactPatterns } from '@ccb/core/config';
import { redactWarningTransition } from '@ccb/core/redactWarning';
import type { ExtensionConfig } from '@ccb/core/protocol';

let warnedKey = '';

export { redactWarningTransition };

/** Show one warning when the set of invalid custom patterns changes. */
export function warnInvalidRedactPatterns(config: ExtensionConfig): void {
  const next = redactWarningTransition(
    warnedKey,
    invalidRedactPatterns(config),
  );
  warnedKey = next.key;
  if (next.message === undefined) {
    return;
  }
  void vscode.window.showWarningMessage(next.message);
}
