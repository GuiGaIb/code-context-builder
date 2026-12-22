import { describe, expect, it } from 'vitest';
import { resolveTaskInstructions } from '@ccb/core/taskTemplates';
import { renderSplitBundleIndex } from '../src/splitBundler';

describe('taskTemplates split index', () => {
  it('renders task instructions in the split bundle index', () => {
    const task = resolveTaskInstructions('write-tests', undefined)!;
    const splitIndexMd = renderSplitBundleIndex({
      parentTitle: 'Big Bundle',
      taskInstructions: task,
      taskTemplateId: 'write-tests',
      customRoot: '',
      treeStyle: 'unicode',
      outputFormat: 'markdown',
      fileNameForPart: (index, id) => `big-part-${index}-${id}.md`,
      parts: [
        {
          id: 'core',
          title: 'Core',
          partIndex: 1,
          bytes: 100,
          estimatedTokens: 25,
          files: [{ displayRelPath: 'src/a.ts', mode: 'full' }],
        },
      ],
    });
    expect(splitIndexMd.content).toContain(`## Task Instructions\n\n${task}`);
  });
});
