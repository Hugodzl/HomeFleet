#!/usr/bin/env node
/**
 * HomeFleet rig bridge runner (docs/reference/rig-bridge.md).
 *
 *   node runner.mjs --bridge-dir <dir> --expect-sha256 <hex> --homefleet-js <path>
 *   node runner.mjs --print-sha256
 *
 * Task Scheduler starts this script outside the Claude desktop app's MSIX
 * package, so it sees the real %LOCALAPPDATA% and outlives the app. Each run
 * handles at most ONE request: the oldest `<bridge>/requests/<id>.json`
 * (`{ id, action, args }`). It validates the request against a fixed
 * allowlist, runs it with argv arrays only (never a shell), and writes
 * `<bridge>/out/<id>/result.json` plus `stdout.txt` / `stderr.txt`. Every
 * run appends one or more JSON lines to `<bridge>/runs.log`.
 *
 * The task runs an INSTALLED copy (see install.mjs) and passes the sha256
 * recorded at install time; a copy whose bytes no longer match refuses to
 * start. This is a guardrail against accidents by the same Windows user,
 * not a security boundary: that user can also re-register the task.
 *
 * Self-contained on purpose (node: built-ins only, one file): the installed
 * copy is hashed as a single file.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Request ids: also the file and dir names, so no separators or dots. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Release candidate tags only. */
export const TAG_PATTERN = /^v\d+\.\d+\.\d+-rc\.\d+$/;
/** A lock older than this is stale whatever its pid says. */
export const LOCK_STALE_MS = 90 * 60_000;
/** Requests larger than this are refused unread. */
const MAX_REQUEST_BYTES = 64 * 1024;
/** collect reads at most this much of the end of homefleetd.err.log. */
const MAX_ERR_LOG_BYTES = 8 * 1024 * 1024;
/** GetCurrentPackageFullName's "this process has no package identity". */
export const APPMODEL_ERROR_NO_PACKAGE = 15700;

/**
 * Set as `note` when `fleet-upgrade-candidate` times out. A timeout is NOT
 * a failure: the rollout runs inside the daemon, and only the CLI that was
 * waiting on it was stopped.
 */
export const ROLLOUT_TIMEOUT_NOTE =
  "Only the homefleet CLI was stopped; the rollout may still be running inside the daemon. " +
  "This is not a failed upgrade. The real outcome is in this node's upgrades\\rollout-status.json: " +
  'run the collect action and read rolloutStatus before any retry. Do not retry while its state is "running".';

/**
 * The allowlist. `argv` builds the homefleet argv from validated args;
 * actions without it run in-process.
 */
const ACTIONS = new Map([
  ["probe", { arity: 0, timeoutMs: 60_000 }],
  ["status", { arity: 0, timeoutMs: 120_000, argv: () => ["status"] }],
  ["collect", { arity: 0, timeoutMs: 60_000 }],
  [
    "fleet-upgrade-candidate",
    {
      arity: 1,
      timeoutMs: 60 * 60_000,
      checkArgs: (args) =>
        TAG_PATTERN.test(args[0])
          ? null
          : `tag ${JSON.stringify(args[0])} is not a release candidate tag (vX.Y.Z-rc.N)`,
      argv: (args) => ["fleet", "upgrade", "--candidate", args[0]],
      timeoutNote: ROLLOUT_TIMEOUT_NOTE,
    },
  ],
]);

export const ACTION_NAMES = [...ACTIONS.keys()];

/**
 * Validates one request body read from `requests/<fileId>.json`.
 * @returns {{ok: true, request: {id: string, action: string, args: string[]}} | {ok: false, error: string}}
 */
