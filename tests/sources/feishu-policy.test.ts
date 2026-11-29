import type { SourceRecord } from '../../src/store/index.ts'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildPolicyView } from '../../src/core/index.ts'
import {
  isFeishuOwner,
  registerFeishuSourceAdapter,
  renderFeishuPromptSummary,
  renderSourcePromptSummary,
  resolveFeishuGroupScope,
  resolveFeishuScope,
} from '../../src/sources/feishu-policy.ts'
import { PolicyConfigSchema } from '../../src/store/index.ts'

describe('feishu-policy & generic source adapter decoupling', () => {
  registerFeishuSourceAdapter()
  it('resolves Feishu direct messages, named chats, allowedChats, and otherChats', () => {
    expect(resolveFeishuScope({ config: { directMessages: true } }, { direct: true })).toEqual({
      listened: true,
      observed: false,
      row: 'direct',
    })
    expect(resolveFeishuScope({ config: { directMessages: false } }, { chatType: 'p2p' })).toEqual({
      listened: false,
      observed: false,
      reason: 'direct_messages_disabled',
    })
    expect(resolveFeishuGroupScope({ chats: { oc_team: { mode: 'all_messages' } } }, 'oc_team')).toEqual({
      listened: true,
      observed: true,
      row: 'oc_team',
    })
    expect(resolveFeishuGroupScope({ allowedChats: ['oc_legacy'] }, 'oc_legacy')).toEqual({
      listened: true,
      observed: true,
      row: 'oc_legacy',
    })
    expect(resolveFeishuGroupScope({ otherChats: 'off' }, 'oc_unknown')).toEqual({
      listened: false,
      observed: false,
      reason: 'chat_not_allowed',
    })
  })

  it('resolves Feishu owner from per-source ownerOpenId or global PolicyConfig.ownerOpenId', () => {
    expect(isFeishuOwner('ou_src', { ownerOpenId: 'ou_src' }, 'ou_global')).toBe(true)
    expect(isFeishuOwner('ou_global', {}, 'ou_global')).toBe(true)
    expect(isFeishuOwner('ou_other', { ownerOpenId: 'ou_src' }, 'ou_global')).toBe(false)

    const policy = PolicyConfigSchema.parse({ ownerOpenId: 'ou_global' })
    const sources = new Map<string, SourceRecord>([
      [
        'feishu',
        {
          id: 'feishu',
          title: 'Feishu',
          kind: 'daemon',
          command: '',
          mode: 'auto',
          enabled: true,
          config: { ownerOpenId: 'ou_override' },
        },
      ],
    ])
    const view = buildPolicyView(policy, sources)
    expect(view.isOwner({ source: 'feishu', id: 'ou_override' })).toBe(true)
    expect(view.isTrustedBuiltinSource?.('local')).toBe(true)
    expect(view.isTrustedBuiltinSource?.('cron')).toBe(true)
    expect(view.isTrustedBuiltinSource?.('feishu')).toBe(false)
  })

  it('renders Feishu prompt summary only when enabled and omits for unknown sources', () => {
    const enabledLines = renderFeishuPromptSummary({
      id: 'feishu',
      enabled: true,
      config: {
        directMessages: true,
        otherChats: 'off',
        chats: { oc_1: { mode: 'all_messages', name: 'Ops' } },
      },
    })
    expect(enabledLines.join('\n')).toContain('feishuScope: directMessages=true, otherChats=off')
    expect(enabledLines.join('\n')).toContain('feishuChats: Ops(oc_1): all_messages')
    expect(enabledLines.join('\n')).toContain('lark-cli im +messages-mget')

    expect(renderSourcePromptSummary({ id: 'feishu', enabled: false, config: {} })).toEqual([])
    expect(renderSourcePromptSummary({ id: 'custom-webhook', enabled: true, config: {} })).toEqual([])
  })

  it('includes --profile in on-demand lark-cli guidance when larkCliProfile is configured', () => {
    const withProfile = renderFeishuPromptSummary({
      id: 'feishu',
      enabled: true,
      config: { larkCliProfile: 'cli_bot_123' },
    }).join('\n')
    expect(withProfile).toContain('lark-cli --profile cli_bot_123 im +messages-mget')
    expect(withProfile).toContain('lark-cli --profile cli_bot_123 im +threads-messages-list')
    expect(withProfile).toContain('lark-cli --profile cli_bot_123 im +chat-messages-list')

    const blankProfile = renderFeishuPromptSummary({
      id: 'feishu',
      enabled: true,
      config: { larkCliProfile: ' '.repeat(3) },
    }).join('\n')
    expect(blankProfile).toContain('`lark-cli im +messages-mget')
    expect(blankProfile).not.toContain('--profile')
  })

  it('keeps kernel prompts free of Feishu/lark-cli/gh hardcoding', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..', '..')
    const mainPrompt = fs.readFileSync(path.join(repoRoot, 'prompts', 'main.md'), 'utf8')
    const executorPrompt = fs.readFileSync(path.join(repoRoot, 'prompts', 'executor.md'), 'utf8')

    expect(mainPrompt).not.toContain('lark-cli')
    expect(mainPrompt).not.toContain('otherChats')
    expect(mainPrompt).not.toContain('Feishu')

    expect(executorPrompt).not.toContain('lark-cli')
    expect(executorPrompt).not.toContain('Feishu')
    expect(executorPrompt).not.toContain('gh pr create --draft')
  })
})
