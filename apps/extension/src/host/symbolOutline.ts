import * as vscode from 'vscode';
import {
  formatOutlineFromSymbols,
  type OutlineDocumentSymbol,
  type OutlineSymbolInformation,
} from '@ccb/core/outlineFormat';

export async function extractFileOutline(
  uri: vscode.Uri,
  rawText: string,
): Promise<string> {
  try {
    const symbols = await vscode.commands.executeCommand<
      (vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined
    >('vscode.executeDocumentSymbolProvider', uri);
    return formatOutlineFromSymbols(
      symbols as
        | readonly (OutlineDocumentSymbol | OutlineSymbolInformation)[]
        | undefined,
      rawText,
    );
  } catch {
    return '_No document symbols available for this file._';
  }
}
