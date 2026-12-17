/**
 * The rig bridge runner, driven against temp bridge dirs and a fake
 * `homefleet` script. Nothing here touches the real rig: no real homefleet,
 * no scheduled task, no write to %LOCALAPPDATA% or D:\HomeFleetRig.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolveDataDir as daemonResolveDataDir } from "../../packages/daemon/src/config/paths.js";
import { installRunner } from "./install.mjs";
import {
  collect,
  FUTURE_SKEW_MS,
  LOCK_STALE_MS,
  REQUEST_MAX_AGE_MS,
  ROLLOUT_TIMEOUT_NOTE,
  requestAge,
  resolveDataDir,
  runOnce,
  validateRequest,
} from "./runner.mjs";
import { holdFile } from "./test-helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const runnerSource = path.join(here, "runner.mjs");

/** Prints its argv as JSON, writes to stderr, exits with $FAKE_EXIT. */
const FAKE_HOMEFLEET = `
process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write("fake stderr line\\n");
if (process.env.FAKE_SLEEP_MS) {
  setTimeout(() => process.exit(0), Number(process.env.FAKE_SLEEP_MS));
} else {
  process.exit(Number(process.env.FAKE_EXIT ?? "0"));
}
`;

let root: string;
let bridgeDir: string;
let fakeHomefleet: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "rig-bridge-"));
  bridgeDir = path.join(root, "bridge");
  await mkdir(path.join(bridgeDir, "requests"), { recursive: true });
  fakeHomefleet = path.join(root, "fake-homefleet.mjs");
  await writeFile(fakeHomefleet, FAKE_HOMEFLEET);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Adds a fresh `createdAt` to an object body that has none. */
function withCreatedAt(body: unknown): unknown {
  return body !== null &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    !("createdAt" in body)
    ? { ...body, createdAt: new Date().toISOString() }
    : body;
}

async function writeRequest(fileId: string, body: unknown): Promise<void> {
  await writeFile(
    path.join(bridgeDir, "requests", `${fileId}.json`),
    typeof body === "string" ? body : JSON.stringify(withCreatedAt(body)),
  );
}

/** Backdates a pending request file's mtime. */
async function ageRequest(fileId: string, ms: number): Promise<void> {
  const past = new Date(Date.now() - ms);
  await utimes(path.join(bridgeDir, "requests", `${fileId}.json`), past, past);
}

async function readResult(id: string): Promise<Record<string, unknown>> {
  return JSON.parse(
    await readFile(path.join(bridgeDir, "out", id, "result.json"), "utf8"),
  );
}

async function readRunsLog(): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(bridgeDir, "runs.log"), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function baseOptions(extra: Record<string, unknown> = {}) {
  return {
    bridgeDir,
    homefleetJs: fakeHomefleet,
    env: { ...process.env, FAKE_EXIT: "0" },
    skipHashCheck: true,
    ...extra,
  };
}

describe("validateRequest", () => {
  test.each([
    [{ id: "a1", action: "status", args: [] }, true],
    [{ id: "a1", action: "probe", args: [] }, true],
    [{ id: "a1", action: "collect", args: [] }, true],
    [
      { id: "a1", action: "fleet-upgrade-candidate", args: ["v0.8.1-rc.1"] },
      true,
    ],
    [{ id: "a1", action: "rm", args: [] }, false],
    [{ id: "a1", action: "status", args: ["--json"] }, false],
    [{ id: "a1", action: "status" }, false],
    [{ id: "a1", action: "status", args: [], extra: 1 }, false],
    [{ id: "a1", action: "fleet-upgrade-candidate", args: [] }, false],
    [{ id: "a1", action: "fleet-upgrade-candidate", args: ["v0.8.1"] }, false],
    [
      { id: "a1", action: "fleet-upgrade-candidate", args: ["0.8.1-rc.1"] },
      false,
    ],
    [
      {
        id: "a1",
        action: "fleet-upgrade-candidate",
        args: ["v0.8.1-rc.1 && calc"],
      },
      false,
    ],
    [
      {
        id: "a1",
        action: "fleet-upgrade-candidate",
        args: ["v0.8.1-rc.1\n"],
      },
      false,
    ],
    [
      {
        id: "a1",
        action: "fleet-upgrade-candidate",
        args: ["v0.8.1-rc.1", "--force-local"],
      },
      false,
    ],
    [{ id: "a1", action: "status", args: ["& calc.exe"] }, false],
    [{ id: "a1", action: "status", args: [1] }, false],
    [{ id: "../a1", action: "status", args: [] }, false],
    [{ id: "a1", action: "__proto__", args: [] }, false],
    [{ id: "a1", action: "toString", args: [] }, false],
    [[], false],
    [null, false],
  ])("%j → ok=%s", (body, ok) => {
    expect(validateRequest("a1", withCreatedAt(body)).ok).toBe(ok);
  });

  test.each([
    [{ id: "a1", action: "status", args: [] }],
    [{ id: "a1", action: "status", args: [], createdAt: "yesterday" }],
    [{ id: "a1", action: "status", args: [], createdAt: 1 }],
  ])("a missing or unparseable createdAt is refused: %j", (body) => {
    expect(validateRequest("a1", body).ok).toBe(false);
  });

  test("the body id must equal the file name id", () => {
    const result = validateRequest(
      "a1",
      withCreatedAt({ id: "b2", action: "status", args: [] }),
    );
    expect(result).toMatchObject({ ok: false });
  });

  test.each(["..\\x", "../x", "a/b", "a\\b", "C:x", "", "a.b", "x".repeat(65)])(
    "an id like %j is refused",
    (id) => {
      expect(
        validateRequest(id, withCreatedAt({ id, action: "status", args: [] }))
          .ok,
      ).toBe(false);
    },
  );
});

