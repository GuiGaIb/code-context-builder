import baseConfig from '../../eslint.config.mjs';

const eslintConfig = [
  ...baseConfig,
  {
    ignores: ['**/out-tsc'],
  },
];

export default eslintConfig;
