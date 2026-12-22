import { describe, expect, it } from 'vitest';
import { redactWarningTransition } from '../src/redactWarning';

describe('redactWarningTransition', () => {
  it('warns once per invalid set and stays quiet when the set is empty or unchanged', () => {
    const first = redactWarningTransition('', ['(', '[']);
    expect(first.message).toBe(
      'Code Context Builder ignored invalid redactPatterns: (, [',
    );
    expect(
      redactWarningTransition(first.key, ['(', '[']).message,
    ).toBeUndefined();
    const cleared = redactWarningTransition(first.key, []);
    expect(cleared.message).toBeUndefined();
    expect(cleared.key).toBe('');
    const again = redactWarningTransition(cleared.key, ['(']);
    expect(again.message).toContain('(');
    expect(again.message).not.toContain('[');
  });
});
