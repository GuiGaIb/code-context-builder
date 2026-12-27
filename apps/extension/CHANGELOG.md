# Changelog

## [0.6.1] - 2026-12-27

### Security

- Line-preserving multi-line secret redaction across partial line ranges (`mode: 'ranges'`), including files above `fileHardLimitKB`.
- Inline secret redaction on split `part-0-index` exports and crystallized snapshots.
- Sensitive-file target read/hash skip during Knowledge Base discovery.
- Unified `All Workspaces (N)` egress audit labels across Save, Batch Export, and Crystallize.

### Fixed

- Coalesced concurrent `KnowledgeBaseStore.discover()` calls with generation-guarded invalidation (`invalidationSeq`) so simultaneous Sidebar/Panel refreshes never return stale `[Fresh]` badges or drop mid-flight edits.
- Aligned `KnowledgeBaseModal` and `reducer` around `isKbTargetSensitive` (supporting manual `Sensitive` opt-outs and protecting unselected sensitive entries).
- Fixed `.kb.md` command resolution under custom `knowledgeBases.globs` directories and added MCP `upsert_knowledge_base` out-of-glob discovery warnings.
- Added Grok Build desktop host detection to `isCursorHost` and upgraded headless MCP `find_related_files` with `tsconfig` path-alias and `imported-by` caller support.

### Performance

- Expanded noisy file-watcher pruning (`.nx`, `out-tsc`, `.turbo`, virtualenvs, build caches) to prevent spurious workspace rescans during builds and fixed unbounded `pathStamp` growth in long sessions.
- Compacted Web Worker document fingerprints with fast prose digests.
- Short-circuited `.code-context/` legacy Sidebar checks.
- Parallelized Knowledge Base directory traversal while pruning `.ccb/presets` and `.ccb/snapshots`.

## [0.6.0] - 2026-12-23

### Added

- **Knowledge Bases (`.ccb/kb/<slug>/`)**: Reusable Markdown summaries live beside `manifest.kb.yaml`, validated by `schemas/kb-manifest.schema.json`. Each `<targetPath>.kb.md` stores YAML frontmatter (`schemaVersion`, `targetPath`, `sourceSha256`, `sourceBytes`, `updatedAt`) and a high-density summary body. SHA-256 of the current source file marks entries **Fresh**, **Stale**, or **Missing**.
- **Nx / monorepo sub-project KBs**: A Knowledge Base at `apps/app-a/.ccb/kb/<slug>/` stores portable `targetPath` values relative to that sub-project. Custom folders outside `.ccb/kb/*` can set `targetRoot`. Discovery defaults to `.ccb/kb/*` and `**/.ccb/kb/*` (`codeContextBuilder.knowledgeBases.globs`) and still walks gitignored `.ccb/` directories.
- **Knowledge Bases Sidebar & Builder flows**: The Activity Bar **Knowledge Bases** view lists KBs, stale/missing counts, and opens `.kb.md` files. Inline actions load a KB into the Builder, apply summaries to Active Context, or open the manifest / target source file. The Builder header **KB ▾** menu adds **Apply KB Summaries...** (stale badges and token-savings preview) and **Save Descriptions to KB...**. Applying a KB hydrates Active Context by value (`mode: 'description'` plus the Markdown body).
- **MCP Knowledge Base tools & prompts**: `list_knowledge_bases` reports discovery and SHA-256 drift. `upsert_knowledge_base` writes manifests and `.kb.md` artifacts under the same `mcp.allowPresetMutation` / `mcp.presetMutationPolicy` gate as presets and snapshots. Prompt `curate-kb` drafts 4-bullet summaries for review.
- **Agent skills `/ccb-curate-kb` and `/ccb-skill`**: Workspace install and Cursor user-command sync now include `/ccb-curate-kb` (stage summaries, persist only when asked) and `/ccb-skill` (scaffold a custom workflow skill without overwriting installer-managed CCB files).
- **`.ccb/` directory consolidation**: New presets and snapshots default to `.ccb/presets` and `.ccb/snapshots`. **`Code Context: Move Legacy .code-context Folder to .ccb`**, a Settings action, a Sidebar warning row, and a dismissible startup prompt migrate legacy `.code-context/` artifacts without overwriting files already in `.ccb/`.

