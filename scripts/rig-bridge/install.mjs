#!/usr/bin/env node
/**
 * node install.mjs --bridge-dir <dir>
 *
 * Copies runner.mjs (from this script's own folder) to
 * `<bridge>/bin/runner.mjs`, records its sha256 in `<bridge>/bin/runner.sha256`
 * and prints `{ "runner": <path>, "sha256": <hex> }`. register-task.ps1
 * calls this, then passes the hash to the scheduled task's arguments so the
 * installed copy refuses to start once its bytes change.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** @returns {Promise<{runner: string, sha256: string}>} */
export async function installRunner({ bridgeDir, sourceDir }) {
  const binDir = path.join(bridgeDir, "bin");
  await mkdir(binDir, { recursive: true });
  await mkdir(path.join(bridgeDir, "requests"), { recursive: true });
  await mkdir(path.join(bridgeDir, "out"), { recursive: true });
  const runner = path.join(binDir, "runner.mjs");
  await copyFile(path.join(sourceDir, "runner.mjs"), runner);
  const sha256 = createHash("sha256")
    .update(await readFile(runner))
    .digest("hex");
  await writeFile(path.join(binDir, "runner.sha256"), `${sha256}\n`);
  return { runner, sha256 };
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === self) {
  const [flag, bridgeDir, ...rest] = process.argv.slice(2);
  if (flag !== "--bridge-dir" || bridgeDir === undefined || rest.length > 0) {
    process.stderr.write("usage: node install.mjs --bridge-dir <dir>\n");
    process.exitCode = 2;
  } else {
    installRunner({ bridgeDir, sourceDir: path.dirname(self) }).then(
      (installed) => {
        process.stdout.write(`${JSON.stringify(installed)}\n`);
      },
      (error) => {
        process.stderr.write(`install failed: ${error?.message}\n`);
        process.exitCode = 1;
      },
    );
  }
}
