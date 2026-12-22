import { describe, expect, it } from 'vitest';
import { compileScrubber } from '@ccb/core/nameScrubber';
import { presetSlug } from '@ccb/core/yamlPreset';
import {
  renderIndexForSplitBundle,
  renderSplitBundleIndex,
  type SplitBundleResult,
} from '../src/splitBundler';

describe('nameScrubber split index', () => {
  it('scrubs split part ids without double-scrubbing filenames', () => {
    const scrubber = compileScrubber({
      Foo: 'Bar',
      Bar: 'Baz',
      acme: 'client',
    })!;
    const index = renderSplitBundleIndex(
      {
        parentTitle: 'Bundle',
        customRoot: '',
        treeStyle: 'unicode',
        outputFormat: 'xml',
        fileNameForPart: (_index, id) =>
          id === 'Foo' ? 'Foo-notes.xml' : `part-${id}.xml`,
        parts: [
          {
            id: 'acme-core',
            title: 'Core',
            partIndex: 1,
            bytes: 10,
            estimatedTokens: 3,
            files: [{ displayRelPath: 'src/a.ts', mode: 'full' }],
          },
          {
            id: 'Foo',
            title: 'Notes',
            partIndex: 2,
            bytes: 8,
            estimatedTokens: 2,
            files: [{ displayRelPath: 'src/b.ts', mode: 'full' }],
          },
        ],
      },
      scrubber,
    );
    expect(index.content).toContain('id="client-core"');
    expect(index.content).toContain('part-client-core.xml');
    expect(index.content).toContain('id="Bar"');
    expect(index.content).toContain('Bar-notes.xml');
    expect(index.content).not.toContain('acme');
    expect(index.content).not.toContain('Baz');
    expect(index.content).not.toContain('>Foo<');
  });

  it('scrubs index metadata once and slugs filenames after replacement', () => {
    const scrubber = compileScrubber({
      AcmeCorp: 'Foo',
      Foo: 'Bar',
      'acme.io': 'Client Org',
    })!;
    const part = (
      id: string,
      suggestedFileName?: string,
    ): SplitBundleResult['parts'][number] => ({
      ok: true,
      markdown: '',
      fileCount: 1,
      totalDocBytes: 10,
      estimatedTokens: 3,
      customRoot: 'apps/acme.io',
      warnings: [],
      copyBlockers: [],
      errors: [],
      redactedMatchCount: 0,
      id,
      title: 'AcmeCorp Core',
      partIndex: 1,
      totalParts: 1,
      includedFiles: [{ displayRelPath: 'src/Foo.ts', mode: 'full' }],
      suggestedFileName: suggestedFileName ?? '',
      exceedsTargetMaxKB: false,
    });
    const bundle = (files: SplitBundleResult['parts']): SplitBundleResult => ({
      ok: true,
      outputFormat: 'markdown',
      parentTitle: 'AcmeCorp Audit',
      treeStyle: 'unicode',
      customRoot: 'apps/acme.io',
      parts: files,
      indexSuggestedFileName: 'index.md',
      totalFileCount: 1,
      totalDocBytes: 10,
      totalEstimatedTokens: 3,
      totalRedactedMatchCount: 0,
      warnings: [],
      copyBlockers: [],
      errors: [],
    });
    const kept = renderIndexForSplitBundle(
      bundle([part('core', 'client-org-part-1.md')]),
      () => 'should-not-be-used.md',
      scrubber,
    );
    expect(kept.content).toContain('# Foo Audit — Split Context Index');
    expect(kept.content).toContain('`client-org-part-1.md`');
    expect(kept.content).toContain('`src/Foo.ts`');
    expect(kept.content).toContain('**Root dir**: `apps/Client Org`');
    expect(kept.content).not.toContain('src/Bar.ts');
    expect(kept.content).not.toContain('Bar Audit');
    expect(kept.content).not.toContain('should-not-be-used.md');

    const slugged = renderIndexForSplitBundle(
      bundle([part('acme.io')]),
      (_partIndex, partId) => `${presetSlug(partId)}.md`,
      scrubber,
    );
    expect(slugged.content).toContain('`client-org.md`');
    expect(slugged.content).not.toContain('acme.io');
    expect(slugged.content).not.toContain('client org.md');
  });
});
