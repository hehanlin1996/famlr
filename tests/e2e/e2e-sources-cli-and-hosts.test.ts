import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuiltinDrivers } from '../../src/agent/driver.ts'
import { HerdrHost } from '../../src/agent/terminal/herdr.ts'
import { extractStartupGateKey, resolveStartupGateKeys } from '../../src/agent/terminal/startup-gates.ts'
import { BusClient } from '../../src/bus/client.ts'
import { restartAll, startAll, statusAll, stopAll } from '../../src/cli/commands/lifecycle.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { runCli } from '../../src/cli/run.ts'
import { buildPolicyView, Engine, MemoryRepositories, revalidateMandate } from '../../src/core/index.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { McpServer } from '../../src/mcp/server.ts'
import { createMcpTools } from '../../src/mcp/tools.ts'
import { sleep } from '../../src/shared/runtime.ts'
import { scheduleWaitingWakeup, upsertCronJobInSource } from '../../src/sources/cron/index.ts'
import { FeishuSourceConfigSchema, FeishuSourceDaemon } from '../../src/sources/feishu.ts'
import { PolicyConfigSchema } from '../../src/store/index.ts'
import { readWebLock, webStatus, webStop } from '../../src/web/daemon.ts'
import { defaultHerdrBridge } from '../../src/web/host-herdr.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

function writeStatefulHerdrBinary(binDirectory: string, stateFilePath: string): string {
  fs.mkdirSync(binDirectory, { recursive: true })
  const scriptPath = path.join(binDirectory, 'herdr')
  const scriptLines = [
    `#!${process.execPath}`,
    'import fs from "node:fs";',
    `const statePath = ${JSON.stringify(stateFilePath)};`,
    'const load = () => fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { seq: 0, workspaces: [], panes: {}, agents: {} };',
    'const save = (s) => fs.writeFileSync(statePath, JSON.stringify(s, null, 2), "utf8");',
    'const args = process.argv.slice(2);',
    String.raw`if (args.includes("--version")) { process.stdout.write("herdr 0.9.5\n"); process.exit(0); }`,
    'const startIdx = args[0] === "--session" ? 2 : 0;',
    'const cmd = args[startIdx] ?? "";',
    'const sub = args[startIdx + 1] ?? "";',
    'const rest = args.slice(startIdx + 2);',
    'const flag = (f) => { const i = rest.indexOf(f); return i !== -1 ? rest[i + 1] : undefined; };',
    'const state = load();',
    'if (cmd === "workspace" && sub === "list") {',
    String.raw`  process.stdout.write(JSON.stringify({ result: { workspaces: state.workspaces } }) + "\n");`,
    '} else if (cmd === "workspace" && sub === "create") {',
    '  state.seq += 1; const wsId = "ws_" + state.seq; const pId = "pane_" + state.seq;',
    '  state.workspaces.push({ workspace_id: wsId, label: flag("--label") ?? "famlr" });',
    String.raw`  state.panes[pId] = { pane_id: pId, title: "root", cwd: flag("--cwd") ?? process.cwd(), text: "ready > \n", state: "idle" };`,
    '  save(state);',
    String.raw`  process.stdout.write(JSON.stringify({ result: { workspace: { workspace_id: wsId }, root_pane: { pane_id: pId } } }) + "\n");`,
    '} else if (cmd === "tab" && sub === "create") {',
    '  state.seq += 1; const pId = "pane_" + state.seq;',
    '  state.panes[pId] = { pane_id: pId, title: flag("--label") ?? pId, cwd: flag("--cwd") ?? process.cwd(), text: "agent $ ", state: "idle" };',
    '  save(state);',
    String.raw`  process.stdout.write(JSON.stringify({ result: { root_pane: { pane_id: pId } } }) + "\n");`,
    '} else if (cmd === "pane" && sub === "split") {',
    '  state.seq += 1; const pId = "pane_" + state.seq;',
    '  state.panes[pId] = { pane_id: pId, title: pId, cwd: flag("--cwd") ?? process.cwd(), text: "split $ ", state: "idle" };',
    '  save(state);',
    String.raw`  process.stdout.write(JSON.stringify({ result: { pane: { pane_id: pId } } }) + "\n");`,
    '} else if (cmd === "pane" && sub === "list") {',
    String.raw`  process.stdout.write(JSON.stringify({ result: { panes: Object.values(state.panes) } }) + "\n");`,
    '} else if (cmd === "pane" && sub === "run") {',
    String.raw`  const pId = rest[0]; if (state.panes[pId]) { state.panes[pId].cmd = rest[1]; state.panes[pId].text += "running " + rest[1] + "\n$ "; save(state); }`,
    String.raw`  process.stdout.write(JSON.stringify({ ok: true }) + "\n");`,
    '} else if (cmd === "pane" && sub === "read") {',
    String.raw`  const p = state.panes[rest[0]]; process.stdout.write(JSON.stringify({ result: { text: p ? p.text : "" } }) + "\n");`,
    '} else if (cmd === "pane" && (sub === "send-text" || sub === "send" || sub === "send-keys" || sub === "report-metadata")) {',
    '  const p = state.panes[rest[0]] ?? state.panes[flag("--pane") ?? ""] ?? Object.values(state.panes)[0];',
    String.raw`  if (p) { p.text += " " + rest.join(" ") + "\n$ "; save(state); }`,
    String.raw`  process.stdout.write(JSON.stringify({ ok: true }) + "\n");`,
    '} else if (cmd === "pane" && sub === "close") {',
    String.raw`  delete state.panes[rest[0]]; save(state); process.stdout.write(JSON.stringify({ ok: true }) + "\n");`,
    '} else if (cmd === "agent" && sub === "start") {',
    '  const name = rest[0]; const kind = flag("--kind") ?? "claude"; const paneId = flag("--pane") ?? "pane_1";',
    String.raw`  state.agents[name] = { name, agent: kind, pane_id: paneId, agent_status: "idle", session_id: "sess_" + name, text: "ready\n" };`,
    '  if (state.panes[paneId]) { state.panes[paneId].agent_name = name; state.panes[paneId].agent = kind; }',
    String.raw`  save(state); process.stdout.write(JSON.stringify({ ok: true }) + "\n");`,
    '} else if (cmd === "agent" && sub === "get") {',
    '  const a = state.agents[rest[0]];',
    '  if (!a) { process.exit(1); }',
    String.raw`  process.stdout.write(JSON.stringify({ result: { agent: a } }) + "\n");`,
    '} else if (cmd === "agent" && (sub === "prompt" || sub === "send-keys")) {',
    String.raw`  const a = state.agents[rest[0]]; if (a) { a.text += rest.slice(1).join(" ") + "\n"; a.agent_status = "working"; save(state); }`,
    String.raw`  process.stdout.write(JSON.stringify({ ok: true }) + "\n");`,
    '} else if (cmd === "agent" && sub === "read") {',
    String.raw`  const a = state.agents[rest[0]]; process.stdout.write(JSON.stringify({ result: { text: a ? a.text : "" } }) + "\n");`,
    '} else {',
    String.raw`  process.stdout.write(JSON.stringify({ ok: true }) + "\n");`,
    '}',
  ]
  fs.writeFileSync(scriptPath, `${scriptLines.join('\n')}\n`, { mode: 0o755 })
  return scriptPath
}

