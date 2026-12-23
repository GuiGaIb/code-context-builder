import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SETTINGS_CATALOG,
  SETTINGS_CATALOG_BY_KEY,
} from '@ccb/core/settingsCatalog';
import { MCP_HTTP_SERVER_VERSION } from '@ccb/node-core/mcp/ideRegistration';

interface PackageJsonShape {
  version: string;
  capabilities?: {
    untrustedWorkspaces?: {
      restrictedConfigurations?: string[];
    };
  };
  contributes: {
    configuration: {
      properties: Record<
        string,
        {
          type?: string;
          enum?: string[];
          scope?: string;
          default?: unknown;
        }
      >;
    };
    menus?: {
      'view/title'?: { command: string; when?: string; group?: string }[];
    };
  };
}

const packageJsonPath = fileURLToPath(
  new URL('../package.json', import.meta.url),
);

describe('SETTINGS_CATALOG parity with package.json', () => {
  const pkg = JSON.parse(
    readFileSync(packageJsonPath, 'utf8'),
  ) as PackageJsonShape;
  const props = pkg.contributes.configuration.properties;
  const restrictedList =
    pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations ?? [];

  it('covers every codeContextBuilder.* property in package.json with no extras or omissions', () => {
    const pkgKeys = Object.keys(props)
      .map((fullId) => fullId.replace(/^codeContextBuilder\./, ''))
      .sort();
    const catalogKeys = SETTINGS_CATALOG.map((entry) => entry.key).sort();

    expect(catalogKeys).toEqual(pkgKeys);
    expect(SETTINGS_CATALOG_BY_KEY.size).toBe(SETTINGS_CATALOG.length);
  });

  it('matches machine scope, untrusted-workspace restriction, and enum options for every setting', () => {
    for (const entry of SETTINGS_CATALOG) {
      expect(entry.fullId).toBe(`codeContextBuilder.${entry.key}`);
      const pkgProp = props[entry.fullId];
      expect(pkgProp, `Missing ${entry.fullId} in package.json`).toBeDefined();

      expect(
        entry.isMachineScoped,
        `isMachineScoped mismatch for ${entry.fullId}`,
      ).toBe(pkgProp?.scope === 'machine');
      expect(
        entry.isRestrictedInUntrusted,
        `isRestrictedInUntrusted mismatch for ${entry.fullId}`,
      ).toBe(restrictedList.includes(entry.fullId));

      if (pkgProp?.enum !== undefined) {
        expect(entry.control, `Expected enum control for ${entry.fullId}`).toBe(
          'enum',
        );
        expect(
          entry.enumOptions?.map((option) => option.value),
          `enumOptions mismatch for ${entry.fullId}`,
        ).toEqual(pkgProp.enum);
      }
    }
  });

  it('registers a single Settings button on each Sidebar view title', () => {
    const menus = pkg.contributes.menus?.['view/title'] ?? [];
    const keys = menus.map(
      (entry) => `${entry.command}|${entry.when ?? ''}|${entry.group ?? ''}`,
    );
    expect(new Set(keys).size).toBe(keys.length);

    const commandWhen = menus.map(
      (entry) => `${entry.command}|${entry.when ?? ''}`,
    );
    expect(new Set(commandWhen).size).toBe(commandWhen.length);

    const settings = menus.filter(
      (entry) => entry.command === 'codeContextBuilder.openSettings',
    );
    expect(
      settings.filter(
        (entry) => entry.when === 'view == codeContextBuilder.activeView',
      ),
    ).toHaveLength(1);
    expect(
      settings.filter(
        (entry) => entry.when === 'view == codeContextBuilder.presetsView',
      ),
    ).toHaveLength(1);
    expect(
      settings.filter(
        (entry) =>
          entry.when === 'view == codeContextBuilder.knowledgeBasesView',
      ),
    ).toHaveLength(1);
    expect(settings).toHaveLength(3);
  });

  it('includes Knowledge Base discovery and .ccb/ preset defaults', () => {
    expect(SETTINGS_CATALOG_BY_KEY.has('knowledgeBases.globs')).toBe(true);
    expect(props['codeContextBuilder.knowledgeBases.globs']).toMatchObject({
      type: 'array',
      default: ['.ccb/kb/*', '**/.ccb/kb/*'],
    });
    expect(props['codeContextBuilder.presets.directories']).toMatchObject({
      default: ['.ccb/presets'],
    });
    expect(props['codeContextBuilder.snapshots.directory']).toMatchObject({
      default: '.ccb/snapshots',
    });
  });

  it('keeps every workspace package.json and MCP server version in sync', () => {
    const manifestUrls = [
      new URL('../../../package.json', import.meta.url),
      new URL('../../../packages/core/package.json', import.meta.url),
      new URL('../../../packages/node-core/package.json', import.meta.url),
      new URL('../../../apps/webview-ui/package.json', import.meta.url),
      new URL('../package.json', import.meta.url),
    ];
    const versions = manifestUrls.map((url) => {
      const parsed = JSON.parse(readFileSync(fileURLToPath(url), 'utf8')) as {
        version: string;
      };
      return parsed.version;
    });
    expect(new Set(versions).size).toBe(1);
    expect(MCP_HTTP_SERVER_VERSION).toBe(pkg.version);
  });
});
