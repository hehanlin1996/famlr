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
    files: ['**/*.{test,spec}.{ts,tsx,js,jsx}'],
    rules: {
      'max-lines-per-function': 'off',
      'sonarjs/no-duplicate-string': 'off',
      'ts/no-explicit-any': 'warn',
    },
  },
)
