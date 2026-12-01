import antfu from '@antfu/eslint-config'
import sonarjs from 'eslint-plugin-sonarjs'

const DOMAIN_ENUM_LITERAL_SELECTOR = [
  'BinaryExpression[operator=/^(===|!==)$/]:has(> Literal[value=/^(',
  [
    'in_progress',
    'waiting_approval',
    'heartbeat',
    'sending',
    'achieved',
    'cancelled',
    'direct_reply',
    'require_approval',
    'on_demand',
    'dropped',
    'blocked',
    'missing',
    'paused',
    'dead',
  ].join('|'),
  ')$/])',
].join('')

const DOUBLE_ASSERTION_RULE = {
  selector: 'TSAsExpression > TSAsExpression',
  message: 'Double type assertions are forbidden. Define a narrow structural interface, type guard, or Zod schema instead.',
}

const MODULE_MOCK_RULE = {
  selector: 'CallExpression[callee.object.name=/^(vi|jest)$/][callee.property.name=/^(mock|doMock)$/]',
  message: 'Module-level mocking is forbidden. Inject dependencies via explicit interfaces or boundary shims.',
}

export default antfu(
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'coverage-e2e/**',
      'reports/**',
      '.stryker-tmp/**',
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
      'eslint-comments/no-use': ['error', { allow: [] }],
      'eslint-comments/require-description': 'error',
      'unicorn/prevent-abbreviations': 'off',
      'unicorn/no-null': 'off',
    },
  },
  {
    files: ['src/**/*.ts', 'web/src/**/*.{ts,tsx}'],
    ignores: ['src/shared/constants.ts'],
    rules: {
      'max-lines': ['error', { max: 500, skipBlankLines: true, skipComments: true }],
      'sonarjs/no-duplicate-string': ['error', { threshold: 2 }],
      'no-restricted-syntax': [
        'error',
        {
          selector: DOMAIN_ENUM_LITERAL_SELECTOR,
          message: 'Use domain constant objects from src/shared/constants.ts instead of raw string literals in comparisons.',
        },
        DOUBLE_ASSERTION_RULE,
        MODULE_MOCK_RULE,
      ],
    },
  },
  {
    files: ['web/src/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        project: ['tsconfig.web.json'],
        projectService: false,
      },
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
    files: ['src/web/**/*.ts'],
    rules: {
      'ts/no-restricted-imports': ['error', {
        patterns: [
          {
            group: ['../cli/*', '../../cli/*'],
            message: 'Web layer must not import cli.',
          },
          {
            group: ['../sources/*', '../../sources/*'],
            message: 'Web layer must not import sources.',
          },
          {
            group: ['../store/*', '../../store/*'],
            allowTypeImports: true,
            message: 'Web layer must not runtime-import store (use BusClient RPCs).',
          },
          {
            group: ['../agent/*', '../../agent/*'],
            allowTypeImports: true,
            message: 'Web layer must not runtime-import agent.',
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
      'ts/no-explicit-any': 'error',
      'no-restricted-syntax': [
        'error',
        DOUBLE_ASSERTION_RULE,
        MODULE_MOCK_RULE,
      ],
    },
  },
)
