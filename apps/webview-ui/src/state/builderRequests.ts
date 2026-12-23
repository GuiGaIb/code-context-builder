import { limitsFromConfig } from '@ccb/core/config';
import { maxInspectTextBytes } from '@ccb/core/fileInspector';
import {
  contentSliceAnchors,
  needsDiffBase,
  needsOutline,
  pendingContentRequest,
} from '@ccb/core/outputState';
import type {
  ExtensionConfig,
  FileContentSliceRequestItem,
  FileDiffBaseRequestItem,
  FileOutlineRequestItem,
  HostToWebviewMessage,
  WebviewToHostMessage,
} from '@ccb/core/protocol';
import type { BuilderState } from './reducer';

export class BuilderRequestCoordinator {
  private readonly metaSent = new Map<string, number>();
  private readonly contentRequests = new RequestTracker();
  private readonly diffRequests = new RequestTracker();
  private readonly outlineRequests = new RequestTracker();
  private readonly peekSent = new Map<string, number>();
  private readonly failedPeekPaths = new Set<string>();
  private readonly peekInflight = new Map<string, number>();

  /**
   * Filter and validate an incoming host message against in-flight request epochs and tokens.
   * Returns `undefined` when the message is stale and should be dropped.
   */
  receiveHostMessage(
    message: HostToWebviewMessage,
    files: BuilderState['files'],
  ): HostToWebviewMessage | undefined {
    if (message.type === 'FILE_DATA_RESULT') {
      const payload = message.payload.filter((item) => {
        const file = files.find(
          (entry) => entry.draft.workspaceRelPath === item.workspaceRelPath,
        );
        if (file === undefined) {
          return false;
        }
        if (item.epoch !== undefined) {
          return item.epoch === file.epoch;
        }
        return this.metaSent.get(item.workspaceRelPath) === file.epoch;
      });
      return { ...message, payload };
    }
    if (
      message.type === 'HOST_ERROR' &&
      message.workspaceRelPath !== undefined
    ) {
      const failedPath = message.workspaceRelPath;
      const file = files.find(
        (entry) => entry.draft.workspaceRelPath === failedPath,
      );
      if (file === undefined) {
        return undefined;
      }
      const errorEpoch = message.epoch ?? parseTokenEpoch(message.token);
      if (errorEpoch === undefined || errorEpoch !== file.epoch) {
        return undefined;
      }
      if (message.token !== undefined) {
        if (
          this.peekInflight.get(failedPath) === file.epoch &&
          message.token === String(file.epoch)
        ) {
          this.peekInflight.delete(failedPath);
          this.peekSent.delete(failedPath);
          this.failedPeekPaths.add(failedPath);
          return message;
        }
        if (this.contentRequests.sent.get(failedPath) === message.token) {
          this.contentRequests.noteFailure(failedPath);
          return message;
        }
        if (this.diffRequests.sent.get(failedPath) === message.token) {
          this.diffRequests.noteFailure(failedPath);
          return message;
        }
        if (this.outlineRequests.sent.get(failedPath) === message.token) {
          this.outlineRequests.noteFailure(failedPath);
          return message;
        }
        return undefined;
      }
      if (this.peekInflight.get(failedPath) === file.epoch) {
        this.peekInflight.delete(failedPath);
        this.peekSent.delete(failedPath);
        this.failedPeekPaths.add(failedPath);
        return message;
      }
      if (
        parseTokenEpoch(this.contentRequests.sent.get(failedPath)) ===
        file.epoch
      ) {
        this.contentRequests.noteFailure(failedPath);
        return message;
      }
      if (
        parseTokenEpoch(this.diffRequests.sent.get(failedPath)) === file.epoch
      ) {
        this.diffRequests.noteFailure(failedPath);
        return message;
      }
      if (
        parseTokenEpoch(this.outlineRequests.sent.get(failedPath)) ===
        file.epoch
      ) {
        this.outlineRequests.noteFailure(failedPath);
        return message;
      }
      return undefined;
    }
    if (message.type === 'FILE_SLICE_RESULT') {
      const file = files.find(
        (entry) => entry.draft.workspaceRelPath === message.workspaceRelPath,
      );
      if (file === undefined) {
        return undefined;
      }
      if (message.purpose === 'peek') {
        if (
          this.peekSent.get(message.workspaceRelPath) !== file.epoch ||
          message.token !== String(file.epoch)
        ) {
          return undefined;
        }
        this.failedPeekPaths.delete(message.workspaceRelPath);
        this.peekInflight.delete(message.workspaceRelPath);
        return message;
      }
      if (
        !this.contentRequests.accept(
          message.workspaceRelPath,
          message.token,
          undefined,
        )
      ) {
        return undefined;
      }
      this.failedPeekPaths.delete(message.workspaceRelPath);
      this.peekInflight.delete(message.workspaceRelPath);
      return message;
    }
    if (message.type === 'FILE_SLICE_RESULTS') {
      const items = message.items.filter((item) =>
        acceptContentResult(
          item,
          files,
          this.contentRequests,
          this.failedPeekPaths,
          this.peekInflight,
        ),
      );
      if (items.length === 0) {
        return undefined;
      }
      return { ...message, items };
    }
    if (message.type === 'FILE_DIFF_BASE_RESULTS') {
      const items = message.items.filter((item) =>
        this.diffRequests.accept(item.workspaceRelPath, item.token, item.error),
      );
      if (items.length === 0) {
        return undefined;
      }
      return { ...message, items };
    }
    if (message.type === 'FILE_OUTLINE_RESULTS') {
      const items = message.items.filter((item) =>
        this.outlineRequests.accept(
          item.workspaceRelPath,
          item.token,
          item.error,
        ),
      );
      if (items.length === 0) {
        return undefined;
      }
      return { ...message, items };
    }
    if (message.type === 'GIT_STATE_CHANGED') {
      this.diffRequests.clear();
    }
    return message;
  }

