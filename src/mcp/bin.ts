#!/usr/bin/env node
import { BusClient } from '../bus/client.ts'
import { resolveMcpConnectionOptions, writeMcpReadyMarker } from './config.ts'
import { McpServer } from './server.ts'
import { createMcpTools } from './tools.ts'

const { famlrHome, socketPath, role, ticketId, mcpReadyFile } = resolveMcpConnectionOptions()

const client = new BusClient(socketPath, { famlrHome, clientOrigin: 'mcp' })
const tools = createMcpTools({ client, role, ticketId })
const server = new McpServer({
  tools,
  onToolsListed: () => {
    writeMcpReadyMarker(mcpReadyFile)
  },
})

server.start()
