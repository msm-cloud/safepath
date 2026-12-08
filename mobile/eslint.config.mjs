import { defineConfig } from 'eslint/config';
import expoConfig from 'eslint-config-expo/flat.js';

import baseConfig from '../eslint.config.mjs';
import { noLocationInLogsRules } from './eslint/no-location-in-logs.mjs';

export default defineConfig([
  ...baseConfig,
  expoConfig,
  {
    ignores: ['dist/*'],
  },
  {
    files: ['app/**/*.{ts,tsx}', 'components/**/*.{ts,tsx}', 'lib/**/*.{ts,tsx}'],
    rules: noLocationInLogsRules,
  },
]);
