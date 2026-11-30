/**
 * Backlog N3: two prepares of the same bytes race and the second finds the
 * first one's entry in place. A transient failure to re-verify that entry
 * (a Windows antivirus lock on a fresh file) must not delete an entry an
 * updater may already point into. `verifyRelease` and `rename` are wrapped
 * so a transient failure and a locked dir can be made on every platform.
 */
import { mkdtemp, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

/** Entry dir → how many of its next verifies fail. */
const failVerifies = new Map<string, number>();
/** Dirs whose rename (as the source) fails with EBUSY. */
const lockedDirs = new Set<string>();
/** Dirs that vanish (ENOENT) the next time something renames them. */
const vanishingDirs = new Set<string>();
/** Every rename's source, resolved. */
const renamedFrom: string[] = [];
/**
 * When set, each staging verify waits until this many have arrived, so the
 * prepares holding them reach `moveIntoPlace` together.
 */
let stagingBarrier:
  | { size: number; arrived: number; open: () => void; opened: Promise<void> }
  | undefined;

function holdStagingVerifies(size: number): void {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  stagingBarrier = { size, arrived: 0, open, opened };
}

vi.mock("./manifest.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./manifest.js")>();
  return {
    ...actual,
    verifyRelease: vi.fn(
      async (input: Parameters<typeof actual.verifyRelease>[0]) => {
        const dir = path.dirname(input.tarballPath);
        if (
          stagingBarrier !== undefined &&
          path.basename(dir).startsWith("staging-")
        ) {
          const barrier = stagingBarrier;
          barrier.arrived += 1;
          if (barrier.arrived >= barrier.size) barrier.open();
          await barrier.opened;
        }
        const left = failVerifies.get(dir) ?? 0;
        if (left > 0) {
          failVerifies.set(dir, left - 1);
          return {
            ok: false as const,
            reason: "missing-tarball" as const,
            detail: "EBUSY (simulated antivirus lock)",
          };
        }
        return actual.verifyRelease(input);
      },
    ),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: vi.fn(async (from: string, to: string) => {
      const source = path.resolve(String(from));
      renamedFrom.push(source);
      if (vanishingDirs.delete(source)) {
        // Another prepare moved it aside a moment before this one.
        await actual.rm(source, { recursive: true, force: true });
        throw Object.assign(new Error("no such file or directory"), {
          code: "ENOENT",
        });
      }
      if (lockedDirs.has(source)) {
        throw Object.assign(new Error("resource busy or locked"), {
          code: "EBUSY",
        });
      }
      return actual.rename(from, to);
    }),
  };
});

const { hashFile, releaseFileName } = await import("./manifest.js");
const { prepareRelease } = await import("./prepare.js");
const { FakeReleaseSource, makeTestKeys, writeSignedRelease } = await import(
  "./test-release.js"
);

const dirs: string[] = [];
beforeEach(() => {
  failVerifies.clear();
  lockedDirs.clear();
  vanishingDirs.clear();
  renamedFrom.length = 0;
  stagingBarrier = undefined;
});
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function cachedEntry() {
  const root = await mkdtemp(path.join(tmpdir(), "hf-prepare-n3-"));
  dirs.push(root);
  const origin = path.join(root, "origin");
  const upgradesDir = path.join(root, "upgrades");
  const keys = makeTestKeys();
  const written = await writeSignedRelease(origin, "0.5.1", keys);
  const { sha256 } = await hashFile(written.tarballPath);
  const source = new FakeReleaseSource(origin, "0.5.1");
  const first = await prepareRelease({
    source,
    upgradesDir,
    version: "0.5.1",
    publicKeys: [keys.publicKey],
  });
  // Stands for "an updater's state points into this entry".
  await writeFile(path.join(first.dir, "marker"), "in use");
  const again = () =>
    prepareRelease({
      source,
      upgradesDir,
      version: "0.5.1",
      sha256,
      publicKeys: [keys.publicKey],
    });
  const byTag = () =>
    prepareRelease({
      source,
      upgradesDir,
      version: "0.5.1",
      publicKeys: [keys.publicKey],
    });
  return { first, again, byTag, upgradesDir };
}

test("an existing entry that fails its re-verify once is kept, not replaced", async () => {
  const { first, again } = await cachedEntry();
  // 1: the cache lookup misses, so the second prepare fetches; 2: its
  // check of the entry already in place fails too. The retry passes.
  failVerifies.set(first.dir, 2);
  const second = await again();
  expect(second.dir).toBe(first.dir);
  expect((await readdir(first.dir)).sort()).toContain("marker");
});

test("an entry that still fails is moved aside whole: when it cannot be moved, it is left intact", async () => {
  const { first, again, upgradesDir } = await cachedEntry();
  await truncate(first.tarballPath, 1);
  lockedDirs.add(path.resolve(first.dir));
  await expect(again()).rejects.toMatchObject({ code: "fetch-failed" });
  expect((await readdir(first.dir)).sort()).toContain("marker");
  expect(await readdir(first.dir)).toContain(releaseFileName("0.5.1"));
  expect(
    (await readdir(upgradesDir)).filter((n) => n.startsWith("staging-")),
  ).toEqual([]);
});

test("an entry another prepare moved aside first is not an error", async () => {
  const { first, again } = await cachedEntry();
  await truncate(first.tarballPath, 1);
  vanishingDirs.add(path.resolve(first.dir));
  const second = await again();
  expect(second.dir).toBe(first.dir);
});

test("an entry that still fails is replaced by the verified bytes and leaves nothing behind", async () => {
  const { first, again, upgradesDir } = await cachedEntry();
  await truncate(first.tarballPath, 1);
  const second = await again();
  expect(second.dir).toBe(first.dir);
  expect(await readdir(first.dir)).not.toContain("marker");
  expect(
    (await readdir(upgradesDir)).filter(
      (n) => n.startsWith("staging-") || n.startsWith("discard-"),
    ),
  ).toEqual([]);
});

test("two prepares replacing the same failing entry at once move it aside only once", async () => {
  const { first, again, byTag } = await cachedEntry();
  await truncate(first.tarballPath, 1);
  // Different keys (sha256, tag), so both run; both reach the entry check
  // together. The second must see the first one's verified replacement
  // and keep it, not act on its own older failed check.
  holdStagingVerifies(2);
  const [a, b] = await Promise.all([again(), byTag()]);
  expect(a.dir).toBe(first.dir);
  expect(b.dir).toBe(first.dir);
  expect(
    renamedFrom.filter((from) => from === path.resolve(first.dir)),
  ).toHaveLength(1);
  expect(await readdir(first.dir)).toContain(releaseFileName("0.5.1"));
});
