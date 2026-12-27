import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** Test files under each project's test directory. A missing packages or apps group is skipped. */
function collectTestFiles(groupDir: string): string[] {
  let projects;
  try {
    projects = readdirSync(groupDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const project of projects) {
    if (project.isDirectory()) {
      collectTestDirectory(join(groupDir, project.name, 'test'), files);
    }
  }
  return files;
}

function collectTestDirectory(directory: string, files: string[]): void {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      collectTestDirectory(fullPath, files);
      continue;
    }
    if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.tsx')) {
      files.push(fullPath);
    }
  }
}
import {
  compileRedactor,
  isSafeCustomRegex,
  maskStraddlingRangeSlice,
  redactRangeSpan,
  redactText,
  type RedactOptions,
} from '../src/secretRedactor';

const DASHES = '-----';
const PEM = [
  `${DASHES}BEGIN RSA PRIVATE KEY${DASHES}`,
  'abc123',
  `${DASHES}END RSA PRIVATE KEY${DASHES}`,
].join('\n');
const OPENAI = `sk-${'a'.repeat(20)}`;
const ANTHROPIC = `sk-ant-${'b'.repeat(20)}`;
const STRIPE = `sk-live_${'c'.repeat(20)}`;
const SLACK = `xoxb-${'d'.repeat(10)}`;
const SENDGRID = `SG.${'e'.repeat(16)}.${'f'.repeat(16)}`;
const GITHUB = `ghp_${'g'.repeat(30)}`;
const GITHUB_PAT = `github_pat_${'h'.repeat(40)}`;
const AWS = `AKIA${'A1B2C3D4E5F6G7H8'}`;

function redactor(
  overrides: Partial<RedactOptions> = {},
  patterns: readonly string[] = [],
) {
  return compileRedactor({
    enableInlineRedaction: true,
    builtInRedactPatterns: true,
    redactPatterns: patterns,
    ...overrides,
  });
}

