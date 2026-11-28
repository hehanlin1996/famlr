import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { seedDefaultFamlrConfig } from '../../src/config/index.ts'
import { listHerdrPanes, sendHerdrPaneInput } from '../../src/web/api-herdr.ts'
import { applyPaneDelta, buildPaneDelta, isPaneDeltaEfficient } from '../../src/web/pane-delta.ts'

const temporaryDirectories: string[] = []

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-herdr-web-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('web live herdr terminals', () => {
  it('builds and applies line-level pane deltas efficiently', () => {
    const sharedLines = Array.from({ length: 30 }, (_, index) => `terminal output line ${index + 1} with realistic log payload\n`)
    const previous = [...sharedLines, 'old tail\n'].join('')
    const current = [...sharedLines, 'new tail\n'].join('')

    const delta = buildPaneDelta(previous, current)
    expect(isPaneDeltaEfficient(delta, current)).toBe(true)
    expect(applyPaneDelta(previous, delta)).toBe(current)
  })

  it('lists panes and enforces allowTerminalInput=false with 403', async () => {
    const famlrHome = makeTemporaryDirectory()
    const configPath = seedDefaultFamlrConfig(famlrHome)

    const fakeBridge = {
      listPanes: async () => ({
        available: true,
        panes: [{ paneId: '%1', agentName: 'famlr-main', state: 'idle' }],
      }),
      readPaneAnsi: async () => 'hello',
      sendInput: async () => true,
      sendKeys: async () => true,
    }

    const listed = await listHerdrPanes(famlrHome, 'test-session', fakeBridge)
    expect(listed.available).toBe(true)
    expect(listed.allowTerminalInput).toBe(true)
    expect(listed.panes).toHaveLength(1)

    await expect(sendHerdrPaneInput({
      famlrHome,
      paneId: '%1',
      body: { text: 'status' },
      bridge: fakeBridge,
    })).resolves.toEqual({ ok: true })

    fs.writeFileSync(configPath, JSON.stringify({ web: { allowTerminalInput: false } }), 'utf8')
    await expect(sendHerdrPaneInput({
      famlrHome,
      paneId: '%1',
      body: { text: 'status' },
      bridge: fakeBridge,
    })).rejects.toMatchObject({ statusCode: 403 })
  })
})