describe("runOnce", () => {
  test("no request: does nothing and logs it", async () => {
    const outcome = await runOnce(baseOptions());
    expect(outcome.processed).toBeNull();
    expect(existsSync(path.join(bridgeDir, "out"))).toBe(false);
    expect((await readRunsLog())[0]).toMatchObject({ event: "idle" });
  });

  test("status runs `homefleet status` as an argv array and records the result", async () => {
    await writeRequest("r1", { id: "r1", action: "status", args: [] });
    await runOnce(baseOptions());
    const result = await readResult("r1");
    expect(result).toMatchObject({
      id: "r1",
      action: "status",
      args: [],
      exitCode: 0,
      error: null,
      timedOut: false,
    });
    expect(typeof result.startedAt).toBe("string");
    expect(typeof result.endedAt).toBe("string");
    const out = path.join(bridgeDir, "out", "r1");
    expect(
      JSON.parse(await readFile(path.join(out, "stdout.txt"), "utf8")),
    ).toEqual(["status"]);
    expect(await readFile(path.join(out, "stderr.txt"), "utf8")).toContain(
      "fake stderr line",
    );
    // The request is consumed (moved next to its result).
    expect(existsSync(path.join(bridgeDir, "requests", "r1.json"))).toBe(false);
    expect(existsSync(path.join(out, "request.json"))).toBe(true);
    expect((await readRunsLog()).at(-1)).toMatchObject({
      event: "done",
      id: "r1",
      action: "status",
      exitCode: 0,
    });
  });

  test("fleet-upgrade-candidate passes the tag as one argv element", async () => {
    await writeRequest("r2", {
      id: "r2",
      action: "fleet-upgrade-candidate",
      args: ["v0.8.1-rc.1"],
    });
    await runOnce(baseOptions());
    const out = path.join(bridgeDir, "out", "r2");
    expect(
      JSON.parse(await readFile(path.join(out, "stdout.txt"), "utf8")),
    ).toEqual(["fleet", "upgrade", "--candidate", "v0.8.1-rc.1"]);
  });

  test("a nonzero exit code is recorded, not treated as a runner error", async () => {
    await writeRequest("r3", { id: "r3", action: "status", args: [] });
    await runOnce(baseOptions({ env: { ...process.env, FAKE_EXIT: "3" } }));
    expect(await readResult("r3")).toMatchObject({ exitCode: 3, error: null });
  });

  test("a command over its timeout is killed and reported", async () => {
    await writeRequest("r4", { id: "r4", action: "status", args: [] });
    await runOnce(
      baseOptions({
        env: { ...process.env, FAKE_SLEEP_MS: "20000" },
        timeoutsMs: { status: 300 },
      }),
    );
    const result = await readResult("r4");
    expect(result.timedOut).toBe(true);
    expect(String(result.error)).toMatch(/timed out/);
  });

  test("a timed-out fleet-upgrade-candidate says the outcome is unknown, not failed", async () => {
    await writeRequest("r4b", {
      id: "r4b",
      action: "fleet-upgrade-candidate",
      args: ["v0.8.1-rc.1"],
    });
    await runOnce(
      baseOptions({
        env: { ...process.env, FAKE_SLEEP_MS: "20000" },
        timeoutsMs: { "fleet-upgrade-candidate": 300 },
      }),
    );
    const result = await readResult("r4b");
    expect(result.timedOut).toBe(true);
    expect(result.note).toBe(ROLLOUT_TIMEOUT_NOTE);
    expect(String(result.note)).toMatch(/only the homefleet CLI was stopped/i);
    expect(String(result.note)).toMatch(/rollout-status\.json/);
    expect(String(result.note)).toMatch(/collect/);
  });

  test("no note on a timed-out status, nor on a normal run", async () => {
    await writeRequest("r4c", { id: "r4c", action: "status", args: [] });
    await runOnce(
      baseOptions({
        env: { ...process.env, FAKE_SLEEP_MS: "20000" },
        timeoutsMs: { status: 300 },
      }),
    );
    expect(await readResult("r4c")).toMatchObject({
      timedOut: true,
      note: null,
    });
    await writeRequest("r4d", {
      id: "r4d",
      action: "fleet-upgrade-candidate",
      args: ["v0.8.1-rc.1"],
    });
    await runOnce(baseOptions());
    expect(await readResult("r4d")).toMatchObject({
      timedOut: false,
      note: null,
    });
  });

  test("an unknown action gets an error result and runs nothing", async () => {
    await writeRequest("r5", { id: "r5", action: "daemon-stop", args: [] });
    await runOnce(baseOptions());
    const result = await readResult("r5");
    expect(result.exitCode).toBeNull();
    expect(String(result.error)).toMatch(/unknown action/);
    expect(existsSync(path.join(bridgeDir, "out", "r5", "stdout.txt"))).toBe(
      false,
    );
  });

  test("a bad tag gets an error result and runs nothing", async () => {
    await writeRequest("r6", {
      id: "r6",
      action: "fleet-upgrade-candidate",
      args: ["v0.8.1; calc"],
    });
    await runOnce(baseOptions());
    expect(String((await readResult("r6")).error)).toMatch(/tag/);
    expect(existsSync(path.join(bridgeDir, "out", "r6", "stdout.txt"))).toBe(
      false,
    );
  });

  test("unparseable JSON gets an error result", async () => {
    await writeRequest("r7", "{ not json");
    await runOnce(baseOptions());
    expect(String((await readResult("r7")).error)).toMatch(/JSON/);
  });

  test("a file id mismatch with the body id is refused under the file id", async () => {
    await writeRequest("r8", {
      id: "..\\..\\escape",
      action: "status",
      args: [],
    });
    await runOnce(baseOptions());
    expect(String((await readResult("r8")).error)).toMatch(/id/);
    expect(existsSync(path.join(root, "escape"))).toBe(false);
  });

  test("a file whose name is not a valid id is moved aside, never run", async () => {
    await writeFile(
      path.join(bridgeDir, "requests", "bad name.json"),
      JSON.stringify({ id: "bad name", action: "status", args: [] }),
    );
    const outcome = await runOnce(baseOptions());
    expect(outcome.processed).toBeNull();
    expect(
      existsSync(path.join(bridgeDir, "requests", "rejected", "bad name.json")),
    ).toBe(true);
    expect(existsSync(path.join(bridgeDir, "out"))).toBe(false);
    expect((await readRunsLog()).some((e) => e.event === "rejected-file")).toBe(
      true,
    );
  });

  test("a reused id is refused without overwriting the earlier result", async () => {
    await writeRequest("r9", { id: "r9", action: "status", args: [] });
    await runOnce(baseOptions());
    const first = await readFile(
      path.join(bridgeDir, "out", "r9", "result.json"),
      "utf8",
    );
    await writeRequest("r9", { id: "r9", action: "status", args: [] });
    await runOnce(baseOptions());
    expect(
      await readFile(path.join(bridgeDir, "out", "r9", "result.json"), "utf8"),
    ).toBe(first);
    expect(
      (await readRunsLog()).some(
        (e) => e.event === "rejected-file" && e.reason === "id already used",
      ),
    ).toBe(true);
  });

  test("handles only the oldest request per run", async () => {
    await writeRequest("old", { id: "old", action: "status", args: [] });
    const past = new Date(Date.now() - 60_000);
    await utimes(path.join(bridgeDir, "requests", "old.json"), past, past);
    await writeRequest("new", { id: "new", action: "status", args: [] });
    const outcome = await runOnce(baseOptions());
    expect(outcome.processed).toBe("old");
    expect(existsSync(path.join(bridgeDir, "requests", "new.json"))).toBe(true);
  });

  test("a temp file being written is not picked up", async () => {
    await writeFile(
      path.join(bridgeDir, "requests", "r10.json.tmp"),
      JSON.stringify({ id: "r10", action: "status", args: [] }),
    );
    const outcome = await runOnce(baseOptions());
    expect(outcome.processed).toBeNull();
  });
});

