# Code Context Builder

Curate high-signal, privacy-safe code context bundles (Markdown or XML) for LLMs and AI coding agents natively inside **VS Code** and **Cursor**—complete with line-range drift anchors, LSP symbol outlines, zero-shell Git diffs, multi-part auto-packing, multi-root workspace bundling, reusable `*.ctx.yaml` presets, reusable Knowledge Bases (`.ccb/kb/<slug>/`), and a built-in loopback **MCP server**.

---

## Key Features

### Precision Context Curation (5 Per-File Output Modes)

- **Full File (`full`)**: Include complete normalized source text with collision-safe Markdown code fences or CDATA-safe XML `<code>` blocks.
- **Line Ranges (`ranges`)**: Slice exact 1-based spans (`L10:42, L120:155`) with per-range notes.
  - **Inline Code Peek (up to 5 MB)**: Visually browse, search, click-anchor, and `Shift+Click` line spans—even on files exceeding `fileHardLimitKB`—and merge overlapping or adjacent spans in one click.
  - **FNV-1a Drift Anchors**: Saved ranges store content fingerprints (`sliceHash`, `headLine`, `tailLine`, `spanLength`) to detect file edits, auto-suggest shifted line numbers, and guard against silent stale slices.
- **Symbol Outline (`outline`)**: Extract hierarchical classes, interfaces, methods, functions, and properties via VS Code's language server (`executeDocumentSymbolProvider`) annotated with `// Lstart:end` tags.
- **Git Diff (`diff`)**: Generate unified diffs against uncommitted `HEAD`, `HEAD~1`, branches, tags, or commits via `vscode.git`—with zero shell or child-process execution.
- **Custom Description (`description`)**: Summarize or omit a file with custom notes (enforced automatically for binary files and sensitive-glob matches).

### Split Context Bundles & Smart Auto-Pack 2.0

- Switch between **Standalone** and **Split Parts** mode to keep exports under web-chat upload caps (default `190 KB` per part).
- **Smart Auto-Pack 2.0**:
  - **By Directory** or **By Feature & Imports** (pairs modules with matching `.test`/`.spec` files and with relative or `tsconfig` / `jsconfig` path-aliased imports, while avoiding high-in-degree utility hubs).
  - Accounts for exact `sharedPreamble` framing across every part and final-part `taskInstructions` overhead.
  - **Pinned Parts**: Pin curated parts (`codicon-pin`) so Auto-Pack preserves them verbatim and packs only unpinned files.
- **Batch Export & `part-0-index` Manifest**: Export all parts alongside an aggregated `part-0-index.{md,xml}` manifest containing parts summary metrics, an aggregated file tree, and a file-to-part map.

### Unified Multi-Root Workspaces

- Opening 2+ folders in a VS Code or Cursor `.code-workspace` launches **Unified Multi-Root Mode (`All Workspaces (N)`)** by default, mounting each folder under `<alias>/<path>` with isolated per-folder `.gitignore` rules, dual-path glob matching, and multi-repository Git diffing.
- Use the **Workspace Scope** dropdown in the Builder header to switch between `All Workspaces (N)` and any individual workspace root at any time.
- **Portable Presets**: Selections confined to a single workspace root automatically strip `<alias>/` on save so `*.ctx.yaml` files work identically in single-repo and multi-root windows; cross-root selections save with `multiRoot: true` and reopen in **All Workspaces (N)** when applied. A new shared preset that reuses a name from another directory stays bound to the file just created.
- **Save, Batch Export, and Crystallize** write into the workspace folder that owns a single-root unified selection. A selection that spans folders asks which root should host the output. **Add Related Files...** searches the unified tree, including imports and language-server hits in other folders.
- **Knowledge Bases** require a single-folder workspace in v0.6.0. Multi-root windows show an informational Sidebar node and disable the Builder **KB** menu.

### Cross-File Related Import Graph (`Add Related Files...`)

- Discover connected modules from any file card (`••• → Add Related Files...`) or via MCP `find_related_files`:
  - Static multi-line JS/TS `import` / `export` / dynamic `import()` / `require()` and Python relative imports.
  - Zero-dependency JSONC `tsconfig.json` / `jsconfig.json` `baseUrl` & `paths` alias resolution (with single-level relative `extends`).
  - Cached, incrementally invalidated **`imported-by`** reverse-import index plus LSP definitions and references. In large monorepos the index shares its file cap across top-level directories, so late roots such as `src/` and `webview-ui/` still report callers.