### Changed

- Knowledge Bases are **single-folder workspaces only** in v0.6.0. Multi-root windows show an informational Sidebar node, disable the Builder **KB** menu, and return a clear MCP error from `list_knowledge_bases` and `upsert_knowledge_base`.
- Legacy `.code-context/presets/*.ctx.yaml` and `.code-context/snapshots/` remain readable after upgrade, including gitignored `.code-context/presets` files.
- Settings UI category **Presets, Snapshots & KBs** now includes `knowledgeBases.globs`. MCP write settings mention Presets, Snapshots, and Knowledge Bases. `skills.autoInstallUserSlashCommands` lists all four managed Cursor commands.
- MCP `initialize` and `vscode.lm` registration advertise server version `0.6.0`.

## 0.5.2

### Bug Fixes & Hardening

- **Nx lint, build, and packaging.** ESLint `no-restricted-imports` globs now match every subproject, so `pnpm lint` enforces the core, webview, and node-core environment boundaries. Library `tsc -b` builds emit declarations only, which removes a parallel write race on `tsconfig.lib.tsbuildinfo`. VSIX packaging invokes `@vscode/vsce` through Node so Windows `pnpm.cmd` shims are not required.
- **One Sidebar Settings button.** Each **Active Context** and **Presets & Snapshots** view title keeps a single **Manage Settings** gear.
- **Multi-root MCP preset sync and snapshot routing.** Saving a unified preset through MCP refreshes the open **All Workspaces** panel. Crystallizing a preset writes into the preset's owning folder, or infers the folder from the preset's file paths, instead of following the current UI selection.
- **Same-path presets across roots.** Unified preset menus key and label `*.ctx.yaml` files by owning folder. Updating a shared preset keeps the applied `ownerFolderKey`, so two folders can share a relative preset path without overwriting the wrong file. Clipboard egress from the unified panel records **All Workspaces (N)**.
- **JS/TS `#private` import scanning.** Private class fields such as `#load = () => import('./lazy')` are no longer treated as Python `#` comments. Split `get_preset_context` returns the Split Context Index before the part bodies, matching `get_active_context`.
- MCP `initialize` and `vscode.lm` registration advertise server version `0.5.2`.

## 0.5.1

### Bug Fixes & Hardening

- **Settings editors commit on Enter or blur.** Glob maps, directory lists, string replacements, and custom redaction patterns no longer write `settings.json` on every keystroke. An echoed settings update cannot drop focus or erase characters still being typed. **Quick Budget Presets** apply the four size limits as one serialized write, so VS Code does not report a dirty `settings.json` conflict.
- **Multi-root save, export, and related files follow the selection.** **Save** and **Batch Export** use the workspace folder that owns a unified selection living in one root, the same choice **Crystallize Snapshot** already made, and ask which folder should host a cross-root selection. **Add Related Files...** searches the unified tree, including imports and language-server hits in other workspace folders. Saving a new shared preset that reuses a name from another directory binds the active preset to the file just created.
- **`curate_ui_selection` can stage Split Mode.** Pass `mode: "split"`, `parts`, and `targetPartMaxKB` to stage a multi-part bundle in the Builder without writing a preset. A flat `entries` list on replace still returns the session to standalone. The `/ccb-curate` skill tells agents to use parts when a slice would exceed about 190 KB.
- **Feature auto-pack and the import graph.** **Auto-Pack by Feature & Imports** resolves `@/*` and other `tsconfig` / `jsconfig` path aliases, not only relative specifiers. The reverse-import index shares its file cap across top-level directories, so late roots such as `src/` and `webview-ui/` still show **Imported By** callers in large monorepos. A quote inside a regex literal such as `/can't/` no longer hides a later `import()` or `require()`. Division after `++`, `--`, or a TypeScript non-null `!` (`obj.prop! / arr[1 / 2]`) is not treated as a regex either.
- **Multi-root commands stay on the unified session.** **Add Selection to Code Context** addresses the open file as `<alias>/<path>` and keeps the **All Workspaces** panel, unless a single-folder builder is already open. **Crystallize Snapshot** writes into the folder that owns the selection and asks when files span roots. **Compare Snapshot → Current Active Context** diffs the session that actually has files checked. Clipboard egress records **All Workspaces (N)**. Creating, editing, deleting, or migrating `*.ctx.yaml` files refreshes the unified preset list.
- **Sensitive paths, Code Peek, and preset dirty state.** A root-anchored `sensitiveFiles` glob such as `secrets/*.pem` matches the path inside each workspace folder, so related-file search and the reverse-import index do not read `api/secrets/prod.pem`. **Inline Code Peek** requests text when the drawer opens on a file that has not been loaded. Choosing the workspace's default output format, or leaving an auto-filled description on a full-file entry, no longer marks the preset dirty. The skipped-path toast says "1 path that is … not a file." MCP bearer checks compare SHA-256 digests, so a wrong-length header does not take a shorter path.
- MCP `initialize` and `vscode.lm` registration advertise server version `0.5.1`.

