# Code Context Builder

Nx monorepo for the Code Context Builder VS Code and Cursor extension.

Marketplace and user documentation lives in [`apps/extension/README.md`](apps/extension/README.md).

## Layout

| Project                | Path                 | Role                                                                                               |
| ---------------------- | -------------------- | -------------------------------------------------------------------------------------------------- |
| `@ccb/core`            | `packages/core`      | Browser-, worker-, and Node-safe domain logic and protocols. No `vscode` or `node:*` imports.      |
| `@ccb/node-core`       | `packages/node-core` | Node-only scanner, bundlers, egress log, skills, and the loopback MCP server. No `vscode` imports. |
| `@ccb/webview-ui`      | `apps/webview-ui`    | React webview and inline render worker.                                                            |
| `code-context-builder` | `apps/extension`     | VS Code extension host, manifest, and VSIX packaging.                                              |

`apps/webview-ui` and `apps/extension` may depend on `@ccb/core`. `apps/extension` may also depend on `@ccb/node-core`. `@ccb/core` depends on neither app.

## Commands

Install with pnpm:

```bash
pnpm install
```

From the workspace root:

```bash
pnpm build
pnpm test
pnpm typecheck
pnpm lint
pnpm package
```

`pnpm package` writes `apps/extension/code-context-builder-<version>.vsix`.

Press **F5** to build `apps/extension` and launch the Extension Development Host from `apps/extension`.