export function validateRequest(fileId, body) {
  if (typeof fileId !== "string" || !ID_PATTERN.test(fileId)) {
    return { ok: false, error: `invalid request id ${JSON.stringify(fileId)}` };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "request must be a JSON object" };
  }
  const keys = Object.keys(body).sort();
  if (keys.join(",") !== "action,args,id") {
    return {
      ok: false,
      error: `request must have exactly the keys id, action, args (got ${keys.join(", ") || "none"})`,
    };
  }
  const { id, action, args } = body;
  if (id !== fileId) {
    return {
      ok: false,
      error: `request id ${JSON.stringify(id)} does not match its file name id ${JSON.stringify(fileId)}`,
    };
  }
  if (typeof action !== "string" || !ACTIONS.has(action)) {
    return {
      ok: false,
      error: `unknown action ${JSON.stringify(action)}; allowed: ${ACTION_NAMES.join(", ")}`,
    };
  }
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    return { ok: false, error: "args must be an array of strings" };
  }
  const spec = ACTIONS.get(action);
  if (args.length !== spec.arity) {
    return {
      ok: false,
      error: `${action} takes ${spec.arity} argument(s), got ${args.length}`,
    };
  }
  const argError = spec.checkArgs?.(args) ?? null;
  if (argError !== null) {
    return { ok: false, error: argError };
  }
  return { ok: true, request: { id, action, args: [...args] } };
}

/**
 * The daemon's data dir, resolved exactly as
 * packages/daemon/src/config/paths.ts resolveDataDir does (runner.test.ts
 * pins the two together).
 */
export function resolveDataDir(env = process.env, platform = process.platform) {
  const override = env.HOMEFLEET_DATA_DIR;
  if (override !== undefined && override !== "") {
    return override;
  }
  switch (platform) {
    case "win32": {
      const localAppData = env.LOCALAPPDATA;
      const base =
        localAppData !== undefined && localAppData !== ""
          ? localAppData
          : path.join(os.homedir(), "AppData", "Local");
      return path.join(base, "homefleet");
    }
    case "darwin":
      return path.join(
        os.homedir(),
        "Library",
        "Application Support",
        "homefleet",
      );
    default:
      return path.join(os.homedir(), ".local", "share", "homefleet");
  }
}

/** Matches the release cache prune lines (packages/daemon/src/upgrade/cache-prune.ts). */
const PRUNE_LINE = /release cache|it is kept until the next start/;

async function listDir(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const out = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let size = null;
      let mtime = null;
      try {
        const s = await stat(full);
        size = entry.isDirectory() ? null : s.size;
        mtime = s.mtime.toISOString();
      } catch {
        // Gone between readdir and stat: list it without details.
      }
      out.push({
        name: entry.name,
        type: entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other",
        size,
        mtime,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }
}

async function readJsonOrText(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return { unparsed: text };
  }
}

async function readTail(file, maxBytes) {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return { text: buffer.toString("utf8"), truncated: size > maxBytes };
  } finally {
    await handle.close();
  }
}

/** The `collect` report for one data dir. Read only. */
export async function collect(dataDir) {
  const upgrades = path.join(dataDir, "upgrades");
  let pruneLines = [];
  let errLog;
  try {
    const { text, truncated } = await readTail(
      path.join(dataDir, "homefleetd.err.log"),
      MAX_ERR_LOG_BYTES,
    );
    pruneLines = text
      .split(/\r?\n/)
      .filter((line) => PRUNE_LINE.test(line))
      .map((line) => line.trimEnd());
    errLog = truncated
      ? `read the last ${MAX_ERR_LOG_BYTES} bytes`
      : "read whole";
  } catch (error) {
    errLog =
      error?.code === "ENOENT" ? "missing" : `unreadable (${error?.code})`;
  }
  const names = ["rollout-status.json", "updater.log", "upgrade-state.json"];
  const files = {};
  for (const name of names) {
    files[name] = existsSync(path.join(upgrades, name));
  }
  return {
    dataDir,
    errLog,
    pruneLines,
    upgrades: await listDir(upgrades),
    releases: await listDir(path.join(upgrades, "releases")),
    files,
    rolloutStatus: await readJsonOrText(
      path.join(upgrades, "rollout-status.json"),
    ),
    upgradeState: await readJsonOrText(
      path.join(upgrades, "upgrade-state.json"),
    ),
  };
}

const PACKAGE_QUERY_PS = `
$ErrorActionPreference = 'Stop'
$sig = '[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern int GetCurrentPackageFullName(ref int length, System.Text.StringBuilder name);'
$t = Add-Type -MemberDefinition $sig -Name Pkg -Namespace HomeFleetRigBridge -PassThru
$len = 0
$code = $t::GetCurrentPackageFullName([ref]$len, $null)
$name = $null
if ($code -eq 122) {
  $sb = New-Object System.Text.StringBuilder ($len + 1)
  $code = $t::GetCurrentPackageFullName([ref]$len, $sb)
  if ($code -eq 0) { $name = $sb.ToString() }
}
@{ code = $code; packageFullName = $name } | ConvertTo-Json -Compress
`;