### Performance

- The **Active Context** sidebar resolves multi-root file URIs once per refresh. Split bundles render each surviving part once when an empty part is skipped. Reverse-import indexing uses a file's known size instead of copying the source to measure it. Secret previews reuse compiled patterns, and each crystallized file estimates tokens once.

## 0.5.0

### Added

- **Dedicated Settings UI (`Code Context: Manage Settings`)**: Cursor-style two-column settings editor tab with real-time search (`Ctrl+F` / `Cmd+F`), sticky **User | Workspace** scope toggle, workspace override badges with one-click **Reset**, Quick Budget Presets (_Agent Slice_, _Web Chat Upload_, _Large Architectural Review_), live `isSafeCustomRegex` validation on custom redaction patterns, and explicit lock/trust callouts for machine-scoped (`scope: "machine"`) and untrusted-workspace settings.
- **Live Ordered Glob Match Previews**: Reorderable glob editors for `sensitiveFiles`, `languageOverrides`, and `presets.directories` evaluate against the in-memory workspace tree in `< 2 ms`, displaying expandable **Matched (N)** file drawers and warning when an earlier rule shadows a pattern below it.
- **Unified Multi-Root Workspace Bundling & Scope Selector**: Multi-root VS Code and Cursor workspaces (`2+` open folders) now open by default in unified **`All Workspaces (N)`** mode (`<alias>/<path>`), with an `AppHeader` **Workspace Scope** selector to switch between all roots or any individual folder, isolated per-folder `.gitignore` evaluation, dual-path glob matching, multi-repository Git change/diff support, cross-folder Explorer selection, and unified MCP workspace resolution when `workspaceFolder` is omitted.
- **Portable vs. Multi-Root `*.ctx.yaml` Presets**: Single-folder presets automatically project into unified multi-root mode and auto-strip `<alias>/` prefixes when saved from a single-folder selection so `.ctx.yaml` files remain repo-portable; cross-root selections save with `multiRoot: true`.
- **Smart Auto-Pack 2.0**: Exact `sharedPreamble` and final-part `taskInstructions` byte-budget accounting, **Pin Part** (`pinned: true` in UI and `*.ctx.yaml` schema) to lock hand-curated parts during repacking, and **Auto-Pack by Feature & Imports** clustering implementation modules with matching `.test`/`.spec` files and direct relative imports.
- **Multi-Line & `tsconfig` Path-Alias Import Graph (`imported-by`)**: Zero-dependency JSONC parser for `tsconfig.json` / `jsconfig.json` (`baseUrl`, `paths`, and single-level relative `extends`), multi-line JS/TS specifier extraction, and a bounded, incrementally invalidated reverse-import index surfacing **Imported By** callers in **Add Related Files...** and MCP `find_related_files`.
- **Portable Agent `SKILL.md` Bundles & Claude Code CLI Helper**: `Code Context: Install Workspace Agent Skills & Slash Commands` now scaffolds standard frontmatter `SKILL.md` bundles for Cursor (`.cursor/skills/code-context-builder/SKILL.md`) and Claude Code (`.claude/skills/code-context-builder/SKILL.md`), alongside a new **`Code Context: Copy Claude Code MCP Add Command`** (`claude mcp add --transport http ...`).
- **Large-File Inline Code Peek & Range Ergonomics**: Unblocked **Inline Code Peek** on ranged files above `fileHardLimitKB` up to `5 MB` (`maxInspectTextBytes`) via isolated `peekContent` storage, added `Shift+Click` range extension with live hover span highlighting, and added a one-click **Merge Overlapping** button for adjacent or overlapping line ranges.
- **Active Preset Dirty Indicator & Revert**: Live dirty dot (`•`) on the Presets menu trigger whenever the active session diverges from the loaded preset, paired with **Revert to Saved Preset**.

