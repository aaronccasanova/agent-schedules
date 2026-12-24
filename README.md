# Agent Schedules

Durable scheduling primitives for agents. Store a time rule, action, and payload, then deliver according to explicit recovery and retry policies. Agents, people, and programs share the same core through tools, a CLI, and a library.

The initial implementation is available for review. It includes the core, SQLite driver, foreground engine, built-in command and HTTP actions, host-registered handlers, CLI, schemas, and local snapshot tools. Native Node 26 CLI and snapshot installation tests pass. Full conformance and real agent activation remain unverified. See the [acceptance evidence](docs/acceptance-evidence.md) before using this draft for important obligations.

## Specification

- [Behavior](docs/spec/specification.md): timing, recovery, lifecycle, concurrency, and guarantees
- [Interface](docs/spec/interface.md): library operations, CLI, data shapes, and action protocol
- [Architecture](docs/spec/architecture.md): storage, engine, integration boundaries, and local distribution
- [Acceptance](docs/spec/acceptance.md): concrete conformance scenarios and evidence requirements

## Delivery and recovery

- [Connect a receiver](docs/delivery-actions.md) and choose when responsibility for a delivery transfers.
- [Signal readiness after a busy refusal](docs/usage.md#recover-after-a-busy-refusal) without running a second retry loop.
- [Rebind a schedule](docs/rebind.md) while preserving completed and overdue occurrences.
- [Adopt an existing command instance](docs/adoption.md) on a separate copy. This pin changes stored data to `agent-schedules/sqlite-5` and requires `temporaryFailure` in structured results.
- [Inspect idle CPU measurements and wakeups](docs/idle.md).

The core does not depend on MCP, an agent harness, a cloud service or Agent Inbox.

## Commit-pinned development

Pin a Git commit. There is no semantic versioning or backward-compatibility commitment. Every commit may change APIs, behavior, command syntax, or stored formats. Unsupported stored data must be rejected without modification. Compatibility layers and migrations are not required merely to preserve earlier commits.

Distribution is local source builds and self-contained snapshots. No npm publishing or registry release workflow is planned. See [local development](docs/development.md), [usage](docs/usage.md), and [implementation boundaries](docs/implementation.md).

Durability preserves scheduling intent and delivery evidence. It cannot run an unavailable host or prove that an agent completed its work. The specification makes those boundaries explicit.
