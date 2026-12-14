/** ESLint configuration for the NestJS API. */
// # Responsibility: applies API lint rules and source/test scope without requiring an unused TypeScript project.
module.exports = {
  parser: '@typescript-eslint/parser',
  parserOptions: {
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint/eslint-plugin'],
  extends: ['plugin:@typescript-eslint/recommended', 'prettier'],
  root: true,
  env: {
    node: true,
    jest: true,
  },
  ignorePatterns: ['.eslintrc.cjs', 'dist', 'node_modules', 'prisma/generated'],
  overrides: [
    {
      // `test/*.js` holds Jest's own setup files, which are CommonJS by contract - jest loads
      // globalSetup before any transform. Applying the TypeScript parser's `no-var-requires` to a
      // file whose module system *is* `require` reports the file's correctness as a violation, so
      // the rule is off for exactly those files and nowhere else.
      files: ['test/**/*.js'],
      rules: {
        '@typescript-eslint/no-var-requires': 'off',
        // typescript-eslint 8 renamed `no-var-requires` to `no-require-imports`, and the override kept
        // naming only the old rule: the new name came on by default and reported both `require()` lines
        // in this setup file as errors. The intent is unchanged - Jest loads these files through
        // `require` before any transform - so both names are off for `test/**/*.js` and nowhere else.
        '@typescript-eslint/no-require-imports': 'off',
      },
    },
  ],
  rules: {
    '@typescript-eslint/interface-name-prefix': 'off',
    '@typescript-eslint/explicit-function-return-type': 'off',
    '@typescript-eslint/explicit-module-boundary-types': 'off',
    '@typescript-eslint/no-explicit-any': 'warn',
    '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
    'no-console': ['error', { allow: ['warn', 'error'] }],
  },
};
