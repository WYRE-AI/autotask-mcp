// ESLint flat config (ESLint 9+/10). Replaces the legacy .eslintrc.json — ESLint 9
// dropped support for the .eslintrc format entirely. Uses the unified
// `typescript-eslint` package, which bundles the parser and plugin in lockstep.
//
// `@typescript-eslint/no-explicit-any` is an error. Existing violations are
// frozen in eslint-suppressions.json (ESLint bulk suppressions); only new
// `any` fails CI. Prefer `unknown` plus narrowing, a zod/schema-validated type
// at boundaries, or the vendor type. After removing anys, run
// `npm run lint:prune-suppressions`.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  // Replaces the old `ignorePatterns`. A flat-config object with only `ignores`
  // is a global ignore that applies to every other config block.
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', '**/*.js'] },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: { ...globals.node, ...globals.es2021 },
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    rules: {
      // Prefer unknown + narrowing, a zod/schema-validated type at boundaries,
      // or the vendor type. Existing hits are baselined in eslint-suppressions.json.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-console': 'off',
    },
  },
);
