import baseConfig from '../../eslint.config.mjs';

const eslintConfig = [
  ...baseConfig,
  {
    ignores: ['**/out-tsc'],
  },
  {
    files: ['src/**/*.{ts,tsx}'],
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
];

export default eslintConfig;
