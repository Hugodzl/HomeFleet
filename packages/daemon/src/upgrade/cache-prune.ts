/**
 * Prunes the release cache (`upgrades/releases/<sha256>/`, see ./prepare.ts)
 * and deletes legacy pre-0.8 `upgrades/<X.Y.Z>/` dirs. Runs once at daemon
 * boot (daemon.ts), right after the HFP port is bound (the bind is the
 * instance lock: a second daemon on this data dir fails there first) and
 * before the upgrade routes, the coordinator or a rollout exist.
 *
 * Kept:
 * - The running release: the entry named by `installed-release.json`'s hash
 *   for this version. It is also the rollback copy of the NEXT upgrade, and
 *   for a same-version candidate install the only possible one (GitHub has
 *   other bytes, or none, under that version).
 * - With that hash unknown: every entry of the running version, since any
 *   of them may be the bytes that run, and the by-version rollback lookup
 *   uses the final among them.
 * - Whatever `upgrade-state.json` points into (`tarballPath`,
 *   `rollbackTarballPath`), in `releases/` or a legacy dir, whether or not
 *   that updater is still alive. A live updater (this daemon may be the one
 *   it is health-checking) can still reinstall the rollback copy; a dead
 *   one's state pins at most two entries until the next upgrade rewrites
 *   it, so liveness never has to be guessed for a readable state.
 * - An UNREADABLE state with a fresh lock skips the whole prune: a live
 *   updater may use any entry. Fresh is judged by the lock's age only: its
 *   pid is the daemon that handed over, which exits by design, so a live
 *   pid there is a reused one and proves nothing.
 *
 * Deleted: other `releases/<sha256>/` entries, `upgrades/<X.Y.Z>/` dirs, and
 * `discard-*` leftovers. Nothing else in `upgrades/` is touched.
 *
 * A prepare in flight on this cache skips the prune, and a prepare started
 * during it waits ({@link whenCacheIdle}). Best effort throughout: a dir
 * that cannot be moved (a Windows antivirus lock) is logged and kept until
 * the next boot; this never throws.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { LOCK_FILE, STALE_LOCK_MS, STATE_FILE } from "./files.js";
import { releaseFileName } from "./manifest.js";
import {
  DISCARD_PREFIX,
  discardDir,
  RELEASES_DIRNAME,
  removeDir,
  whenCacheIdle,
} from "./prepare.js";
import { isSemver } from "./semver.js";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface PruneOptions {
  upgradesDir: string;
  /** The version this daemon runs. */
  runningVersion: string;
  /** `installed-release.json`'s hash for `runningVersion`; undefined when unknown. */
  runningSha256?: string;
  /** Test seam; defaults to `Date.now()`. */
  now?: number;
  /** One line per removal failure or skip; defaults to a no-op. */
  log?: (message: string) => void;
}

export interface PruneReport {
  /** Dirs removed (their original paths). */
  removed: string[];
  /** Dirs that could not be removed; they stay until the next boot. */
  failed: string[];
  /** Why nothing was pruned, when nothing was. */
  skipped?: string;
}

export async function pruneReleaseCache(
  options: PruneOptions,
): Promise<PruneReport> {
  const log = options.log ?? (() => undefined);
  const report = await whenCacheIdle(options.upgradesDir, () =>
    prune(options, log),
  );
  if (report === undefined) {
    const skipped =
      "the release cache is busy (a prepare or another prune is in flight)";
    log(`release cache not pruned: ${skipped}`);
    return { removed: [], failed: [], skipped };
  }
  return report;
}