describe('compileRedactor built-ins', () => {
  it('replaces a PEM block and does not leave the interior key material', () => {
    const result = redactText(`before\n${PEM}\nafter ${OPENAI}`, redactor());
    expect(result.text).toBe(
      [
        'before',
        `${DASHES}BEGIN PRIVATE KEY${DASHES}`,
        '<REDACTED>',
        `${DASHES}END PRIVATE KEY${DASHES}`,
        `after <REDACTED>`,
      ].join('\n'),
    );
    expect(result.matchCount).toBe(2);
    expect(result.text).not.toContain('abc123');
    expect(result.text).not.toContain(OPENAI);
  });

  it('masks Stripe and restricted keys that use underscores', () => {
    const live = `sk_live_${'a'.repeat(20)}`;
    const testKey = `sk_test_${'b'.repeat(20)}`;
    const restricted = `rk_live_${'c'.repeat(20)}`;
    const result = redactText(
      [live, testKey, restricted].join('\n'),
      redactor(),
    );
    expect(result.text).toBe(
      ['<REDACTED>', '<REDACTED>', '<REDACTED>'].join('\n'),
    );
    expect(result.matchCount).toBe(3);
  });

  it('reports a later secret on its original line after a multi-line private key is collapsed', () => {
    const interior = Array.from({ length: 25 }, () => 'line').join('\n');
    const pem = [
      `${DASHES}BEGIN RSA PRIVATE KEY${DASHES}`,
      interior,
      `${DASHES}END RSA PRIVATE KEY${DASHES}`,
    ].join('\n');
    const awsLine = pem.split('\n').length + 2;
    const result = redactText(`${pem}\n\n${AWS}`, redactor());
    expect(
      result.occurrences.find((item) => item.rule === 'PEM Private Key')?.line,
    ).toBe(1);
    expect(
      result.occurrences.find((item) => item.rule === 'AWS Access Key')?.line,
    ).toBe(awsLine);
    expect(result.text.split('\n')).toHaveLength(5);
  });

  it('does not let a custom pattern that matches a newline shift a later secret', () => {
    const source = `header\nfoo\nbar\n${AWS}`;
    const result = redactText(
      source,
      redactor({ builtInRedactPatterns: false }, [
        'foo\\nbar',
        'AKIA[0-9A-Z]{16}',
      ]),
    );
    expect(result.occurrences.map((item) => item.line)).toEqual([2, 4]);
    expect(result.text).toBe('header\n<REDACTED>\n<REDACTED>');
  });

  it('does not redact an unclosed PEM marker', () => {
    const source = `-----BEGIN PRIVATE KEY-----\n${'a'.repeat(20000)}`;
    const result = redactText(source, redactor());
    expect(result.matchCount).toBe(0);
    expect(result.text).toBe(source);
  });

  it('masks prefixed OpenAI, Anthropic, Stripe, Slack, and SendGrid keys', () => {
    const source = [OPENAI, ANTHROPIC, STRIPE, SLACK, SENDGRID].join('\n');
    const result = redactText(source, redactor());
    expect(result.text).toBe(
      [
        '<REDACTED>',
        '<REDACTED>',
        '<REDACTED>',
        '<REDACTED>',
        '<REDACTED>',
      ].join('\n'),
    );
    expect(result.matchCount).toBe(5);
  });

  it('masks GitHub tokens', () => {
    const result = redactText(`token ${GITHUB} and ${GITHUB_PAT}`, redactor());
    expect(result.text).toBe('token <REDACTED> and <REDACTED>');
    expect(result.matchCount).toBe(2);
  });

  it('masks AWS access key ids', () => {
    const result = redactText(`id=${AWS}`, redactor());
    expect(result.text).toBe('id=<REDACTED>');
    expect(result.matchCount).toBe(1);
  });

  it('masks connection-string passwords and keeps the scheme and username', () => {
    const source = `postgres://app:${'s3' + 'cret'}@localhost:5432/db`;
    const once = redactText(source, redactor());
    expect(once.text).toBe('postgres://app:<REDACTED>@localhost:5432/db');
    expect(once.matchCount).toBe(1);
    const twice = redactText(once.text, redactor());
    expect(twice.text).toBe(once.text);
    expect(twice.matchCount).toBe(0);
  });

  it('masks Bearer tokens and keeps the prefix', () => {
    const token = 'a'.repeat(20);
    const result = redactText(`Authorization: bearer ${token}`, redactor());
    expect(result.text).toBe('Authorization: bearer <REDACTED>');
    expect(result.matchCount).toBe(1);
  });

  it('masks Base64 bearer tokens that end in padding', () => {
    const padded = `${'a'.repeat(18)}==`;
    const single = `${'b'.repeat(19)}=`;
    const result = redactText(`Bearer ${padded}\nbearer ${single}`, redactor());
    expect(result.text).toBe('Bearer <REDACTED>\nbearer <REDACTED>');
    expect(result.matchCount).toBe(2);
    expect(result.text).not.toContain('=');
  });

  it('does not treat a Bearer word on the previous line as a token', () => {
    const source = '// Authorization: Bearer\nconst twentyCharacterIdent = 1;';
    const result = redactText(source, redactor());
    expect(result.matchCount).toBe(0);
    expect(result.text).toContain('twentyCharacterIdent');
    const horizontal = redactText(
      `Authorization: Bearer \t ${'a'.repeat(22)}`,
      redactor(),
    );
    expect(horizontal.text).toBe('Authorization: Bearer \t <REDACTED>');
    expect(horizontal.matchCount).toBe(1);
  });

  it('redacts a Redis URL that has an empty username', () => {
    const result = redactText(
      `redis://:${'my_' + 'redis_pw'}@127.0.0.1:6379/0`,
      redactor(),
    );
    expect(result.text).toBe('redis://:<REDACTED>@127.0.0.1:6379/0');
    expect(result.matchCount).toBe(1);
  });

  it('leaves ordinary URLs with a port and an @ in the query or fragment untouched', () => {
    const sources = [
      `http://localhost:3000?email=${'dev' + '@example.com'}`,
      'https://api.dev:8443/v1/users?lookup=admin@corp.io',
      'http://127.0.0.1:8080/docs#section@2',
    ];
    for (const source of sources) {
      const result = redactText(source, redactor());
      expect(result.matchCount).toBe(0);
      expect(result.text).toBe(source);
    }
  });

  it('masks only the password when a real connection string also has an @ in the query', () => {
    const source = `postgres://app:${'s3' + 'cret'}@localhost:5432/db?options=user@host`;
    const once = redactText(source, redactor());
    expect(once.text).toBe(
      'postgres://app:<REDACTED>@localhost:5432/db?options=user@host',
    );
    expect(once.matchCount).toBe(1);
    expect(redactText(once.text, redactor()).matchCount).toBe(0);
  });

  it('masks percent-encoded passwords and connection strings that are not at a scheme boundary', () => {
    const encoded = redactText(
      `postgres://app:${'p%40' + 'ss'}@db:5432/prod?sslmode=require`,
      redactor(),
    );
    expect(encoded.text).toBe(
      'postgres://app:<REDACTED>@db:5432/prod?sslmode=require',
    );
    expect(encoded.matchCount).toBe(1);

    const prefixed = redactText(`my_http://user:${'p' + 'w'}@host`, redactor());
    expect(prefixed.text).toBe('my_http://user:<REDACTED>@host');
    expect(prefixed.matchCount).toBe(1);

    const wrapped = redactText(`(postgres://u:${'p' + 'w'}@host)`, redactor());
    expect(wrapped.text).toBe('(postgres://u:<REDACTED>@host)');
    expect(wrapped.matchCount).toBe(1);
  });
});