### Changed

- **Stateful Web Worker Delta Sync & Per-Part Memoization**: `renderWorker` now caches file text payloads by revision and memoizes rendered split parts by document fingerprint, eliminating megabyte structured-clones on 150 ms metadata/note edits and re-rendering only modified parts.
- **Zero-Dependency Syntax-Aware Token Estimator**: Replaced flat `chars / 4` estimation with an $O(N)$ BPE-approximating scanner (`estimateTokens`) modeling camelCase/digit subword splits, indentation merging, operator runs, and UTF-8 multi-byte codepoints, cached per file draft in `WeakMap`.

### Fixed

- Eliminated a 200 ms `SYNC_SESSION_STATE` debounce race where changing task instructions or client/name scrubbing rules and immediately clicking **Crystallize Snapshot** or **Batch Export** could use stale host session metadata.
- **Unified multi-root preset commands:** Presets saved with `multiRoot: true` apply, copy, export, and crystallize through the unified **All Workspaces (N)** session. Clearing that session and opening **Issues Only** stay on the unified panel.
- **Status bar workspace label:** The status bar keeps **All Workspaces (N)** after the bundle refresh instead of reverting to a single folder name.
- **Inline Code Peek vs. ranged reads:** Peek loads on files above `fileHardLimitKB` use a separate in-flight token, so opening **Inline Code Peek** cannot drop an in-progress range slice or the peek itself.
- MCP `initialize` and `vscode.lm` registration advertise server version `0.5.0`.

## 0.4.1

### Bug Fixes & Hardening

- **Secret preview and custom regex safety:** Masked previews redact every secret on the same line, including a neighbor inside the preview window, and report the correct line when a match begins with a newline. Custom patterns that use named backreferences (`\k<name>`) or quantified alternation groups (`(a|a)+`) are rejected before they can stall the extension host. Unquantified alternations such as `(FOO|BAR)_[0-9]+` stay allowed.
- **Client/name scrubbing completeness:** Multi-segment path needles such as `@acme/auth` match whole paths. An empty path replacement becomes `_` instead of an empty segment, and a slash inside a single-segment replacement is still neutralized to `-`. Committed Git comparison refs, split-index part ids, and snapshot titles are scrubbed once, so chained rules are not applied a second time to file paths or slugified part filenames.
- **Read failures stay visible and recoverable:** A file that fails to load shows an error banner and remains under **Issues Only**. **Use Skip Message** and **Reset to Sensitive Default** clear that error and unblock Copy/Export. Copy, Save, Crystallize, and Batch Export wait until the preview worker finishes, and **Copy Preview Text** on a large preview uses the same blockers and egress audit as the status bar.
- **File watcher, scan, and outline:** Newly created files are checked against `.gitignore`, tracked files under `build`, `dist`, `out`, or `coverage` still update when Git tracks them, and deleting the active custom root no longer leaves a blank tree. A scan continues when a nested directory or `.gitignore` cannot be read. Outline output includes module symbols (`namespace`, `declare module`, and Rust `mod`).
- **MCP, snapshots, and the audit log:** `find_related_files` returns no files and does not read sensitive or binary paths. `get_active_context` reports an error when a split range is out of bounds. `save_context_preset` keeps range anchors and clears a previous output-format override. A standalone preset whose `customRoot` directory was deleted falls back to the workspace root with a warning. Snapshot indexes include task instructions, scrub the Git ref once, record the real redaction count, and sort `part-10` after `part-2`. Concurrent egress writes no longer drop lines during rotation, and a second MCP start waits until the port is bound.