function writeStatefulLarkCliBinary(binDirectory: string, logPath: string): string {
  fs.mkdirSync(binDirectory, { recursive: true })
  const scriptPath = path.join(binDirectory, 'lark-cli')
  const scriptLines = [
    `#!${process.execPath}`,
    'import fs from "node:fs";',
    `const logPath = ${JSON.stringify(logPath)};`,
    String.raw`const append = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");`,
    'const rawArgs = process.argv.slice(2);',
    'const args = rawArgs[0] === "--profile" ? rawArgs.slice(2) : rawArgs;',
    'append({ args });',
    'if (args[0] === "event" && args[1] === "consume") {',
    '  const eventKey = args[2] ?? "im.message.receive_v1";',
    String.raw`  process.stderr.write("[event] ready event_key=" + eventKey + "\n");`,
    '  if (eventKey.includes("message")) {',
    '    const richPost = {',
    '      header: { event_id: "evt_post_1", event_type: "im.message.receive_v1", create_time: "1764500000000" },',
    '      event: {',
    '        sender: { sender_id: { open_id: "ou_owner_live" }, sender_type: "user" },',
    '        message: {',
    '          message_id: "om_live_msg_1",',
    '          chat_id: "oc_live_chat_1",',
    '          chat_type: "p2p",',
    '          message_type: "post",',
    '          create_time: "1764500000000",',
    '          content: JSON.stringify({ title: "Deploy Spec", content: [[{ tag: "text", text: "Please run full E2E checks" }, { tag: "a", text: "Repo", href: "https://example.com" }]] }),',
    '        },',
    '      },',
    '    };',
    String.raw`    setTimeout(() => process.stdout.write(JSON.stringify(richPost) + "\n"), 30);`,
    '  }',
    '  if (eventKey.includes("card")) {',
    '    const cardEvt = {',
    '      header: { event_id: "evt_card_1", event_type: "card.action.trigger" },',
    '      event: { operator: { open_id: "ou_owner_live" }, action: { value: { action: "pause" } } },',
    '    };',
    String.raw`    setTimeout(() => process.stdout.write(JSON.stringify(cardEvt) + "\n"), 45);`,
    '  }',
    '  setInterval(() => {}, 1000);',
    '} else if (args[0] === "im" && args[1] === "+chat-messages-list") {',
    '  const items = [',
    '    { message_id: "om_bf_img_1", chat_id: "oc_live_chat_1", chat_type: "group", msg_type: "image", create_time: String(Date.now()), sender: { id: "ou_owner_live", sender_type: "user" }, content: JSON.stringify({ image_key: "img_bf_1" }), mentions: [{ id: "ou_bot_live", name: "Bot" }] },',
    '    { message_id: "om_bf_file_1", chat_id: "oc_live_chat_1", chat_type: "group", msg_type: "file", create_time: String(Date.now()), sender: { id: "ou_owner_live", sender_type: "user" }, content: JSON.stringify({ file_key: "file_bf_1", file_name: "audit.txt" }), mentions: [{ id: "ou_bot_live", name: "Bot" }] },',
    '    { message_id: "om_bf_audio_1", chat_id: "oc_live_chat_1", chat_type: "group", msg_type: "audio", create_time: String(Date.now()), sender: { id: "ou_owner_live", sender_type: "user" }, content: JSON.stringify({ file_key: "audio_bf_1", duration: 1200 }), mentions: [{ id: "ou_bot_live", name: "Bot" }] },',
    '  ];',
    String.raw`  process.stdout.write(JSON.stringify({ data: { items } }) + "\n");`,
    '} else if (args[0] === "im" && args[1] === "+messages-resources-download") {',
    '  const outIdx = args.indexOf("--output");',
    '  const outName = outIdx !== -1 ? args[outIdx + 1] : "asset.bin";',
    '  fs.writeFileSync(outName, "downloaded-feishu-resource", "utf8");',
    String.raw`  process.stdout.write(JSON.stringify({ code: 0 }) + "\n");`,
    '} else if (args[0] === "im" && args[1] === "+messages-reply") {',
    String.raw`  process.stdout.write(JSON.stringify({ code: 0, data: { message_id: "om_reply_delivered_1" } }) + "\n");`,
    '} else {',
    String.raw`  process.stdout.write(JSON.stringify({ code: 0, bot: { open_id: "ou_bot_live", app_id: "cli_live" } }) + "\n");`,
    '}',
  ]
  fs.writeFileSync(scriptPath, `${scriptLines.join('\n')}\n`, { mode: 0o755 })
  return scriptPath
}

