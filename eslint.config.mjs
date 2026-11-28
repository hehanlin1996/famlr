import antfu from '@antfu/eslint-config'
import sonarjs from 'eslint-plugin-sonarjs'

export default antfu(
  {
    ignores: [
      'dist/**',
      'references/**',
      '.superpowers/**',
      '.worktrees/**',
    ],
    typescript: {
      tsconfigPath: 'tsconfig.json',
      overrides: {
        'ts/no-explicit-any': 'error',
        'ts/explicit-function-return-type': ['error', { allowExpressions: true }],
      },
      overridesTypeAware: {
        'ts/no-unnecessary-type-assertion': 'error',
        'ts/no-floating-promises': 'error',
        'ts/no-misused-promises': 'error',
        'ts/no-unsafe-assignment': 'error',
        'ts/no-unsafe-member-access': 'error',
        'ts/no-unsafe-call': 'error',
        'ts/no-unsafe-return': 'error',
        'ts/switch-exhaustiveness-check': 'error',
      },
    },
    unicorn: {
      allRecommended: true,
    },
    formatters: true,
  },
  sonarjs.configs.recommended,
  {
    rules: {
      'sonarjs/cognitive-complexity': ['error', 12],
      'complexity': ['error', 10],
      'max-depth': ['error', 3],
      'max-lines-per-function': ['error', { max: 60, skipBlankLines: true, skipComments: true }],
      'max-params': ['error', 3],
      'no-empty': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'eslint-comments/no-unlimited-disable': 'error',
      'eslint-comments/require-description': 'error',
      'unicorn/prevent-abbreviations': 'off',
      'unicorn/no-null': 'off',
    },
  },
  {
    files: ['src/**/*.ts', 'web/**/*.{js,ts}'],
    rules: {
      'max-lines': ['error', { max: 500, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ['web/**/*.js'],
    languageOptions: {
      globals: {
        window: 'readonly',
        document: 'readonly',
        localStorage: 'readonly',
        navigator: 'readonly',
        location: 'readonly',
        fetch: 'readonly',
        EventSource: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        URLSearchParams: 'readonly',
        Element: 'readonly',
        Event: 'readonly',
        MessageEvent: 'readonly',
        HTMLElement: 'readonly',
        HTMLInputElement: 'readonly',
        HTMLTextAreaElement: 'readonly',
        HTMLSelectElement: 'readonly',
        HTMLFormElement: 'readonly',
      },
    },
    rules: {
      'no-var': 'error',
      'prefer-const': 'error',
      'eqeqeq': 'error',
      'no-unused-vars': 'error',
      'no-undef': 'error',
    },
  },
  {
    files: ['src/sources/**/*.ts'],
    rules: {
      'ts/no-restricted-imports': ['error', {
        patterns: [
          {
            group: ['../daemon/*', '../../daemon/*'],
            message: 'Sources layer must not import daemon.',
          },
        ],
      }],
    },
  },
  {
    files: ['src/bus/**/*.ts'],
    rules: {
      'ts/no-restricted-imports': ['error', {
        patterns: [
          {
            group: ['../agent/*', '../../agent/*'],
            message: 'Bus layer must not import agent.',
          },
        ],
      }],
    },
  },
  {
    files: ['src/store/**/*.ts'],
    rules: {
      'ts/no-restricted-imports': ['error', {
        patterns: [
          {
            group: ['../core/*', '../../core/*'],
            allowTypeImports: true,
            message: 'Store layer must not runtime-import core (use import type or shared/).',
          },
        ],
      }],
    },
  },
  {
    files: ['src/core/**/*.ts', 'src/agent/**/*.ts'],
    rules: {
      'ts/no-restricted-imports': ['error', {
        patterns: [
          {
            group: ['../sources/*', '../../sources/*', '../../../sources/*'],
            message: 'Core and agent layers must not import sources.',
          },
        ],
      }],
    },
  },
  {
    files: ['**/*.{test,spec}.{ts,tsx,js,jsx}'],
    rules: {
      'max-lines-per-function': 'off',
      'sonarjs/no-duplicate-string': 'off',
      'ts/no-explicit-any': 'warn',
    },
  },
)
