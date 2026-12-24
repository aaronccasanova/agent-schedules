import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";
import * as url from "node:url";

const rootDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../..");
const cliFilePath = path.join(rootDirPath, "packages/cli/src/index.mjs");
const nativeRuntime = typeof Temporal !== "undefined" && Number(process.versions.node.split(".")[0]) >= 26;

test.test("CLI emits one envelope, maps input errors, and never guesses file inputs", () => {
  const successful = invoke(["id"]);

  assert.equal(successful.status, 0);
  assert.equal(successful.stdout.trim().split("\n").length, 1);
  assert.equal(JSON.parse(successful.stdout).operation, "generateId");

  for (const arguments_ of [
    ["id", "--input", '{"unexpected":true}'],
    ["id", "--input", '{"a":1,"a":2}'],
    ["id", "--input", "@relative.json"],
    ["id", "--input", "{}", "--input", "{}"],
    ["id", "--unknown"],
  ]) {
    const failed = invoke(arguments_);

    assert.equal(failed.status, 2);
    assert.equal(JSON.parse(failed.stdout).ok, false);
  }

  assert.equal(JSON.parse(invoke(["schedule", "list"]).stdout).error.code, "INSTANCE_REQUIRED");
});

test.test("instance get reports retryable storage contention while another process holds an exclusive lock", (context) => {
  const instanceDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-cli-"));
  const manifestFilePath = path.join(instanceDirPath, "instance.json");
  const databaseFilePath = path.join(instanceDirPath, "instance.sqlite");

  context.after(() => fs.rmSync(instanceDirPath, { recursive: true, force: true }));

  const input = {
    requestId: "create-instance", instanceId: "test", manifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath } },
  };
  const creation = invoke(["instance", "create", "--input", JSON.stringify(input)]);

  assert.equal(creation.status, 0, creation.stdout);

  const getInstanceArguments = ["instance", "get", "--instance", manifestFilePath];
  const before = invoke(getInstanceArguments);

  assert.equal(before.status, 0, before.stdout);

  const holder = new sqlite.DatabaseSync(databaseFilePath);

  try {
    holder.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;");

    const blocked = invoke(getInstanceArguments);

    assert.ifError(blocked.error);

    const result = JSON.parse(blocked.stdout);

    assert.equal(result.error.code, "STORAGE_UNAVAILABLE");
    assert.equal(result.error.retryable, true);
    assert.equal(result.error.outcome, "noEffect");
    assert.equal(blocked.status, 3);

    holder.exec("ROLLBACK");
  } finally {
    holder.close();
  }

  const after = invoke(getInstanceArguments);

  assert.equal(after.status, 0, after.stdout);
  assert.deepEqual(JSON.parse(after.stdout).data, JSON.parse(before.stdout).data);
});

test.test("inline, stdin, and explicit absolute-file inputs share parsing", (context) => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-cli-"));
  const inputFilePath = path.join(dirPath, "input.json");

  context.after(() => fs.rmSync(dirPath, { recursive: true, force: true }));
  fs.writeFileSync(inputFilePath, '{"operations":["createSchedule"]}');

  const outputs = [
    invoke(["schema", "--input", '{"operations":["createSchedule"]}']),
    invoke(["schema", "--input", "-"], '{"operations":["createSchedule"]}'),
    invoke(["schema", "--input", `@${inputFilePath}`]),
  ].map((result) => JSON.parse(result.stdout).data);

  assert.deepEqual(outputs[0], outputs[1]);
  assert.deepEqual(outputs[1], outputs[2]);
  assert.ok(invoke(["--help"]).stdout.includes("definitions apply"));
});

test.test("stdin rejects oversized bytes and invalid UTF-8 before parsing", () => {
  const oversized = invoke(["id", "--input", "-"], Buffer.alloc(1048577, 32));
  const malformed = invoke(["id", "--input", "-"], Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]));

  assert.equal(oversized.status, 2);
  assert.equal(JSON.parse(oversized.stdout).error.code, "LIMIT_EXCEEDED");
  assert.equal(malformed.status, 2);
  assert.equal(JSON.parse(malformed.stdout).error.code, "INVALID_INPUT");
});

