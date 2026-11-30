import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { pruneReleaseCache } from "./cache-prune.js";
import {
  LOCK_FILE,
  ROLLOUT_STATUS_FILE,
  STALE_LOCK_MS,
  STATE_FILE,
  UPDATER_FILE,
  UPDATER_LOG,
} from "./files.js";
import {
  hashFile,
  manifestFileName,
  releaseFileName,
  signatureFileName,
} from "./manifest.js";
import { prepareRelease, RELEASES_DIRNAME, whenCacheIdle } from "./prepare.js";
import {
  FakeReleaseSource,
  makeTestKeys,
  writeSignedRelease,
} from "./test-release.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "hf-prune-"));
  dirs.push(root);
  const upgradesDir = path.join(root, "upgrades");
  await mkdir(path.join(upgradesDir, RELEASES_DIRNAME), { recursive: true });
  return { root, upgradesDir };
}

/** A cache entry's files (pruning decides by name and version, never by signature). */
async function entry(
  upgradesDir: string,
  sha256: string,
  version: string,
): Promise<string> {
  const dir = path.join(upgradesDir, RELEASES_DIRNAME, sha256);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, releaseFileName(version)), "tarball");
  await writeFile(path.join(dir, manifestFileName(version)), "{}");
  await writeFile(path.join(dir, signatureFileName(version)), "sig");
  return dir;
}

async function legacy(upgradesDir: string, version: string): Promise<string> {
  const dir = path.join(upgradesDir, version);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, releaseFileName(version)), "tarball");
  return dir;
}

async function exists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false,
  );
}

async function releases(upgradesDir: string): Promise<string[]> {
  return (await readdir(path.join(upgradesDir, RELEASES_DIRNAME))).sort();
}

async function writeState(
  upgradesDir: string,
  state: { tarballPath: string; rollbackTarballPath?: string },
): Promise<void> {
  await writeFile(
    path.join(upgradesDir, STATE_FILE),
    JSON.stringify({ from: "0.8.0", to: "0.8.1", ...state }),
  );
}

describe("keep rules", () => {
  test("keeps the running release's entry and removes every other entry", async () => {
    const { upgradesDir } = await setup();
    await entry(upgradesDir, A, "0.8.1");
    await entry(upgradesDir, B, "0.8.1");
    await entry(upgradesDir, C, "0.8.0");
    const report = await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
    });
    expect(await releases(upgradesDir)).toEqual([A]);
    expect(report.removed.sort()).toEqual(
      [B, C].map((sha) => path.join(upgradesDir, RELEASES_DIRNAME, sha)),
    );
  });

  test("logs one line saying what was removed, and nothing when nothing was", async () => {
    const { upgradesDir } = await setup();
    await entry(upgradesDir, A, "0.8.1");
    await entry(upgradesDir, B, "0.8.0");
    await legacy(upgradesDir, "0.7.0");
    const lines: string[] = [];
    const options = {
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
      log: (line: string) => lines.push(line),
    };
    await pruneReleaseCache(options);
    expect(lines).toEqual([
      `release cache pruned: removed 2 dirs, kept releases/${A.slice(0, 12)}`,
    ]);
    lines.length = 0;
    await pruneReleaseCache(options);
    expect(lines).toEqual([]);
  });

  test("with the running hash unknown, keeps every entry of the running version", async () => {
    const { upgradesDir } = await setup();
    await entry(upgradesDir, A, "0.8.1");
    await entry(upgradesDir, B, "0.8.1");
    await entry(upgradesDir, C, "0.8.0");
    await pruneReleaseCache({ upgradesDir, runningVersion: "0.8.1" });
    expect(await releases(upgradesDir)).toEqual([A, B]);
  });

  test("an entry whose version cannot be read is removed even with the hash unknown", async () => {
    const { upgradesDir } = await setup();
    await mkdir(path.join(upgradesDir, RELEASES_DIRNAME, D));
    await pruneReleaseCache({ upgradesDir, runningVersion: "0.8.1" });
    expect(await releases(upgradesDir)).toEqual([]);
  });

  test("names in releases/ that are not a sha256 are left alone", async () => {
    const { upgradesDir } = await setup();
    await mkdir(path.join(upgradesDir, RELEASES_DIRNAME, "notes"));
    await writeFile(path.join(upgradesDir, RELEASES_DIRNAME, "x.txt"), "x");
    await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
    });
    expect(await releases(upgradesDir)).toEqual(["notes", "x.txt"]);
  });

  test("a missing upgrades dir is a no-op", async () => {
    const { root } = await setup();
    const report = await pruneReleaseCache({
      upgradesDir: path.join(root, "nowhere"),
      runningVersion: "0.8.1",
    });
    expect(report.removed).toEqual([]);
    expect(report.failed).toEqual([]);
  });
});

