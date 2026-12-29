import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import vue from 'eslint-plugin-vue';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**', 'test-results/**'] },
  js.configs.recommended,
  // Typed rules: they read the type checker, which is how a forgotten await on a Promise gets caught.
  ...tseslint.configs.recommendedTypeChecked,
  ...vue.configs['flat/recommended'],
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: ['.vue'],
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
    },
  },
  {
    files: ['**/*.vue'],
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: { parser: tseslint.parser },
    },
  },
  {
    // The rules package holds money and must not read a clock or a random source. Money is bigint kobo, so the
    // number converters are banned too. Tests may use them, for example to drive a seeded random run.
    files: ['packages/domain/src/**/*.ts'],
    ignores: ['packages/domain/src/**/*.spec.ts', 'packages/domain/src/test-fixtures.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'Number', message: 'Money is bigint kobo. Use parseAmount or checkAmount.' },
        { name: 'parseInt', message: 'Money is bigint kobo. Use parseAmount.' },
        { name: 'parseFloat', message: 'Money is bigint kobo. Use parseAmount.' },
        { name: 'Date', message: 'The rules never read a clock. Pass the time in as a value.' },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'Number', message: 'Money is bigint kobo.' },
        { object: 'Math', property: 'random', message: 'The rules must give the same answer every time.' },
      ],
    },
  },
  {
    // Plain JavaScript files (configs, scripts) aren't in a tsconfig, so typed rules are off for them.
    files: ['**/*.mjs', '**/*.js'],
    ...tseslint.configs.disableTypeChecked,
  },
  prettier,
);
