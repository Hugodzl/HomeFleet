#!/usr/bin/env node
/**
 * Agent-side helper for the rig bridge (docs/reference/rig-bridge.md).
 *
 *   node scripts/rig-bridge/trigger.mjs <action> [arg]
 *     [--bridge-dir D:\HomeFleetRig] [--task-name "HomeFleet Rig Bridge"]
 *     [--timeout-s <seconds>]
 *
 * Writes `<bridge>/requests/<id>.json`, runs `schtasks /Run /TN <task>`,
 * waits for `<bridge>/out/<id>/result.json` and prints it with the captured
 * stdout/stderr. A request that never got picked up is deleted on failure
 * or timeout, so it can't run later by surprise at the next trigger.
 *
 * Exit code: 0 when the action ran and exited 0; 1 when it failed or was
 * refused; 3 when the bridge itself timed out; 4 when the runner timed out
 * the homefleet CLI of a rollout (outcome unknown: check rolloutStatus with
 * `collect`); 2 on a usage error.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACTION_NAMES, validateRequest } from "./runner.mjs";

export const DEFAULT_BRIDGE_DIR = "D:\\HomeFleetRig";
export const DEFAULT_TASK_NAME = "HomeFleet Rig Bridge";

/** Waits a little longer than the runner's own per-action timeout. */
const DEFAULT_TIMEOUT_MS = {
  probe: 2 * 60_000,
  status: 3 * 60_000,
  collect: 2 * 60_000,
  "fleet-upgrade-candidate": 65 * 60_000,
};

export function newRequestId(date = new Date()) {
  const stamp = date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}

/** `schtasks /Run /TN <name>`, argv only. */
export function runScheduledTask(taskName) {
  const proc = spawnSync("schtasks", ["/Run", "/TN", taskName], {
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    ok: proc.status === 0,
    output:
      `${proc.stdout ?? ""}${proc.stderr ?? ""}${proc.error ? proc.error.message : ""}`.trim(),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readIfExists(file) {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Sends one request and waits for its result. `runTask` and `pollMs` are
 * test seams.
 * @returns {Promise<{status: "done" | "refused-locally" | "trigger-failed" | "timeout", id: string | null, message?: string, result?: object, stdout?: string | null, stderr?: string | null}>}
 */
export async function trigger({
  bridgeDir = DEFAULT_BRIDGE_DIR,
  taskName = DEFAULT_TASK_NAME,
  action,
  args = [],
  timeoutMs,
  runTask = runScheduledTask,
  pollMs = 500,
  id = newRequestId(),
}) {
  const request = { id, action, args, createdAt: new Date().toISOString() };
  const checked = validateRequest(id, request);
  if (!checked.ok) {
    return { status: "refused-locally", id: null, message: checked.error };
  }
  const requestsDir = path.join(bridgeDir, "requests");
  const requestFile = path.join(requestsDir, `${id}.json`);
  const outDir = path.join(bridgeDir, "out", id);
  await mkdir(requestsDir, { recursive: true });
  // Written then renamed: the runner only picks `*.json`, never the `.tmp`.
  await writeFile(`${requestFile}.tmp`, `${JSON.stringify(request)}\n`);
  await rename(`${requestFile}.tmp`, requestFile);

  const dropIfUnclaimed = async () => {
    if (!existsSync(outDir)) await rm(requestFile, { force: true });
  };

  const started = runTask(taskName);
  if (!started.ok) {
    await dropIfUnclaimed();
    return {
      status: "trigger-failed",
      id,
      message: `schtasks /Run /TN "${taskName}" failed: ${started.output}`,
    };
  }

  const deadline = Date.now() + (timeoutMs ?? DEFAULT_TIMEOUT_MS[action]);
  const resultFile = path.join(outDir, "result.json");
  while (Date.now() < deadline) {
    const text = await readIfExists(resultFile);
    if (text !== null) {
      return {
        status: "done",
        id,
        result: JSON.parse(text),
        stdout: await readIfExists(path.join(outDir, "stdout.txt")),
        stderr: await readIfExists(path.join(outDir, "stderr.txt")),
      };
    }
    await sleep(pollMs);
  }
  const claimed = existsSync(outDir);
  await dropIfUnclaimed();
  const runsLog = (await readIfExists(path.join(bridgeDir, "runs.log"))) ?? "";
  return {
    status: "timeout",
    id,
    message: claimed
      ? `the bridge took request ${id} but has not finished it; check ${outDir} later`
      : `the bridge never took request ${id} (deleted it). Last runs.log lines:\n${runsLog.trim().split("\n").slice(-5).join("\n")}`,
  };
}

const USAGE = `usage: node scripts/rig-bridge/trigger.mjs <action> [arg] [--bridge-dir <dir>] [--task-name <name>] [--timeout-s <seconds>]
actions: ${ACTION_NAMES.join(", ")}`;

export function parseCli(argv) {
  const out = { args: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (
      arg === "--bridge-dir" ||
      arg === "--task-name" ||
      arg === "--timeout-s"
    ) {
      if (value === undefined) return null;
      if (arg === "--bridge-dir") out.bridgeDir = value;
      if (arg === "--task-name") out.taskName = value;
      if (arg === "--timeout-s") {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0) return null;
        out.timeoutMs = seconds * 1000;
      }
      i += 1;
    } else if (out.action === undefined) {
      out.action = arg;
    } else {
      out.args.push(arg);
    }
  }
  return out.action === undefined ? null : out;
}

async function main(argv) {
  const parsed = parseCli(argv);
  if (parsed === null) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const outcome = await trigger(parsed);
  if (outcome.status !== "done") {
    process.stderr.write(`${outcome.status}: ${outcome.message}\n`);
    return outcome.status === "timeout" ? 3 : 1;
  }
  const shown = formatDone(outcome);
  process.stdout.write(shown.stdout);
  if (shown.stderr) process.stderr.write(shown.stderr);
  return shown.exitCode;
}

/**
 * What the CLI prints for a finished request, and its exit code. A result
 * with a `note` (a timed-out fleet-upgrade-candidate) exits 4, "outcome
 * unknown", not 1, and the note is printed last, where it is seen.
 */
export function formatDone(outcome) {
  const { result } = outcome;
  let stdout = `${JSON.stringify(result, null, 2)}\n`;
  if (outcome.stdout) stdout += `--- stdout ---\n${outcome.stdout}`;
  if (outcome.stderr) stdout += `--- stderr ---\n${outcome.stderr}`;
  if (result.note) {
    return {
      stdout,
      stderr: `\nOUTCOME UNKNOWN (timed out): ${result.note}\n`,
      exitCode: 4,
    };
  }
  return {
    stdout,
    stderr: "",
    exitCode: result.exitCode === 0 && result.error === null ? 0 : 1,
  };
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`trigger failed: ${error?.stack}\n`);
      process.exitCode = 1;
    },
  );
}