/**
 * Calls GetCurrentPackageFullName from a child PowerShell (P/Invoke).
 * 15700 = APPMODEL_ERROR_NO_PACKAGE: the process has no package identity.
 * That is necessary but NOT sufficient for "outside the package": the probe
 * also looks for its marker in a package's redirected LocalCache.
 */
export async function queryPackage() {
  if (process.platform !== "win32") {
    return { code: APPMODEL_ERROR_NO_PACKAGE, packageFullName: null };
  }
  const exe = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const encoded = Buffer.from(PACKAGE_QUERY_PS, "utf16le").toString("base64");
  const { code, stdout, stderr } = await runProcess(
    exe,
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { timeoutMs: 60_000 },
  );
  if (code !== 0) {
    throw new Error(`package query failed (exit ${code}): ${stderr.trim()}`);
  }
  const parsed = JSON.parse(stdout.trim());
  return {
    code: Number(parsed.code),
    packageFullName: parsed.packageFullName ?? null,
  };
}

/** The `probe` report: package identity plus a marker in %LOCALAPPDATA%. */
async function probe(id, env, packageQuery) {
  const answer = await packageQuery();
  const localAppData = env.LOCALAPPDATA;
  if (localAppData === undefined || localAppData === "") {
    throw new Error("LOCALAPPDATA is not set");
  }
  const markerDir = path.join(localAppData, "homefleet-probe");
  await mkdir(markerDir, { recursive: true });
  const markerPath = path.join(markerDir, `probe-${id}.txt`);
  const at = new Date().toISOString();
  await writeFile(
    markerPath,
    `HomeFleet rig bridge probe ${id} at ${at} (pid ${process.pid})\n`,
  );
  // Inside a package the write lands in Packages\<pkg>\LocalCache\Local.
  const virtualizedCopies = [];
  try {
    const packages = path.join(localAppData, "Packages");
    for (const pkg of await readdir(packages)) {
      const copy = path.join(
        packages,
        pkg,
        "LocalCache",
        "Local",
        "homefleet-probe",
        `probe-${id}.txt`,
      );
      if (existsSync(copy)) virtualizedCopies.push(copy);
    }
  } catch {
    // No Packages dir: nothing virtualized to find.
  }
  const packageIdentity = answer.code !== APPMODEL_ERROR_NO_PACKAGE;
  const appDataVirtualized = virtualizedCopies.length > 0;
  return {
    // Either signal means "in package". The identity check alone is not
    // enough: a Claude desktop shell has NO package identity (15700) yet its
    // %LOCALAPPDATA% writes are still redirected (verified 2026-12-12).
    inPackage: packageIdentity || appDataVirtualized,
    packageIdentity,
    appDataVirtualized,
    getCurrentPackageFullNameCode: answer.code,
    packageFullName: answer.packageFullName,
    markerPath,
    virtualizedCopies,
    pid: process.pid,
    at,
  };
}

/** Runs exe with argv (no shell), capturing output in memory. */
function runProcess(exe, argv, { timeoutMs, env }) {
  return new Promise((resolve) => {
    const child = spawn(exe, argv, {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Runs `node <homefleetJs> ...argv` (no shell), streaming to files. */
function runHomefleet({ homefleetJs, argv, env, timeoutMs, outDir }) {
  return new Promise((resolve) => {
    const stdout = createWriteStream(path.join(outDir, "stdout.txt"));
    const stderr = createWriteStream(path.join(outDir, "stderr.txt"));
    const child = spawn(process.execPath, [homefleetJs, ...argv], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.pipe(stdout);
    child.stderr.pipe(stderr);
    let timedOut = false;
    let spawnError = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let pending = 2;
      const done = () => {
        pending -= 1;
        if (pending === 0) resolve({ code, timedOut, spawnError });
      };
      stdout.end(done);
      stderr.end(done);
    });
  });
}

export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

async function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, file);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Takes `<bridge>/runner.lock`. A lock is stale when its pid is gone or it
 * is older than LOCK_STALE_MS (an unreadable lock is judged by its mtime).
 * @returns {Promise<"taken" | "busy">}
 */
async function takeLock(lockPath, log, now) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, at: new Date(now()).toISOString() }),
      );
      await handle.close();
      return "taken";
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    let stale;
    let holder;
    try {
      holder = JSON.parse(await readFile(lockPath, "utf8"));
      const age = now() - Date.parse(holder.at);
      stale =
        !Number.isFinite(age) || age > LOCK_STALE_MS || !pidAlive(holder.pid);
    } catch {
      try {
        stale = now() - (await stat(lockPath)).mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = true; // vanished: retry
      }
    }
    if (!stale) return "busy";
    await log({ event: "stale-lock", holder: holder ?? null });
    await rm(lockPath, { force: true });
  }
  return "busy";
}