describe("request expiry (review finding 1)", () => {
  const DAY = 24 * 60 * 60_000;

  test("a 3-day-old upgrade request is refused as expired and the new probe runs", async () => {
    // The reviewer's scenario: a request left behind by a killed trigger.
    await writeRequest("old1", {
      id: "old1",
      action: "fleet-upgrade-candidate",
      args: ["v0.8.1-rc.1"],
      createdAt: new Date(Date.now() - 3 * DAY).toISOString(),
    });
    await ageRequest("old1", 3 * DAY);
    const localAppData = path.join(root, "lad");
    await mkdir(localAppData);
    await writeRequest("new1", { id: "new1", action: "probe", args: [] });

    const outcome = await runOnce(
      baseOptions({
        env: { ...process.env, LOCALAPPDATA: localAppData },
        packageQuery: async () => ({ code: 15700, packageFullName: null }),
      }),
    );

    const old = await readResult("old1");
    expect(old).toMatchObject({
      action: "fleet-upgrade-candidate",
      exitCode: null,
    });
    expect(String(old.error)).toMatch(/^refused: expired/);
    // The fake homefleet never ran for it.
    expect(existsSync(path.join(bridgeDir, "out", "old1", "stdout.txt"))).toBe(
      false,
    );
    expect(outcome.processed).toBe("new1");
    expect(await readResult("new1")).toMatchObject({
      action: "probe",
      exitCode: 0,
    });
  });

  test("an old mtime expires a request even with a fresh createdAt", async () => {
    await writeRequest("e1", { id: "e1", action: "status", args: [] });
    await ageRequest("e1", REQUEST_MAX_AGE_MS + 60_000);
    await runOnce(baseOptions());
    expect(String((await readResult("e1")).error)).toMatch(/expired/);
    expect(existsSync(path.join(bridgeDir, "out", "e1", "stdout.txt"))).toBe(
      false,
    );
  });

  test("an old createdAt expires a request even with a fresh mtime", async () => {
    await writeRequest("e2", {
      id: "e2",
      action: "status",
      args: [],
      createdAt: new Date(
        Date.now() - REQUEST_MAX_AGE_MS - 60_000,
      ).toISOString(),
    });
    await runOnce(baseOptions());
    expect(String((await readResult("e2")).error)).toMatch(/expired/);
  });

  test("a future createdAt doesn't extend a request's life", async () => {
    await writeRequest("e3", {
      id: "e3",
      action: "status",
      args: [],
      createdAt: new Date(Date.now() + 365 * DAY).toISOString(),
    });
    await ageRequest("e3", REQUEST_MAX_AGE_MS + 60_000);
    await runOnce(baseOptions());
    expect(String((await readResult("e3")).error)).toMatch(/expired/);
  });

  test("a request dated in the future by both createdAt and mtime is refused (re-review finding D)", async () => {
    const ahead = 10 * 60_000;
    await writeRequest("f1", {
      id: "f1",
      action: "status",
      args: [],
      createdAt: new Date(Date.now() + ahead).toISOString(),
    });
    await ageRequest("f1", -ahead);
    await runOnce(baseOptions());
    const result = await readResult("f1");
    expect(String(result.error)).toMatch(/^refused: future-dated/);
    expect(existsSync(path.join(bridgeDir, "out", "f1", "stdout.txt"))).toBe(
      false,
    );
  });

  test.each([
    [{ createdAt: 0, mtime: 0 }, "fresh"],
    [{ createdAt: -REQUEST_MAX_AGE_MS - 1, mtime: 0 }, "expired"],
    [{ createdAt: 0, mtime: -REQUEST_MAX_AGE_MS - 1 }, "expired"],
    [
      { createdAt: FUTURE_SKEW_MS + 1, mtime: FUTURE_SKEW_MS + 1 },
      "future-dated",
    ],
    [
      { createdAt: FUTURE_SKEW_MS - 1000, mtime: FUTURE_SKEW_MS - 1000 },
      "fresh",
    ],
    [{ createdAt: 365 * DAY, mtime: 0 }, "fresh"],
    [{ createdAt: Number.NaN, mtime: 0 }, "fresh"],
    [{ createdAt: Number.NaN, mtime: -REQUEST_MAX_AGE_MS - 1 }, "expired"],
  ])("requestAge(%j) → %s", ({ createdAt, mtime }, verdict) => {
    const now = 1_800_000_000_000;
    expect(
      requestAge({
        createdAtMs: now + createdAt,
        mtimeMs: now + mtime,
        now,
      }).verdict,
    ).toBe(verdict);
  });

  test("a request within the window runs", async () => {
    await writeRequest("e4", { id: "e4", action: "status", args: [] });
    await ageRequest("e4", REQUEST_MAX_AGE_MS - 60_000);
    await runOnce(baseOptions());
    expect(await readResult("e4")).toMatchObject({ exitCode: 0, error: null });
  });
});

