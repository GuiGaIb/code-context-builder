import { describe, expect, it } from 'vitest';
import { decideExternalRowSync } from '../src/components/settings/externalRowSync';

describe('decideExternalRowSync', () => {
  it('keeps the focused draft when an older echo arrives', () => {
    expect(
      decideExternalRowSync({
        matches: false,
        focused: true,
        dirty: true,
        propsSignature: 'a',
        pendingSignature: 'ab',
        inflightSignatures: ['a', 'ab'],
      }),
    ).toEqual({ action: 'keep', clearPending: false });
  });

  it('ignores a stale echo after the field blurs', () => {
    expect(
      decideExternalRowSync({
        matches: false,
        focused: false,
        dirty: false,
        propsSignature: 'a',
        pendingSignature: 'ab',
        inflightSignatures: ['a', 'ab'],
      }),
    ).toEqual({ action: 'keep', clearPending: false });
  });

  it('adopts a reset that this editor did not write', () => {
    expect(
      decideExternalRowSync({
        matches: false,
        focused: false,
        dirty: false,
        propsSignature: '',
        pendingSignature: 'ab',
        inflightSignatures: ['ab'],
      }),
    ).toEqual({ action: 'adopt' });
  });

  it('clears the pending write once the echo matches the rows on screen', () => {
    expect(
      decideExternalRowSync({
        matches: true,
        focused: false,
        dirty: false,
        propsSignature: 'ab',
        pendingSignature: 'ab',
        inflightSignatures: ['a', 'ab'],
      }),
    ).toEqual({ action: 'keep', clearPending: true });
  });
});
