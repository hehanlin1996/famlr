import type { Readable, Writable } from 'node:stream'
import type { McpToolDefinition } from './tools.ts'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { ZodError } from 'zod'

export interface McpServerOptions {
  tools: McpToolDefinition[]
  input?: Readable
  output?: Writable
  logError?: (message: string) => void
  onToolsListed?: () => void
  serverName?: string
  serverVersion?: string
}

type JsonRpcId = string | number | null

interface JsonRpcRequest {
  jsonrpc?: string
  id?: JsonRpcId
  method?: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

interface StreamListeners {
  onData: (chunk: Buffer | string) => void
  onEnd: () => void
  onError: (error: Error) => void
}

const CONTENT_LENGTH_PREFIX_REGEX = /^Content-Length:\s*(\d+)/i
const TOOLS_LIST_METHOD = 'tools/list'

function findHeaderBoundary(buffer: Buffer): { headerEnd: number, delimiterLength: number } | undefined {
  const crlfIndex = buffer.indexOf('\r\n\r\n')
  if (crlfIndex !== -1) {
    return { headerEnd: crlfIndex, delimiterLength: 4 }
  }
  const lfIndex = buffer.indexOf('\n\n')
  if (lfIndex !== -1) {
    return { headerEnd: lfIndex, delimiterLength: 2 }
  }
  return undefined
}

/**
 * Stdio JSON-RPC 2.0 MCP server supporting both newline-delimited JSON (MCP 2024-11-05+)
 * and `Content-Length` framed JSON-RPC messages.
 */
export class McpServer {
  private readonly tools = new Map<string, McpToolDefinition>()
  private readonly input: Readable
  private readonly output: Writable
  private readonly logError: (message: string) => void
  private readonly onToolsListed?: () => void
  private readonly serverName: string
  private readonly serverVersion: string
  private useContentLengthFraming = false
  private readBuffer: Buffer = Buffer.alloc(0)
  private listeners?: StreamListeners

  constructor(options: McpServerOptions) {
    for (const tool of options.tools) {
      this.tools.set(tool.name, tool)
    }
    this.input = options.input ?? process.stdin
    this.output = options.output ?? process.stdout
    this.logError = options.logError ?? (message => process.stderr.write(`${message}\n`))
    this.onToolsListed = options.onToolsListed
    this.serverName = options.serverName ?? 'famlr-mcp'
    this.serverVersion = options.serverVersion ?? '0.1.0'
  }

  private writeResponse(response: JsonRpcResponse): void {
    const serialized = JSON.stringify(response)
    if (this.useContentLengthFraming) {
      const byteLength = Buffer.byteLength(serialized, 'utf8')
      this.output.write(`Content-Length: ${byteLength}\r\n\r\n${serialized}`)
      return
    }
    this.output.write(`${serialized}\n`)
  }

