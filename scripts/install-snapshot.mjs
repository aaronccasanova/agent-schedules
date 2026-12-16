import * as fs from "node:fs";
import * as path from "node:path";

import { packageSnapshot } from "./package-snapshot.mjs";

const arguments_ = process.argv.slice(2);
const options = {};

for (let index = 0; index < arguments_.length; index += 2) {
  if (!["--destination", "--snapshot"].includes(arguments_[index]) || options[arguments_[index]] || !arguments_[index + 1]) throw new Error("Usage: install:snapshot --destination /unused/directory [--snapshot /existing/snapshot]");

  options[arguments_[index]] = arguments_[index + 1];
}

const destinationDirPath = options["--destination"];

if (!destinationDirPath || !path.isAbsolute(destinationDirPath)) throw new Error("An explicit absolute destination is required.");
if (fs.lstatSync(destinationDirPath, { throwIfNoEntry: false })) throw new Error("The installation destination must not exist.");

const snapshotDirPath = options["--snapshot"] ?? packageSnapshot();
const manifest = JSON.parse(fs.readFileSync(path.join(snapshotDirPath, "snapshot.json"), "utf8"));

if (manifest.format !== "agent-schedules/snapshot") throw new Error("Unsupported snapshot format.");

fs.mkdirSync(destinationDirPath, { recursive: false });

for (const entryName of fs.readdirSync(snapshotDirPath)) {
  fs.cpSync(path.join(snapshotDirPath, entryName), path.join(destinationDirPath, entryName), { recursive: true, dereference: false, verbatimSymlinks: true, force: false, errorOnExist: true });
}

process.stdout.write(`${path.join(destinationDirPath, "bin/agent-schedules")}\n`);