### Performance

- Import scanning no longer backtracks across a whole file on `export const` declarations.
- Cached diffs are reused instead of recomputed on every render. Render caches cap stored text, and folder checkboxes no longer scan the whole selection for every ignored directory.
- Bundling a preset whose file is already gone does not walk the workspace twice.

## 0.4.0

### New Features

- **`.ctx.yaml` JSON Schema Validation:** Published `schemas/ctx-preset.schema.json` and wired `contributes.yamlValidation` in `package.json` for autocomplete, hover documentation, and validation on `*.ctx.yaml` preset files.
- **Outline Output Mode (`mode: 'outline'`):** Added **Outline** mode across the inspector, presets, headless bundler, Markdown (`### \`path\` (outline)`), XML (`<file ... mode="outline">`), and MCP tools—powered natively by `vscode.executeDocumentSymbolProvider` with zero WASM/Tree-sitter overhead.
- **Add Related Files:** Added **Add Related Files...** to each file card's `•••` menu and the read-only `find_related_files` MCP tool, combining fast static relative import resolution (`src/core/importScanner.ts`) with IDE language-server definitions and references.
- **Task / Prompt Templates:** Added built-in (**Code Review**, **Diagnose & Fix Bug**, **Write Unit Tests**, **Refactor & Simplify**, **Architecture Walkthrough**) and custom task instruction templates in the **Overview** popover, persisted in sessions, `*.ctx.yaml` presets, and MCP tools, and rendered into Markdown (`## Task Instructions`) and XML (`<task_instructions>`).
- **Snapshot Diff:** Added **Code Context: Compare Snapshot...** on snapshot files and split snapshot folders in the **Presets & Snapshots** view to diff a snapshot against the **Current Active Context** or another crystallized snapshot using `vscode.diff`.
- **Client / Name Scrubbing:** Added `codeContextBuilder.scrubReplacements` and session/preset overrides (`scrubReplacements`) in the Settings popover and `*.ctx.yaml` presets to deterministically replace confidential client, org, and domain names across rendered file paths, trees, custom roots, titles, notes, diff headers, and code bodies (always running _after_ inline secret redaction).

### Security & Governance

- **MCP Mutation Confirmation & Tool Annotations:** Added explicit MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and `codeContextBuilder.mcp.presetMutationPolicy` (`prompt` | `always` | `never`) with workspace-scoped approval for `save_context_preset` and `crystallize_context_snapshot`.
- **Expanded Secret Redactor & ReDoS Guard:** Added built-in rules for Google API keys, JWTs, npm tokens, GitLab PATs, and Azure/SQL password segments, opt-in `codeContextBuilder.redactStrictness: 'strict'`, and static ReDoS validation (`isSafeCustomRegex`) rejecting backreferences and nested quantifiers.
- **Masked Secrets Preview:** Clicking the shield badge in the Status Bar or on any file card opens a popover showing matched files, line numbers, rule names, and `<REDACTED>` previews without exposing raw secrets.
- **Opt-In Egress Audit Log:** Added `codeContextBuilder.egressLog.enabled` and **Code Context: Open Egress Audit Log** to record SHA-256 JSONL audit trails inside VS Code's private workspace storage (`storageUri`).

### Performance & Bug Fixes

