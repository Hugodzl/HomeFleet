import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  checkNodeEngines,
  checkReleaseNodeEngines,
  readTarballPackageJson,
  satisfiesNodeRange,
} from "./engines.js";
import {
  makeTestKeys,
  writeSignedRelease,
  writeTestTarball,
} from "./test-release.js";

describe("satisfiesNodeRange", () => {
  test.each([
    // The range that motivated the check (@peculiar/x509 3).
    ["20.19.0", "^20.19.0 || >=22.12.0", true],
    ["20.20.5", "^20.19.0 || >=22.12.0", true],
    ["20.18.3", "^20.19.0 || >=22.12.0", false],
    ["21.7.3", "^20.19.0 || >=22.12.0", false],
    ["22.11.0", "^20.19.0 || >=22.12.0", false],
    ["22.12.0", "^20.19.0 || >=22.12.0", true],
    ["24.13.0", "^20.19.0 || >=22.12.0", true],
    // Primitives.
    ["20.0.0", ">=20", true],
    ["19.9.9", ">=20", false],
    ["21.0.0", ">20", true],
    ["20.99.0", ">20", false],
    ["20.5.0", ">20.4", true],
    ["20.4.9", ">20.4", false],
    ["19.9.9", "<20", true],
    ["20.0.0", "<20", false],
    ["20.9.0", "<=20", true],
    ["21.0.0", "<=20", false],
    ["20.4.9", "<=20.4", true],
    ["20.5.0", "<=20.4", false],
    ["20.1.2", "=20.1.2", true],
    ["20.1.3", "20.1.2", false],
    ["20.1.2", "v20.1.2", true],
    ["20.1.2", ">= 20.1.2", true],
    // X-ranges and wildcards.
    ["20.7.1", "20", true],
    ["21.0.0", "20.x", false],
    ["20.4.7", "20.4.x", true],
    ["20.5.0", "20.4", false],
    ["0.0.1", "*", true],
    ["99.0.0", "", true],
    ["99.0.0", "x", true],
    // Tilde.
    ["20.4.9", "~20.4.1", true],
    ["20.5.0", "~20.4.1", false],
    ["20.4.0", "~20.4.1", false],
    ["20.9.0", "~20", true],
    ["21.0.0", "~20", false],
    // Caret.
    ["20.99.0", "^20.1", true],
    ["21.0.0", "^20.1", false],
    ["0.2.9", "^0.2.3", true],
    ["0.3.0", "^0.2.3", false],
    ["0.0.3", "^0.0.3", true],
    ["0.0.4", "^0.0.3", false],
    ["0.9.0", "^0", true],
    ["1.0.0", "^0", false],
    // AND sets and hyphens.
    ["20.5.0", ">=20.1.0 <21", true],
    ["21.0.0", ">=20.1.0 <21", false],
    ["20.3.0", "20.1.0 - 20.3.0", true],
    ["20.3.1", "20.1.0 - 20.3.0", false],
    ["20.3.9", "20.1 - 20.3", true],
    ["20.4.0", "20.1 - 20.3", false],
    ["18.0.0", "16 || 18 || >=20", true],
    ["19.0.0", "16 || 18 || >=20", false],
  ])("Node %s against %j is %s", (version, range, expected) => {
    expect(satisfiesNodeRange(version, range)).toBe(expected);
  });

  // A pre-release or nightly Node build reports e.g. "24.0.0-rc.1" in
  // process.versions.node; it is judged by its X.Y.Z, not refused as unreadable.
  test.each([
    ["24.0.0-rc.1", true],
    ["22.12.0-rc.2", true],
    ["20.11.0-rc.1", false],
    ["22.11.0-rc.3", false],
    ["25.0.0-nightly20260601abc123def0", true],
    ["24.0.0-v8-canary20260115f00dfeed", true],
    ["20.18.0-nightly20241001deadbeef12", false],
    ["21.7.0-nightly20240301cafe0123ab", false],
    ["22.12.0+build.7", true],
    ["20.11.1+build.7", false],
  ])(
    "pre-release Node %s against the real floor is %s",
    (version, expected) => {
      expect(satisfiesNodeRange(version, "^20.19.0 || >=22.12.0")).toBe(
        expected,
      );
    },
  );

  test.each(["", "22", "22.12", "v22.12.0", "22.12.0-", "abc", "22.12.0 "])(
    "throws on the running Node %j it cannot read",
    (version) => {
      expect(() => satisfiesNodeRange(version, ">=20")).toThrow();
    },
  );

  test.each([
    ">=20.0.0-rc.1",
    "^20.1.0+build",
    ">=abc",
    "20.1.2.3",
    ">>20",
    "~>20",
    "20 -",
    "latest",
    "workspace:*",
  ])("throws on the range %j it cannot read", (range) => {
    expect(() => satisfiesNodeRange("22.12.0", range)).toThrow();
  });
});

