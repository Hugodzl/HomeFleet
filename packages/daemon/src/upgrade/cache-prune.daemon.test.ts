/**
 * The daemon prunes its release cache once at boot, from the hash record it
 * reads at boot, before any route or prepare exists.
 */
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { resolveDataDir } from "../config/paths.js";
import { Daemon } from "../daemon.js";
import { createDaemonHarness } from "../test-fixtures.js";
import { upgradesDir, writeInstalledRelease } from "./files.js";
import { releaseFileName } from "./manifest.js";
import { RELEASES_DIRNAME } from "./prepare.js";

const h = createDaemonHarness({ tempPrefix: "homefleet-prune" });
const RUNNING = "a".repeat(64);
const OTHER = "b".repeat(64);

test("boot keeps the running release's entry and removes other entries and legacy dirs", async () => {
  const dataDir = resolveDataDir({
    HOMEFLEET_DATA_DIR: await h.tempDir("homefleet-prune-node-"),
  });
  const dir = upgradesDir(dataDir);
  for (const sha of [RUNNING, OTHER]) {
    await mkdir(path.join(dir, RELEASES_DIRNAME, sha), { recursive: true });
    await writeFile(
      path.join(dir, RELEASES_DIRNAME, sha, releaseFileName("0.8.1")),
      "x",
    );
  }
  await mkdir(path.join(dir, "0.7.0"), { recursive: true });
  await writeInstalledRelease(dataDir, { version: "0.8.1", sha256: RUNNING });

  const daemon = new Daemon({
    dataDir,
    config: h.testConfig("prune"),
    daemonVersion: "0.8.1",
  });
  await daemon.start();
  h.onCleanup(() => daemon.stop());

  expect(await readdir(path.join(dir, RELEASES_DIRNAME))).toEqual([RUNNING]);
  expect(
    await stat(path.join(dir, "0.7.0")).then(
      () => true,
      () => false,
    ),
  ).toBe(false);
});

test("a second daemon started on a live data dir leaves the live daemon's cache alone", async () => {
  const dataDir = resolveDataDir({
    HOMEFLEET_DATA_DIR: await h.tempDir("homefleet-prune-live-"),
  });
  const dir = upgradesDir(dataDir);
  await mkdir(path.join(dir, RELEASES_DIRNAME, RUNNING), { recursive: true });
  await writeFile(
    path.join(dir, RELEASES_DIRNAME, RUNNING, releaseFileName("0.8.1")),
    "x",
  );
  await writeInstalledRelease(dataDir, { version: "0.8.1", sha256: RUNNING });
  const live = new Daemon({
    dataDir,
    config: h.testConfig("live"),
    daemonVersion: "0.8.1",
  });
  await live.start();
  h.onCleanup(() => live.stop());

  // The live daemon's ports are fixed for the second one, as a real config's
  // are: it must fail on the port BEFORE it touches the cache. Its own
  // version differs, so a prune would delete the live entry.
  const second = new Daemon({
    dataDir,
    config: h.testConfig("second", {
      hfp: { host: "127.0.0.1", port: live.hfpPort },
      control: { host: "127.0.0.1", port: live.controlPort },
    }),
    daemonVersion: "0.8.2",
  });
  await expect(second.start()).rejects.toThrow();
  h.onCleanup(() => second.stop());

  expect(await readdir(path.join(dir, RELEASES_DIRNAME))).toEqual([RUNNING]);
});