describe.runIf(process.platform === "win32")(
  "a request that can't be claimed (re-review finding A)",
  () => {
    test("ends the run after one claim failure instead of looping", async () => {
      await writeRequest("held1", { id: "held1", action: "status", args: [] });
      await writeRequest("next1", { id: "next1", action: "status", args: [] });
      await ageRequest("held1", 30_000); // the older one: picked first
      const release = await holdFile(
        path.join(bridgeDir, "requests", "held1.json"),
      );
      let outcome: Awaited<ReturnType<typeof runOnce>>;
      const started = Date.now();
      try {
        outcome = await runOnce(baseOptions({ claimRetryMs: 500 }));
      } finally {
        await release();
      }
      // Bounded: the retry window plus a little, not until the hold ends.
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(outcome.processed).toBeNull();
      const failures = (await readRunsLog()).filter(
        (e) => e.event === "claim-failed",
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ id: "held1", stopped: true });
      // Nothing else ran in that run, the lock is released, and the held
      // request is still pending for a later run.
      expect(existsSync(path.join(bridgeDir, "out", "next1"))).toBe(false);
      expect(existsSync(path.join(bridgeDir, "out", "held1"))).toBe(false);
      expect(existsSync(path.join(bridgeDir, "runner.lock"))).toBe(false);
      expect(existsSync(path.join(bridgeDir, "requests", "held1.json"))).toBe(
        true,
      );
    });

    test("a brief hold (an antivirus scan) is waited out and the request runs (second re-review 1)", async () => {
      await writeRequest("held2", { id: "held2", action: "status", args: [] });
      const release = await holdFile(
        path.join(bridgeDir, "requests", "held2.json"),
      );
      const released = new Promise<void>((resolve) =>
        setTimeout(() => void release().then(resolve), 400),
      );
      const outcome = await runOnce(baseOptions({ claimRetryMs: 5_000 }));
      await released;
      expect(outcome.processed).toBe("held2");
      expect(await readResult("held2")).toMatchObject({
        exitCode: 0,
        error: null,
      });
      expect(
        (await readRunsLog()).some((e) => e.event === "claim-failed"),
      ).toBe(false);
    });
  },
);