async function prune(
  options: PruneOptions,
  log: (message: string) => void,
): Promise<PruneReport> {
  const report: PruneReport = { removed: [], failed: [] };
  try {
    const { upgradesDir } = options;
    const pins = await readStatePins(upgradesDir, options.now ?? Date.now());
    if (pins === "skip") {
      report.skipped =
        "upgrade-state.json is unreadable and a recent upgrade.lock says an updater may be running";
      log(`release cache not pruned: ${report.skipped}`);
      return report;
    }
    const remove = async (dir: string) => {
      try {
        await discardDir(upgradesDir, dir);
        report.removed.push(dir);
      } catch (error) {
        report.failed.push(dir);
        log(
          `could not remove ${dir} (${codeOf(error)}); it is kept until the next start`,
        );
      }
    };

    const root = path.join(upgradesDir, RELEASES_DIRNAME);
    const kept: string[] = [];
    for (const name of await list(root)) {
      if (!SHA256_HEX.test(name)) {
        continue;
      }
      const dir = path.join(root, name);
      if (pins.has(dir) || (await keepEntry(dir, name, options))) {
        kept.push(`${RELEASES_DIRNAME}/${name.slice(0, 12)}`);
        continue;
      }
      await remove(dir);
    }
    for (const name of await list(upgradesDir)) {
      const dir = path.join(upgradesDir, name);
      if (name.startsWith(DISCARD_PREFIX)) {
        await removeDir(dir).catch((error: unknown) => {
          log(`could not remove ${dir} (${codeOf(error)})`);
        });
      } else if (isSemver(name) && !pins.has(dir) && (await isDir(dir))) {
        await remove(dir);
      }
    }
    if (report.removed.length > 0) {
      log(
        `release cache pruned: removed ${report.removed.length} dirs, kept ${kept.length > 0 ? kept.join(", ") : "none"}`,
      );
    }
  } catch (error) {
    log(`release cache pruning stopped: ${codeOf(error)}`);
  }
  return report;
}

async function keepEntry(
  dir: string,
  name: string,
  options: PruneOptions,
): Promise<boolean> {
  if (options.runningSha256 !== undefined) {
    return name === options.runningSha256;
  }
  return (await list(dir)).includes(releaseFileName(options.runningVersion));
}

/**
 * The cache dirs `upgrade-state.json` points into, or "skip" when the state
 * is unreadable and a fresh lock says its updater may still be running.
 */
async function readStatePins(
  upgradesDir: string,
  now: number,
): Promise<Set<string> | "skip"> {
  let raw: string;
  try {
    raw = await readFile(path.join(upgradesDir, STATE_FILE), "utf8");
  } catch {
    return new Set(); // no updater has run from this data dir
  }
  let state: Record<string, unknown>;
  try {
    state = JSON.parse(raw) as Record<string, unknown>;
    if (typeof state !== "object" || state === null) {
      throw new Error("not an object");
    }
  } catch {
    return (await lockIsFresh(upgradesDir, now)) ? "skip" : new Set();
  }
  const pins = new Set<string>();
  for (const value of [state.tarballPath, state.rollbackTarballPath]) {
    if (typeof value !== "string") {
      continue;
    }
    const pinned = cacheDirOf(upgradesDir, value);
    if (pinned !== undefined) {
      pins.add(pinned);
    }
  }
  return pins;
}

/** `releases/<name>` or `<name>` under `upgradesDir` that holds `file`. */
function cacheDirOf(upgradesDir: string, file: string): string | undefined {
  const relative = path.relative(upgradesDir, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return undefined; // not in this cache (another data dir)
  }
  const parts = relative.split(/[\\/]/);
  if (parts.length < 2) {
    return undefined;
  }
  const [first, second] = parts as [string, string];
  return first === RELEASES_DIRNAME && parts.length >= 3
    ? path.join(upgradesDir, first, second)
    : path.join(upgradesDir, first);
}

/** Age only: the lock's pid is the daemon that handed over, gone by design. */
async function lockIsFresh(upgradesDir: string, now: number): Promise<boolean> {
  try {
    const held = JSON.parse(
      await readFile(path.join(upgradesDir, LOCK_FILE), "utf8"),
    ) as { at?: unknown };
    return typeof held.at === "number" && now - held.at <= STALE_LOCK_MS;
  } catch {
    return false; // absent or corrupt: acquireLock would take it over too
  }
}

async function list(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

async function isDir(target: string): Promise<boolean> {
  return stat(target).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

function codeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code ?? (error instanceof Error ? error.message : String(error));
}