describe("checkNodeEngines", () => {
  test("allows a release with no engines.node", () => {
    expect(
      checkNodeEngines({
        version: "0.8.1",
        packageJson: {},
        nodeVersion: "18.0.0",
      }),
    ).toBeUndefined();
    expect(
      checkNodeEngines({
        version: "0.8.1",
        packageJson: { engines: { npm: ">=10" } },
        nodeVersion: "18.0.0",
      }),
    ).toBeUndefined();
  });

  test("allows a Node that satisfies the range", () => {
    expect(
      checkNodeEngines({
        version: "0.8.1",
        packageJson: { engines: { node: "^20.19.0 || >=22.12.0" } },
        nodeVersion: "22.12.0",
      }),
    ).toBeUndefined();
  });

  test("judges a pre-release Node by its X.Y.Z, and names the full version on a refusal", () => {
    const packageJson = { engines: { node: "^20.19.0 || >=22.12.0" } };
    expect(
      checkNodeEngines({
        version: "0.8.1",
        packageJson,
        nodeVersion: "24.0.0-rc.1",
      }),
    ).toBeUndefined();
    const refusal = checkNodeEngines({
      version: "0.8.1",
      packageJson,
      nodeVersion: "20.18.0-nightly20241001deadbeef12",
    });
    expect(refusal?.code).toBe("node-engines");
    expect(refusal?.message).toContain("needs Node");
    expect(refusal?.message).toContain("20.18.0-nightly20241001deadbeef12");
  });

  test("refuses an old Node with the range, the running version and what to do", () => {
    const refusal = checkNodeEngines({
      version: "0.8.1",
      packageJson: { engines: { node: "^20.19.0 || >=22.12.0" } },
      nodeVersion: "20.11.1",
    });
    expect(refusal?.code).toBe("node-engines");
    expect(refusal?.message).toContain("^20.19.0 || >=22.12.0");
    expect(refusal?.message).toContain("20.11.1");
    expect(refusal?.message).toContain("0.8.1");
    expect(refusal?.message).toMatch(/upgrade Node/i);
  });

  test("fails closed on a range it cannot read", () => {
    const refusal = checkNodeEngines({
      version: "0.8.1",
      packageJson: { engines: { node: ">=22.0.0-rc.1" } },
      nodeVersion: "24.0.0",
    });
    expect(refusal?.code).toBe("node-engines");
    expect(refusal?.message).toContain(">=22.0.0-rc.1");
  });

  test("fails closed on a non-string engines.node", () => {
    expect(
      checkNodeEngines({
        version: "0.8.1",
        packageJson: { engines: { node: 22 } },
        nodeVersion: "24.0.0",
      })?.code,
    ).toBe("node-engines");
  });
});

test("this repo's own engines.node is a range the check can read", async () => {
  const daemonPackage = JSON.parse(
    await readFile(
      path.join(import.meta.dirname, "../../package.json"),
      "utf8",
    ),
  ) as { engines: { node: string } };
  expect(() =>
    satisfiesNodeRange(process.versions.node, daemonPackage.engines.node),
  ).not.toThrow();
});

describe("readTarballPackageJson / checkReleaseNodeEngines", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(
      dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });
  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "hf-engines-"));
    dirs.push(dir);
    return dir;
  }

  test("reads package/package.json out of an npm-pack style tarball", async () => {
    const dir = await tempDir();
    const tarball = path.join(dir, "r.tgz");
    await writeTestTarball(tarball, {
      "package/LICENSE": "x",
      "package/package.json": JSON.stringify({
        name: "homefleet",
        engines: { node: ">=20" },
      }),
      "package/dist/bin/homefleetd.js": "// bin",
    });
    expect(await readTarballPackageJson(tarball)).toEqual({
      name: "homefleet",
      engines: { node: ">=20" },
    });
  });

  test("finds package.json behind a long (pax) path entry", async () => {
    const dir = await tempDir();
    const tarball = path.join(dir, "r.tgz");
    await writeTestTarball(tarball, {
      [`package/${"d/".repeat(80)}deep.js`]: "// deep",
      "package/package.json": JSON.stringify({ name: "homefleet" }),
    });
    expect(await readTarballPackageJson(tarball)).toEqual({
      name: "homefleet",
    });
  });

  test("throws when the tarball is not a gzip'd tar or has no package.json", async () => {
    const dir = await tempDir();
    const garbage = path.join(dir, "garbage.tgz");
    await writeFile(garbage, "not a tarball");
    await expect(readTarballPackageJson(garbage)).rejects.toThrow();
    const empty = path.join(dir, "empty.tgz");
    await writeTestTarball(empty, { "package/README.md": "hi" });
    await expect(readTarballPackageJson(empty)).rejects.toThrow(
      /package\.json/,
    );
  });

  test("checkReleaseNodeEngines refuses a release whose tarball wants a newer Node", async () => {
    const dir = await tempDir();
    const release = await writeSignedRelease(dir, "0.8.1", makeTestKeys(), {
      engines: ">=99.0.0",
    });
    const refusal = await checkReleaseNodeEngines(
      { version: "0.8.1", tarballPath: release.tarballPath },
      "22.12.0",
    );
    expect(refusal?.code).toBe("node-engines");
    expect(
      await checkReleaseNodeEngines(
        { version: "0.8.1", tarballPath: release.tarballPath },
        "99.0.0",
      ),
    ).toBeUndefined();
  });

  test("checkReleaseNodeEngines fails closed on an unreadable tarball", async () => {
    const dir = await tempDir();
    const tarballPath = path.join(dir, "homefleet-0.8.1.tgz");
    await writeFile(tarballPath, "not a tarball");
    const refusal = await checkReleaseNodeEngines(
      { version: "0.8.1", tarballPath },
      "22.12.0",
    );
    expect(refusal?.code).toBe("verify-failed");
    expect(refusal?.message).toContain("package.json");
  });
});
