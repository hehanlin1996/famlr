#!/usr/bin/env node
import process from 'node:process'
import { BusClient } from '../bus/client.ts'
import { resolveMcpConnectionOptions } from './config.ts'
import { McpServer } from './server.ts'
import { createMcpTools } from './tools.ts'

const { socketPath } = resolveMcpConnectionOptions()
const role = process.env.FAMLR_ROLE
const ticketId = process.env.FAMLR_TICKET_ID

const client = new BusClient(socketPath)
const tools = createMcpTools({ client, role, ticketId })
const server = new McpServer({ tools })

server.start()
