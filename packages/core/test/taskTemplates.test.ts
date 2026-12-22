import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_TASK_TEMPLATES,
  resolveTaskInstructions,
} from '../src/taskTemplates';
import { generateMarkdown } from '../src/markdownGenerator';
import { renderXml } from '../src/xmlRenderer';

describe('taskTemplates', () => {
  it('resolves built-in, custom, and none template modes', () => {
    expect(resolveTaskInstructions(undefined, undefined)).toBeUndefined();
    expect(resolveTaskInstructions('none', 'ignored')).toBeUndefined();
    expect(resolveTaskInstructions('review', '')).toBe(
      BUILT_IN_TASK_TEMPLATES[0]!.body,
    );
    expect(resolveTaskInstructions('review', '  Custom override  ')).toBe(
      'Custom override',
    );
    expect(resolveTaskInstructions('custom', '  ')).toBeUndefined();
    expect(resolveTaskInstructions('custom', 'Check SQL queries.')).toBe(
      'Check SQL queries.',
    );
  });

  it('renders task instructions in Markdown and XML', () => {
    const task = resolveTaskInstructions('write-tests', undefined)!;
    const md = generateMarkdown({
      documentTitle: 'Tests',
      customRootRelToWorkspace: '',
      treeStyle: 'unicode',
      taskInstructions: task,
      taskTemplateId: 'write-tests',
      files: [
        {
          workspaceRelPath: 'src/a.ts',
          displayRelPath: 'src/a.ts',
          mode: 'full',
          content: 'export const a = 1;',
          languageId: 'typescript',
        },
      ],
    });
    expect(md.markdown).toContain(`## Task Instructions\n\n${task}\n`);

    const xml = renderXml({
      documentTitle: 'Tests',
      customRootRelToWorkspace: '',
      treeStyle: 'unicode',
      taskInstructions: task,
      taskTemplateId: 'write-tests',
      files: [],
    });
    expect(xml.xml).toContain(
      `<task_instructions template="write-tests">\n${task}\n</task_instructions>`,
    );
  });
});
