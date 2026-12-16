import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

test.test("a copied snapshot invokes independently from its source checkout", { skip: !nativeRuntime }, (context) => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-snapshot-"));
  const copiedDirPath = path.join(dirPath, "relocated");

  context.after(() => fs.rmSync(dirPath, { recursive: true, force: true }));

  const packaging = childProcess.spawnSync(process.execPath, [path.join(rootDirPath, "scripts/package-snapshot.mjs"), "--output", dirPath], { encoding: "utf8" });

  assert.equal(packaging.status, 0, packaging.stderr);

  const snapshotDirPath = packaging.stdout.trim();

  fs.cpSync(snapshotDirPath, copiedDirPath, { recursive: true, dereference: false, verbatimSymlinks: true });
  fs.rmSync(snapshotDirPath, { recursive: true });

  const invocation = childProcess.spawnSync(path.join(copiedDirPath, "bin/agent-schedules"), ["build"], { cwd: os.tmpdir(), encoding: "utf8", env: { PATH: path.dirname(process.execPath) } });

  assert.equal(invocation.status, 0, invocation.stderr);
  assert.equal(JSON.parse(invocation.stdout).data.runtime.temporalAvailable, true);
  assert.equal(fs.readlinkSync(path.join(copiedDirPath, "bin/agent-schedules")), "../packages/cli/dist/index.mjs");

  const install = childProcess.spawnSync(process.execPath, [path.join(rootDirPath, "scripts/install-snapshot.mjs"), "--snapshot", copiedDirPath, "--destination", copiedDirPath], { encoding: "utf8" });

  assert.notEqual(install.status, 0);
});

function invoke(arguments_, input) {
  const environment = { ...process.env };

  delete environment.AGENT_SCHEDULES_INSTANCE;

  return childProcess.spawnSync(process.execPath, [cliFilePath, ...arguments_], { input, encoding: "utf8", env: environment });
}
