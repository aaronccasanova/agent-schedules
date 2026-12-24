# Local development

Use Node 26.15.0 or later with native Temporal and built-in SQLite, and pnpm 11.4.0. The minimum and package-manager versions are pinned in `.nvmrc` and `package.json`. Check `node --version` and `typeof Temporal` before building. Runtime and package-manager installation are explicit operator actions.

The workspace has no registry dependencies. Its lockfile contains only local workspace links. With the required tools already installed:

```sh
pnpm install --offline --ignore-scripts
pnpm build
pnpm test
```

If Corepack supplies pnpm, set `COREPACK_ENABLE_NETWORK=0` to prevent a missing package-manager version from being downloaded implicitly. No build, test, or snapshot script downloads packages. Build uses Node's syntax checker and copies ESM modules into each package's `dist/`, rewriting sibling package imports to built modules. Test uses the native test runner. A missing native Temporal runtime prevents recurrence tests and build acceptance. Component tests on an older runtime are provisional evidence only.

## Source and snapshots

Use source entrypoints during development or import `packages/core/dist/index.mjs` after building. `packages/cli/dist/index.mjs` is the built CLI. Keep all four packages together because their relative imports form the local distribution.

```sh
pnpm package:snapshot
pnpm install:snapshot --destination /absolute/unused/agent-schedules
```

Packaging writes a timestamped snapshot under ignored `artifacts/`. `--output /absolute/directory` selects another directory. Installation builds a snapshot unless `--snapshot /absolute/existing/snapshot` is supplied. The destination must not exist. No shell profile, PATH, system service, instance state, or credential is changed.

Each snapshot includes built packages, documentation, a relative `bin/agent-schedules` link, and `snapshot.json`. Its metadata records source commit, dirty status, contract digest, build time, and runtime prerequisites. The Node runtime remains external. There are no links back to the source checkout. The CLI test installs a snapshot into an unused destination, removes its original directory, invokes the installed command from another working directory, and checks its provenance and storage format against the manifest. That test requires the target runtime. Separate installer fixture tests cover copying and refusal of existing files, directories, and symlinks without building a snapshot.

Consumers pin a Git commit. Package `version` fields are inert placeholders. There is no registry publishing, semantic versioning, release train, backward-compatibility window, or migration layer.

## State and removal

Keep source, built code, installed snapshots, manifests/databases, and credentials in separate locations. Instance creation refuses state inside the installation tree. Removing a snapshot does not remove its instance. To upgrade, create a new snapshot and choose it explicitly. Unsupported stored formats are refused. Use [explicit offline adoption](adoption.md) for sqlite-4.

Copying or restoring older state can resurrect obligations or lose accepted work. It isn't ordinary crash recovery. There is no backup-restore continuity guarantee in this draft.

## Validation

[Acceptance evidence](acceptance-evidence.md) maps every AS requirement to source tests and remaining work. Report the tested commit, dirty state, Node/SQLite/time-zone versions, platform, command, and result. Distinguish synthetic clock tests, real subprocess/SQLite crash tests, actual host suspension, and actual agent activation. Passing one category does not establish another.
