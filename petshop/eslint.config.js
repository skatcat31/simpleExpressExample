// ESLint 9 flat config — the minimal recommended ruleset, no stylistic
// opinion rules. Run with `npm run lint`.
import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    ignores: ['data/**', 'coverage/**'],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
  },
];
