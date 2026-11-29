import process from 'node:process'

// Isolate every Vitest worker from live ~/.famlr and live `herdr --session famlr`.
process.env.FAMLR_HERDR_SESSION = `famlr-test-${process.pid}`
delete process.env.FAMLR_HOME
delete process.env.FAMLR_SOCKET
delete process.env.FAMLR_BUS_TOKEN
delete process.env.FAMLR_ROLE
delete process.env.FAMLR_TICKET_ID
