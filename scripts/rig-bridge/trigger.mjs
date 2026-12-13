#!/usr/bin/env node
/**
 * Agent-side helper for the rig bridge (docs/reference/rig-bridge.md).
 *
 *   node scripts/rig-bridge/trigger.mjs <action> [arg]
 *     [--bridge-dir D:\HomeFleetRig] [--task-name "HomeFleet Rig Bridge"]
 *     [--timeout-s <seconds>]
 *
 * One call:
 * 1. validates the request locally (refused-locally);
 * 2. sends nothing while `runner.lock` is held (busy);
 * 3. sweeps pending requests the runner would refuse anyway (a bad id, or
 *    expired / future-dated by the runner's requestAge) into
 *    `requests/cancelled/`, then sends nothing while any other request is
 *    still pending (pending-requests, each file with its reason);
 * 4. writes `requests/<id>.json` (with createdAt) and runs
 *    `schtasks /Run /TN <task>` (trigger-failed, with the request cancelled,
 *    if that fails);
 * 5. waits for `out/<id>/result.json` and prints it with the captured
 *    stdout/stderr (done).
 *
 * A request the task doesn't claim within the pickup timeout (60 s) is
 * cancelled with one rename into `requests/cancelled/` (cancelled). If the
 * runner's claim won that race, the helper keeps waiting (timeout once a
 * taken request runs past its deadline). If something holds the file, the
 * cancel is retried until the request expires, then reported as
 * cancel-failed: it may still run.
 *
 * Exit code: 0 done and the action exited 0; 1 done but failed or refused
 * by the runner, or refused-locally, busy, pending-requests, trigger-failed,
 * cancelled; 2 a usage error; 3 timeout; 4 a fleet-upgrade-candidate whose
 * homefleet CLI timed out (outcome unknown: check rolloutStatus with
 * `collect`); 5 cancel-failed.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACTION_NAMES,
  ID_PATTERN,
  REQUEST_MAX_AGE_MS,
  readLockState,
  requestAge,
  validateRequest,
} from "./runner.mjs";

export const DEFAULT_BRIDGE_DIR = "D:\\HomeFleetRig";
export const DEFAULT_TASK_NAME = "HomeFleet Rig Bridge";

/** How long the task gets to claim a request before it is cancelled. */
export const DEFAULT_PICKUP_TIMEOUT_MS = 60_000;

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

/** Rename errors that mean "someone holds the file", worth a retry. */
const HELD = new Set(["EBUSY", "EPERM", "EACCES"]);

/**
 * Moves `requests/<fileName>` into `requests/cancelled/` with one rename.
 * The runner claims with a rename of the same file, so exactly one of the
 * two wins: ENOENT means the runner has it, unless the file is already in
 * cancelled\ (another trigger's sweep moved it). A held file (EBUSY, EPERM,
 * EACCES) is retried for `retryMs`, then reported as "busy".
 * @returns {Promise<{outcome: "cancelled" | "claimed" | "busy", code?: string}>}
 */
export async function cancelRequest(
  requestsDir,
  fileName,
  { retryMs = 3_000 } = {},
) {
  const cancelledDir = path.join(requestsDir, "cancelled");
  await mkdir(cancelledDir, { recursive: true });
  const giveUpAt = Date.now() + retryMs;
  for (;;) {
    try {
      await rename(
        path.join(requestsDir, fileName),
        path.join(cancelledDir, fileName),
      );
      return { outcome: "cancelled" };
    } catch (error) {
      if (error?.code === "ENOENT") {
        // Gone from requests\: either a runner claimed it, or another
        // trigger's sweep already moved it into cancelled\ (second
        // re-review 3). Only the runner's claim means a result will come.
        return existsSync(path.join(cancelledDir, fileName))
          ? { outcome: "cancelled" }
          : { outcome: "claimed" };
      }
      if (!HELD.has(error?.code)) throw error;
      if (Date.now() >= giveUpAt) return { outcome: "busy", code: error.code };
    }
    await sleep(100);
  }
}

/**
 * Cancels pending requests the runner would refuse anyway: a bad id, or an
 * age verdict (requestAge, the runner's own rule) of expired or
 * future-dated. Returns what it swept and what is still pending, each with
 * its reason.
 */