describe("lock", () => {
  const lockPath = () => path.join(bridgeDir, "runner.lock");

  test("a live, fresh lock: the request gets a busy result", async () => {
    await writeFile(
      lockPath(),
      JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
    );
    await writeRequest("l1", { id: "l1", action: "status", args: [] });
    await runOnce(baseOptions());
    expect(String((await readResult("l1")).error)).toMatch(/another run/);
    expect(existsSync(path.join(bridgeDir, "out", "l1", "stdout.txt"))).toBe(
      false,
    );
    // The other run's lock is left alone.
    expect(existsSync(lockPath())).toBe(true);
  });

  test("a lock whose pid is gone is stale and taken over", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(
      lockPath(),
      JSON.stringify({ pid: dead, at: new Date().toISOString() }),
    );
    await writeRequest("l2", { id: "l2", action: "status", args: [] });
    await runOnce(baseOptions());
    expect(await readResult("l2")).toMatchObject({ exitCode: 0, error: null });
    expect(existsSync(lockPath())).toBe(false);
    expect((await readRunsLog()).some((e) => e.event === "stale-lock")).toBe(
      true,
    );
  });

  test("a lock older than the stale age is taken over even with a live pid", async () => {
    await writeFile(
      lockPath(),
      JSON.stringify({
        pid: process.pid,
        at: new Date(Date.now() - LOCK_STALE_MS - 1000).toISOString(),
      }),
    );
    await writeRequest("l3", { id: "l3", action: "status", args: [] });
    await runOnce(baseOptions());
    expect(await readResult("l3")).toMatchObject({ exitCode: 0 });
  });

  test("an unreadable lock is judged by its mtime", async () => {
    await writeFile(lockPath(), "garbage");
    await writeRequest("l4", { id: "l4", action: "status", args: [] });
    await runOnce(baseOptions());
    expect(String((await readResult("l4")).error)).toMatch(/another run/);
  });

  test("the lock is released after a run", async () => {
    await writeRequest("l5", { id: "l5", action: "status", args: [] });
    await runOnce(baseOptions());
    expect(existsSync(lockPath())).toBe(false);
  });
});

