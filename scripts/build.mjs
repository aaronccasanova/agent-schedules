import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";

export const rootDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
export const packageNames = ["core", "storage-sqlite", "adapter-command", "adapter-http", "cli"];

export function build() {
  if ((Number(process.versions.node.split(".")[0]) < 26 || (Number(process.versions.node.split(".")[0]) === 26 && Number(process.versions.node.split(".")[1]) < 15)) || typeof Temporal === "undefined") throw new Error("Build requires Node 26.15.0 or later with native Temporal.");

  for (const packageName of packageNames) {
    const sourceDirPath = path.join(rootDirPath, "packages", packageName, "src");
    const buildDirPath = path.join(rootDirPath, "packages", packageName, "dist");

    fs.mkdirSync(buildDirPath, { recursive: true });

    for (const fileName of fs.readdirSync(sourceDirPath)) {
      if (!fileName.endsWith(".mjs")) continue;

      const sourceFilePath = path.join(sourceDirPath, fileName);

      childProcess.execFileSync(process.execPath, ["--check", sourceFilePath], { stdio: "inherit" });

      const source = fs.readFileSync(sourceFilePath, "utf8").replaceAll(/(\.\.\/\.\.\/[^/]+)\/src\//g, "$1/dist/");

      fs.writeFileSync(path.join(buildDirPath, fileName), source);
    }
  }

  const sourceCommit = childProcess.execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootDirPath, encoding: "utf8" }).trim();
  const dirty = Boolean(childProcess.execFileSync("git", ["status", "--porcelain"], { cwd: rootDirPath, encoding: "utf8" }).trim());
  const contractHash = crypto.createHash("sha256");

  for (const name of ["specification", "interface", "architecture", "acceptance"]) contractHash.update(fs.readFileSync(path.join(rootDirPath, "docs/spec", `${name}.md`)));

  const metadata = { sourceCommit, dirty, contractDigest: contractHash.digest("hex"), builtAt: new Date().toISOString(), runtime: { node: ">=26.15.0", nativeTemporal: true, builtinSqlite: true } };

  fs.writeFileSync(path.join(rootDirPath, "packages/core/dist/build-info.json"), `${JSON.stringify(metadata, null, 2)}\n`);
  fs.chmodSync(path.join(rootDirPath, "packages/cli/dist/index.mjs"), 0o755);

  return metadata;
}

if (process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)) build();