/** Moves an unusable request file aside so it is never picked again. */
async function reject(requestsDir, name, reason, log) {
  const rejectedDir = path.join(requestsDir, "rejected");
  await mkdir(rejectedDir, { recursive: true });
  let target = path.join(rejectedDir, name);
  if (existsSync(target)) {
    target = path.join(rejectedDir, `${name}.${Date.now()}`);
  }
  await rename(path.join(requestsDir, name), target);
  await log({ event: "rejected-file", file: name, reason });
}

/** The oldest well-named, unused request id, moving bad files aside. */
async function pickRequest(requestsDir, outRoot, log) {
  const candidates = [];
  for (const entry of await readdir(requestsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const id = entry.name.slice(0, -".json".length);
    if (!ID_PATTERN.test(id)) {
      await reject(requestsDir, entry.name, "invalid request id", log);
      continue;
    }
    if (existsSync(path.join(outRoot, id))) {
      await reject(requestsDir, entry.name, "id already used", log);
      continue;
    }
    try {
      const s = await stat(path.join(requestsDir, entry.name));
      candidates.push({ id, mtimeMs: s.mtimeMs });
    } catch {
      // Vanished meanwhile.
    }
  }
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id));
  return candidates[0]?.id ?? null;
}

/**
 * Handles at most one request. Options:
 * - bridgeDir, homefleetJs: as the CLI flags;
 * - expectSha256 + selfPath: the hash check (skipHashCheck: tests only, and
 *   unreachable from the CLI);
 * - env: environment for homefleet and for data dir resolution;
 * - timeoutsMs: per-action overrides; packageQuery, now: test seams.
 */
