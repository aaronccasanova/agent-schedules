# Agent Schedules

Durable scheduling primitives for agents. Store a time rule, action, and payload, then deliver according to explicit recovery and retry policies. Agents, people, and programs share the same core through tools, a CLI, and a library.

The implementation baseline is ready. Product implementation is underway separately. This repository does not yet contain a working scheduler.

## Specification

- [Behavior](docs/spec/specification.md): timing, recovery, lifecycle, concurrency, and guarantees
- [Interface](docs/spec/interface.md): library operations, CLI, data shapes, and action protocol
- [Architecture](docs/spec/architecture.md): storage, engine, integration boundaries, and local distribution
- [Acceptance](docs/spec/acceptance.md): concrete conformance scenarios and evidence requirements

The first implementation includes SQLite, a portable foreground engine, a core library, the CLI, and command actions. HTTP and MCP Events are extensibility targets. The core does not depend on an agent harness, cloud service, or Agent Inbox.

## Commit-pinned development

Pin a Git commit. There is no semantic versioning or backward-compatibility commitment. Every commit may change APIs, behavior, command syntax, or stored formats. Unsupported stored data must be rejected without modification. Compatibility layers and migrations are not required merely to preserve earlier commits.

Distribution is local source builds and self-contained snapshots. No npm publishing or registry release workflow is planned. See the [development contract](docs/development.md).

Durability preserves scheduling intent and delivery evidence. It cannot run an unavailable host or prove that an agent completed its work. The specification makes those boundaries explicit.
