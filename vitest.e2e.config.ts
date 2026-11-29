import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['tests/vitest-setup.ts'],
    include: ['tests/e2e/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reportsDirectory: './coverage-e2e',
      include: ['src/**/*.ts'],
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