### Presets (`*.ctx.yaml`), Task Templates & Crystallized Snapshots

- **Local & Shared Presets**: Save private presets in workspace state or commit human-readable `.ccb/presets/*.ctx.yaml` files validated by `schemas/ctx-preset.schema.json`. Legacy `.code-context/presets/*.ctx.yaml` files remain readable after upgrade.
- **Dirty Indicator & Revert**: The header badge (`Preset: Name •`) tracks unsaved edits against the loaded preset with one-click **Revert to Saved Preset**.
- **Task / Prompt Instructions**: Append built-in prompt templates (_Code Review_, _Diagnose & Fix Bug_, _Write Unit Tests_, _Refactor & Simplify_, _Architecture Walkthrough_) or custom instructions.
- **Crystallized Snapshots & Snapshot Diff**: Freeze point-in-time bundles into `.ccb/snapshots/` stamped with Git ref, short SHA, preset name, and timestamp—and diff any snapshot against **Active Context** or another snapshot via native `vscode.diff`. Legacy `.code-context/snapshots/` files remain readable.

### Knowledge Bases (`.ccb/kb/<slug>/`)

- **Reusable file summaries**: Each Knowledge Base is a directory with `manifest.kb.yaml` (`schemaVersion: 1`, `name`, optional `description`, optional `targetRoot`) plus one `<targetPath>.kb.md` artifact per summarized file. Manifests are validated by `schemas/kb-manifest.schema.json`.
- **SHA-256 staleness tracking**: Every `.kb.md` stores YAML frontmatter (`schemaVersion`, `targetPath`, `sourceSha256`, `sourceBytes`, `updatedAt`) and a Markdown summary body. The current source file hash marks each entry **Fresh**, **Stale**, or **Missing**.
- **Nx / monorepo sub-project KBs**: A Knowledge Base at `apps/app-a/.ccb/kb/auth/` stores portable `targetPath` values relative to `apps/app-a`. Custom folders outside `.ccb/kb/*` can set `targetRoot` in the manifest. Discovery defaults to `.ccb/kb/*` and `**/.ccb/kb/*` (`knowledgeBases.globs`) and still walks gitignored `.ccb/` directories.
- **Sidebar & Builder**: The **Knowledge Bases** Activity Bar view lists each KB, stale/missing counts, and opens `.kb.md` files in the editor. The Builder header **KB ▾** menu offers **Apply KB Summaries...** (stale badges and token-savings preview) and **Save Descriptions to KB...**.
- **Hydrate-by-value overlay**: Applying a KB switches matching Active Context files to `description` mode and copies the Markdown body into the file entry. Presets, snapshots, token estimates, secret redaction, and name scrubbing stay compatible because renderers never dereference `.kb.md` files at bundle time.
- **`.ccb/` consolidation**: New presets, snapshots, and Knowledge Bases live under `.ccb/`. **`Code Context: Move Legacy .code-context Folder to .ccb`** migrates existing `.code-context/presets` and `.code-context/snapshots` without overwriting files already in `.ccb/`. Startup offers a dismissible prompt when legacy artifacts are found.

### Defense-in-Depth Privacy & Security

1. **Sensitive File Globs (`sensitiveFiles`)**: Matching files (`.env*`, `*.pem`, `*.key`, credentials) default to `description` mode; headless/MCP builds never read their bytes from disk.
2. **Inline Secret Redaction**: Masks OpenAI, Anthropic, Stripe, GitHub, Google, AWS, npm, GitLab, Slack, SendGrid, JWT, PEM private keys, Bearer tokens, connection-string passwords, and ReDoS-checked custom regexes to `<REDACTED>`, with a **Masked Secrets Preview** popover showing file, line, and rule without exposing raw secrets.
3. **Client / Name Scrubbing (`scrubReplacements`)**: Runs strictly _after_ secret redaction to replace client, org, or domain names across titles, file trees, paths, notes, diffs, code bodies, and snapshot filenames.
4. **SHA-256 Egress Audit Log**: Optional workspace-private JSONL audit trail (`egress-audit.jsonl` in VS Code workspace storage, never inside the repository) recording timestamps, byte/token counts, redaction counts, and SHA-256 content hashes.

### Dedicated Cursor-Style Settings UI

Run **`Code Context: Manage Settings`** (or click the `$(gear)` icon in the Activity Bar sidebar or Builder gear popover) to configure all 26 extension settings with:

