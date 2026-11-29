import { describe, expect, it } from 'vitest'
import { translate } from '../../web/src/i18n.ts'
import {
  isSafeUrl,
  nextStreamLength,
  parseInlineMarkdown,
  parseMarkdown,
  prepareStreamingMarkdown,
} from '../../web/src/markdown.ts'

describe('markdown parser and safety', () => {
  it('validates safe URLs and rejects dangerous schemes', () => {
    expect(isSafeUrl('https://example.com/path?a=1')).toBe(true)
    expect(isSafeUrl('http://localhost:3000')).toBe(true)
    expect(isSafeUrl('mailto:user@example.com')).toBe(true)
    expect(isSafeUrl('  HTTPS://EXAMPLE.COM  ')).toBe(true)

    expect(isSafeUrl('')).toBe(false)
    expect(isSafeUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeUrl('JAVASCRIPT:void(0)')).toBe(false)
    expect(isSafeUrl('data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(isSafeUrl('vbscript:msgbox(1)')).toBe(false)
    expect(isSafeUrl('not a url')).toBe(false)
  })

  it('parses inline formatting and strips unsafe links to plain text', () => {
    const nodes = parseInlineMarkdown(
      'Hello **bold** _italic_ ~~strike~~ `code` [safe](https://example.com) [bad](javascript:alert(1))',
    )
    expect(nodes).toEqual([
      { type: 'text', text: 'Hello ' },
      { type: 'strong', children: [{ type: 'text', text: 'bold' }] },
      { type: 'text', text: ' ' },
      { type: 'em', children: [{ type: 'text', text: 'italic' }] },
      { type: 'text', text: ' ' },
      { type: 'del', children: [{ type: 'text', text: 'strike' }] },
      { type: 'text', text: ' ' },
      { type: 'code', text: 'code' },
      { type: 'text', text: ' ' },
      { type: 'link', label: [{ type: 'text', text: 'safe' }], url: 'https://example.com' },
      { type: 'text', text: ' bad' },
    ])
  })

  it('parses headings, lists, blockquotes, code blocks, tables, hr, and multiline paragraphs', () => {
    const source = [
      '# Title One',
      '### Subtitle',
      '',
      'First line',
      'Second line with __bold__ and *em*',
      '',
      '- item a',
      '* item b',
      '',
      '1. first',
      '2. second',
      '',
      '> quoted line',
      '> - nested item',
      '',
      '---',
      '',
      '```ts',
      'const x = 1',
      '```',
      '',
      '| Name | Status |',
      '| :--- | ---: |',
      '| web | **ok** |',
    ].join('\n')

    const blocks = parseMarkdown(source)
    expect(blocks).toEqual([
      { type: 'heading', level: 1, inlines: [{ type: 'text', text: 'Title One' }] },
      { type: 'heading', level: 3, inlines: [{ type: 'text', text: 'Subtitle' }] },
      {
        type: 'paragraph',
        lines: [
          [{ type: 'text', text: 'First line' }],
          [
            { type: 'text', text: 'Second line with ' },
            { type: 'strong', children: [{ type: 'text', text: 'bold' }] },
            { type: 'text', text: ' and ' },
            { type: 'em', children: [{ type: 'text', text: 'em' }] },
          ],
        ],
      },
      {
        type: 'list',
        ordered: false,
        items: [[{ type: 'text', text: 'item a' }], [{ type: 'text', text: 'item b' }]],
      },
      {
        type: 'list',
        ordered: true,
        items: [[{ type: 'text', text: 'first' }], [{ type: 'text', text: 'second' }]],
      },
      {
        type: 'blockquote',
        blocks: [
          { type: 'paragraph', lines: [[{ type: 'text', text: 'quoted line' }]] },
          { type: 'list', ordered: false, items: [[{ type: 'text', text: 'nested item' }]] },
        ],
      },
      { type: 'hr' },
      { type: 'code', language: 'ts', code: 'const x = 1' },
      {
        type: 'table',
        headers: [[{ type: 'text', text: 'Name' }], [{ type: 'text', text: 'Status' }]],
        rows: [[[{ type: 'text', text: 'web' }], [{ type: 'strong', children: [{ type: 'text', text: 'ok' }] }]]],
      },
    ])
  })

  it('keeps raw HTML as plain text and handles unclosed code fences and empty input', () => {
    expect(parseMarkdown('   \r\n  ')).toEqual([])
    const xssBlocks = parseMarkdown('<script>alert(1)</script>\n<img onerror=alert(1) src=x>')
    expect(xssBlocks).toEqual([
      {
        type: 'paragraph',
        lines: [
          [{ type: 'text', text: '<script>alert(1)</script>' }],
          [{ type: 'text', text: '<img onerror=alert(1) src=x>' }],
        ],
      },
    ])
    expect(parseMarkdown('```bash\necho hi')).toEqual([
      { type: 'code', language: 'bash', code: 'echo hi' },
    ])
  })

  it('closes incomplete streaming Markdown tokens and advances stream length', () => {
    expect(prepareStreamingMarkdown('Hello **bol')).toBe('Hello **bol**')
    expect(prepareStreamingMarkdown('Run `npm')).toBe('Run `npm`')
    expect(prepareStreamingMarkdown('See [Example](https://ex')).toBe('See Example')
    expect(prepareStreamingMarkdown('```ts\nconst a = 1')).toBe('```ts\nconst a = 1')

    expect(parseMarkdown('Hello **bol', { streaming: true })).toEqual([
      {
        type: 'paragraph',
        lines: [[
          { type: 'text', text: 'Hello ' },
          { type: 'strong', children: [{ type: 'text', text: 'bol' }] },
        ]],
      },
    ])

    let length = 0
    while (length < 50) {
      const next = nextStreamLength(length, 50)
      expect(next).toBeGreaterThan(length)
      length = next
    }
    expect(length).toBe(50)
    expect(nextStreamLength(50, 50)).toBe(50)
  })
})

describe('chat UI i18n titles', () => {
  it('uses updated chat titles in zh-CN and en', () => {
    expect(translate('zh-CN', 'title.chat')).toBe('与 Famlr 对话')
    expect(translate('en', 'title.chat')).toBe('Chat with Famlr')
  })
})
