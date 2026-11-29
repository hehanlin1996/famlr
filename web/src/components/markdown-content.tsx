import type { ReactElement } from 'react'
import type { MarkdownBlock, MarkdownInline } from '../markdown.ts'
import { Fragment, useEffect, useState } from 'react'
import { nextStreamLength, parseMarkdown } from '../markdown.ts'

function renderInlineNode(node: MarkdownInline, key: string): ReactElement {
  switch (node.type) {
    case 'text': {
      return <Fragment key={key}>{node.text}</Fragment>
    }
    case 'code': {
      return <code key={key}>{node.text}</code>
    }
    case 'strong': {
      return <strong key={key}>{renderInlineNodes(node.children, key)}</strong>
    }
    case 'em': {
      return <em key={key}>{renderInlineNodes(node.children, key)}</em>
    }
    case 'del': {
      return <del key={key}>{renderInlineNodes(node.children, key)}</del>
    }
    case 'link': {
      return (
        <a key={key} href={node.url} rel="noopener noreferrer" target="_blank">
          {renderInlineNodes(node.label, key)}
        </a>
      )
    }
  }
}

function renderInlineNodes(nodes: MarkdownInline[], keyPrefix: string): ReactElement[] {
  return nodes.map((node, index) => renderInlineNode(node, `${keyPrefix}-${index}`))
}

function renderHeading(
  level: 1 | 2 | 3 | 4 | 5 | 6,
  inlines: MarkdownInline[],
  key: string,
): ReactElement {
  const content = renderInlineNodes(inlines, key)
  switch (level) {
    case 1: {
      return <h1 key={key}>{content}</h1>
    }
    case 2: {
      return <h2 key={key}>{content}</h2>
    }
    case 3: {
      return <h3 key={key}>{content}</h3>
    }
    case 4: {
      return <h4 key={key}>{content}</h4>
    }
    case 5: {
      return <h5 key={key}>{content}</h5>
    }
    case 6: {
      return <h6 key={key}>{content}</h6>
    }
  }
}

function renderTable(
  headers: MarkdownInline[][],
  rows: MarkdownInline[][][],
  key: string,
): ReactElement {
  return (
    <div key={key} className="md-table-wrap">
      <table>
        <thead>
          <tr>
            {headers.map((cell, cellIndex) => (
              <th key={`${key}-h-${cellIndex}`}>
                {renderInlineNodes(cell, `${key}-h-${cellIndex}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={`${key}-r-${rowIndex}`}>
              {row.map((cell, cellIndex) => (
                <td key={`${key}-r-${rowIndex}-c-${cellIndex}`}>
                  {renderInlineNodes(cell, `${key}-r-${rowIndex}-c-${cellIndex}`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function renderBlock(block: MarkdownBlock, key: string): ReactElement {
  switch (block.type) {
    case 'heading': {
      return renderHeading(block.level, block.inlines, key)
    }
    case 'code': {
      return (
        <pre key={key}>
          <code className={block.language === '' ? undefined : `language-${block.language}`}>
            {block.code}
          </code>
        </pre>
      )
    }
    case 'blockquote': {
      return (
        <blockquote key={key}>
          {block.blocks.map((child, index) => renderBlock(child, `${key}-bq-${index}`))}
        </blockquote>
      )
    }
    case 'list': {
      const items = block.items.map((item, index) => (
        <li key={`${key}-li-${index}`}>{renderInlineNodes(item, `${key}-li-${index}`)}</li>
      ))
      return block.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>
    }
    case 'table': {
      return renderTable(block.headers, block.rows, key)
    }
    case 'hr': {
      return <hr key={key} />
    }
    case 'paragraph': {
      return (
        <p key={key}>
          {block.lines.map((line, lineIndex) => (
            <Fragment key={`${key}-ln-${lineIndex}`}>
              {lineIndex > 0 && <br />}
              {renderInlineNodes(line, `${key}-ln-${lineIndex}`)}
            </Fragment>
          ))}
        </p>
      )
    }
  }
}

function shouldReduceMotion(): boolean {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

export function MarkdownContent(properties: Readonly<{ text: string, streaming?: boolean }>): ReactElement {
  const { text, streaming = false } = properties
  const blocks = parseMarkdown(text, { streaming })
  return (
    <div className={streaming ? 'md-content md-streaming' : 'md-content'}>
      {blocks.map((block, index) => renderBlock(block, `md-${index}`))}
    </div>
  )
}

export function StreamingMarkdown(properties: Readonly<{
  text: string
  shouldStream: boolean
  onProgress?: () => void
}>): ReactElement {
  const { text, shouldStream, onProgress } = properties
  const [visibleLength, setVisibleLength] = useState<number>(() => (
    shouldStream && !shouldReduceMotion() ? 0 : text.length
  ))

  useEffect(() => {
    if (!shouldStream || shouldReduceMotion()) {
      setVisibleLength(text.length)
      return
    }
    if (visibleLength >= text.length) {
      return
    }
    const frameId = requestAnimationFrame(() => {
      setVisibleLength(previous => nextStreamLength(previous, text.length))
      onProgress?.()
    })
    return () => {
      cancelAnimationFrame(frameId)
    }
  }, [shouldStream, text.length, visibleLength, onProgress])

  if (!shouldStream || shouldReduceMotion()) {
    return <MarkdownContent text={text} />
  }
  const activeLength = Math.min(visibleLength, text.length)
  return (
    <MarkdownContent
      streaming={activeLength < text.length}
      text={text.slice(0, activeLength)}
    />
  )
}