describe("hash check (installed copy, run as the task runs it)", () => {
  async function install(): Promise<{ runner: string; sha256: string }> {
    return installRunner({ bridgeDir, sourceDir: here });
  }

  function runInstalled(runner: string, sha256: string) {
    return spawnSync(
      process.execPath,
      [
        runner,
        "--bridge-dir",
        bridgeDir,
        "--expect-sha256",
        sha256,
        "--homefleet-js",
        fakeHomefleet,
      ],
      { encoding: "utf8", env: { ...process.env, FAKE_EXIT: "0" } },
    );
  }

  test("install copies the runner and records its sha256", async () => {
    const { runner, sha256 } = await install();
    const bytes = await readFile(runner);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
    expect(
      (
        await readFile(path.join(bridgeDir, "bin", "runner.sha256"), "utf8")
      ).trim(),
    ).toBe(sha256);
    expect(bytes.equals(await readFile(runnerSource))).toBe(true);
  });

  test("the matching installed copy runs a request", async () => {
    const { runner, sha256 } = await install();
    await writeRequest("h1", { id: "h1", action: "status", args: [] });
    const proc = runInstalled(runner, sha256);
    expect(proc.status).toBe(0);
    expect(await readResult("h1")).toMatchObject({
      exitCode: 0,
      runnerSha256: sha256,
    });
  });

  test("an edited installed copy runs nothing but answers every pending request (review finding 3)", async () => {
    const { runner, sha256 } = await install();
    await writeFile(runner, `${await readFile(runner, "utf8")}\n// edited\n`);
    await writeRequest("h2", { id: "h2", action: "status", args: [] });
    await writeRequest("h3", { id: "h3", action: "status", args: [] });
    const proc = runInstalled(runner, sha256);
    expect(proc.status).not.toBe(0);
    expect(proc.stderr).toMatch(/sha256/);
    for (const id of ["h2", "h3"]) {
      const result = await readResult(id);
      expect(result.exitCode).toBeNull();
      expect(String(result.error)).toMatch(
        /^refused: runner sha256 .* does not match/,
      );
      // Nothing ran: the fake homefleet would have written stdout.txt.
      expect(existsSync(path.join(bridgeDir, "out", id, "stdout.txt"))).toBe(
        false,
      );
      expect(existsSync(path.join(bridgeDir, "requests", `${id}.json`))).toBe(
        false,
      );
    }
    expect((await readRunsLog()).some((e) => e.event === "refused")).toBe(true);
  });

  test("a usage error from the task is logged next to the installed runner (review finding 6)", async () => {
    const { runner } = await install();
    // What a trailing backslash used to produce: the quote swallowed and the
    // remaining flags shifted.
    const proc = spawnSync(
      process.execPath,
      [runner, `${bridgeDir}" --expect-sha256 abc --homefleet-js x`],
      { encoding: "utf8" },
    );
    expect(proc.status).toBe(2);
    const log = await readFile(
      path.join(bridgeDir, "bin", "runner-errors.log"),
      "utf8",
    );
    expect(log).toMatch(/usage error/);
    expect(log).toContain("--expect-sha256 abc");
  });

  test("a missing --expect-sha256 refuses to start", async () => {
    const { runner } = await install();
    const proc = spawnSync(
      process.execPath,
      [runner, "--bridge-dir", bridgeDir, "--homefleet-js", fakeHomefleet],
      { encoding: "utf8" },
    );
    expect(proc.status).not.toBe(0);
    expect(proc.stderr).toMatch(/--expect-sha256/);
  });
});

