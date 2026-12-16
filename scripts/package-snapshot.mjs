import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";

import { storageFormat } from "../packages/storage-sqlite/src/index.mjs";

import { build, packageNames, rootDirPath } from "./build.mjs";

export function packageSnapshot(outputDirPath = path.join(rootDirPath, "artifacts")) {
  if (!path.isAbsolute(outputDirPath)) throw new Error("Snapshot output must be absolute.");

  const metadata = build();
  const snapshotDirPath = path.join(outputDirPath, `agent-schedules-${metadata.sourceCommit.slice(0, 12)}${metadata.dirty ? "-dirty" : ""}-${Date.now()}`);

  fs.mkdirSync(snapshotDirPath, { recursive: true });

  for (const packageName of packageNames) {
    const packageDirPath = path.join(snapshotDirPath, "packages", packageName);

    fs.mkdirSync(packageDirPath, { recursive: true });
    fs.copyFileSync(path.join(rootDirPath, "packages", packageName, "package.json"), path.join(packageDirPath, "package.json"));
    fs.cpSync(path.join(rootDirPath, "packages", packageName, "dist"), path.join(packageDirPath, "dist"), { recursive: true });
  }

  fs.cpSync(path.join(rootDirPath, "docs"), path.join(snapshotDirPath, "docs"), { recursive: true });
  fs.copyFileSync(path.join(rootDirPath, "README.md"), path.join(snapshotDirPath, "README.md"));
  fs.mkdirSync(path.join(snapshotDirPath, "bin"));
  fs.symlinkSync("../packages/cli/dist/index.mjs", path.join(snapshotDirPath, "bin/agent-schedules"));
  fs.writeFileSync(path.join(snapshotDirPath, "snapshot.json"), `${JSON.stringify({ format: "agent-schedules/snapshot", ...metadata, storageFormats: [storageFormat] }, null, 2)}\n`);

  return snapshotDirPath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)) {
  const arguments_ = process.argv.slice(2);

  if (arguments_.length && (arguments_.length !== 2 || arguments_[0] !== "--output")) throw new Error("Usage: package:snapshot [--output /absolute/directory]");

  process.stdout.write(`${packageSnapshot(arguments_[1])}\n`);
}