export async function sweepPending(
  requestsDir,
  { now = Date.now, cancelRetryMs = 3_000 } = {},
) {
  const swept = [];
  const pending = [];
  const names = (await readdir(requestsDir, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => e.name);
  for (const name of names) {
    const file = path.join(requestsDir, name);
    let reason = null;
    if (!ID_PATTERN.test(name.slice(0, -".json".length))) {
      reason = "invalid id";
    } else {
      let mtimeMs;
      try {
        mtimeMs = (await stat(file)).mtimeMs;
      } catch {
        continue; // Gone: claimed meanwhile.
      }
      let createdAtMs = Number.NaN;
      try {
        const body = JSON.parse(await readFile(file, "utf8"));
        if (typeof body?.createdAt === "string") {
          createdAtMs = Date.parse(body.createdAt);
        }
      } catch {
        // Unreadable: its mtime alone decides.
      }
      const { verdict, ageMs } = requestAge({
        createdAtMs,
        mtimeMs,
        now: now(),
      });
      if (verdict !== "fresh") {
        reason = verdict;
      } else {
        pending.push({
          file: name,
          reason: `fresh, ${Math.max(0, Math.round(ageMs / 1000))} s old: another trigger may be waiting on it`,
        });
        continue;
      }
    }
    let c;
    try {
      c = await cancelRequest(requestsDir, name, { retryMs: cancelRetryMs });
    } catch {
      c = { outcome: "busy" };
    }
    if (c.outcome === "cancelled") swept.push({ file: name, reason });
    if (c.outcome === "busy") {
      // Still there, so it still blocks: say why it couldn't be moved.
      pending.push({
        file: name,
        reason: `${reason}, but another process holds it, so it could not be moved${c.code ? ` (${c.code})` : ""}`,
      });
    }
  }
  return { swept, pending };
}

/**
 * Sends one request and waits for its result. `runTask` and `pollMs` are
 * test seams.
 * @returns {Promise<import("./trigger.d.mts").TriggerOutcome>}
 */
export async function trigger({
  bridgeDir = DEFAULT_BRIDGE_DIR,
  taskName = DEFAULT_TASK_NAME,
  action,
  args = [],
  timeoutMs,
  pickupTimeoutMs = DEFAULT_PICKUP_TIMEOUT_MS,
  cancelRetryMs = 3_000,
  expiryMs = REQUEST_MAX_AGE_MS,
  runTask = runScheduledTask,
  pollMs = 500,
  id = newRequestId(),
}) {
  const request = { id, action, args, createdAt: new Date().toISOString() };
  const checked = validateRequest(id, request);
  if (!checked.ok) {
    return { status: "refused-locally", id: null, message: checked.error };
  }

  // Task Scheduler drops a schtasks /Run while a run is in progress
  // (IgnoreNew) and still exits 0, so a busy runner must be caught here.
  const lockPath = path.join(bridgeDir, "runner.lock");
  const lock = await readLockState(lockPath);
  if (lock.state === "held") {
    return {
      status: "busy",
      id: null,
      message: `another run holds the bridge lock (${JSON.stringify(lock.holder)}); nothing was sent. Retry when it is done`,
    };
  }

  const requestsDir = path.join(bridgeDir, "requests");
  await mkdir(requestsDir, { recursive: true });
  // Only a trigger starts a run, so a request left behind by a killed
  // trigger would block every later one. Leftovers the runner would refuse
  // anyway (expired, future-dated, bad id) are cancelled here; a fresh one
  // still blocks (re-review finding B).
  const { swept, pending } = await sweepPending(requestsDir, { cancelRetryMs });
  if (pending.length > 0) {
    return {
      status: "pending-requests",
      id: null,
      swept,
      message: `nothing was sent: still pending in ${requestsDir}: ${pending.map((p) => `${p.file} (${p.reason})`).join("; ")}. A fresh request is cancelled automatically by a later trigger once it is ${REQUEST_MAX_AGE_MS / 60_000} minutes old; a held one once nothing holds it. To drop one now, move it into ${path.join(requestsDir, "cancelled")}`,
    };
  }

  const requestFile = path.join(requestsDir, `${id}.json`);
  const outDir = path.join(bridgeDir, "out", id);
  // Written then renamed: the runner only picks `*.json`, never the `.tmp`.
  await writeFile(`${requestFile}.tmp`, `${JSON.stringify(request)}\n`);
  await rename(`${requestFile}.tmp`, requestFile);

  // Cancelling is one rename out of requests\. The runner claims with a
  // rename of the same file, so exactly one of the two wins: "claimed"
  // means the runner has it, and its result will come. "busy" means the
  // rename kept failing (something holds the file): the request may still
  // run until it expires, so the helper keeps watching (re-review C).
  const cancel = (retryMs) =>
    cancelRequest(requestsDir, `${id}.json`, { retryMs });
  const expiresAt = Date.parse(request.createdAt) + expiryMs;

  /** "waiting" → "claimed" or "uncancellable" (or a cancel ends the call). */
  let state = "waiting";
  let cancelCode = null;
  const started = await runTask(taskName);
  if (!started.ok) {
    const c = await cancel(cancelRetryMs);
    if (c.outcome === "cancelled") {
      return {
        status: "trigger-failed",
        id,
        swept,
        message: `schtasks /Run /TN "${taskName}" failed: ${started.output}. The request was cancelled`,
      };
    }
    if (c.outcome === "claimed") {
      state = "claimed"; // Started after all (a run already in flight took it).
    } else {
      state = "uncancellable";
      cancelCode = c.code;
    }
  }

  const startedAt = Date.now();
  const deadline = startedAt + (timeoutMs ?? DEFAULT_TIMEOUT_MS[action]);
  const pickupDeadline = startedAt + pickupTimeoutMs;
  const resultFile = path.join(outDir, "result.json");
  for (;;) {
    const text = await readIfExists(resultFile);
    if (text !== null) {
      return {
        status: "done",
        id,
        swept,
        result: JSON.parse(text),
        stdout: await readIfExists(path.join(outDir, "stdout.txt")),
        stderr: await readIfExists(path.join(outDir, "stderr.txt")),
      };
    }
    const nowMs = Date.now();
    if (
      state === "uncancellable" ||
      (state === "waiting" && (nowMs >= pickupDeadline || nowMs >= deadline))
    ) {
      // First attempt retries for cancelRetryMs; later ones are one try per poll.
      const c = await cancel(state === "waiting" ? cancelRetryMs : 0);
      if (c.outcome === "cancelled") {
        return {
          status: "cancelled",
          id,
          swept,
          message: `the bridge never picked up request ${id} within ${Math.round((Date.now() - startedAt) / 1000)} s, so it was cancelled (moved to requests\\cancelled). ${await logTail(bridgeDir)}`,
        };
      }
      if (c.outcome === "claimed") {
        state = "claimed";
        continue; // Its result may already be there.
      }
      state = "uncancellable";
      cancelCode = c.code;
      if (Date.now() >= expiresAt) {
        return {
          status: "cancel-failed",
          id,
          swept,
          message: `could not cancel request ${id} (${cancelCode}: something holds requests\\${id}.json), so it may still run: any run that claimed it before it expired at ${new Date(expiresAt).toISOString()} ran it, and no result had come by then. Check ${outDir} and runs.log before sending anything again. ${await logTail(bridgeDir)}`,
        };
      }
    }
    if (state === "claimed" && nowMs >= deadline) {
      return {
        status: "timeout",
        id,
        swept,
        message: `the bridge took request ${id} but has not finished it; check ${outDir} later. ${await logTail(bridgeDir)}`,
      };
    }
    await sleep(pollMs);
  }
}

/** The last runs.log lines, and the runner's own error log if any. */
async function logTail(bridgeDir) {
  const runsLog = (await readIfExists(path.join(bridgeDir, "runs.log"))) ?? "";
  const errors = await readIfExists(
    path.join(bridgeDir, "bin", "runner-errors.log"),
  );
  let text = `Last runs.log lines:\n${runsLog.trim().split("\n").slice(-5).join("\n")}`;
  if (errors) {
    text += `\nbin\\runner-errors.log:\n${errors.trim().split("\n").slice(-5).join("\n")}`;
  }
  return text;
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
  for (const { file, reason } of outcome.swept ?? []) {
    process.stderr.write(
      `cancelled a leftover request ${file} (${reason}) into requests\\cancelled\n`,
    );
  }
  if (outcome.status !== "done") {
    process.stderr.write(`${outcome.status}: ${outcome.message}\n`);
    if (outcome.status === "timeout") return 3;
    if (outcome.status === "cancel-failed") return 5;
    return 1;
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
