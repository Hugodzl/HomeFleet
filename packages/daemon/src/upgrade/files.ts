/**
 * On-disk layout of an upgrade, shared by the daemon (this module) and the
 * detached updater (./updater.mjs, which hardcodes the SAME names —
 * updater.test.ts drives it through these constants so they cannot drift):
 *
 *   <dataDir>/upgrade-result.json          last outcome (read by status)
 *   <dataDir>/installed-release.json       { version, sha256 } of the bytes
 *                                          the updater last installed
 *   <dataDir>/upgrades/releases/<sha256>/… verified release cache
 *                                          (./prepare.ts; pruned at boot by
 *                                          ./cache-prune.ts)
 *   <dataDir>/upgrades/updater.mjs         the copied updater
 *   <dataDir>/upgrades/upgrade-state.json  the updater's only input
 *   <dataDir>/upgrades/upgrade.lock        one upgrade at a time
 *   <dataDir>/upgrades/updater.log         the updater's own log
 *   <dataDir>/upgrades/rollout-status.json the last fleet rollout (daemon only)
 */
import { readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LastUpgrade } from "@homefleet/protocol";
import type { RolloutStatus } from "./rollout.js";
import { isSemver } from "./semver.js";

export const UPGRADES_DIRNAME = "upgrades";
export const STATE_FILE = "upgrade-state.json";
export const LOCK_FILE = "upgrade.lock";
export const RESULT_FILE = "upgrade-result.json";
export const INSTALLED_FILE = "installed-release.json";
export const UPDATER_FILE = "updater.mjs";
export const UPDATER_LOG = "updater.log";
export const ROLLOUT_STATUS_FILE = "rollout-status.json";
export const STALE_LOCK_MS = 10 * 60_000;

export function upgradesDir(dataDir: string): string {
  return path.join(dataDir, UPGRADES_DIRNAME);
}

export interface UpgradeState {
  from: string;
  to: string;
  tarballPath: string;
  /** sha256 of the `to` tarball; the updater records it after installing. */
  toSha256: string;
  /** sha256 of the running `from` release; absent when unknown. */
  fromSha256?: string;
  /**
   * A release-candidate install: success needs the relaunched daemon to
   * report `toSha256`, not just `to` (the version may be unchanged).
   */
  candidate?: boolean;
  /** The verified tarball of `from`; absent when it could not be cached. */
  rollbackTarballPath?: string;
  /** The daemon being replaced; the updater waits for it to exit. */
  daemonPid: number;
  /** Relaunch = `nodePath ...argv` (argv[0] is the daemon entry script). */
  nodePath: string;
  argv: string[];
  controlHost: string;
  controlPort: number;
  /** e.g. `["npm.cmd", "i", "-g"]`; the tarball path is appended. */
  installCommand: string[];
  dataDir: string;
  exitTimeoutMs: number;
  healthTimeoutMs: number;
}

export type UpgradeOutcome = "succeeded" | "rolled-back" | "failed";

export interface UpgradeResult {
  from: string;
  to: string;
  outcome: UpgradeOutcome;
  reason?: string;
  /** The UpgradeError code of a failure (e.g. `node-engines`), when known. */
  code?: string;
  /** Epoch ms when the updater finished. */
  at: number;
}

/**
 * Maps the on-disk result (epoch ms, from/to) to its wire shape for
 * NodeInfo: `to` becomes `version` and `at` an ISO 8601 UTC string. `reason`
 * and `code` are omitted (not undefined) when absent.
 */
export function toLastUpgrade(result: UpgradeResult): LastUpgrade {
  return {
    version: result.to,
    outcome: result.outcome,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.code === undefined ? {} : { code: result.code }),
    at: new Date(result.at).toISOString(),
  };
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, we just may not signal it.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Exclusive create; takes over only a corrupt lock or an old one whose pid is dead. */
export async function acquireLock(
  dir: string,
  holder: { pid: number; now: number },
): Promise<boolean> {
  await mkdir(dir, { recursive: true });
  const lockPath = path.join(dir, LOCK_FILE);
  const body = JSON.stringify({ pid: holder.pid, at: holder.now });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lockPath, body, { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    let held: { pid: number; at: number } | undefined;
    try {
      held = JSON.parse(await readFile(lockPath, "utf8")) as {
        pid: number;
        at: number;
      };
    } catch {
      held = undefined;
    }
    const stale =
      held === undefined ||
      typeof held.pid !== "number" ||
      typeof held.at !== "number" ||
      (holder.now - held.at > STALE_LOCK_MS && !isPidAlive(held.pid));
    if (!stale) {
      return false;
    }
    await rm(lockPath, { force: true });
  }
  return false;
}

