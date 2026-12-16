# Agent Schedules

Durable scheduling primitives for agents. Store a time rule, action, and payload, then deliver according to explicit recovery and retry policies. Agents, people, and programs share the same core through tools, a CLI, and a library.

The initial implementation is available for review. It includes the core, SQLite driver, foreground engine, command adapter, CLI, schemas, and local snapshot tools. Native Node 26 CLI and snapshot installation tests pass. Full recurrence/engine validation is still pending. See the [acceptance evidence](docs/acceptance-evidence.md) before using this draft for important obligations.

## Specification

- [Behavior](docs/spec/specification.md): timing, recovery, lifecycle, concurrency, and guarantees
- [Interface](docs/spec/interface.md): library operations, CLI, data shapes, and action protocol
- [Architecture](docs/spec/architecture.md): storage, engine, integration boundaries, and local distribution
- [Acceptance](docs/spec/acceptance.md): concrete conformance scenarios and evidence requirements

HTTP and MCP Events are follow-on adapters. The core does not depend on an agent harness, cloud service, or Agent Inbox.

## Commit-pinned development

Pin a Git commit. There is no semantic versioning or backward-compatibility commitment. Every commit may change APIs, behavior, command syntax, or stored formats. Unsupported stored data must be rejected without modification. Compatibility layers and migrations are not required merely to preserve earlier commits.

Distribution is local source builds and self-contained snapshots. No npm publishing or registry release workflow is planned. See [local development](docs/development.md), [usage](docs/usage.md), and [implementation boundaries](docs/implementation.md).

Durability preserves scheduling intent and delivery evidence. It cannot run an unavailable host or prove that an agent completed its work. The specification makes those boundaries explicit.
