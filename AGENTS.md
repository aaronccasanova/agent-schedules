# Agent Schedules contributor instructions

Read README.md and all four documents under docs/spec before implementation. They define the current commit's contract. Report contradictions and proposed behavioral changes explicitly. Do not silently weaken recovery, receipt, or evidence requirements to make tests pass.

Use this repository for product code, portable specifications, tests, and neutral validation evidence. Keep personal assistant records, machine-specific private paths, credentials, tokens, real agent prompts, and unrelated conversation history out of it. The repository may become public.

Consumers pin Git commits. There is no semantic versioning or backward-compatibility requirement. Do not add migrations, compatibility shims, deprecation machinery, changesets, or publishing automation merely to protect previous commits. Stored format identifiers should reject unsupported data without mutating it.

Prefer a small shared core, targeted transactional storage operations, and thin adapters. Use built-in facilities when they serve the contract. Do not download third-party packages, libraries, or toolchains without the project owner's explicit approval for named dependencies or a bounded installation scope. This includes transitive and implicit downloads. Read-only documentation, source inspection, and already-present local tools are allowed.

Implement and test meaningful failure sequences, including crashes around commits and effects, stale owners, lost responses, clock changes, and capacity exhaustion. A stub receiver does not prove real agent activation. Keep an acceptance map with concrete evidence and honest limitations.

Builds and snapshots must be local and self-contained. Do not install system services, alter infrastructure, expose listeners, change repository visibility, or publish registry packages as an incidental implementation step.