describe("legacy pre-0.8 cache dirs", () => {
  test("removes upgrades/<X.Y.Z>/ dirs and nothing else in upgrades/", async () => {
    const { upgradesDir } = await setup();
    await legacy(upgradesDir, "0.6.4");
    await legacy(upgradesDir, "0.7.0");
    await entry(upgradesDir, A, "0.8.1");
    const keepFiles = [
      STATE_FILE,
      LOCK_FILE,
      UPDATER_FILE,
      UPDATER_LOG,
      ROLLOUT_STATUS_FILE,
      "0.5.0", // a FILE named like a version
    ];
    for (const name of keepFiles) {
      await writeFile(path.join(upgradesDir, name), "{}");
    }
    await mkdir(path.join(upgradesDir, "staging-1234"));
    await mkdir(path.join(upgradesDir, "notes"));
    await mkdir(path.join(upgradesDir, "0.7.0-rc.1"));
    await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
    });
    expect((await readdir(upgradesDir)).sort()).toEqual(
      [
        ...keepFiles,
        RELEASES_DIRNAME,
        "staging-1234",
        "notes",
        "0.7.0-rc.1",
      ].sort(),
    );
    expect(await releases(upgradesDir)).toEqual([A]);
  });

  test("a legacy dir a v0.7 updater's state points into is kept", async () => {
    const { upgradesDir } = await setup();
    const old = await legacy(upgradesDir, "0.7.0");
    const target = await legacy(upgradesDir, "0.8.1");
    await legacy(upgradesDir, "0.6.4");
    await writeState(upgradesDir, {
      tarballPath: path.join(target, releaseFileName("0.8.1")),
      rollbackTarballPath: path.join(old, releaseFileName("0.7.0")),
    });
    await pruneReleaseCache({ upgradesDir, runningVersion: "0.8.1" });
    expect(await exists(old)).toBe(true);
    expect(await exists(target)).toBe(true);
    expect(await exists(path.join(upgradesDir, "0.6.4"))).toBe(false);
  });
});

