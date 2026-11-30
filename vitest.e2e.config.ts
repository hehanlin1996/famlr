import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['tests/vitest-setup.ts'],
    include: ['tests/e2e/**/*.test.ts', 'tests/e2e/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      reportsDirectory: './coverage-e2e',
      include: ['src/**/*.ts', 'web/src/**/*.{ts,tsx}'],
      exclude: ['src/**/index.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: {
        lines: 95,
        statements: 95,
        functions: 95,
        branches: 95,
      },
    },
  },
})
