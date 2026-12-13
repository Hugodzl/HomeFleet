/**
 * A dir Windows keeps locked (antivirus, indexer) cannot be renamed aside:
 * pruning logs it, keeps it whole and carries on. `rename` is mocked because
 * a real lock cannot be made on every CI platform.
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";

const LOCKED = "b".repeat(64);

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: vi.fn(async (from: string, to: string) => {
      if (path.basename(String(from)) === LOCKED) {
        throw Object.assign(new Error("resource busy or locked"), {
          code: "EBUSY",
        });
      }
      return actual.rename(from, to);
    }),
  };
});

const { pruneReleaseCache } = await import("./cache-prune.js");
const { releaseFileName } = await import("./manifest.js");
const { RELEASES_DIRNAME } = await import("./prepare.js");

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

test("a locked entry is logged and kept whole; the others are still removed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hf-prune-locked-"));
  dirs.push(root);
  const upgradesDir = path.join(root, "upgrades");
  const releases = path.join(upgradesDir, RELEASES_DIRNAME);
  for (const sha of [LOCKED, "c".repeat(64)]) {
    await mkdir(path.join(releases, sha), { recursive: true });
    await writeFile(path.join(releases, sha, releaseFileName("0.8.0")), "x");
  }
  const lines: string[] = [];
  const report = await pruneReleaseCache({
    upgradesDir,
    runningVersion: "0.8.1",
    runningSha256: "a".repeat(64),
    log: (line) => lines.push(line),
  });
  expect(await readdir(releases)).toEqual([LOCKED]);
  expect(await readdir(path.join(releases, LOCKED))).toEqual([
    releaseFileName("0.8.0"),
  ]);
  expect(report.failed).toEqual([path.join(releases, LOCKED)]);
  expect(lines.join("\n")).toMatch(/EBUSY/);
});