describe("in-use guards", () => {
  test("entries the updater's state points into are kept: the target and the rollback copy", async () => {
    const { upgradesDir } = await setup();
    const target = await entry(upgradesDir, A, "0.8.1");
    const rollback = await entry(upgradesDir, B, "0.8.0");
    await entry(upgradesDir, C, "0.7.0");
    await writeState(upgradesDir, {
      tarballPath: path.join(target, releaseFileName("0.8.1")),
      rollbackTarballPath: path.join(rollback, releaseFileName("0.8.0")),
    });
    // The updater is still waiting for this daemon's health check and may
    // reinstall the rollback copy: both entries stay.
    await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
    });
    expect(await releases(upgradesDir)).toEqual([A, B]);
  });

  test("a stale state (no lock, updater long gone) pins only its two entries: pruning still runs", async () => {
    const { upgradesDir } = await setup();
    const x = await entry(upgradesDir, B, "0.8.0");
    const y = await entry(upgradesDir, C, "0.7.0");
    await entry(upgradesDir, D, "0.6.4");
    await writeState(upgradesDir, {
      tarballPath: path.join(x, releaseFileName("0.8.0")),
      rollbackTarballPath: path.join(y, releaseFileName("0.7.0")),
    });
    await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
    });
    expect(await releases(upgradesDir)).toEqual([B, C]);
  });

  test("an unreadable state with a fresh lock skips pruning: a live updater may use any entry", async () => {
    const { upgradesDir } = await setup();
    await entry(upgradesDir, B, "0.8.0");
    await legacy(upgradesDir, "0.7.0");
    const now = Date.now();
    await writeFile(path.join(upgradesDir, STATE_FILE), "{ truncated");
    await writeFile(
      path.join(upgradesDir, LOCK_FILE),
      JSON.stringify({ pid: 999_999, at: now - 60_000 }),
    );
    const report = await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
      now,
    });
    expect(report.skipped).toMatch(/updater/);
    expect(await releases(upgradesDir)).toEqual([B]);
    expect(await exists(path.join(upgradesDir, "0.7.0"))).toBe(true);
  });

  test("an unreadable state with an old lock is stale even when the lock's pid is alive (reused)", async () => {
    const { upgradesDir } = await setup();
    await entry(upgradesDir, B, "0.8.0");
    const now = Date.now();
    await writeFile(path.join(upgradesDir, STATE_FILE), "{ truncated");
    // The lock names the daemon that handed over, which exits by design: a
    // live pid there is some other process.
    await writeFile(
      path.join(upgradesDir, LOCK_FILE),
      JSON.stringify({ pid: process.pid, at: now - STALE_LOCK_MS - 1 }),
    );
    const report = await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
      now,
    });
    expect(report.skipped).toBeUndefined();
    expect(await releases(upgradesDir)).toEqual([]);
  });

  test("an unreadable state with no lock is ignored", async () => {
    const { upgradesDir } = await setup();
    await entry(upgradesDir, B, "0.8.0");
    await writeFile(path.join(upgradesDir, STATE_FILE), "{ truncated");
    await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
    });
    expect(await releases(upgradesDir)).toEqual([]);
  });

  test("a prepare in flight on this cache skips pruning", async () => {
    const { root, upgradesDir } = await setup();
    await entry(upgradesDir, B, "0.8.0");
    const keys = makeTestKeys();
    const origin = path.join(root, "origin");
    await writeSignedRelease(origin, "0.8.1", keys);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    class SlowSource extends FakeReleaseSource {
      override async fetchRelease(
        ...args: Parameters<FakeReleaseSource["fetchRelease"]>
      ) {
        await gate;
        return super.fetchRelease(...args);
      }
    }
    const preparing = prepareRelease({
      source: new SlowSource(origin, "0.8.1"),
      upgradesDir,
      version: "0.8.1",
      publicKeys: [keys.publicKey],
    });
    const report = await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
    });
    release();
    await preparing;
    expect(report.skipped).toMatch(/prepare/);
    expect(await releases(upgradesDir)).toContain(B);
  });

  test("a prepare started while pruning runs waits for it, so it never returns an entry pruning removes", async () => {
    const { root, upgradesDir } = await setup();
    const keys = makeTestKeys();
    const origin = path.join(root, "origin");
    const written = await writeSignedRelease(origin, "0.8.0", keys);
    const { sha256 } = await hashFile(written.tarballPath);
    const source = new FakeReleaseSource(origin, "0.8.0");
    // Cached, but removed by the prune below.
    const cached = await prepareRelease({
      source,
      upgradesDir,
      version: "0.8.0",
      publicKeys: [keys.publicKey],
    });
    // A prune held open: it removes the entry only once the prepare started
    // meanwhile has returned, or after a bound if it cannot return yet. The
    // gate means it cannot, so the prepare never returns the removed entry;
    // an ungated prepare returns that entry while the prune holds, and it
    // is gone a moment later. No timing decides the gated outcome.
    let handOver!: (held: { preparing: Promise<unknown> }) => void;
    const started = new Promise<{ preparing: Promise<unknown> }>((resolve) => {
      handOver = resolve;
    });
    const pruning = whenCacheIdle(upgradesDir, async () => {
      const { preparing } = await started;
      await Promise.race([
        preparing.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
      await rm(cached.dir, { recursive: true, force: true });
    });
    const preparing = prepareRelease({
      source,
      upgradesDir,
      version: "0.8.0",
      sha256,
      publicKeys: [keys.publicKey],
    });
    handOver({ preparing });
    const [, prepared] = await Promise.all([pruning, preparing]);
    expect(await exists(prepared.tarballPath)).toBe(true);
  });
});

describe("leftovers", () => {
  test("discard-* dirs left by an interrupted removal are removed", async () => {
    const { upgradesDir } = await setup();
    await mkdir(path.join(upgradesDir, "discard-1234", "x"), {
      recursive: true,
    });
    await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
    });
    expect(await exists(path.join(upgradesDir, "discard-1234"))).toBe(false);
  });

  test("removed entries leave no discard-* dir behind", async () => {
    const { upgradesDir } = await setup();
    await entry(upgradesDir, B, "0.8.0");
    await legacy(upgradesDir, "0.7.0");
    await pruneReleaseCache({
      upgradesDir,
      runningVersion: "0.8.1",
      runningSha256: A,
    });
    expect(
      (await readdir(upgradesDir)).filter((n) => n.startsWith("discard-")),
    ).toEqual([]);
  });
});