- **Web Worker Rendering & Virtualized Preview:** Offloaded Markdown/XML generation, secret redaction, and client scrubbing to a dedicated Web Worker, virtualized large previews (`> 1,500` lines), stabilized React `Set` props and memoized `FileTree`/`FileConfigCard`, and replaced full tree rescan payloads on file changes with incremental `treePatch` deltas.
- **Scanner & Headless Concurrency:** Pruned ignored subtrees (`node_modules`, `dist`, etc.) during scans, removed eager startup background scanning for MCP, consolidated `*.ctx.yaml` watchers, parallelized headless I/O (`concurrency = 8`), and added zero-allocation `utf8ByteLength` + per-file render caching.
- **Hardening & Edge Cases:** Added graceful degradation for empty split parts, wired `relocateSavedRanges` into stateless presets while protecting un-relocated drift anchors, capped `readDiffBase` Git blobs at 25 MB, guarded against symlink traversal loops, fixed `ContextBuilderPanel.current` lifecycle ordering, and resolved Status Bar loading error flashes and Code Peek retry edge cases.

## 0.3.1

### Bug Fixes & Hardening

- **Inline Secret Redactor Authority Bounds:** Anchored URL schemes and excluded `?` and `#` from username/password classes so ordinary URLs with ports and `@` in query strings or fragments (such as `http://localhost:3000?email=dev@example.com`) are no longer masked.
- **User-Owned Slash-Command Preservation:** Startup provisioning in Cursor now respects `<!-- code-context-builder:managed -->` and leaves customized files untouched, while **Code Context: Install Workspace Agent Skills & Slash Commands** prompts before overwriting unmanaged workspace command or skill files.
- **Headless `customRoot` Fallback:** When a preset's `customRoot` directory no longer exists on disk, headless bundling under `missingFiles: 'warning'` falls back to the workspace root with a warning while still rejecting path-escape and `.git` roots.
- **Range Drift on Hard-Limit Files & Comma Specs:** Sliced range reads on files above `fileHardLimitKB` now return host-computed drift and relocation hints, and comma-separated range specs (`L1:4, L15`) expand into individual spans before saving presets or evaluating anchors.
- **Non-Destructive Same-Day Snapshots:** Crystallizing multiple snapshots with the same title/date appends `-2`, `-3`, etc. for both standalone files and split snapshot directories, preserving prior snapshots and preventing orphan part files.
- **File-Path Identity for Shared Presets:** Shared `.ctx.yaml` presets with matching `name` values in different directories coexist without clobbering each other, target exact `filePath` values on save/delete, reuse persistent Sidebar `PresetStore` caches, and refresh immediately when `codeContextBuilder.presets.directories` changes.
- **MCP Split-Mode Symmetry & Server Lifecycle:** `context://active`, `get_active_context` (with optional `partId`), and `curate_ui_selection` now handle multi-part split sessions natively without hitting the single-document `totalHardLimitKB` cap, and `McpHttpServer` guards against `start()`/`stop()` listener leaks.
- **Git Root Ordering & Live Diff Refresh:** Workspace snapshot stamping prefers the shallowest overlapping Git root over nested submodules, invalid ref comparisons no longer fall back to untracked files alone, and `Diff` mode subscribes to `repo.state.onDidChange` to invalidate stale `HEAD`/branch blobs after commits or checkouts.
- **Clean Panel Re-Initialization & Split Export Safety:** Opening an Explorer selection on an already-open builder tab resets stale split/preset/Git-ref state, split export/crystallize payloads carry explicit `customRoot` values, inactive-part soft total limits surface in `StatusBar` and **Suppress All Warnings**, and split exports validate limits synchronously across all parts.

### Performance

- **$O(N)$ Top-Down `.gitignore` & Fast Folder States:** Workspace scanning propagates `parentIgnored` top-down to skip redundant ancestor matcher walks, and `computeFolderCheckStates` skips ignored subtrees such as `node_modules` when no descendant is selected.
- **Memoized Draft Metrics & Lazy Line Splitting:** `FileDraft` byte/character counts use a soundness-checked `WeakMap` cache, and range renderers/bundlers avoid redundant `splitLines` passes when pre-sliced range text is already loaded.
- **Batched Parallel Content & Diff IPC:** Replaced per-file IPC loops with batched `GET_FILE_CONTENT_SLICES` and `GET_FILE_DIFF_BASES` requests processed at bounded concurrency (`8`), paired with short-lived inspection text caching and incremental leaf-delete tree updates.
- **Webview Split-Mode Memoization:** Stopped generating unused standalone documents in Split Mode, removed `activePartId` from the preview debounce key so switching part tabs is instant, memoized per-part renders and inspector selectors, and made the `Target Part Max KB` input draft-friendly.

