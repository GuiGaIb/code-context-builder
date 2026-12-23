import type {
  McpWriteActionType,
  McpWriteApprovalRequest,
} from '@ccb/node-core/mcp/mcpTools';

export const MCP_WRITE_APPROVAL_KEYS: Record<McpWriteActionType, string> = {
  preset: 'codeContextBuilder.mcpMutationApproved.preset',
  snapshot: 'codeContextBuilder.mcpMutationApproved.snapshot',
  knowledgeBase: 'codeContextBuilder.mcpMutationApproved.knowledgeBase',
};

export const LEGACY_MCP_WRITE_APPROVAL_KEY =
  'codeContextBuilder.mcpMutationApproved';

export interface ApprovalStateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export type ApprovalPrompt = (
  message: string,
  options: { modal: true },
  ...items: string[]
) => Thenable<string | undefined> | Promise<string | undefined>;

export function inferActionType(actionLabel: string): McpWriteActionType {
  if (actionLabel === 'crystallize_context_snapshot') {
    return 'snapshot';
  }
  if (actionLabel === 'upsert_knowledge_base') {
    return 'knowledgeBase';
  }
  return 'preset';
}

export function formatMcpWriteApprovalMessage(
  request: McpWriteApprovalRequest,
): string {
  const unit =
    request.itemUnit === 'entry'
      ? request.itemCount === 1
        ? 'entry'
        : 'entries'
      : request.itemCount === 1
        ? 'file'
        : 'files';
  return `Allow MCP agent to run ${request.actionLabel} in workspace '${request.workspaceName}'?\nTarget: ${request.targetPath} (${request.itemCount} ${unit}).`;
}

export async function confirmMcpWriteApproval(
  store: ApprovalStateStore,
  prompt: ApprovalPrompt,
  request: McpWriteApprovalRequest,
): Promise<boolean> {
  const key = MCP_WRITE_APPROVAL_KEYS[request.actionType];
  if (store.get<boolean>(key) === true) {
    return true;
  }
  const choice = await prompt(
    formatMcpWriteApprovalMessage(request),
    { modal: true },
    'Allow for Workspace',
    'Allow Once',
    'Deny',
  );
  if (choice === 'Allow for Workspace') {
    await store.update(key, true);
    return true;
  }
  return choice === 'Allow Once';
}

export async function resetMcpWriteApprovals(
  store: ApprovalStateStore,
): Promise<void> {
  await store.update(LEGACY_MCP_WRITE_APPROVAL_KEY, undefined);
  for (const key of Object.values(MCP_WRITE_APPROVAL_KEYS)) {
    await store.update(key, undefined);
  }
}
