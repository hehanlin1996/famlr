import type { Readable, Writable } from 'node:stream'
import type { McpToolDefinition } from './tools.ts'
import process from 'node:process'
import readline from 'node:readline'
import { ZodError } from 'zod'

export interface McpServerOptions {
  tools: McpToolDefinition[]
  input?: Readable
  output?: Writable
  logError?: (message: string) => void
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

/**
 * Minimal newline-delimited JSON-RPC 2.0 MCP stdio server.
 * Guarantees stdout receives only valid JSON-RPC 2.0 lines; diagnostics go to stderr.
 */
export class McpServer {
  private readonly tools = new Map<string, McpToolDefinition>()
  private readonly input: Readable
  private readonly output: Writable
  private readonly logError: (message: string) => void
  private readonly serverName: string
  private readonly serverVersion: string
  private rl?: readline.Interface

  constructor(options: McpServerOptions) {
    for (const tool of options.tools) {
      this.tools.set(tool.name, tool)
    }
    this.input = options.input ?? process.stdin
    this.output = options.output ?? process.stdout
    this.logError = options.logError ?? (message => process.stderr.write(`${message}\n`))
    this.serverName = options.serverName ?? 'famlr-mcp'
    this.serverVersion = options.serverVersion ?? '0.1.0'
  }

  private writeResponse(response: JsonRpcResponse): void {
    this.output.write(`${JSON.stringify(response)}\n`)
  }

  private parseRequestLine(trimmed: string): JsonRpcRequest | undefined {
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
    const hasId = Object.hasOwn(request, 'id') && request.id !== undefined
    const id = hasId ? (request.id ?? null) : null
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

  private async handleLine(line: string): Promise<void> {
    const trimmed = line.trim()
    if (trimmed === '') {
      return
    }

    const request = this.parseRequestLine(trimmed)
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
    }
    catch (error) {
      const rpcError = toRpcError(error)
      this.logError(`[famlr-mcp] ${request.method} error: ${rpcError.message}`)
      this.writeResponse({ jsonrpc: '2.0', id, error: rpcError })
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
      case 'tools/list': {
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
    if (this.rl)
      return
    this.rl = readline.createInterface({
      input: this.input,
      crlfDelay: Infinity,
    })
    this.rl.on('line', (line) => {
      void this.handleLine(line)
    })
    this.rl.on('error', (error) => {
      this.logError(`[famlr-mcp] input error: ${error.message}`)
    })
  }

  close(): void {
    this.rl?.close()
    this.rl = undefined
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