describe('compileRedactor custom patterns', () => {
  it('applies valid custom expressions and reports invalid ones', () => {
    const compiled = redactor({ builtInRedactPatterns: false }, [
      'SECRET_[0-9]+',
      '(',
      '[',
    ]);
    expect(compiled.invalidPatterns).toEqual(['(', '[']);
    const result = redactText(`keep ${OPENAI} SECRET_42`, compiled);
    expect(result.text).toBe(`keep ${OPENAI} <REDACTED>`);
    expect(result.matchCount).toBe(1);
  });

  it('skips zero-length matches instead of looping', () => {
    const compiled = redactor({ builtInRedactPatterns: false }, ['(?=a)', '']);
    const result = redactText('zzz', compiled);
    expect(result.text).toBe('zzz');
    expect(result.matchCount).toBe(0);
    expect(compiled.invalidPatterns).toEqual([]);
  });

  it('returns the original text when inline redaction is disabled', () => {
    const compiled = redactor({ enableInlineRedaction: false }, ['(']);
    const result = redactText(`token ${OPENAI}`, compiled);
    expect(result.text).toBe(`token ${OPENAI}`);
    expect(result.matchCount).toBe(0);
    expect(compiled.invalidPatterns).toEqual(['(']);
  });

  it('has zero unintended built-in redaction matches across package and app test files', () => {
    const workspaceRoot = fileURLToPath(new URL('../../..', import.meta.url));
    const files = ['packages', 'apps'].flatMap((group) =>
      collectTestFiles(join(workspaceRoot, group)),
    );
    expect(files.length).toBeGreaterThan(0);
    const compiled = redactor();
    const hits: { file: string; matchCount: number }[] = [];
    for (const file of files) {
      const result = redactText(readFileSync(file, 'utf8'), compiled);
      if (result.matchCount > 0) {
        hits.push({ file, matchCount: result.matchCount });
      }
    }
    expect(hits).toEqual([]);
  });

  it('rejects nested quantifiers and backreferences before compilation', () => {
    expect(isSafeCustomRegex('(a+)+')).toBe(false);
    expect(isSafeCustomRegex('([a-z]*)*')).toBe(false);
    expect(isSafeCustomRegex('(.*a){10}')).toBe(false);
    expect(isSafeCustomRegex('\\1')).toBe(false);
    expect(isSafeCustomRegex('\\\\1')).toBe(true);
    expect(isSafeCustomRegex('.*.*.*x')).toBe(false);
    expect(isSafeCustomRegex('\\d+\\d+$')).toBe(false);
    expect(isSafeCustomRegex('a+b+')).toBe(true);
    expect(isSafeCustomRegex('a'.repeat(513))).toBe(false);
    expect(isSafeCustomRegex('SECRET_[0-9]+')).toBe(true);
    const compiled = redactor({ builtInRedactPatterns: false }, [
      '(a+)+',
      '\\1',
      'SECRET_[0-9]+',
    ]);
    expect(compiled.invalidPatterns).toEqual(['(a+)+', '\\1']);
    expect(redactText('SECRET_7', compiled).text).toBe('<REDACTED>');
  });

  it('rejects named backreferences and quantified alternations', () => {
    expect(isSafeCustomRegex('\\k<foo>')).toBe(false);
    expect(isSafeCustomRegex('(a|a)+')).toBe(false);
    expect(isSafeCustomRegex('(a|ab)*')).toBe(false);
    expect(isSafeCustomRegex('(FOO|BAR)_[0-9]+')).toBe(true);
    const compiled = redactor({ builtInRedactPatterns: false }, [
      '\\k<foo>',
      '(a|a)+',
      '(FOO|BAR)_[0-9]+',
    ]);
    expect(compiled.invalidPatterns).toEqual(['\\k<foo>', '(a|a)+']);
    expect(redactText('FOO_7', compiled).text).toBe('<REDACTED>');
  });

  it('reports line 2 when a custom pattern matches a leading newline', () => {
    const compiled = redactor({ builtInRedactPatterns: false }, [
      '\\nSECRET_[0-9]+',
    ]);
    const result = redactText('\nSECRET_42 tail', compiled);
    expect(result.matchCount).toBe(1);
    expect(result.occurrences[0]?.line).toBe(2);
    expect(result.occurrences[0]?.maskedPreview).toContain('<REDACTED> tail');
    expect(result.occurrences[0]?.maskedPreview).not.toContain('SECRET_42');

    const headed = redactText('header\nSECRET_42 tail', compiled);
    expect(headed.occurrences[0]?.line).toBe(2);
    expect(headed.occurrences[0]?.maskedPreview).toContain('<REDACTED> tail');
    expect(headed.occurrences[0]?.maskedPreview).not.toContain('header');

    const doubled = redactText('\n\nSECRET_42 tail', compiled);
    expect(doubled.occurrences[0]?.line).toBe(3);
    expect(doubled.occurrences[0]?.maskedPreview).toContain('<REDACTED> tail');

    const crlf = redactor({ builtInRedactPatterns: false }, [
      '\\r\\nSECRET_[0-9]+',
    ]);
    const returned = redactText('header\r\nSECRET_42 tail', crlf);
    expect(returned.occurrences[0]?.line).toBe(2);
    expect(returned.occurrences[0]?.maskedPreview).toContain('<REDACTED> tail');
    expect(returned.occurrences[0]?.maskedPreview).not.toContain('header');
  });
});

