import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['tests/vitest-setup.ts'],
    include: ['tests/e2e/**/*.test.ts', 'tests/e2e/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      reportsDirectory: './coverage-e2e',
      include: [
        'src/bus/client.ts',
        'src/bus/local-chat.ts',
        'src/bus/protocol.ts',
        'src/bus/server.ts',
        'src/daemon/auth-tokens.ts',
        'src/daemon/daemon.ts',
        'src/daemon/lifecycle.ts',
        'src/web/routes.ts',
        'src/web/server.ts',
      ],
      reporter: ['text', 'json-summary'],
      thresholds: {
        lines: 85,
        statements: 85,
        functions: 85,
        branches: 70,
      },
    },
  },
})