## 0.3.0

### Breaking Changes

- **First-Class YAML Presets (`*.ctx.yaml`):** Shared presets now live as individual `.ctx.yaml` files in `.code-context/presets/` (configurable via `codeContextBuilder.presets.directories`) instead of `.vscode/code-context-presets.json`. Includes a one-click, non-destructive migrator (**Code Context: Migrate Legacy JSON Presets to YAML**).
- **Native Slash Commands Replace Stdio Alias Bridge:** Removed `codeContextBuilder.installShortMcpAlias`, `codeContextBuilder.removeShortMcpAlias`, `dist/mcp-stdio.cjs`, and `.cursor/mcp.json` / `.vscode/mcp.json` rewriting in favor of native `/ccb-curate` and `/ccb-preset` command/prompt files alongside zero-config HTTP MCP registration.
- **Guarded Unmatched Range Drift:** Saved preset ranges whose anchor no longer matches (`drifted_unmatched`) now raise an explicit warning in the inspector (showing the saved `headLine ... tailLine` preview, **Inspect in Code Peek**, and **Acknowledge Drift**) instead of silently emitting shifted lines.

### New Features

- **Split Contexts & Auto-Packing:** Presets and builder sessions support `mode: split` with multiple named parts, per-part titles and preambles, 1:1 file-to-part assignment, full round-trip session synchronization across the webview and Activity Bar **Active Context** view, cross-reference headers in rendered output, **Batch Export All Parts...** with automatic `<slug>-part-0-index.md` / `.xml` manifest & aggregated file tree alongside clean `<slug>-part-1-<part-id>.md` files, and deterministic directory-aware **Auto-Pack** under `targetPartMaxKB` (default `190 KB`).
- **Crystallize Snapshots:** Freeze active selections or saved presets into `.code-context/snapshots/` (`.md` or `.xml`) stamped with preset/title, Git branch, short commit SHA, and UTC timestamp—including a Git-stamped `part-0-index.md` / `.xml` aggregated overview for split snapshots.
- **Activity Bar Sidebar & Explorer Menus:** Added the **Code Context** Activity Bar container with **Active Context** and **Presets & Snapshots** tree views, plus File Explorer context menu actions (**Apply Preset in Builder**, **Copy Preset Context Bundle**, **Export Preset Bundle...**) on `*.ctx.yaml` files.
- **Webview UI Overhaul (Radix UI):** Rebuilt controls with `@radix-ui/react-*` primitives (`DropdownMenu`, `Popover`, `Tabs`, `Collapsible`, `Tooltip`) themed via `--vscode-*` tokens, featuring a single-row `AppHeader`, scoped `FileTree` quick-select toolbar, `SplitPartsBar`, and collapsible `FileConfigCard` rows.
- **MCP & Agent Skill Upgrades:**
  - Added MCP prompts `curate` and `preset`, tool `crystallize_context_snapshot`, and split-preset support (`mode`, `parts`, `partId`, `targetPartMaxKB`, `targetDirectory`) in `list_context_presets`, `get_preset_context`, and `save_context_preset`.
  - Auto-provisions `~/.cursor/commands/ccb-curate.md` and `ccb-preset.md` in Cursor when `codeContextBuilder.skills.autoInstallUserSlashCommands` is enabled, and adds **Code Context: Install Workspace Agent Skills & Slash Commands** for `.cursor/commands/`, `.cursor/rules/code-context.mdc`, and `.github/prompts/`.

### Bug Fixes