- Real-time search (`Ctrl+F` / `Cmd+F`) across 5 grouped categories.
- Sticky **User | Workspace** scope switcher with override counters and one-click **Reset**.
- **Live Ordered Glob Previews (`Matched (N)`)** showing matched workspace paths and shadowed-rule warnings in `< 2 ms`.
- Glob, directory, string-map, and custom-regex editors commit on Enter or blur. **Quick Budget Presets** (_Agent Slice_, _Web Chat Upload_, _Large Architectural Review_) write the four size limits together.

---

## Loopback MCP Server & Agent Skills

Code Context Builder runs a zero-subprocess Streamable HTTP MCP server bound strictly to `127.0.0.1` with per-window 256-bit bearer/capability-path authentication, `Host`/`Origin` validation, and a `1 MiB` request cap.

- **Auto-Registration**: Automatically registers with **Cursor** and **VS Code GitHub Copilot** (`vscode.lm`) under short name `ccb` (configurable via `codeContextBuilder.mcp.shortName`).
- **Claude Code / Terminal Agents**: Run **`Code Context: Copy Claude Code MCP Add Command`** to copy a ready-to-run `claude mcp add --transport http ccb ...` command, or **`Code Context: Copy MCP Server Config (JSON)`** for external MCP clients.
- **Portable `SKILL.md` & Slash Commands**: Run **`Code Context: Install Workspace Agent Skills & Slash Commands`** to scaffold:
  - **Cursor**: `.cursor/skills/code-context-builder/SKILL.md`, `.cursor/rules/code-context.mdc`, and `.cursor/commands/ccb-{curate,preset,curate-kb,skill}.md` (plus auto-synced `~/.cursor/commands/`).
  - **Claude Code**: `.claude/skills/code-context-builder/SKILL.md`.
  - **VS Code Copilot**: `.github/prompts/ccb-{curate,preset,curate-kb,skill}.prompt.md`.
- **`/ccb-curate-kb`**: Trace a domain (or refresh stale KB entries), draft 4-bullet high-density summaries, and stage them in the Builder for review. Disk writes happen only when you ask to save or persist a Knowledge Base.
- **`/ccb-skill`**: Scaffold a custom workflow skill or slash command that combines Code Context Builder with Git, workspace CLIs, and other MCP tools, matching the repository's existing agent convention.

### MCP Catalog

| Type         | Name                           | Purpose                                                                                                                                                        |
| :----------- | :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Resource** | `context://active`             | Live rendered Markdown (`text/markdown`) or XML (`application/xml`) bundle for the active selection.                                                           |
| **Prompt**   | `curate`                       | Trace a feature or bugfix and stage a high-signal selection in the Builder UI.                                                                                 |
| **Prompt**   | `preset`                       | Curate and persist a reusable standalone or split `*.ctx.yaml` preset.                                                                                         |
| **Prompt**   | `curate-kb`                    | Trace a domain or refresh stale Knowledge Base entries and draft compact 4-bullet file summaries.                                                              |
| **Tool**     | `get_active_context`           | Read the active standalone or split bundle (supports `partId`, `outputFormat`, `includeBlocked`, `workspaceFolder`).                                           |
| **Tool**     | `generate_context_bundle`      | Statelessly render files/folders with optional `rangesByFile`, `notesByFile`, task templates, and scrub rules.                                                 |
| **Tool**     | `find_related_files`           | Trace static imports (including `tsconfig` aliases), `imported-by` callers, and LSP definitions/references.                                                    |
| **Tool**     | `list_context_presets`         | List local and shared `*.ctx.yaml` presets with mode, part summaries, and file lists.                                                                          |
| **Tool**     | `get_preset_context`           | Render a saved preset (or a single `partId` of a split preset) with automatic range-drift relocation.                                                          |
| **Tool**     | `save_context_preset`          | Create or update a local or shared `*.ctx.yaml` preset (gated by `mcp.allowPresetMutation` & `mcp.presetMutationPolicy`).                                      |
| **Tool**     | `crystallize_context_snapshot` | Stamp an immutable Git-SHA snapshot of the active context or a preset into `.ccb/snapshots/`.                                                                  |
| **Tool**     | `curate_ui_selection`          | Replace or append a standalone selection, or stage a split bundle with `mode: "split"` and `parts`, without writing a preset (gated by `mcp.allowUiMutation`). |
| **Tool**     | `list_knowledge_bases`         | Discover `.ccb/kb/*` Knowledge Bases with SHA-256 staleness (`fresh`, `stale`, `missing_target`). Single-folder workspaces only in v0.6.0.                     |
| **Tool**     | `upsert_knowledge_base`        | Create or update `manifest.kb.yaml` and `*.kb.md` entries (gated by `mcp.allowPresetMutation` & `mcp.presetMutationPolicy`). Single-folder workspaces only.    |

