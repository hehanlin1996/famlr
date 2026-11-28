import { describe, expect, it } from 'vitest'
import { HerdrHost } from '../../src/agent/terminal-host.ts'

describe('herdrHost.getAgentInfo', () => {
  it('parses Herdr 0.9.5 agent get JSON fields (agent_status, agent, agent_session.value)', async () => {
    const recordedCalls: string[][] = []
    const host = new HerdrHost({
      sessionName: 'test-session',
      exec: async (_command, arguments_) => {
        recordedCalls.push(arguments_)
        return {
          stdout: JSON.stringify({
            id: 'cli:agent:get',
            result: {
              agent: {
                agent: 'agy',
                agent_session: {
                  agent: 'agy',
                  kind: 'id',
                  source: 'herdr:antigravity_cli',
                  value: '24d9426d-8961-4466-901d-463d68bfdd22',
                },
                agent_status: 'working',
                cwd: '/var/lib/famlr/work',
                name: 'worker-ticket_1',
                pane_id: 'w1:p0',
              },
            },
            type: 'agent_info',
          }),
          stderr: '',
          exitCode: 0,
        }
      },
    })

    const info = await host.getAgentInfo('worker-ticket_1')
    expect(recordedCalls.every(arguments_ => !arguments_.includes('--json'))).toBe(true)
    expect(info).toBeDefined()
    expect(info?.paneId).toBe('w1:p0')
    expect(info?.agentName).toBe('worker-ticket_1')
    expect(info?.state).toBe('working')
    expect(info?.kind).toBe('agy')
    expect(info?.sessionId).toBe('24d9426d-8961-4466-901d-463d68bfdd22')
    expect(await host.getAgentState('worker-ticket_1')).toBe('working')
  })

  it('parses idle and blocked agent_status values', async () => {
    for (const status of ['idle', 'blocked'] as const) {
      const host = new HerdrHost({
        sessionName: 'test-session',
        exec: async () => ({
          stdout: JSON.stringify({
            result: {
              agent: {
                agent: 'claude',
                agent_status: status,
                name: 'famlr-main',
                pane_id: 'w1:pZ',
              },
            },
          }),
          stderr: '',
          exitCode: 0,
        }),
      })
      expect(await host.getAgentState('famlr-main')).toBe(status)
    }
  })

  it('falls back to legacy state, kind, and session_id fields', async () => {
    const host = new HerdrHost({
      sessionName: 'test-session',
      exec: async () => ({
        stdout: JSON.stringify({
          result: {
            agent: {
              kind: 'codex',
              state: 'idle',
              session_id: 'legacy-sess-1',
              name: 'worker-legacy',
              pane_id: 'w1:p2',
            },
          },
        }),
        stderr: '',
        exitCode: 0,
      }),
    })

    const info = await host.getAgentInfo('worker-legacy')
    expect(info?.state).toBe('idle')
    expect(info?.kind).toBe('codex')
    expect(info?.sessionId).toBe('legacy-sess-1')
  })

  it('returns undefined and missing when herdr agent get exits non-zero', async () => {
    const host = new HerdrHost({
      sessionName: 'test-session',
      exec: async () => ({
        stdout: '',
        stderr: 'agent_not_found',
        exitCode: 1,
      }),
    })

    expect(await host.getAgentInfo('missing-agent')).toBeUndefined()
    expect(await host.getAgentState('missing-agent')).toBe('missing')
  })
})