/** True when a non-stale lock exists (same staleness rule as acquireLock); never takes it over. */
export async function isLockHeld(dir: string, now: number): Promise<boolean> {
  let held: { pid: number; at: number } | undefined;
  try {
    held = JSON.parse(await readFile(path.join(dir, LOCK_FILE), "utf8")) as {
      pid: number;
      at: number;
    };
  } catch (error) {
    // Absent: free. Present but unreadable/corrupt: acquireLock takes it over.
    void error;
    return false;
  }
  if (typeof held?.pid !== "number" || typeof held.at !== "number") {
    return false;
  }
  return !(now - held.at > STALE_LOCK_MS && !isPidAlive(held.pid));
}

export async function releaseLock(dir: string): Promise<void> {
  await rm(path.join(dir, LOCK_FILE), { force: true });
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The installed-release record's hash, trusted only when the record names
 * the version this daemon runs: a manual `npm i -g` of another version
 * leaves a stale record that must read as "unknown". Sync on purpose: read
 * once at boot. Absent, corrupt or for another version → undefined.
 */
export function readInstalledReleaseSync(
  dataDir: string,
  runningVersion: string,
): string | undefined {
  try {
    const json = JSON.parse(
      readFileSync(path.join(dataDir, INSTALLED_FILE), "utf8"),
    ) as Record<string, unknown>;
    if (
      json.version !== runningVersion ||
      typeof json.sha256 !== "string" ||
      !SHA256_HEX.test(json.sha256)
    ) {
      return undefined;
    }
    return json.sha256;
  } catch {
    return undefined;
  }
}

/** Writes the record the way the updater does (the updater has its own copy). */
export async function writeInstalledRelease(
  dataDir: string,
  record: { version: string; sha256: string },
): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(dataDir, INSTALLED_FILE),
    `${JSON.stringify({ version: record.version, sha256: record.sha256 })}\n`,
  );
}

/** Writes the updater's input; returns its path. */
export async function writeUpgradeState(
  dir: string,
  state: UpgradeState,
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const statePath = path.join(dir, STATE_FILE);
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  return statePath;
}

/**
 * Records a failure that happens BEFORE the updater runs (e.g. a pushed
 * upgrade that fails verification); same shape the updater itself writes.
 */
export async function writeUpgradeResult(
  dataDir: string,
  result: UpgradeResult,
): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(dataDir, RESULT_FILE),
    `${JSON.stringify(result)}
`,
  );
}

/** True when `at` converts to a valid ISO string (toLastUpgrade must not throw). */
function isUsableEpochMs(at: number): boolean {
  if (!Number.isFinite(at)) {
    return false;
  }
  try {
    new Date(at).toISOString();
    return true;
  } catch {
    return false;
  }
}

/** Sync on purpose: read from the synchronous control `status()`. Absent/corrupt → undefined. */
export function readUpgradeResultSync(
  dataDir: string,
): UpgradeResult | undefined {
  try {
    const json = JSON.parse(
      readFileSync(path.join(dataDir, RESULT_FILE), "utf8"),
    ) as Record<string, unknown>;
    if (
      typeof json.from !== "string" ||
      !isSemver(json.from) ||
      typeof json.to !== "string" ||
      !isSemver(json.to) ||
      typeof json.at !== "number" ||
      !isUsableEpochMs(json.at) ||
      !["succeeded", "rolled-back", "failed"].includes(json.outcome as string)
    ) {
      return undefined;
    }
    return {
      from: json.from,
      to: json.to,
      outcome: json.outcome as UpgradeOutcome,
      ...(typeof json.reason === "string" ? { reason: json.reason } : {}),
      ...(typeof json.code === "string" ? { code: json.code } : {}),
      at: json.at,
    };
  } catch {
    return undefined;
  }
}

/**
 * Saves the last fleet rollout's status so it survives this daemon's own
 * restart (the rollout upgrades the requesting node last).
 */
export async function writeRolloutStatus(
  dataDir: string,
  status: RolloutStatus,
): Promise<void> {
  const dir = upgradesDir(dataDir);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, ROLLOUT_STATUS_FILE),
    `${JSON.stringify(status, null, 2)}
`,
  );
}

/** Sync on purpose: read from the synchronous control `upgrades()`. Absent/corrupt → undefined. */
export function readRolloutStatusSync(
  dataDir: string,
): RolloutStatus | undefined {
  try {
    const json = JSON.parse(
      readFileSync(
        path.join(upgradesDir(dataDir), ROLLOUT_STATUS_FILE),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const self = json.self as Record<string, unknown> | null | undefined;
    if (
      typeof json.id !== "string" ||
      typeof json.target !== "string" ||
      !isSemver(json.target) ||
      typeof json.startedAt !== "string" ||
      typeof json.state !== "string" ||
      !Array.isArray(json.peers) ||
      typeof self !== "object" ||
      self === null ||
      typeof self.state !== "string" ||
      (json.candidateSha256 !== undefined &&
        (typeof json.candidateSha256 !== "string" ||
          !SHA256_HEX.test(json.candidateSha256)))
    ) {
      return undefined;
    }
    return json as unknown as RolloutStatus;
  } catch {
    return undefined;
  }
}