  /** Collect batched metadata, content, diff-base, and outline requests for the current state. */
  collectRequests(state: BuilderState): WebviewToHostMessage[] {
    const live = new Set(
      state.files.map((file) => file.draft.workspaceRelPath),
    );
    pruneMap(this.metaSent, live);
    this.contentRequests.prune(live);
    this.diffRequests.prune(live);
    this.outlineRequests.prune(live);
    pruneMap(this.peekSent, live);
    pruneSet(this.failedPeekPaths, live);
    pruneMap(this.peekInflight, live);

    const outgoing: WebviewToHostMessage[] = [];
    const pendingMeta: string[] = [];
    const epochs: Record<string, number> = {};
    for (const file of state.files) {
      if (file.metaEpoch === file.epoch) {
        continue;
      }
      const path = file.draft.workspaceRelPath;
      if (this.metaSent.get(path) === file.epoch) {
        continue;
      }
      this.metaSent.set(path, file.epoch);
      pendingMeta.push(path);
      epochs[path] = file.epoch;
    }
    if (pendingMeta.length > 0) {
      outgoing.push({
        type: 'LOAD_FILE_METADATA',
        workspaceRelPaths: pendingMeta,
        epochs,
      });
    }

    const limits = limitsFromConfig(state.config);
    const contentItems: FileContentSliceRequestItem[] = [];
    const diffItems: FileDiffBaseRequestItem[] = [];
    const outlineItems: FileOutlineRequestItem[] = [];
    for (const file of state.files) {
      if (file.metaEpoch !== file.epoch || file.draft.metadata === undefined) {
        continue;
      }
      const request = pendingContentRequest(file.draft, limits);
      if (request !== undefined && file.contentEpoch !== file.epoch) {
        const path = file.draft.workspaceRelPath;
        const anchors =
          request.ranges === undefined ? [] : contentSliceAnchors(file.draft);
        const token =
          request.ranges === undefined
            ? String(file.epoch)
            : `${file.epoch}:${request.ranges.map((range) => `${range.start}-${range.end}`).join(',')}|${anchors.map((item) => `${item.start}-${item.end}:${item.anchor.sliceHash}`).join(',')}`;
        const signature = contentSignature(
          token,
          file.draft.mode,
          file.draft.sensitive,
          state.gitDiffBaseRef,
        );
        if (
          this.contentRequests.claim(
            path,
            token,
            signature,
            file.draft.readError,
          )
        ) {
          const purpose = file.draft.mode === 'diff' ? 'diff' : 'full';
          const includeSensitive = !file.draft.sensitive;
          contentItems.push({
            workspaceRelPath: path,
            ...(request.ranges !== undefined ? { ranges: request.ranges } : {}),
            ...(anchors.length > 0 ? { anchors } : {}),
            purpose,
            includeSensitive,
            token,
          });
        }
      }
      if (needsDiffBase(file.draft)) {
        const path = file.draft.workspaceRelPath;
        const ref = state.gitDiffBaseRef ?? 'HEAD';
        const token = `${file.epoch}:${ref}`;
        const signature = `${token}|${file.draft.sensitive ? '1' : '0'}`;
        const diffError =
          file.draft.mode === 'diff' ? file.draft.diffReadError : undefined;
        if (this.diffRequests.claim(path, token, signature, diffError)) {
          diffItems.push({
            workspaceRelPath: path,
            ref,
            includeSensitive: !file.draft.sensitive,
            token,
          });
        }
      }
      if (needsOutline(file.draft)) {
        const path = file.draft.workspaceRelPath;
        const token = String(file.epoch);
        const signature = `${token}|${file.draft.sensitive ? '1' : '0'}`;
        const outlineError =
          file.draft.mode === 'outline'
            ? file.draft.outlineReadError
            : undefined;
        if (this.outlineRequests.claim(path, token, signature, outlineError)) {
          outlineItems.push({
            workspaceRelPath: path,
            includeSensitive: !file.draft.sensitive,
            token,
          });
        }
      }
    }
    if (contentItems.length > 0) {
      outgoing.push({ type: 'GET_FILE_CONTENT_SLICES', items: contentItems });
    }
    if (diffItems.length > 0) {
      outgoing.push({ type: 'GET_FILE_DIFF_BASES', items: diffItems });
    }
    if (outlineItems.length > 0) {
      outgoing.push({ type: 'GET_FILE_OUTLINES', items: outlineItems });
    }
    return outgoing;
  }

