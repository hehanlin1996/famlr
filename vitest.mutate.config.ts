import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    isolate: false,
    setupFiles: ['tests/vitest-setup.ts'],
    include: [
      'tests/core/engine.test.ts',
      'tests/core/model-and-stage.test.ts',
      'tests/core/worker-watchdog.test.ts',
      'tests/core/core-invariants-and-mutation.test.ts',
      'tests/core/shared-engine-store-and-bus.test.ts',
      'tests/core/single-exit-delivery-properties.test.ts',
      'tests/core/effects-goals-and-socket-branches.test.ts',
      'tests/mcp/aci-quantitative-benchmarks.test.ts',
      'tests/mcp/mcp-and-daemon.test.ts',
      'tests/cli/permissions-mcp-and-cli-unit.test.ts',
      'tests/web/web-csrf-host-and-sqlite-rows.test.ts',
    ],
  },
})
