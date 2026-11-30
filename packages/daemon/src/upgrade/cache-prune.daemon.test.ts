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
