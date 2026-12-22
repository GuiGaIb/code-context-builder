import {
  renderDocuments,
  WorkerRenderSession,
  type RenderDeltaRequest,
  type RenderDocumentInput,
} from './renderJob';
import type { RedactOptions } from '@ccb/core/secretRedactor';

export interface WorkerRenderJob {
  type?: 'RENDER';
  seq: number;
  redactOptions: RedactOptions;
  scrubReplacements?: Record<string, string>;
  documents: RenderDocumentInput[];
}

export type WorkerIncomingMessage = WorkerRenderJob | RenderDeltaRequest;

const session = new WorkerRenderSession();

self.onmessage = (event: MessageEvent<WorkerIncomingMessage>) => {
  const data = event.data;
  if (data.type === 'RENDER_DELTA') {
    const rendered = session.applyDeltaAndRender(data);
    self.postMessage({ seq: data.seq, rendered });
    return;
  }
  const rendered = renderDocuments(
    data.redactOptions,
    data.documents,
    data.scrubReplacements,
  );
  self.postMessage({ seq: data.seq, rendered });
};