async function captureCliRun(argv: string[]): Promise<{ code: number, stdout: string }> {
  const chunks: string[] = []
  const originalWrite = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  }
  try {
    const code = await runCli(argv)
    return { code, stdout: chunks.join('') }
  }
  finally {
    process.stdout.write = originalWrite
  }
}

async function waitForCondition(isReady: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isReady()) {
      return
    }
    await sleep(25)
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`)
}

interface LineMcpHarness {
  call: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>
  close: () => void
}

function createLineMcpHarness(options: {
  client: BusClient
  role: 'main' | 'executor'
  ticketId?: string
}): LineMcpHarness {
  const input = new PassThrough()
  const output = new PassThrough()
  const responses: Array<Record<string, unknown>> = []
  output.setEncoding('utf8')
  let lineBuffer = ''
  output.on('data', (chunk: string) => {
    lineBuffer += chunk
    let newlineIndex = lineBuffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = lineBuffer.slice(0, newlineIndex).trim()
      lineBuffer = lineBuffer.slice(newlineIndex + 1)
      if (line !== '') {
        responses.push(JSON.parse(line) as Record<string, unknown>)
      }
      newlineIndex = lineBuffer.indexOf('\n')
    }
  })
  const server = new McpServer({
    tools: createMcpTools({ client: options.client, role: options.role, ticketId: options.ticketId }),
    input,
    output,
  })
  server.start()

  return {
    call: async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const targetId = payload.id
      input.write(`${JSON.stringify(payload)}\n`)
      await waitForCondition(() => responses.some(item => item.id === targetId))
      return responses.find(item => item.id === targetId)!
    },
    close: (): void => {
      input.end()
      server.close()
    },
  }
}

async function exerciseMainAndExecutorMcpFlow(
  daemon: FamlrDaemon,
  home: string,
  cleanups: Array<() => Promise<void> | void>,
): Promise<{ goalId: string, activeTicketId: string }> {
  const mainClient = new BusClient(daemon.socketPath, { famlrHome: home, clientOrigin: 'mcp' })
  const mainMcp = createLineMcpHarness({ client: mainClient, role: 'main' })
  cleanups.push(() => mainMcp.close())

  await mainMcp.call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  const toolsResp = await mainMcp.call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const toolsJson = JSON.stringify(toolsResp)
  expect(toolsJson).toContain('famlr_dispatch_ticket')
  expect(toolsJson).toContain('famlr_followup_ticket')
  expect(toolsJson).toContain('famlr_decide_candidate')

  const goalResp = await mainMcp.call({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'famlr_goal', arguments: { action: 'create', title: 'MCP E2E Goal' } },
  })
  expect(JSON.stringify(goalResp)).toContain('MCP E2E Goal')
  const goalId = daemon.store.goals.list()[0].id

  const dispatchCreateResp = await mainMcp.call({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'famlr_dispatch_ticket',
      arguments: {
        title: 'Dispatched Worker Task',
        scope: 'Verify dispatch_ticket, followup_ticket, progress, and complete',
        goalId,
      },
    },
  })
  expect(JSON.stringify(dispatchCreateResp)).toContain('Dispatched Worker Task')
  const firstTicketId = daemon.store.query.tickets({ limit: 5 }).items[0].id
  await daemon.runPass()

  const dispatchFollowupResp = await mainMcp.call({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'famlr_followup_ticket',
      arguments: { ticketId: firstTicketId, text: 'Continue phase 2 verification' },
    },
  })
  expect(JSON.stringify(dispatchFollowupResp)).toContain(firstTicketId)

  const authTokens = JSON.parse(fs.readFileSync(path.join(home, 'runtime', 'bus-auth.json'), 'utf8')) as {
    executor: string
  }
  const executorClient = new BusClient(daemon.socketPath, {
    token: authTokens.executor,
    clientOrigin: 'mcp',
  })
  const executorMcp = createLineMcpHarness({
    client: executorClient,
    role: 'executor',
    ticketId: firstTicketId,
  })
  cleanups.push(() => executorMcp.close())

  await executorMcp.call({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} })
  const execListResp = await executorMcp.call({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} })
  expect(JSON.stringify(execListResp)).toContain('famlr_complete')
  expect(JSON.stringify(execListResp)).toContain('famlr_progress')

  const progressResp = await executorMcp.call({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: {
      name: 'famlr_progress',
      arguments: { mode: 'milestone', summary: 'Halfway through phase 2', notifyUser: true },
    },
  })
  expect(JSON.stringify(progressResp)).toContain(String.raw`\"state\": \"progress\"`)

  const sleepResp = await executorMcp.call({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: {
      name: 'famlr_progress',
      arguments: { mode: 'sleep', summary: 'Waiting briefly on check', wakeInSec: 15 },
    },
  })
  expect(JSON.stringify(sleepResp)).toContain(String.raw`\"state\": \"waiting\"`)

  const completeResp = await executorMcp.call({
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: {
      name: 'famlr_complete',
      arguments: { outcome: 'ready', summary: 'Phase 2 completed cleanly' },
    },
  })
  expect(JSON.stringify(completeResp)).toContain(String.raw`\"outcome\": \"ready\"`)

  const secondTicketResp = await mainMcp.call({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'famlr_dispatch_ticket',
      arguments: {
        title: 'Active CLI Stop Target',
        scope: 'Remain open so CLI stop subcommand exercises live ticket control',
      },
    },
  })
  expect(JSON.stringify(secondTicketResp)).toContain('Active CLI Stop Target')
  const activeTicket = daemon.store.tickets.list().find(item => item.ended === undefined)!
  await daemon.runPass()

  return { goalId, activeTicketId: activeTicket.id }
}

