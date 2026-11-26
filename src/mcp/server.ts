import readline from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { ZodError } from 'zod'
import type { McpToolDefinition } from './tools.ts'

export interface McpServerOptions {
  tools: McpToolDefinition[]
  input?: Readable
  output?: Writable
  logError?: (msg: string) => void
  serverName?: string
  serverVersion?: string
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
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
  private readonly logError: (msg: string) => void
  private readonly serverName: string
  private readonly serverVersion: string
  private rl?: readline.Interface

  constructor(opts: McpServerOptions) {
    for (const tool of opts.tools) {
      this.tools.set(tool.name, tool)
    }
    this.input = opts.input ?? process.stdin
    this.output = opts.output ?? process.stdout
    this.logError = opts.logError ?? ((msg) => process.stderr.write(`${msg}\n`))
    this.serverName = opts.serverName ?? 'famlr-mcp'
    this.serverVersion = opts.serverVersion ?? '0.1.0'
  }

  start(): void {
    if (this.rl) return
    this.rl = readline.createInterface({
      input: this.input,
      crlfDelay: Infinity,
    })
    this.rl.on('line', (line) => {
      void this.handleLine(line)
    })
    this.rl.on('error', (err) => {
      this.logError(`[famlr-mcp] input error: ${err.message}`)
    })
  }

  close(): void {
    this.rl?.close()
    this.rl = undefined
  }

  private writeResponse(response: JsonRpcResponse): void {
    this.output.write(`${JSON.stringify(response)}\n`)
  }

  private async handleLine(line: string): Promise<void> {
    const trimmed = line.trim()
    if (trimmed === '') {
      return
    }

    let req: JsonRpcRequest
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest
    } catch {
      this.writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      return
    }

    const hasId = Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined
    const id = hasId ? (req.id ?? null) : null

    if (typeof req.method !== 'string') {
      if (hasId) {
        this.writeResponse({
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Invalid Request' },
        })
      }
      return
    }

    // Notifications (no id) must not emit a response
    if (!hasId) {
      return
    }

    try {
      const result = await this.dispatch(req.method, req.params ?? {})
      this.writeResponse({ jsonrpc: '2.0', id, result })
    } catch (err) {
      const rpcErr = err instanceof RpcError
        ? { code: err.code, message: err.message, data: err.data }
        : { code: -32603, message: err instanceof Error ? err.message : String(err) }
      this.logError(`[famlr-mcp] ${req.method} error: ${rpcErr.message}`)
      this.writeResponse({ jsonrpc: '2.0', id, error: rpcErr })
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const protocolVersion =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05'
        return {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: this.serverName,
            version: this.serverVersion,
          },
        }
      }

      case 'ping':
        return {}

      case 'tools/list': {
        return {
          tools: [...this.tools.values()].map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        }
      }

      case 'tools/call': {
        const name = params.name
        if (typeof name !== 'string' || name === '') {
          throw new RpcError(-32602, 'Invalid params: tool name is required')
        }
        const tool = this.tools.get(name)
        if (!tool) {
          throw new RpcError(-32602, `Unknown tool: ${name}`)
        }
        const rawArgs = params.arguments ?? {}
        try {
          const parsed = tool.schema.parse(rawArgs)
          const output = await tool.handler(parsed)
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(output ?? { ok: true }, null, 2),
              },
            ],
          }
        } catch (err) {
          const message =
            err instanceof ZodError
              ? `Invalid arguments: ${err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
              : err instanceof Error
                ? err.message
                : String(err)
          return {
            content: [{ type: 'text', text: message }],
            isError: true,
          }
        }
      }

      default:
        throw new RpcError(-32601, `Method not found: ${method}`)
    }
  }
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