describe("resolveDataDir mirrors the daemon", () => {
  test.each([
    [{ HOMEFLEET_DATA_DIR: "X:\\custom" }, "win32"],
    [{ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32"],
    [{ LOCALAPPDATA: "" }, "win32"],
    [{}, "win32"],
    [{ HOMEFLEET_DATA_DIR: "" }, "linux"],
    [{}, "darwin"],
  ] as const)("%j on %s", (env, platform) => {
    expect(resolveDataDir(env, platform)).toBe(
      daemonResolveDataDir(env, platform),
    );
  });
});

describe("collect", () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = path.join(root, "data");
    await mkdir(path.join(dataDir, "upgrades", "releases", "abc123"), {
      recursive: true,
    });
  });

  test("reports prune lines, listings, and the upgrade files", async () => {
    await writeFile(
      path.join(dataDir, "homefleetd.err.log"),
      [
        "some unrelated line",
        "release cache pruned: removed 1 dirs, kept 0.8.1 (abc123)",
        "another line",
        "release cache not pruned: the release cache is busy",
        "could not remove deadbeef (EBUSY); it is kept until the next start",
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(dataDir, "upgrades", "rollout-status.json"),
      JSON.stringify({ state: "done" }),
    );
    await writeFile(path.join(dataDir, "upgrades", "updater.log"), "log");
    await writeFile(
      path.join(dataDir, "upgrades", "releases", "abc123", "x.tgz"),
      "",
    );

    const before = await readdir(dataDir, { recursive: true });
    const report = await collect(dataDir);
    expect(await readdir(dataDir, { recursive: true })).toEqual(before);

    expect(report.dataDir).toBe(dataDir);
    expect(report.pruneLines).toEqual([
      "release cache pruned: removed 1 dirs, kept 0.8.1 (abc123)",
      "release cache not pruned: the release cache is busy",
      "could not remove deadbeef (EBUSY); it is kept until the next start",
    ]);
    expect(
      (report.upgrades ?? []).map((e: { name: string }) => e.name).sort(),
    ).toEqual(["releases", "rollout-status.json", "updater.log"]);
    expect(report.releases).toEqual([
      expect.objectContaining({ name: "abc123", type: "dir" }),
    ]);
    expect(report.files).toEqual({
      "rollout-status.json": true,
      "updater.log": true,
      "upgrade-state.json": false,
    });
    expect(report.rolloutStatus).toEqual({ state: "done" });
    expect(report.upgradeState).toBeNull();
  });

  test("a missing data dir is reported, not thrown", async () => {
    const report = await collect(path.join(root, "nope"));
    expect(report.pruneLines).toEqual([]);
    expect(report.upgrades).toBeNull();
    expect(report.releases).toBeNull();
    expect(report.errLog).toMatch(/missing/);
  });

  test("an unparseable JSON file is returned as text", async () => {
    await writeFile(
      path.join(dataDir, "upgrades", "upgrade-state.json"),
      "{ torn",
    );
    const report = await collect(dataDir);
    expect(report.upgradeState).toEqual({ unparsed: "{ torn" });
  });

  test("runOnce collect resolves the data dir from the env and records the report", async () => {
    await writeRequest("c1", { id: "c1", action: "collect", args: [] });
    await runOnce(
      baseOptions({ env: { ...process.env, HOMEFLEET_DATA_DIR: dataDir } }),
    );
    const result = await readResult("c1");
    expect(result).toMatchObject({ exitCode: 0, error: null });
    expect((result.output as { dataDir: string }).dataDir).toBe(dataDir);
  });
});

