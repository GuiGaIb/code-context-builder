import { describe, expect, it } from 'vitest';
import { generateMarkdown } from '../src/markdownGenerator';
import { compileScrubber } from '../src/nameScrubber';
import { compileRedactor } from '../src/secretRedactor';
import { renderXml } from '../src/xmlRenderer';

describe('nameScrubber', () => {
  it('applies longest-first replacements, preserves case profiles, and sanitizes path segments', () => {
    const scrubber = compileScrubber({
      AcmeBank: 'ClientOrg',
      '@acme/auth': '@client/auth',
      acme: 'client',
    });
    expect(scrubber).toBeDefined();

    const text = scrubber!.scrubText(
      'Import @acme/auth for AcmeBank (ACME / acme).',
    );
    expect(text.text).toBe(
      'Import @client/auth for ClientOrg (CLIENT / client).',
    );
    expect(text.matchCount).toBe(4);

    // Path traversal or slash injection in replacement values is neutralized
    const unsafe = compileScrubber({ acme: '../evil/dir' })!;
    expect(unsafe.scrubPath('apps/acme/index.ts')).toBe(
      'apps/..-evil-dir/index.ts',
    );
  });

  it('scrubs paths, rendered tree, root, title, preamble, task instructions, notes, and diff headers with redaction first', () => {
    const redactor = compileRedactor({
      enableInlineRedaction: true,
      builtInRedactPatterns: true,
      redactStrictness: 'standard',
      redactPatterns: [],
    });
    const openAiPrefix = ['s', 'k-'].join('');
    const fakeKey = `${openAiPrefix}acmeSecretToken1234567890abcd`;
    // Even if scrub rule targets 'sk-acme', secret redactor MUST run first so the full secret becomes <REDACTED>.
    const scrubber = compileScrubber({
      [`${openAiPrefix}acme`]: 'demo-prefix',
      AcmeBank: 'ClientOrg',
      acmebank: 'clientorg',
    })!;

    const md = generateMarkdown(
      {
        documentTitle: 'AcmeBank Payment Gateway',
        documentPreamble: 'Architecture overview for AcmeBank.',
        taskInstructions: 'Review AcmeBank auth checks.',
        taskTemplateId: 'review',
        customRootRelToWorkspace: 'services/acmebank-api',
        treeStyle: 'unicode',
        files: [
          {
            workspaceRelPath: 'services/acmebank-api/src/acmeClient.ts',
            displayRelPath: 'src/acmebankClient.ts',
            mode: 'full',
            prependedFileText: 'Owned by AcmeBank platform team.',
            content: `const apiKey = "${fakeKey}";\nexport const org = "AcmeBank";\n`,
            languageId: 'typescript',
          },
          {
            workspaceRelPath: 'services/acmebank-api/src/billing.diff',
            displayRelPath: 'src/acmebankBilling.ts',
            mode: 'diff',
            content:
              '--- a/src/acmebankBilling.ts\n+++ b/src/acmebankBilling.ts\n@@ -1 +1 @@\n-const x = "AcmeBank";\n+const x = "ACMEBANK";\n',
            languageId: 'diff',
            diffBaseRef: 'HEAD',
          },
        ],
      },
      redactor,
      scrubber,
    );

    expect(md.redactedMatchCount).toBe(1);
    expect(md.markdown).not.toContain('AcmeBank');
    expect(md.markdown).not.toContain('acmebank');
    expect(md.markdown).not.toContain('ACMEBANK');
    expect(md.markdown).not.toContain('demo-prefix');
    expect(md.markdown).toContain('# ClientOrg Payment Gateway');
    expect(md.markdown).toContain('**Root dir**: `services/clientorg-api`');
    expect(md.markdown).toContain('Architecture overview for ClientOrg.');
    expect(md.markdown).toContain('├── clientorgBilling.ts');
    expect(md.markdown).toContain('└── clientorgClient.ts');
    expect(md.markdown).toContain('### `src/clientorgClient.ts`');
    expect(md.markdown).toContain('Owned by ClientOrg platform team.');
    expect(md.markdown).toContain('const apiKey = "<REDACTED>";');
    expect(md.markdown).toContain(
      '--- a/src/clientorgBilling.ts\n+++ b/src/clientorgBilling.ts',
    );
    expect(md.markdown).toContain(
      '## Task Instructions\n\nReview ClientOrg auth checks.',
    );

    const xml = renderXml(
      {
        documentTitle: 'AcmeBank XML',
        customRootRelToWorkspace: 'apps/acmebank',
        treeStyle: 'ascii',
        taskInstructions: 'Audit AcmeBank',
        taskTemplateId: 'review',
        files: [
          {
            workspaceRelPath: 'apps/acmebank/index.ts',
            displayRelPath: 'index.ts',
            mode: 'full',
            content: `const k = "${fakeKey}";\nconst name = "AcmeBank";`,
            languageId: 'typescript',
          },
        ],
      },
      redactor,
      scrubber,
    );
    expect(xml.xml).not.toContain('AcmeBank');
    expect(xml.xml).not.toContain('acmebank');
    expect(xml.xml).toContain(
      '<context title="ClientOrg XML" root="apps/clientorg">',
    );
    expect(xml.xml).toContain('<REDACTED>');
    expect(xml.xml).toContain(
      '<task_instructions template="review">\nAudit ClientOrg\n</task_instructions>',
    );
  });

  it('scrubs multi-segment path needles and turns emptied segments into underscores', () => {
    const multi = compileScrubber({ '@acme/auth': '@client/auth' })!;
    expect(multi.scrubPath('packages/@acme/auth/index.ts')).toBe(
      'packages/@client/auth/index.ts',
    );

    const emptied = compileScrubber({ acme: '' })!;
    expect(emptied.scrubPath('apps/acme/index.ts')).toBe('apps/_/index.ts');
    expect(emptied.scrubPath('./apps//index.ts')).toBe('./apps//index.ts');

    const unsafe = compileScrubber({ acme: '../evil/dir' })!;
    expect(unsafe.scrubPath('apps/acme/index.ts')).toBe(
      'apps/..-evil-dir/index.ts',
    );
  });

  it('scrubs committed diff refs in markdown headings and xml attributes', () => {
    const scrubber = compileScrubber({ acmebank: 'clientorg' })!;
    const document = {
      documentTitle: 'Diff',
      customRootRelToWorkspace: '',
      treeStyle: 'unicode' as const,
      files: [
        {
          workspaceRelPath: 'src/a.ts',
          displayRelPath: 'src/a.ts',
          mode: 'diff' as const,
          content: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n',
          languageId: 'diff',
          diffBaseRef: 'feat/acmebank-sso',
        },
      ],
    };
    const md = generateMarkdown(document, undefined, scrubber);
    expect(md.markdown).toContain('(diff vs. `feat/clientorg-sso`)');
    expect(md.markdown).not.toContain('acmebank');

    const xml = renderXml(document, undefined, scrubber);
    expect(xml.xml).toContain('base_ref="feat/clientorg-sso"');
    expect(xml.xml).not.toContain('acmebank');
  });
});