test.test("snapshot installation copies into an unused destination and preserves relative links", (context) => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-install-"));
  const snapshotDirPath = path.join(dirPath, "snapshot");
  const destinationDirPath = path.join(dirPath, "installed");

  context.after(() => fs.rmSync(dirPath, { recursive: true, force: true }));
  fs.mkdirSync(path.join(snapshotDirPath, "packages/cli/dist"), { recursive: true });
  fs.mkdirSync(path.join(snapshotDirPath, "bin"));
  fs.writeFileSync(path.join(snapshotDirPath, "snapshot.json"), JSON.stringify({ format: "agent-schedules/snapshot" }));
  fs.writeFileSync(path.join(snapshotDirPath, "packages/cli/dist/index.mjs"), "// Installer fixture.\n", { mode: 0o755 });
  fs.symlinkSync("../packages/cli/dist/index.mjs", path.join(snapshotDirPath, "bin/agent-schedules"));

  const installation = childProcess.spawnSync(process.execPath, [path.join(rootDirPath, "scripts/install-snapshot.mjs"), "--snapshot", snapshotDirPath, "--destination", destinationDirPath], { encoding: "utf8" });

  assert.equal(installation.status, 0, installation.stderr);
  assert.equal(installation.stdout, `${path.join(destinationDirPath, "bin/agent-schedules")}\n`);
  assert.equal(fs.readFileSync(path.join(destinationDirPath, "bin/agent-schedules"), "utf8"), "// Installer fixture.\n");
  assert.equal(fs.readlinkSync(path.join(destinationDirPath, "bin/agent-schedules")), "../packages/cli/dist/index.mjs");
  assert.equal(fs.statSync(path.join(destinationDirPath, "bin/agent-schedules")).mode & 0o777, fs.statSync(path.join(snapshotDirPath, "bin/agent-schedules")).mode & 0o777);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(destinationDirPath, "snapshot.json"), "utf8")), { format: "agent-schedules/snapshot" });
  assert.ok(fs.existsSync(path.join(snapshotDirPath, "snapshot.json")));
});

test.test("snapshot installation refuses existing files, directories, and symlinks without changing them", (context) => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-install-existing-"));
  const snapshotDirPath = path.join(dirPath, "snapshot");
  const existingDirPath = path.join(dirPath, "existing-directory");
  const emptyDirPath = path.join(dirPath, "empty-directory");
  const existingFilePath = path.join(dirPath, "existing-file");
  const directoryLinkPath = path.join(dirPath, "directory-link");
  const danglingLinkPath = path.join(dirPath, "dangling-link");

  context.after(() => fs.rmSync(dirPath, { recursive: true, force: true }));
  fs.mkdirSync(snapshotDirPath);
  fs.writeFileSync(path.join(snapshotDirPath, "snapshot.json"), JSON.stringify({ format: "agent-schedules/snapshot" }));
  fs.mkdirSync(existingDirPath);
  fs.writeFileSync(path.join(existingDirPath, "retained"), "unchanged");
  fs.mkdirSync(emptyDirPath);
  fs.writeFileSync(existingFilePath, "unchanged");
  fs.symlinkSync("existing-directory", directoryLinkPath);
  fs.symlinkSync("absent-target", danglingLinkPath);

  for (const destinationDirPath of [existingDirPath, emptyDirPath, existingFilePath, directoryLinkPath, danglingLinkPath]) {
    const installation = childProcess.spawnSync(process.execPath, [path.join(rootDirPath, "scripts/install-snapshot.mjs"), "--snapshot", snapshotDirPath, "--destination", destinationDirPath], { encoding: "utf8" });

    assert.equal(installation.status, 1, installation.stderr);
    assert.equal(installation.stdout, "");
    assert.match(installation.stderr, /The installation destination must not exist/);
  }

  assert.deepEqual(fs.readdirSync(existingDirPath), ["retained"]);
  assert.equal(fs.readFileSync(path.join(existingDirPath, "retained"), "utf8"), "unchanged");
  assert.deepEqual(fs.readdirSync(emptyDirPath), []);
  assert.equal(fs.readFileSync(existingFilePath, "utf8"), "unchanged");
  assert.equal(fs.readlinkSync(directoryLinkPath), "existing-directory");
  assert.equal(fs.readlinkSync(danglingLinkPath), "absent-target");
  assert.equal(fs.existsSync(path.join(dirPath, "absent-target")), false);
});

