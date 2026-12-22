import { normalizeTrimmedText } from './fileInspector';

export type BuiltInTaskTemplateId =
  | 'none'
  | 'review'
  | 'explain-bug'
  | 'write-tests'
  | 'refactor'
  | 'architecture'
  | 'custom';

export interface TaskTemplateDefinition {
  id: Exclude<BuiltInTaskTemplateId, 'none' | 'custom'>;
  label: string;
  body: string;
}

export const BUILT_IN_TASK_TEMPLATES: readonly TaskTemplateDefinition[] = [
  {
    id: 'review',
    label: 'Code Review',
    body: 'Review the provided code context for bugs, edge cases, security issues, and performance regressions. Cite exact file paths and line numbers for each finding.',
  },
  {
    id: 'explain-bug',
    label: 'Diagnose & Fix Bug',
    body: 'Trace the control and data flow across the provided files to identify the root cause of the issue, then propose a minimal, well-tested fix.',
  },
  {
    id: 'write-tests',
    label: 'Write Unit Tests',
    body: 'Write focused, deterministic unit tests covering happy paths, boundary conditions, and error handling for the provided modules.',
  },
  {
    id: 'refactor',
    label: 'Refactor & Simplify',
    body: 'Identify opportunities to simplify logic, improve type safety, and eliminate duplication without changing external behavior.',
  },
  {
    id: 'architecture',
    label: 'Architecture Walkthrough',
    body: 'Summarize how the components in this context interact, highlighting entry points, state boundaries, and key invariants.',
  },
];

const BUILT_IN_BY_ID = new Map(
  BUILT_IN_TASK_TEMPLATES.map((template) => [template.id, template]),
);

export function parseTaskTemplateId(
  value: unknown,
): BuiltInTaskTemplateId | undefined {
  if (
    value === 'none' ||
    value === 'review' ||
    value === 'explain-bug' ||
    value === 'write-tests' ||
    value === 'refactor' ||
    value === 'architecture' ||
    value === 'custom'
  ) {
    return value;
  }
  return undefined;
}

export function getTaskTemplateDefinition(
  id: BuiltInTaskTemplateId,
): TaskTemplateDefinition | undefined {
  if (id === 'none' || id === 'custom') {
    return undefined;
  }
  return BUILT_IN_BY_ID.get(id);
}

export function resolveTaskInstructions(
  templateId: BuiltInTaskTemplateId | undefined,
  customText: string | undefined,
): string | undefined {
  if (templateId === undefined || templateId === 'none') {
    return undefined;
  }
  const normalizedCustom = normalizeTrimmedText(customText);
  if (templateId === 'custom') {
    return normalizedCustom === '' ? undefined : normalizedCustom;
  }
  if (normalizedCustom !== '') {
    return normalizedCustom;
  }
  return BUILT_IN_BY_ID.get(templateId)?.body;
}
