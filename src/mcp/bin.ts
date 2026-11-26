#!/usr/bin/env node
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { BusClient } from '../bus/client.ts'
import { McpServer } from './server.ts'
import { createMcpTools } from './tools.ts'

const famlrHome = process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr')
const socketPath = process.env.FAMLR_SOCKET ?? path.join(famlrHome, 'famlr.sock')
const role = process.env.FAMLR_ROLE
const ticketId = process.env.FAMLR_TICKET_ID

const client = new BusClient(socketPath)
const tools = createMcpTools({ client, role, ticketId })
const server = new McpServer({ tools })

server.start()