test.test("an installed snapshot invokes independently and reports its packaged storage format", { skip: !nativeRuntime }, (context) => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-snapshot-"));
  const installedDirPath = path.join(dirPath, "installed");

  context.after(() => fs.rmSync(dirPath, { recursive: true, force: true }));

  const packaging = childProcess.spawnSync(process.execPath, [path.join(rootDirPath, "scripts/package-snapshot.mjs"), "--output", dirPath], { encoding: "utf8" });

  assert.equal(packaging.status, 0, packaging.stderr);

  const snapshotDirPath = packaging.stdout.trim();
  const installation = childProcess.spawnSync(process.execPath, [path.join(rootDirPath, "scripts/install-snapshot.mjs"), "--snapshot", snapshotDirPath, "--destination", installedDirPath], { encoding: "utf8" });

  assert.equal(installation.status, 0, installation.stderr);
  assert.equal(installation.stdout, `${path.join(installedDirPath, "bin/agent-schedules")}\n`);
  fs.rmSync(snapshotDirPath, { recursive: true });

  const invocation = childProcess.spawnSync(path.join(installedDirPath, "bin/agent-schedules"), ["build"], { cwd: os.tmpdir(), encoding: "utf8", env: { PATH: path.dirname(process.execPath) } });

  assert.equal(invocation.status, 0, invocation.stderr);

  const buildData = JSON.parse(invocation.stdout).data;
  const manifest = JSON.parse(fs.readFileSync(path.join(installedDirPath, "snapshot.json"), "utf8"));

  assert.equal(buildData.runtime.temporalAvailable, true);
  assert.deepEqual(buildData.adapters, ["command", "http", "handler"]);
  assert.deepEqual(manifest.storageFormats, ["agent-schedules/sqlite-5"]);
  assert.deepEqual(manifest.storageFormats, buildData.storageFormats);
  assert.ok(fs.existsSync(path.join(installedDirPath, "packages/storage-sqlite/dist/adopt.mjs")));
  assert.ok(fs.existsSync(path.join(installedDirPath, "packages/adapter-http/dist/index.mjs")));

  const schema = childProcess.spawnSync(path.join(installedDirPath, "bin/agent-schedules"), [
    "schema", "--input", JSON.stringify({ operations: ["signalDeliveryReady", "applyDefinitions", "createAction"] }),
  ], { cwd: os.tmpdir(), encoding: "utf8", env: { PATH: path.dirname(process.execPath) } });

  assert.equal(schema.status, 0, schema.stderr);

  const { adapters, resources, operations } = JSON.parse(schema.stdout).data;

  assert.deepEqual(adapters, buildData.adapters);
  assert.ok(operations.signalDeliveryReady && operations.applyDefinitions && operations.createAction);
  assert.ok(resources.RebindPreview && resources.HttpAcknowledgment && resources.DeliveryEnvelope);
  assert.ok(resources.CommandActionConfig && resources.HttpActionConfig && resources.HandlerActionConfig);
  assert.equal(manifest.sourceCommit, buildData.sourceCommit);
  assert.equal(manifest.dirty, buildData.dirty);
  assert.equal(manifest.contractDigest, buildData.contractDigest);
  assert.equal(fs.readlinkSync(path.join(installedDirPath, "bin/agent-schedules")), "../packages/cli/dist/index.mjs");

  const repeatedInstallation = childProcess.spawnSync(process.execPath, [path.join(rootDirPath, "scripts/install-snapshot.mjs"), "--snapshot", installedDirPath, "--destination", installedDirPath], { encoding: "utf8" });

  assert.equal(repeatedInstallation.status, 1);
  assert.match(repeatedInstallation.stderr, /The installation destination must not exist/);
});

function invoke(arguments_, input) {
  const environment = { ...process.env };

  delete environment.AGENT_SCHEDULES_INSTANCE;

  return childProcess.spawnSync(process.execPath, [cliFilePath, ...arguments_], { input, encoding: "utf8", env: environment, timeout: 10_000 });
}