  /** Build a tokened single-file peek request when eligible. */
  createPeekRequest(
    workspaceRelPath: string,
    files: BuilderState['files'],
    config: ExtensionConfig,
  ): WebviewToHostMessage | undefined {
    const file = files.find(
      (entry) => entry.draft.workspaceRelPath === workspaceRelPath,
    );
    if (
      file === undefined ||
      file.draft.metadata === undefined ||
      file.draft.sensitive ||
      file.draft.content !== undefined ||
      file.draft.peekContent !== undefined ||
      file.draft.metadata.byteSize > maxInspectTextBytes(config.fileHardLimitKB)
    ) {
      return undefined;
    }
    if (
      this.failedPeekPaths.has(workspaceRelPath) ||
      file.draft.readError !== undefined
    ) {
      this.peekSent.delete(workspaceRelPath);
      this.failedPeekPaths.delete(workspaceRelPath);
    }
    if (this.peekSent.get(workspaceRelPath) === file.epoch) {
      return undefined;
    }
    this.peekSent.set(workspaceRelPath, file.epoch);
    this.peekInflight.set(workspaceRelPath, file.epoch);
    return {
      type: 'GET_FILE_CONTENT_SLICE',
      workspaceRelPath,
      purpose: 'peek',
      includeSensitive: !file.draft.sensitive,
      token: String(file.epoch),
      epoch: file.epoch,
    };
  }
}

class RequestTracker {
  readonly sent = new Map<string, string>();
  readonly sig = new Map<string, string>();
  readonly failed = new Map<string, string>();

  prune(live: ReadonlySet<string>): void {
    pruneMap(this.sent, live);
    pruneMap(this.sig, live);
    pruneMap(this.failed, live);
  }

  clear(): void {
    this.sent.clear();
    this.sig.clear();
    this.failed.clear();
  }

  claim(
    path: string,
    token: string,
    signature: string,
    error: string | undefined,
  ): boolean {
    const failedSignature = this.failed.get(path);
    const blocked = failedSignature === signature && error !== undefined;
    const retryCleared = failedSignature === signature && error === undefined;
    if (
      blocked ||
      (!retryCleared &&
        this.sent.get(path) === token &&
        this.sig.get(path) === signature)
    ) {
      return false;
    }
    this.failed.delete(path);
    this.sig.set(path, signature);
    this.sent.set(path, token);
    return true;
  }

  noteFailure(path: string): void {
    const signature = this.sig.get(path);
    if (signature !== undefined) {
      this.failed.set(path, signature);
    }
  }

  clearFailure(path: string): void {
    this.failed.delete(path);
  }

  accept(path: string, token: string, error: string | undefined): boolean {
    if (this.sent.get(path) !== token) {
      return false;
    }
    if (error !== undefined) {
      this.noteFailure(path);
    } else {
      this.clearFailure(path);
    }
    return true;
  }
}

function parseTokenEpoch(token: string | undefined): number | undefined {
  if (token === undefined) {
    return undefined;
  }
  const match = /^(\d+)(?:$|:)/.exec(token);
  if (match === null) {
    return undefined;
  }
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
}

function pruneMap<V>(map: Map<string, V>, live: ReadonlySet<string>): void {
  for (const path of map.keys()) {
    if (!live.has(path)) {
      map.delete(path);
    }
  }
}

function pruneSet(set: Set<string>, live: ReadonlySet<string>): void {
  for (const path of set) {
    if (!live.has(path)) {
      set.delete(path);
    }
  }
}

function contentSignature(
  token: string,
  mode: string,
  sensitive: boolean,
  gitDiffBaseRef: string | undefined,
): string {
  const ref = mode === 'diff' ? (gitDiffBaseRef ?? 'HEAD') : '';
  return `${token}|${mode}|${sensitive ? '1' : '0'}|${ref}`;
}

function acceptContentResult(
  item: { workspaceRelPath: string; token: string; error?: string },
  files: BuilderState['files'],
  tracker: RequestTracker,
  failedPeekPaths: Set<string>,
  peekInflight: Map<string, number>,
): boolean {
  const file = files.find(
    (entry) => entry.draft.workspaceRelPath === item.workspaceRelPath,
  );
  if (
    file === undefined ||
    !tracker.accept(item.workspaceRelPath, item.token, item.error)
  ) {
    return false;
  }
  if (item.error === undefined) {
    failedPeekPaths.delete(item.workspaceRelPath);
    peekInflight.delete(item.workspaceRelPath);
  }
  return true;
}
