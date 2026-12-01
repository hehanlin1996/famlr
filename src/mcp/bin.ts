#!/usr/bin/env node
import { BusClient } from '../bus/client.ts'
import { resolveMcpConnectionOptions } from './config.ts'
import { McpServer } from './server.ts'
import { createMcpTools } from './tools.ts'

const { famlrHome, socketPath, role, ticketId } = resolveMcpConnectionOptions()

const client = new BusClient(socketPath, { famlrHome })
const tools = createMcpTools({ client, role, ticketId })
const server = new McpServer({ tools })

server.start()
