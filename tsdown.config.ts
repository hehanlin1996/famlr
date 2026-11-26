import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    'cli/main': 'src/cli/main.ts',
    'mcp/bin': 'src/mcp/bin.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  outDir: 'dist',
  clean: true,
  dts: false,
  fixedExtension: false,
  deps: {
    neverBundle: [/^node:/],
  },
})
