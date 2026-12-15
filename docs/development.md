# Local development contract

Implementation must provide separate core and CLI packages in a pnpm workspace, with local workspace dependencies. Use a suitable current Node runtime with native Temporal and SQLite, as described in the architecture. Pin the chosen Node minimum and package-manager version in repository metadata. Do not assume the invoking machine already has them.

The intended clean-source workflow is `pnpm install`, `pnpm build`, and `pnpm test`. These commands are deliverables for implementation, not working commands in this initial documentation-only commit. Prefer built-in runtime facilities and the native test runner. Installing dependencies remains an explicit operator action, including any package-manager bootstrap.

Provide `pnpm package:snapshot` and `pnpm install:snapshot --destination <unused-directory>`, following these requirements:

- A snapshot includes built core/CLI code, portable relative links, documentation, and a runnable `bin/agent-schedules` entrypoint.
- No link points back to the development checkout. The runtime remains an external prerequisite.
- A manifest records the source Git commit, dirty-tree status, build time, and runtime requirements. Dirty builds are clearly labeled. A package-manager-required version field is a placeholder, not a compatibility signal.
- Installation requires an explicit unused destination. It must not overwrite an existing installation, edit shell profiles, install a service, or alter durable instance storage.
- Source, build artifacts, installed snapshots, instance databases, and credentials have separate locations and lifetimes.
- A moved or copied snapshot must run independently of the checkout. Validate this with a real isolated invocation.

The CLI's build information identifies its source commit and format identifiers. There is no release train, changeset requirement, semantic versioning, or automatic compatibility/migration project. A commit may deliberately break everything from a previous commit. Schema/format checks exist to prevent accidental interpretation or destruction of incompatible data.

Removing an installation does not remove its instance. An upgrade chooses a new snapshot explicitly. If its data format is incompatible, fail without modifying the source. Support an explicit migration only when it is deliberately scoped and implemented. Copying or restoring older state can resurrect obligations or lose accepted work, and is not ordinary crash recovery.

Implementation should first connect the clock, SQLite, core, engine, command adapter, and a thin CLI. Then complete the required management surfaces and conformance matrix. Keep timing and lifecycle decisions in the core. CLI and harness wrappers should not implement independent scheduler semantics.

Store acceptance evidence in the repository with source-commit provenance and neutral synthetic data. Separate controlled-clock/core results from actual macOS/Linux suspension and agent-harness observations. Mark untested claims plainly. No successful test run is claimed by this initial specification commit.