describe('expanded built-in secrets', () => {
  it('masks Google, JWT, npm, GitLab, and Azure or SQL secrets in standard mode', () => {
    const google = `AIza${'A'.repeat(35)}`;
    const jwt = `eyJ${'a'.repeat(10)}.eyJ${'b'.repeat(10)}.${'c'.repeat(16)}`;
    const npm = `npm_${'d'.repeat(36)}`;
    const gitlab = `glpat-${'e'.repeat(20)}`;
    const password = `${'Pass' + 'word'}=${'s'.repeat(8)};`;
    const accountKey = `${'Account' + 'Key'}=${'k'.repeat(12)}`;
    const source = [google, jwt, npm, gitlab, password, accountKey].join('\n');
    const result = redactText(source, redactor());
    expect(result.text).toBe(
      [
        '<REDACTED>',
        '<REDACTED>',
        '<REDACTED>',
        '<REDACTED>',
        'Password=<REDACTED>;',
        'AccountKey=<REDACTED>',
      ].join('\n'),
    );
    expect(result.matchCount).toBe(6);
    expect(result.occurrences.map((item) => item.rule)).toEqual([
      'Google API Key',
      'JWT',
      'npm Token',
      'GitLab PAT',
      'Azure/SQL Secret',
      'Azure/SQL Secret',
    ]);
    expect(result.occurrences[0]?.line).toBe(1);
    expect(result.occurrences[4]?.line).toBe(5);
    for (const occurrence of result.occurrences) {
      expect(occurrence.maskedPreview).toContain('<REDACTED>');
      expect(occurrence.maskedPreview).not.toContain(google);
      expect(occurrence.maskedPreview).not.toContain(jwt);
    }
    expect(redactText(result.text, redactor()).matchCount).toBe(0);
  });

  it('masks neighboring secrets inside each preview, including one past the 96-character window', () => {
    const left = `AKIA${'A'.repeat(16)}`;
    const right = `AKIA${'B'.repeat(16)}`;
    const sameLine = redactText(`${left} ${right}`, redactor());
    expect(sameLine.occurrences).toHaveLength(2);
    for (const occurrence of sameLine.occurrences) {
      expect(occurrence.maskedPreview).toContain('<REDACTED>');
      expect(occurrence.maskedPreview).not.toContain(left);
      expect(occurrence.maskedPreview).not.toContain(right);
    }

    const access = `AKIA${'C'.repeat(16)}`;
    const secret = 'D'.repeat(40);
    const mixed = redactText(
      `id=${access} aws_secret_access_key=${secret}`,
      redactor({ redactStrictness: 'strict' }),
    );
    expect(mixed.occurrences.map((item) => item.rule)).toEqual([
      'AWS Access Key',
      'AWS Secret Access Key',
    ]);
    for (const occurrence of mixed.occurrences) {
      expect(occurrence.maskedPreview).not.toContain(access);
      expect(occurrence.maskedPreview).not.toContain(secret);
    }

    const near = `AKIA${'E'.repeat(16)}`;
    const far = `AKIA${'F'.repeat(16)}`;
    const straddling = redactText(`${near}${' '.repeat(40)}${far}`, redactor());
    expect(straddling.occurrences).toHaveLength(2);
    for (const occurrence of straddling.occurrences) {
      expect(occurrence.maskedPreview).not.toContain(near);
      expect(occurrence.maskedPreview).not.toContain(far);
      expect(occurrence.maskedPreview).not.toContain('AKIA');
    }
  });

  it('keeps generic assignments in standard mode and masks them when strict', () => {
    const assignment = `password="${'p'.repeat(12)}"`;
    const awsSecret = `aws_secret_access_key=${'A'.repeat(40)}`;
    const source = `${assignment}\n${awsSecret}`;
    const standard = redactText(source, redactor());
    expect(standard.matchCount).toBe(0);
    expect(standard.text).toBe(source);
    const strict = redactText(source, redactor({ redactStrictness: 'strict' }));
    expect(strict.text).toBe(
      `password="<REDACTED>"\naws_secret_access_key=<REDACTED>`,
    );
    expect(strict.occurrences.map((item) => item.rule)).toEqual([
      'Credential Assignment',
      'AWS Secret Access Key',
    ]);
    expect(strict.text).not.toContain('p'.repeat(12));
    expect(strict.text).not.toContain('A'.repeat(40));
  });

  it('stores at most 25 previews while counting every match', () => {
    const lines = Array.from({ length: 30 }, () => `AIza${'B'.repeat(35)}`);
    const result = redactText(lines.join('\n'), redactor());
    expect(result.matchCount).toBe(30);
    expect(result.occurrences).toHaveLength(25);
    expect(result.occurrences[24]?.line).toBe(25);
  });
});