- **Non-Blocking MCP Startup:** Activated eagerly on `workspaceContains:**/*` and decoupled loopback HTTP bind, session-file creation, and IDE registration from the background `scanWorkspace()` disk walk so `tools/list` and `prompts/list` respond immediately on Windows and Cursor startup.
- **Non-Disruptive Panel Reveal:** Normalized Windows drive-letter casing in workspace URI comparisons (`areSameWorkspaceFolders`) and stopped passing `ViewColumn.Beside` when updating an already-open builder tab during MCP tool calls.

## 0.2.2

- Detect drifted preset line ranges and relocate them in one click. Missing preset files stay as a warning with **Remove Missing** and **Update Preset**, and they are left out of the tree and the document.
- Compare a Git branch, tag, or commit from VS Code's built-in Git API, and render unified diff hunks with the **Diff** output mode. The extension does not start a `git` process.
- Pick line ranges from **Inline Code Peek** inside the builder, and sort the inspector with **Largest First**. Each file shows its estimated tokens and share of the bundle.
- Show the active selection in the VS Code status bar. **Code Context: Copy Current Bundle to Clipboard** (`Ctrl+Alt+Shift+C`, `Cmd+Alt+Shift+C` on macOS) re-copies a fresh bundle and opens **Issues Only** when a hard limit or invalid range blocks the copy.
- Mask inline secrets in full, range, and diff output with built-in credential patterns and `redactPatterns`. The same masking runs in the builder, Quick Re-Copy, and MCP tools.
- Add an XML output template (`<context>`, `<file_tree>`, `<files>`, `<file>`) beside Markdown. Choose it in settings, the toolbar, a preset, or an MCP `outputFormat` argument.
- Register the MCP server as `ccb` and the prompt as `preset`. **Code Context: Enable Short MCP Slash Command (/ccb/preset)** writes a workspace stdio bridge to `dist/mcp-stdio.cjs`. Tool names are unchanged.

## 0.2.1

- Fix the local MCP server connection from Cursor. Cursor registers an extension HTTP server by URL and drops the bearer header, so this window's token is now accepted in the path `/mcp/<token>`. VS Code Copilot and copied client JSON still use `Authorization: Bearer` on `/mcp`.

## 0.2.0

- Start a loopback MCP server on `127.0.0.1` after startup when a workspace folder is open, without opening the builder first.
- Expose resource `context://active`, prompt `create-feature-preset`, and tools `get_active_context`, `generate_context_bundle`, `list_context_presets`, `get_preset_context`, `save_context_preset`, and `curate_ui_selection`.
- Register the server at runtime with VS Code Copilot (`vscode.lm`) and Cursor (`vscode.cursor.mcp`). VS Code `^1.95.0` still runs when neither API is present.
- Copy the current window's MCP client JSON from **Code Context: Copy MCP Server Config (JSON)** or the **MCP: Active** status pill. Restart rotates the bearer token.
- Add `mcp.enabled`, `mcp.allowUiMutation`, and `mcp.allowPresetMutation`. Preset and UI writes stay off when those settings are false.
- Keep `sensitiveFiles`, binary omission, `.gitignore`, and size limits in force for every MCP read and write, including a tampered shared preset.

## 0.1.1

- Add an optional overview note under the document title. It counts toward the document size and token estimate.
- Save the generated Markdown with **Save .md...**, using the same blockers as copy.
- Select open text tabs, or staged, unstaged, and untracked Git files, in one click. Git uses VS Code's built-in Git API.
- Add the current editor selection as line ranges from the editor context menu without clearing files already checked.
- Save, apply, and delete named presets in workspace state or in `.vscode/code-context-presets.json`.
- Skip full-file reads once a file is already over the hard size limit, and fence `.env` files as `sh`.

## 0.1.0

Initial release of Code Context Builder.

- Select workspace files and copy a structured Markdown context document to the clipboard.
- Choose full file, line ranges, or a custom description for each file, including sensitive and binary files.
- Preview size warnings against per-file and whole-document limits, and estimate tokens with a character heuristic.
- Evaluate `.gitignore`, sensitive-file globs, and language overrides against workspace-root paths while displaying a custom root.