describe('full-stack HerdrHost, MCP server, CLI commands, Cron/Telemetry internal sources, and Feishu binary E2E', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('drives stateful HerdrHost CLI, McpServer dispatch_ticket/followup_ticket/progress/complete tools, and runCli subcommands end-to-end', async () => {
    const home = createShortTestTemporaryDirectory('famlr-herdr-mcp-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    const binDirectory = path.join(home, 'bin')
    const herdrStatePath = path.join(home, 'herdr-state.json')
    const herdrBin = writeStatefulHerdrBinary(binDirectory, herdrStatePath)
    fs.symlinkSync(path.resolve(process.cwd(), 'dist/mcp/bin.js'), path.join(binDirectory, 'famlr-mcp'))

    const previousPath = process.env.PATH ?? ''
    process.env.PATH = `${binDirectory}${path.delimiter}${previousPath}`
    cleanups.push(() => {
      process.env.PATH = previousPath
    })

    await initFamlrHome(home, { ownerOpenId: 'ou_owner_1', probeBins: true })

    const herdrHost = new HerdrHost({
      sessionName: 'famlr-herdr-e2e',
      defaultCwd: home,
      herdrBin,
    })
    await herdrHost.ensureSession()
    const nativePane = await herdrHost.ensureAgentPane({
      agentName: 'famlr-main',
      cwd: home,
      args: [],
      kind: 'claude',
    })
    const managedPane = await herdrHost.ensureAgentPane({
      agentName: 'worker-traex',
      cwd: home,
      args: ['--headless'],
      kind: 'traex',
    })
    await herdrHost.submitPrompt('famlr-main', 'boot check')
    await herdrHost.submitPrompt('worker-traex', 'managed task')
    await herdrHost.sendKeys('famlr-main', ['Enter'])
    await herdrHost.sendKeys('worker-traex', ['Enter'])
    await herdrHost.reportMetadata(nativePane.paneId, {
      title: 'Main Agent',
      displayAgent: 'claude',
      stateLabels: { working: 'Busy' },
      tokens: { tier: 'prod' },
    })
    expect(await herdrHost.readOutput('famlr-main', 20)).toContain('boot check')
    expect(await herdrHost.readOutput('worker-traex', 20)).toContain('managed task')
    const traexInfo = await herdrHost.getAgentInfo('worker-traex')
    expect(traexInfo?.paneId).toBe(managedPane.paneId)
    expect(herdrHost.attachCommand('worker-traex')).toContain('attach')

    const bridgePanes = await defaultHerdrBridge.listPanes('famlr-herdr-e2e')
    expect(bridgePanes.available).toBe(true)
    expect(bridgePanes.panes.length).toBeGreaterThanOrEqual(2)
    expect(await defaultHerdrBridge.readPaneAnsi(nativePane.paneId, 'famlr-herdr-e2e')).not.toBeNull()
    expect(await defaultHerdrBridge.sendInput(nativePane.paneId, 'ping', 'famlr-herdr-e2e')).toBe(true)
    expect(await defaultHerdrBridge.sendKeys(nativePane.paneId, ['Enter'], 'famlr-herdr-e2e')).toBe(true)
    await herdrHost.closePane(managedPane.paneId)

    const daemon = new FamlrDaemon({ famlrHome: home, host: herdrHost, passIntervalMs: 5000 })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const { goalId, activeTicketId } = await exerciseMainAndExecutorMcpFlow(daemon, home, cleanups)

    const cliSubcommands: Array<{ args: string[], expectedText?: string }> = [
      { args: ['internal', 'hook-event', '--agent', 'famlr-main', '--event', 'stop', '{"session_id":"sess-cli-77"}'] },
      { args: ['status'] },
      { args: ['doctor', '--json'] },
      { args: ['tickets', 'list'], expectedText: activeTicketId },
      { args: ['tickets', 'show', activeTicketId], expectedText: 'Active CLI Stop Target' },
      { args: ['goals', 'list'], expectedText: goalId },
      { args: ['goals', 'show', goalId], expectedText: 'MCP E2E Goal' },
      { args: ['goals', 'pause', goalId] },
      { args: ['goals', 'resume', goalId] },
      { args: ['sources', 'list'], expectedText: 'cron' },
      { args: ['sources', 'show', 'cron'], expectedText: 'cron' },
      { args: ['sources', 'disable', 'cron'] },
      { args: ['sources', 'enable', 'cron'] },
      { args: ['policy', 'pause'] },
      { args: ['policy', 'resume'] },
      { args: ['policy', 'history'], expectedText: 'revision' },
      { args: ['policy', 'rollback', '1'] },
      { args: ['trace', '--json'] },
      { args: ['tickets', 'stop', activeTicketId] },
    ]
    for (const item of cliSubcommands) {
      const cliResult = await captureCliRun(['--home', home, ...item.args])
      expect(cliResult.code).toBe(0)
      if (item.expectedText !== undefined) {
        expect(cliResult.stdout).toContain(item.expectedText)
      }
    }
  })

  it('executes internal source-cron (with shell probe + waiting wakeup) and source-telemetry watchdog CLI ticks against live FamlrDaemon', async () => {
    const home = createShortTestTemporaryDirectory('famlr-cron-telem-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    await initFamlrHome(home, { probeBins: false })

    const daemon = new FamlrDaemon({
      famlrHome: home,
      host: {
        ensureSession: async () => {},
        ensureAgentPane: async spec => ({ paneId: `p-${spec.agentName}`, agentName: spec.agentName, state: 'idle' }),
        getAgentState: async () => 'idle',
        getAgentInfo: async name => ({ paneId: `p-${name}`, agentName: name, state: 'idle' }),
        submitPrompt: async () => {},
        sendKeys: async () => {},
        readOutput: async () => '',
        reportMetadata: async () => {},
        closePane: async () => {},
        attachCommand: name => ['herdr', 'attach', name],
      },
      passIntervalMs: 5000,
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())
    const feishuRecord = daemon.store.sources.get('feishu')!
    daemon.store.sources.save({ ...feishuRecord, enabled: true, kind: 'manual' })

    const client = new BusClient(daemon.socketPath, { famlrHome: home })
    const existingCron = daemon.store.sources.get('cron')!
    const withCronExpression = upsertCronJobInSource(existingCron, {
      id: 'e2e-cron-expr',
      kind: 'cron',
      enabled: true,
      expr: '* * * * *',
      catchUpWindowMs: 86_400_000,
      respectQuietHours: false,
      prompt: 'Every minute health check',
      meta: {},
    })
    const withProbeJob = upsertCronJobInSource(withCronExpression, {
      id: 'e2e-heartbeat-probe',
      kind: 'heartbeat',
      enabled: true,
      intervalMs: 1000,
      catchUpWindowMs: 86_400_000,
      respectQuietHours: false,
      prompt: 'Check build status from probe',
      probeCommand: 'printf "BUILD_RED"',
      meta: {},
    })
    daemon.store.sources.save(withProbeJob)
    await scheduleWaitingWakeup(client, {
      ticketId: 'ticket_wakeup_1',
      at: new Date(Date.now() - 1000).toISOString(),
      prompt: 'Wake up deferred ticket',
      respectQuietHours: false,
    })

    const cronRun = await captureCliRun(['--home', home, 'internal', 'source-cron', '--once'])
    expect(cronRun.code).toBe(0)
    const cronTriggers = daemon.store.query.triggers({ source: 'cron', limit: 10 }).items
    expect(cronTriggers.some(t => t.text.includes('BUILD_RED'))).toBe(true)
    expect(cronTriggers.some(t => t.text.includes('Wake up deferred ticket'))).toBe(true)

    const failingGoal = daemon.store.goals.create({
      id: 'goal_failing_e2e',
      slug: 'failing-goal',
      title: 'Paused Failing Goal',
      status: 'paused',
      wikiPath: 'goals/failing-goal.md',
      channel: { source: 'local', thread: { source: 'local', id: 'web-main' } },
      consecutiveFailures: 3,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
    expect(failingGoal.status).toBe('paused')
    daemon.store.sources.updateHealth('cron', {
      ok: false,
      status: 'failing',
      consecutiveFailures: 4,
      lastError: 'Simulated upstream timeout',
    })

    const telemetryRun1 = await captureCliRun(['--home', home, 'internal', 'source-telemetry', '--once'])
    expect(telemetryRun1.code).toBe(0)
    const telemetryTriggers = daemon.store.query.triggers({ source: 'telemetry', limit: 10 }).items
    expect(telemetryTriggers).toHaveLength(1)
    expect(telemetryTriggers[0].text).toContain('[Telemetry Watchdog]')

    const telemetryRun2 = await captureCliRun(['--home', home, 'internal', 'source-telemetry', '--once'])
    expect(telemetryRun2.code).toBe(0)
    expect(daemon.store.query.triggers({ source: 'telemetry', limit: 10 }).items).toHaveLength(1)
  })

  it('streams rich Feishu inbound post events and delivers outbox replies through a real child_process lark-cli executable', async () => {
    const home = createShortTestTemporaryDirectory('famlr-feishu-bin-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    const binDirectory = path.join(home, 'lark-bin')
    const larkLogPath = path.join(home, 'lark-calls.jsonl')
    const larkCliBin = writeStatefulLarkCliBinary(binDirectory, larkLogPath)

    await initFamlrHome(home, { ownerOpenId: 'ou_owner_live', enableFeishu: true, probeBins: false })
    await captureCliRun(['--home', home, 'sources', 'disable', 'feishu'])

    const daemon = new FamlrDaemon({
      famlrHome: home,
      host: {
        ensureSession: async () => {},
        ensureAgentPane: async spec => ({ paneId: `p-${spec.agentName}`, agentName: spec.agentName, state: 'idle' }),
        getAgentState: async () => 'idle',
        getAgentInfo: async name => ({ paneId: `p-${name}`, agentName: name, state: 'idle' }),
        submitPrompt: async () => {},
        sendKeys: async () => {},
        readOutput: async () => '',
        reportMetadata: async () => {},
        closePane: async () => {},
        attachCommand: name => ['herdr', 'attach', name],
      },
      passIntervalMs: 5000,
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())
    const feishuRecord = daemon.store.sources.get('feishu')!
    daemon.store.sources.save({ ...feishuRecord, enabled: true, kind: 'manual' })

    const client = new BusClient(daemon.socketPath, { famlrHome: home })
    const feishuConfig = FeishuSourceConfigSchema.parse({
      larkCliBin,
      ownerOpenId: 'ou_owner_live',
      dmPolicy: 'owner',
      allowedChats: ['oc_live_chat_1'],
    })
    const feishuDaemon = new FeishuSourceDaemon({
      client,
      config: feishuConfig,
      famlrHome: home,
      outboxPollMs: 40,
      readyTimeoutMs: 3000,
    })
    await feishuDaemon.start()
    cleanups.push(async () => feishuDaemon.stop())

    await waitForCondition(() => daemon.store.query.triggers({ source: 'feishu', limit: 10 }).items.length > 0)
    const inbound = daemon.store.query.triggers({ source: 'feishu', limit: 10 }).items[0]
    expect(inbound.text).toContain('Deploy Spec')
    expect(inbound.text).toContain('Please run full E2E checks')

    await client.rpc({
      method: 'reply',
      request: {
        channel: {
          source: 'feishu',
          thread: { source: 'feishu', id: 'oc_live_chat_1:om_live_msg_1' },
          replyTo: 'om_live_msg_1',
        },
        purpose: 'direct_reply',
        text: 'All E2E checks passed!',
      },
    })
    await daemon.runPass()

    await waitForCondition(() => fs.existsSync(larkLogPath) && fs.readFileSync(larkLogPath, 'utf8').includes('+messages-reply'))
    await sleep(90)
    await feishuDaemon.stop()

    expect(readWebLock(home)).toBeUndefined()
    const initialWebStatus = await webStatus(home)
    expect(initialWebStatus.running).toBe(false)
    const stoppedWeb = await webStop(home)
    expect(stoppedWeb).toBeDefined()
  })

  it('spawns, probes, restarts, inspects logs, and stops real detached background daemon + web processes and exercises drivers/policy/mandate', async () => {
    const bgHome = createShortTestTemporaryDirectory('famlr-bg-lifecycle-')
    cleanups.push(() => fs.rmSync(bgHome, { recursive: true, force: true }))
    const binDirectory = path.join(bgHome, 'bg-bin')
    writeStatefulHerdrBinary(binDirectory, path.join(bgHome, 'bg-herdr.json'))

    const previousPath = process.env.PATH ?? ''
    process.env.PATH = `${binDirectory}${path.delimiter}${previousPath}`
    cleanups.push(() => {
      process.env.PATH = previousPath
    })

    await initFamlrHome(bgHome, { probeBins: false })

    const drivers = Object.values(createBuiltinDrivers())
    for (const driver of drivers) {
      const runtimeDirectory = path.join(bgHome, 'runtime', driver.kind)
      const built = driver.prepareLaunch({
        agentName: `worker-${driver.kind}`,
        role: 'executor',
        cwd: bgHome,
        famlrHome: bgHome,
        runtimeDir: runtimeDirectory,
        socketPath: path.join(bgHome, 'famlr.sock'),
        systemPrompt: 'Verify all drivers',
        mcpCommand: 'node',
        mcpArgs: ['mcp.js'],
        autonomous: true,
        model: 'test-model',
        sessionId: `sess-${driver.kind}`,
      })
      expect(built.args.length).toBeGreaterThan(0)
      expect(fs.existsSync(path.join(runtimeDirectory, 'hooks.json'))).toBe(true)
    }
    const trustPrompt = 'Do you trust the files in this folder?\n1. Yes, proceed\n2. No'
    expect(extractStartupGateKey(trustPrompt)).toBeDefined()
    expect(resolveStartupGateKeys(trustPrompt, 'claude').length).toBeGreaterThan(0)

    const memoryRepos = new MemoryRepositories()
    const parsedPolicy = PolicyConfigSchema.parse({ ownerOpenId: 'owner' })
    const localSourceMap = new Map([['local', { id: 'local', title: 'Local', kind: 'manual', command: '', mode: 'auto' as const, config: {}, enabled: true }]])
    const policyView = buildPolicyView(parsedPolicy, localSourceMap, 1)
    let capturedEvalId = ''
    const memEngine = new Engine({
      repo: memoryRepos,
      assessor: { enqueue: (candidate) => { capturedEvalId = candidate.evalId }, cancel: () => {} },
      executor: { startTicket: () => {}, deliverInputs: () => {}, stopTicket: () => {}, resumeTicket: () => {} },
      outbox: { enqueue: () => {} },
      policy: policyView,
      config: { evalWindowMs: 0 },
    })
    const ingested = memEngine.receive({
      id: 'trig_mem_1',
      source: 'local',
      threads: [{ source: 'local', id: 'th_mem' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      text: 'deploy build 42',
      meta: {},
      at: '2026-12-01T10:00:00.000Z',
    })
    expect(ingested).toBe('stored')
    memEngine.evaluateDue()
    if (capturedEvalId !== '') {
      memEngine.candidateDelivered(capturedEvalId)
    }
    const memDecided = memEngine.decideCandidate({
      evalId: capturedEvalId,
      triggerId: 'trig_mem_1',
      decision: {
        kind: 'accept',
        title: 'Memory Repo E2E Ticket',
        scope: 'Exercise in-memory Engine lifecycle',
      },
    })
    expect('ticketId' in memDecided ? memDecided.ticketId : memDecided.id).toBeDefined()
    const mandateCheck = revalidateMandate({
      policy: parsedPolicy,
      sources: localSourceMap,
      isOwner: actor => actor.id === 'owner',
      hasInferredRules: () => true,
      mandate: {
        source: 'local',
        actorId: 'owner',
        basis: 'owner',
        strength: 'explicit',
        matchedRules: [],
        policyRevision: 1,
        scope: 'local',
        at: '2026-12-01T10:00:00.000Z',
      },
    })
    expect(mandateCheck.ok).toBe(true)

    const freePort = await new Promise<number>((resolve, reject) => {
      const probeServer = net.createServer()
      probeServer.once('error', reject)
      probeServer.listen(0, '127.0.0.1', () => {
        const address = probeServer.address()
        const resolvedPort = typeof address === 'object' && address !== null ? address.port : 0
        probeServer.close(() => resolve(resolvedPort))
      })
    })

    const cliEntryPath = path.resolve(process.cwd(), 'dist/cli/main.js')
    cleanups.push(async () => {
      await stopAll(bgHome)
    })

    const started = await startAll(bgHome, cliEntryPath, { host: '127.0.0.1', port: freePort })
    expect(started.daemon.running).toBe(true)
    expect(started.web?.running).toBe(true)
    expect(readWebLock(bgHome)?.port).toBe(freePort)

    const liveStatus = await statusAll(bgHome)
    expect(liveStatus.daemon.running).toBe(true)
    expect(liveStatus.web.running).toBe(true)
    expect(liveStatus.web.reachable).toBe(true)

    const overviewHttp = await fetch(`http://127.0.0.1:${freePort}/api/overview`)
    expect(overviewHttp.status).toBe(200)

    const daemonLogsRun = await captureCliRun(['--home', bgHome, 'logs', 'daemon', '--lines', '20'])
    expect(daemonLogsRun.code).toBe(0)
    const cronLogsRun = await captureCliRun(['--home', bgHome, 'sources', 'logs', 'cron'])
    expect(cronLogsRun.code).toBe(0)

    const restarted = await restartAll(bgHome, cliEntryPath, { host: '127.0.0.1', port: freePort })
    expect(restarted.daemon.running).toBe(true)
    expect(restarted.web?.running).toBe(true)

    const stopped = await stopAll(bgHome)
    expect(stopped.daemon.stopped).toBe(true)
    expect(stopped.web.stopped).toBe(true)
    expect(readWebLock(bgHome)).toBeUndefined()
  }, 15_000)
})