---

## Commands

| Command                                                          | Description                                                                                            |
| :--------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| `Code Context: Open Builder`                                     | Open or focus the Code Context Builder panel (unified multi-root by default when 2+ folders are open). |
| `Code Context: Manage Settings`                                  | Open the dedicated User / Workspace Settings UI with live glob match previews.                         |
| `Open in Code Context Builder`                                   | Explorer context menu: seed the Builder from selected files/folders (supports cross-root selection).   |
| `Add Selection to Code Context`                                  | Editor context menu: add the active cursor/selection line range (`Lstart:end`) to the Builder.         |
| `Code Context: Quick Copy Active Context`                        | Re-read disk and copy a fresh bundle for the active selection without opening the panel.               |
| `Code Context: Clear Active Context`                             | Clear all checked files and reset session overrides on the active workspace session.                   |
| `Code Context: Crystallize Active Context Snapshot`              | Save a Git-SHA-stamped snapshot of the active context to `.ccb/snapshots/`.                            |
| `Code Context: Load Knowledge Base in Builder`                   | Stage every readable Knowledge Base target file in Active Context with `description` summaries.        |
| `Code Context: Apply Knowledge Base Summaries to Active Context` | Overlay matching Active Context files with Knowledge Base summaries.                                   |
| `Code Context: Install Workspace Agent Skills & Slash Commands`  | Install portable `SKILL.md` bundles, Cursor rules/commands, and VS Code Copilot prompts.               |
| `Code Context: Copy MCP Server Config (JSON)`                    | Copy the live window's loopback HTTP MCP JSON config to the clipboard.                                 |
| `Code Context: Copy Claude Code MCP Add Command`                 | Copy the `claude mcp add --transport http` command for this IDE session.                               |
| `Code Context: Restart Local MCP Server`                         | Rotate the loopback port/bearer token and re-register the MCP server.                                  |
| `Code Context: Open Egress Audit Log`                            | Open the workspace-private `egress-audit.jsonl` SHA-256 log if present.                                |
| `Code Context: Migrate Legacy JSON Presets to YAML`              | Convert legacy `.vscode/code-context-presets.json` entries into `*.ctx.yaml` files.                    |
| `Code Context: Move Legacy .code-context Folder to .ccb`         | Move `.code-context/presets` and `.code-context/snapshots` into `.ccb/` without overwriting.           |

---

## Extension Settings (`codeContextBuilder.*`)

All settings can be managed visually via **`Code Context: Manage Settings`** or in `settings.json`:

- **General & Output**: `documentTitle` (`"Code Context"`), `outputFormat` (`"markdown" | "xml"`), `treeStyle` (`"unicode" | "ascii"`), `respectGitignore` (`true`), `statusBar.enabled` (`true`), `languageOverrides` (ordered glob → fence language map).
- **Size Limits**: `fileSoftLimitKB` (`50`), `fileHardLimitKB` (`250`), `totalSoftLimitKB` (`512`), `totalHardLimitKB` (`2048`).
- **Security & Privacy**: `sensitiveFiles` (ordered glob → omission note map), `enableInlineRedaction` (`true`), `builtInRedactPatterns` (`true`), `redactStrictness` (`"standard" | "strict"`), `redactPatterns` (`string[]`), `scrubReplacements` (`Record<string, string>`), `egressLog.enabled` (`false`).
- **Presets, Snapshots & KBs**: `presets.directories` (`[".ccb/presets"]`), `snapshots.directory` (`".ccb/snapshots"`), `knowledgeBases.globs` (`[".ccb/kb/*", "**/.ccb/kb/*"]`).
- **MCP & Agent Skills**: `mcp.enabled` (`true`, machine scope), `mcp.shortName` (`"ccb"`), `mcp.allowUiMutation` (`true`, machine scope), `mcp.allowPresetMutation` (`true`, machine scope), `mcp.presetMutationPolicy` (`"prompt" | "always" | "never"`, machine scope), `skills.autoInstallUserSlashCommands` (`true`, machine scope).

---

## Development & Verification

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```