describe("probe", () => {
  test("reports the package query and writes a marker under LOCALAPPDATA", async () => {
    const localAppData = path.join(root, "lad");
    await mkdir(localAppData);
    await writeRequest("p1", { id: "p1", action: "probe", args: [] });
    await runOnce(
      baseOptions({
        env: { ...process.env, LOCALAPPDATA: localAppData },
        packageQuery: async () => ({ code: 15700, packageFullName: null }),
      }),
    );
    const result = await readResult("p1");
    expect(result).toMatchObject({ exitCode: 0, error: null });
    const output = result.output as Record<string, unknown>;
    expect(output.inPackage).toBe(false);
    expect(output.packageIdentity).toBe(false);
    expect(output.appDataVirtualized).toBe(false);
    expect(output.getCurrentPackageFullNameCode).toBe(15700);
    const marker = String(output.markerPath);
    expect(marker.startsWith(path.join(localAppData, "homefleet-probe"))).toBe(
      true,
    );
    expect((await stat(marker)).isFile()).toBe(true);
  });

  test("a package name means in package", async () => {
    const localAppData = path.join(root, "lad");
    await mkdir(localAppData);
    await writeRequest("p2", { id: "p2", action: "probe", args: [] });
    await runOnce(
      baseOptions({
        env: { ...process.env, LOCALAPPDATA: localAppData },
        packageQuery: async () => ({
          code: 0,
          packageFullName: "Claude_1.0.0.0_x64__abc",
        }),
      }),
    );
    const output = (await readResult("p2")).output as Record<string, unknown>;
    expect(output.inPackage).toBe(true);
    expect(output.packageIdentity).toBe(true);
    expect(output.packageFullName).toBe("Claude_1.0.0.0_x64__abc");
  });

  test("no identity but a redirected marker still means in package", async () => {
    // What a Claude desktop shell looks like: 15700, yet the write lands in
    // the package LocalCache. Simulated: the "redirected" copy is
    // put there by the fake package query, before the marker is written.
    const localAppData = path.join(root, "lad");
    const redirected = path.join(
      localAppData,
      "Packages",
      "Claude_x",
      "LocalCache",
      "Local",
      "homefleet-probe",
    );
    await mkdir(redirected, { recursive: true });
    await writeRequest("p3", { id: "p3", action: "probe", args: [] });
    await runOnce(
      baseOptions({
        env: { ...process.env, LOCALAPPDATA: localAppData },
        packageQuery: async () => {
          await writeFile(path.join(redirected, "probe-p3.txt"), "");
          return { code: 15700, packageFullName: null };
        },
      }),
    );
    const output = (await readResult("p3")).output as Record<string, unknown>;
    expect(output.packageIdentity).toBe(false);
    expect(output.appDataVirtualized).toBe(true);
    expect(output.inPackage).toBe(true);
    expect(output.virtualizedCopies).toEqual([
      path.join(redirected, "probe-p3.txt"),
    ]);
    // In a package the marker proves nothing to Explorer: both copies go.
    expect(output.markerKept).toBe(false);
    expect(existsSync(path.join(redirected, "probe-p3.txt"))).toBe(false);
    expect(existsSync(String(output.markerPath))).toBe(false);
  });

  async function probeWith(
    id: string,
    localAppData: string,
  ): Promise<Record<string, unknown>> {
    await writeRequest(id, { id, action: "probe", args: [] });
    await runOnce(
      baseOptions({
        env: { ...process.env, LOCALAPPDATA: localAppData },
        packageQuery: async () => ({ code: 15700, packageFullName: null }),
      }),
    );
    return readResult(id);
  }

  test("an unreadable Packages dir fails the probe instead of passing it (review finding 5)", async () => {
    const localAppData = path.join(root, "lad");
    await mkdir(localAppData);
    // Packages exists but can't be listed (here: it is a file, ENOTDIR).
    await writeFile(path.join(localAppData, "Packages"), "");
    const result = await probeWith("p4", localAppData);
    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toMatch(/cannot tell whether/);
    const output = result.output as Record<string, unknown>;
    expect(output.inPackage).toBeNull();
    expect(output.appDataVirtualized).toBeNull();
  });

  test("a missing Packages dir means not redirected", async () => {
    const localAppData = path.join(root, "lad");
    await mkdir(localAppData);
    const result = await probeWith("p5", localAppData);
    expect(result).toMatchObject({ exitCode: 0, error: null });
    expect((result.output as Record<string, unknown>).inPackage).toBe(false);
  });

  test("a plain file inside Packages is not a package and is skipped", async () => {
    const localAppData = path.join(root, "lad");
    await mkdir(path.join(localAppData, "Packages"), { recursive: true });
    await writeFile(path.join(localAppData, "Packages", "stray.txt"), "");
    const result = await probeWith("p6", localAppData);
    expect(result).toMatchObject({ exitCode: 0, error: null });
    expect((result.output as Record<string, unknown>).inPackage).toBe(false);
  });

  test("outside a package the probe keeps its own marker and removes older ones (review finding 9)", async () => {
    const localAppData = path.join(root, "lad");
    const markerDir = path.join(localAppData, "homefleet-probe");
    await mkdir(markerDir, { recursive: true });
    await writeFile(path.join(markerDir, "probe-older.txt"), "");
    await writeFile(path.join(markerDir, "keep-me.txt"), "");
    const result = await probeWith("p7", localAppData);
    const output = result.output as Record<string, unknown>;
    expect(output.markerKept).toBe(true);
    expect((await readdir(markerDir)).sort()).toEqual([
      "keep-me.txt",
      "probe-p7.txt",
    ]);
  });

  test.runIf(process.platform === "win32")(
    "the real package query answers with a known code",
    async () => {
      const { queryPackage } = await import("./runner.mjs");
      const answer = await queryPackage();
      // 15700 without package identity (also from a Claude desktop shell,
      // whose AppData is redirected anyway); 0 with one.
      expect([0, 15700]).toContain(answer.code);
    },
  );
});

describe("CLI", () => {
  test("rejects an unknown flag", () => {
    const proc = spawnSync(process.execPath, [runnerSource, "--shell", "x"], {
      encoding: "utf8",
    });
    expect(proc.status).toBe(2);
  });

  test("--print-sha256 prints the file's own hash", async () => {
    const out = execFileSync(
      process.execPath,
      [runnerSource, "--print-sha256"],
      { encoding: "utf8" },
    ).trim();
    expect(out).toBe(
      createHash("sha256")
        .update(await readFile(runnerSource))
        .digest("hex"),
    );
  });
});