export async function runOnce(options) {
  const {
    bridgeDir,
    homefleetJs,
    env = process.env,
    selfPath = fileURLToPath(import.meta.url),
    expectSha256,
    skipHashCheck = false,
    timeoutsMs = {},
    packageQuery = queryPackage,
    now = Date.now,
  } = options;
  const requestsDir = path.join(bridgeDir, "requests");
  const outRoot = path.join(bridgeDir, "out");
  await mkdir(requestsDir, { recursive: true });
  const log = (entry) =>
    appendFile(
      path.join(bridgeDir, "runs.log"),
      `${JSON.stringify({ at: new Date(now()).toISOString(), pid: process.pid, ...entry })}\n`,
    );

  const runnerSha256 = sha256File(selfPath);
  if (!skipHashCheck && runnerSha256 !== expectSha256) {
    const error = `runner sha256 ${runnerSha256} does not match the installed ${expectSha256}; reinstall with register-task.ps1`;
    await log({ event: "refused", error });
    return { processed: null, refused: error };
  }

  const id = await pickRequest(requestsDir, outRoot, log);
  if (id === null) {
    await log({ event: "idle" });
    return { processed: null };
  }

  const lockPath = path.join(bridgeDir, "runner.lock");
  const lock = await takeLock(lockPath, log, now);
  try {
    // Claim: a fresh out dir (fails if another run claimed it), then move
    // the request into it.
    const outDir = path.join(outRoot, id);
    await mkdir(outRoot, { recursive: true });
    try {
      await mkdir(outDir);
      await rename(
        path.join(requestsDir, `${id}.json`),
        path.join(outDir, "request.json"),
      );
    } catch (error) {
      await log({ event: "claim-failed", id, error: String(error?.message) });
      return { processed: null };
    }

    const startedAt = new Date(now()).toISOString();
    const result = {
      id,
      action: null,
      args: null,
      exitCode: null,
      timedOut: false,
      note: null,
      startedAt,
      endedAt: null,
      error: null,
      runnerSha256,
      stdout: null,
      stderr: null,
      output: null,
    };
    const finish = async () => {
      result.endedAt = new Date(now()).toISOString();
      await writeJsonAtomic(path.join(outDir, "result.json"), result);
      await log({
        event: "done",
        id,
        action: result.action,
        exitCode: result.exitCode,
        error: result.error,
      });
      return { processed: id };
    };

    const requestFile = path.join(outDir, "request.json");
    let body;
    try {
      if ((await stat(requestFile)).size > MAX_REQUEST_BYTES) {
        throw new Error(`request is over ${MAX_REQUEST_BYTES} bytes`);
      }
      body = JSON.parse(await readFile(requestFile, "utf8"));
    } catch (error) {
      result.error = `invalid request JSON: ${error?.message}`;
      return await finish();
    }
    if (body && typeof body === "object") {
      if (typeof body.action === "string") result.action = body.action;
      if (Array.isArray(body.args)) result.args = body.args;
    }
    const checked = validateRequest(id, body);
    if (!checked.ok) {
      result.error = checked.error;
      return await finish();
    }
    if (lock === "busy") {
      result.error =
        "another run holds the bridge lock; nothing was run. Retry when it is done (see runs.log)";
      return await finish();
    }

    const { action, args } = checked.request;
    const spec = ACTIONS.get(action);
    const timeoutMs = timeoutsMs[action] ?? spec.timeoutMs;
    if (spec.argv) {
      const run = await runHomefleet({
        homefleetJs,
        argv: spec.argv(args),
        env,
        timeoutMs,
        outDir,
      });
      result.exitCode = run.code;
      result.timedOut = run.timedOut;
      result.stdout = "stdout.txt";
      result.stderr = "stderr.txt";
      if (run.timedOut) {
        result.error = `timed out after ${timeoutMs} ms; the homefleet CLI was killed`;
        result.note = spec.timeoutNote ?? null;
      } else if (run.spawnError) {
        result.error = `could not start homefleet: ${run.spawnError.message}`;
      }
      return await finish();
    }

    try {
      result.output =
        action === "probe"
          ? await probe(id, env, packageQuery)
          : await collect(resolveDataDir(env, process.platform));
      result.exitCode = 0;
    } catch (error) {
      result.exitCode = 1;
      result.error = `${action} failed: ${error?.message}`;
    }
    await writeFile(
      path.join(outDir, "stdout.txt"),
      `${JSON.stringify(result.output, null, 2)}\n`,
    );
    result.stdout = "stdout.txt";
    return await finish();
  } finally {
    if (lock === "taken") await rm(lockPath, { force: true });
  }
}

const USAGE = `usage:
  node runner.mjs --bridge-dir <dir> --expect-sha256 <hex> --homefleet-js <path>
  node runner.mjs --print-sha256`;

/** Parses the CLI flags; returns null on a usage error. */
export function parseArgs(argv) {
  const flags = new Map([
    ["--bridge-dir", "bridgeDir"],
    ["--expect-sha256", "expectSha256"],
    ["--homefleet-js", "homefleetJs"],
  ]);
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--print-sha256") {
      out.printSha256 = true;
      continue;
    }
    const key = flags.get(arg);
    const value = argv[i + 1];
    if (key === undefined || value === undefined || key in out) return null;
    out[key] = value;
    i += 1;
  }
  return out;
}

async function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed === null) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const selfPath = fileURLToPath(import.meta.url);
  if (parsed.printSha256) {
    process.stdout.write(`${sha256File(selfPath)}\n`);
    return 0;
  }
  for (const flag of ["bridgeDir", "expectSha256", "homefleetJs"]) {
    if (parsed[flag] === undefined) {
      const name = `--${flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
      process.stderr.write(`missing ${name}\n${USAGE}\n`);
      return 2;
    }
  }
  const outcome = await runOnce({
    bridgeDir: parsed.bridgeDir,
    expectSha256: parsed.expectSha256,
    homefleetJs: parsed.homefleetJs,
    selfPath,
  });
  if (outcome.refused) {
    process.stderr.write(`${outcome.refused}\n`);
    return 1;
  }
  return 0;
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
      process.stderr.write(`rig bridge runner failed: ${error?.stack}\n`);
      process.exitCode = 1;
    },
  );
}
