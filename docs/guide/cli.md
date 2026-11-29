# CLI Usage

All CLI commands accept `--home <dir>` (or `FAMLR_HOME`) to target a specific instance instead of `~/.famlr`.

## Unified Service Lifecycle

Manage both `famlr daemon` and the `famlr web` dashboard together:

```bash
famlr start                       # Start daemon + Web Console in background
famlr stop                        # Stop Web Console + daemon
famlr restart                     # Restart both services
famlr status [--json]             # Show combined status, PIDs, URL, active tickets
```

## Daemon & Web Control

```bash
famlr daemon start [--foreground]
famlr daemon stop
famlr daemon restart
famlr daemon status

famlr web [--foreground] [--host <host>] [--port <port>]
famlr web stop
famlr web status
```

## Messaging & Interaction

```bash
# Send a message and wait for direct reply / ticket decision
famlr send "Summarize today's commits." --thread chat-1

# Fire-and-forget (do not wait for completion)
famlr send "Run full test suite." --no-wait --timeout 10000
```

## Tickets & Goals

```bash
famlr tickets list
famlr tickets show <ticket-id>
famlr tickets stop <ticket-id>
famlr tickets retry <ticket-id>

famlr goals list
famlr goals show <goal-id-or-slug>
famlr goals pause <goal-id-or-slug>
famlr goals resume <goal-id-or-slug>
famlr goals close <goal-id-or-slug>
```

## Sources, Policy & Observability

```bash
famlr sources list
famlr sources show <source-id>
famlr sources logs <source-id> [--lines 50] [-f]
famlr sources enable <source-id>
famlr sources disable <source-id>

famlr policy show
famlr policy pause
famlr policy resume
famlr policy history
famlr policy rollback <revision>

famlr trace [<id>] [--limit 20] [--json]
famlr logs [daemon | web | <source-id>] [--lines 100] [-f]
famlr attach [main | <ticket-id>]
```

## Diagnostics

```bash
famlr doctor [--json]
```
