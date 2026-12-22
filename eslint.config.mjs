import nx from '@nx/eslint-plugin';

const eslintConfig = [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  {
    ignores: [
      '**/dist',
      '**/out-tsc',
      '**/*.vsix',
      '**/vitest.config.*.timestamp*',
      '**/vite.config.*.timestamp*',
    ],
  },
  {
    files: [
      '**/*.ts',
      '**/*.tsx',
      '**/*.js',
      '**/*.jsx',
      '**/*.mts',
      '**/*.mjs',
    ],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: false,
          allow: ['^.*/eslint(\\.base)?\\.config\\.[cm]?[jt]s$'],
          depConstraints: [
            {
              sourceTag: 'env:universal',
              onlyDependOnLibsWithTags: ['env:universal'],
            },
            {
              sourceTag: 'env:browser',
              onlyDependOnLibsWithTags: ['env:universal', 'env:browser'],
            },
            {
              sourceTag: 'env:node',
              onlyDependOnLibsWithTags: ['env:universal', 'env:node'],
            },
            {
              sourceTag: 'env:vscode',
              onlyDependOnLibsWithTags: [
                'env:universal',
                'env:node',
                'env:vscode',
              ],
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      '**/packages/core/src/**/*.ts',
      '**/apps/webview-ui/src/**/*.{ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            'vscode',
            'fs',
            'path',
            'crypto',
            'http',
            'os',
            'child_process',
          ],
          patterns: ['node:*', 'fs/*', 'path/*'],
        },
      ],
    },
  },
  {
    files: ['**/packages/node-core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['vscode'],
        },
      ],
    },
  },
];

export default eslintConfig;