  private parseRequestPayload(trimmed: string): JsonRpcRequest | undefined {
    try {
      return JSON.parse(trimmed) as JsonRpcRequest
    }
    catch {
      this.writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32_700, message: 'Parse error' },
      })
      return undefined
    }
  }

  private validateRequestId(request: JsonRpcRequest): { id: JsonRpcId, shouldRespond: boolean } {
    const rawId = request.id
    const hasId = Object.hasOwn(request, 'id') && rawId !== undefined
    const id: JsonRpcId = hasId ? rawId : null
    if (typeof request.method !== 'string') {
      if (hasId) {
        this.writeResponse({
          jsonrpc: '2.0',
          id,
          error: { code: -32_600, message: 'Invalid Request' },
        })
      }
      return { id, shouldRespond: false }
    }
    return { id, shouldRespond: hasId }
  }

  private async handleMessage(rawPayload: string): Promise<void> {
    const trimmed = rawPayload.trim()
    if (trimmed === '') {
      return
    }

    const request = this.parseRequestPayload(trimmed)
    if (!request) {
      return
    }

    const { id, shouldRespond } = this.validateRequestId(request)
    if (!shouldRespond || typeof request.method !== 'string') {
      return
    }

    try {
      const result = await this.dispatch(request.method, request.params ?? {})
      this.writeResponse({ jsonrpc: '2.0', id, result })
      if (request.method === TOOLS_LIST_METHOD) {
        this.notifyToolsListed()
      }
    }
    catch (error) {
      const rpcError = toRpcError(error)
      this.logError(`[famlr-mcp] ${request.method} error: ${rpcError.message}`)
      this.writeResponse({ jsonrpc: '2.0', id, error: rpcError })
    }
  }

  private notifyToolsListed(): void {
    try {
      this.onToolsListed?.()
    }
    catch (error) {
      this.logError(`[famlr-mcp] onToolsListed error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private tryConsumeFramedMessage(): string | 'incomplete' | undefined {
    const leadingText = this.readBuffer.subarray(0, Math.min(this.readBuffer.length, 64)).toString('utf8').trimStart()
    if (!leadingText.toLowerCase().startsWith('content-length:')) {
      return undefined
    }
    const boundary = findHeaderBoundary(this.readBuffer)
    if (!boundary) {
      return 'incomplete'
    }
    const headerBlock = this.readBuffer.subarray(0, boundary.headerEnd).toString('utf8').trim()
    const match = CONTENT_LENGTH_PREFIX_REGEX.exec(headerBlock)
    if (!match) {
      this.readBuffer = this.readBuffer.subarray(boundary.headerEnd + boundary.delimiterLength)
      return ''
    }
    const contentLength = Number(match[1])
    const bodyStart = boundary.headerEnd + boundary.delimiterLength
    const bodyEnd = bodyStart + contentLength
    if (this.readBuffer.length < bodyEnd) {
      return 'incomplete'
    }
    this.useContentLengthFraming = true
    const payload = this.readBuffer.subarray(bodyStart, bodyEnd).toString('utf8')
    this.readBuffer = this.readBuffer.subarray(bodyEnd)
    return payload
  }

  private drainReadBuffer(shouldFlushRemainder = false): void {
    while (this.readBuffer.length > 0) {
      const framed = this.tryConsumeFramedMessage()
      if (framed === 'incomplete') {
        return
      }
      if (typeof framed === 'string') {
        void this.handleMessage(framed)
        continue
      }
      const newlineIndex = this.readBuffer.indexOf(0x0A)
      if (newlineIndex === -1) {
        if (shouldFlushRemainder) {
          const remainder = this.readBuffer.toString('utf8')
          this.readBuffer = Buffer.alloc(0)
          void this.handleMessage(remainder)
        }
        return
      }
      const line = this.readBuffer.subarray(0, newlineIndex).toString('utf8')
      this.readBuffer = this.readBuffer.subarray(newlineIndex + 1)
      void this.handleMessage(line)
    }
  }

  private async dispatch(method: string, parameters: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const protocolVersion
          = typeof parameters.protocolVersion === 'string' ? parameters.protocolVersion : '2024-11-05'
        return {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: this.serverName, version: this.serverVersion },
        }
      }
      case 'ping': {
        return {}
      }
      case 'resources/list': {
        return { resources: [] }
      }
      case 'resources/templates/list': {
        return { resourceTemplates: [] }
      }
      case 'prompts/list': {
        return { prompts: [] }
      }
      case TOOLS_LIST_METHOD: {
        return {
          tools: Array.from(this.tools.values(), t => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        }
      }
      case 'tools/call': {
        return this.callTool(parameters)
      }
      default: {
        throw new RpcError(-32_601, `Method not found: ${method}`)
      }
    }
  }

  private async callTool(parameters: Record<string, unknown>): Promise<unknown> {
    const name = parameters.name
    if (typeof name !== 'string' || name === '') {
      throw new RpcError(-32_602, 'Invalid params: tool name is required')
    }
    const tool = this.tools.get(name)
    if (!tool) {
      throw new RpcError(-32_602, `Unknown tool: ${name}`)
    }
    const rawArguments = parameters.arguments ?? {}
    try {
      const parsed = tool.schema.parse(rawArguments)
      const output = await tool.handler(parsed)
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(output ?? { ok: true }, null, 2),
          },
        ],
      }
    }
    catch (error) {
      return {
        content: [{ type: 'text', text: formatToolError(error) }],
        isError: true,
      }
    }
  }

  start(): void {
    if (this.listeners) {
      return
    }
    const listeners: StreamListeners = {
      onData: (chunk: Buffer | string): void => {
        const next = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
        this.readBuffer = this.readBuffer.length === 0 ? next : Buffer.concat([this.readBuffer, next])
        this.drainReadBuffer(false)
      },
      onEnd: (): void => {
        this.drainReadBuffer(true)
      },
      onError: (error: Error): void => {
        this.logError(`[famlr-mcp] input error: ${error.message}`)
      },
    }
    this.listeners = listeners
    this.input.on('data', listeners.onData)
    this.input.on('end', listeners.onEnd)
    this.input.on('error', listeners.onError)
    this.input.resume?.()
  }

  close(): void {
    if (!this.listeners) {
      return
    }
    this.input.off('data', this.listeners.onData)
    this.input.off('end', this.listeners.onEnd)
    this.input.off('error', this.listeners.onError)
    this.listeners = undefined
  }
}

function toRpcError(error: unknown): NonNullable<JsonRpcResponse['error']> {
  if (error instanceof RpcError) {
    return { code: error.code, message: error.message, data: error.data }
  }
  return {
    code: -32_603,
    message: error instanceof Error ? error.message : String(error),
  }
}

function formatToolError(error: unknown): string {
  if (error instanceof ZodError) {
    const issues = error.issues
      .map(issue => [issue.path.join('.'), issue.message].join(': '))
      .join('; ')
    return `Invalid arguments: ${issues}`
  }
  return error instanceof Error ? error.message : String(error)
}

class RpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}