describe('range span redaction', () => {
  const begin = ['-----BE', 'GIN PRIVATE KEY-----'].join('');
  const end = ['-----EN', 'D PRIVATE KEY-----'].join('');
  const secretLine = 'c2VjcmV0LWJvZHk=';
  const fullText = ['intro', begin, secretLine, secretLine, end, 'outro'].join(
    '\n',
  );

  it('masks an interior PEM span and reports the original file line', () => {
    const result = redactRangeSpan(redactor(), {
      fullText,
      start: 3,
      end: 4,
    });
    expect(result.text).toBe('<REDACTED>');
    expect(result.text).not.toContain(secretLine);
    expect(result.matchCount).toBe(1);
    expect(result.occurrences[0]).toEqual(
      expect.objectContaining({ line: 3, rule: 'PEM Private Key' }),
    );
  });

  it('pre-masks a straddling hard-limit slice and leaves a contained PEM intact', () => {
    const straddling = maskStraddlingRangeSlice(fullText, 3, 4, redactor());
    expect(straddling.content).toBe('<REDACTED>');
    expect(straddling.redacted?.matchCount).toBe(1);
    expect(straddling.content).not.toContain(secretLine);

    const contained = maskStraddlingRangeSlice(fullText, 2, 5, redactor());
    expect(contained.content).toContain(begin);
    expect(contained.content).toContain(secretLine);
    expect(contained.redacted).toBeUndefined();
  });

  it('merges an overlapping PEM and custom multi-line span without shifting later lines', () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
    lines[1] = 'keep-2';
    lines[2] = begin;
    lines[3] = secretLine;
    lines[4] = secretLine;
    lines[5] = secretLine;
    lines[6] = secretLine;
    lines[7] = end;
    lines[8] = 'between-9';
    lines[9] = 'EXTRA_TAIL';
    lines[10] = 'keep-11';
    lines[11] = 'keep-12';
    const result = redactRangeSpan(
      redactor({}, ['PRIVATE[\\s\\S]{0,200}?EXTRA_TAIL']),
      {
        fullText: lines.join('\n'),
        start: 2,
        end: 12,
      },
    );
    const out = result.text.split('\n');
    expect(out[0]).toBe('keep-2');
    expect(out[out.length - 2]).toBe('keep-11');
    expect(out[out.length - 1]).toBe('keep-12');
    expect(result.text).toContain('<REDACTED>');
    expect(result.text).not.toContain(secretLine);
    expect(result.text).not.toContain('EXTRA_TAIL');
    expect(result.text).not.toContain(begin);
    expect(result.matchCount).toBe(1);
  });
});
