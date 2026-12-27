import { describe, expect, it } from 'vitest';
import {
  SENSITIVE_MANUAL_MESSAGE,
  TOTAL_HARD_LIMIT_BLOCKER,
  TOTAL_SOFT_LIMIT_BLOCKER,
  TOTAL_SOFT_LIMIT_WARNING,
  evaluateFileByteLimit,
  evaluateTotalByteLimit,
  fileHardLimitBlocker,
  fileSoftLimitBlocker,
  fileSoftLimitWarning,
  gitignoreBlocker,
  gitignoreWarning,
  hardSkipMessage,
  missingDescriptionMessage,
  resolveEffectiveSensitivity,
  shouldBlockUnmatchedDrift,
  shouldWarnOrBlockGitignore,
  softSkipMessage,
  unmatchedDriftBlocker,
} from '../src/contextPolicy';

const FILE_LIMITS = { fileSoftLimitKB: 1, fileHardLimitKB: 2 };
const TOTAL_LIMITS = { totalSoftLimitKB: 1, totalHardLimitKB: 2 };

describe('resolveEffectiveSensitivity', () => {
  it('honors an explicit opt-out only under the active policy', () => {
    const active = resolveEffectiveSensitivity({
      policy: 'active',
      explicitSensitive: false,
      matchedSensitiveMessage: 'Secret omitted.',
    });
    expect(active).toEqual({ sensitive: false, description: '' });

    const stateless = resolveEffectiveSensitivity({
      policy: 'stateless',
      explicitSensitive: false,
      matchedSensitiveMessage: 'Secret omitted.',
    });
    expect(stateless.sensitive).toBe(true);
    expect(stateless.description).toBe('Secret omitted.');
  });

  it('enforces an explicit sensitive flag under both policies', () => {
    for (const policy of ['active', 'stateless'] as const) {
      const resolved = resolveEffectiveSensitivity({
        policy,
        explicitSensitive: true,
      });
      expect(resolved).toEqual({
        sensitive: true,
        description: SENSITIVE_MANUAL_MESSAGE,
      });
    }
  });

  it('keeps a custom description over the glob or manual fallback', () => {
    const resolved = resolveEffectiveSensitivity({
      policy: 'active',
      matchedSensitiveMessage: 'Secret omitted.',
      callerDescription: '  Authored note.  ',
    });
    expect(resolved).toEqual({
      sensitive: true,
      description: 'Authored note.',
    });
  });
});

describe('limit, gitignore, and drift predicates', () => {
  it('classifies file and total byte limits and unacknowledged soft warnings', () => {
    expect(evaluateFileByteLimit(512, FILE_LIMITS, 'active', false)).toEqual({
      level: 'ok',
      unacknowledgedSoft: false,
    });
    expect(evaluateFileByteLimit(1500, FILE_LIMITS, 'active', false)).toEqual({
      level: 'soft',
      unacknowledgedSoft: true,
    });
    expect(evaluateFileByteLimit(1500, FILE_LIMITS, 'active', true)).toEqual({
      level: 'soft',
      unacknowledgedSoft: false,
    });
    expect(evaluateFileByteLimit(1500, FILE_LIMITS, 'stateless', true)).toEqual(
      { level: 'soft', unacknowledgedSoft: true },
    );
    expect(evaluateFileByteLimit(3000, FILE_LIMITS, 'active', true)).toEqual({
      level: 'hard',
      unacknowledgedSoft: false,
    });

    expect(evaluateTotalByteLimit(1500, TOTAL_LIMITS, 'active', false)).toEqual(
      { level: 'soft', unacknowledgedSoft: true },
    );
    expect(evaluateTotalByteLimit(1500, TOTAL_LIMITS, 'active', true)).toEqual({
      level: 'soft',
      unacknowledgedSoft: false,
    });
    expect(
      evaluateTotalByteLimit(3000, TOTAL_LIMITS, 'stateless', true),
    ).toEqual({ level: 'hard', unacknowledgedSoft: false });
  });

  it('warns or blocks gitignore and unmatched drift from the shared predicates', () => {
    expect(
      shouldWarnOrBlockGitignore({
        respectGitignore: true,
        ignored: true,
        policy: 'active',
        gitignoreAck: false,
      }),
    ).toBe(true);
    expect(
      shouldWarnOrBlockGitignore({
        respectGitignore: true,
        ignored: true,
        policy: 'active',
        gitignoreAck: true,
      }),
    ).toBe(false);
    expect(
      shouldWarnOrBlockGitignore({
        respectGitignore: true,
        ignored: true,
        policy: 'stateless',
        gitignoreAck: true,
      }),
    ).toBe(true);
    expect(
      shouldWarnOrBlockGitignore({
        respectGitignore: false,
        ignored: true,
        policy: 'active',
      }),
    ).toBe(false);

    expect(
      shouldBlockUnmatchedDrift({
        policy: 'active',
        hasUnmatchedDrift: true,
        driftAck: false,
      }),
    ).toBe(true);
    expect(
      shouldBlockUnmatchedDrift({
        policy: 'active',
        hasUnmatchedDrift: true,
        driftAck: true,
      }),
    ).toBe(false);
    expect(
      shouldBlockUnmatchedDrift({
        policy: 'stateless',
        hasUnmatchedDrift: true,
        driftAck: false,
      }),
    ).toBe(false);
  });
});

describe('canonical blocker and warning formatters', () => {
  it('keeps the historical user-facing strings byte-for-byte', () => {
    expect(fileHardLimitBlocker('src/big.ts')).toBe(
      'Resolve the hard size limit on src/big.ts.',
    );
    expect(fileSoftLimitBlocker('src/big.ts')).toBe(
      'Acknowledge the size warning on src/big.ts, or suppress all warnings.',
    );
    expect(fileSoftLimitWarning('src/big.ts')).toBe(
      'Size warning on src/big.ts.',
    );
    expect(gitignoreBlocker('tmp/out.ts')).toBe(
      'Acknowledge the .gitignore warning on tmp/out.ts, or skip the file.',
    );
    expect(gitignoreWarning('tmp/out.ts')).toBe(
      'Gitignored file included: tmp/out.ts.',
    );
    expect(unmatchedDriftBlocker('src/app.ts')).toBe(
      'Acknowledge or relocate the drifted line range on src/app.ts.',
    );
    expect(missingDescriptionMessage()).toBe('Enter a custom description.');
    expect(missingDescriptionMessage('src/app.ts')).toBe(
      'Enter a custom description (src/app.ts).',
    );
    expect(TOTAL_HARD_LIMIT_BLOCKER).toBe(
      'The document exceeds the hard size limit.',
    );
    expect(TOTAL_SOFT_LIMIT_BLOCKER).toBe(
      'Acknowledge the total size warning.',
    );
    expect(TOTAL_SOFT_LIMIT_WARNING).toBe(
      'The document exceeds the soft size limit.',
    );
    expect(hardSkipMessage(2048)).toContain('exceeds hard limit');
    expect(softSkipMessage(1500)).toContain('exceeds warning threshold');
  });
});
