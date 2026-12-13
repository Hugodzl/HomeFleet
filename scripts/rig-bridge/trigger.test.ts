/**
 * The agent-side trigger helper, with a fake `schtasks` that runs the
 * runner in-process against a temp bridge dir. No scheduled task is used.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ROLLOUT_TIMEOUT_NOTE, runOnce } from "./runner.mjs";
import { holdFile } from "./test-helpers.js";
import {
  cancelRequest,
  formatDone,
  newRequestId,
  parseCli,
  trigger,
} from "./trigger.mjs";

let root: string;
let bridgeDir: string;
let fakeHomefleet: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "rig-trigger-"));
  bridgeDir = path.join(root, "bridge");
  await mkdir(bridgeDir);
  fakeHomefleet = path.join(root, "fake-homefleet.mjs");
  await writeFile(
    fakeHomefleet,
    'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");',
  );
});

/** Runners the tests started; awaited so none outlives its test. */
let runners: Promise<unknown>[] = [];

function startRunner(): Promise<unknown> {
  const run = runOnce({
    bridgeDir,
    homefleetJs: fakeHomefleet,
    skipHashCheck: true,
  });
  runners.push(run);
  return run;
}

afterEach(async () => {
  await Promise.allSettled(runners);
  runners = [];
  await rm(root, { recursive: true, force: true });
});

/** The request files still waiting in requests\\. */
function pendingFiles(): string[] {
  const dir = path.join(bridgeDir, "requests");
  return existsSync(dir)
    ? readdirSync(dir).filter((name) => name.endsWith(".json"))
    : [];
}

function cancelledFile(id: string): string {
  return path.join(bridgeDir, "requests", "cancelled", `${id}.json`);
}

/** A fake `schtasks /Run`: starts the runner without waiting for it. */
function fakeTask(calls: string[]) {
  return (taskName: string) => {
    calls.push(taskName);
    void startRunner();
    return { ok: true, output: "SUCCESS" };
  };
}

describe("trigger", () => {
  test("writes a request, runs the task and returns the result", async () => {
    const calls: string[] = [];
    const outcome = await trigger({
      bridgeDir,
      action: "fleet-upgrade-candidate",
      args: ["v0.8.1-rc.1"],
      runTask: fakeTask(calls),
      pollMs: 20,
      timeoutMs: 10_000,
    });
    expect(calls).toEqual(["HomeFleet Rig Bridge"]);
    expect(outcome.status).toBe("done");
    expect(outcome.result).toMatchObject({
      action: "fleet-upgrade-candidate",
      exitCode: 0,
      error: null,
    });
    expect(JSON.parse(String(outcome.stdout))).toEqual([
      "fleet",
      "upgrade",
      "--candidate",
      "v0.8.1-rc.1",
    ]);
  });

  test("refuses an invalid request locally and writes nothing", async () => {
    const calls: string[] = [];
    const outcome = await trigger({
      bridgeDir,
      action: "fleet-upgrade-candidate",
      args: ["v0.8.1 & calc"],
      runTask: fakeTask(calls),
    });
    expect(outcome.status).toBe("refused-locally");
    expect(calls).toEqual([]);
    expect(existsSync(path.join(bridgeDir, "requests"))).toBe(false);
  });

  test("a failed schtasks cancels the request so it can't run later", async () => {
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      id: "f1",
      runTask: () => ({ ok: false, output: "ERROR: task not found" }),
    });
    expect(outcome.status).toBe("trigger-failed");
    expect(outcome.message).toMatch(/task not found/);
    expect(pendingFiles()).toEqual([]);
    expect(existsSync(cancelledFile("f1"))).toBe(true);
  });

  test("a request the task never picks up is cancelled at the pickup timeout", async () => {
    // What IgnoreNew does to a schtasks /Run during a run: exit 0, no run.
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      id: "n1",
      runTask: () => ({ ok: true, output: "SUCCESS" }),
      pickupTimeoutMs: 100,
      timeoutMs: 10_000,
      pollMs: 20,
    });
    expect(outcome.status).toBe("cancelled");
    expect(outcome.message).toMatch(/never picked up/);
    expect(pendingFiles()).toEqual([]);
    expect(existsSync(cancelledFile("n1"))).toBe(true);
  });

  test("a runner that claims the request first wins the cancel race, and the trigger keeps waiting (review finding 4)", async () => {
    const id = "race-1";
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      id,
      runTask: () => {
        // A runner claims at once but finishes only after the pickup timeout.
        const outDir = path.join(bridgeDir, "out", id);
        mkdirSync(outDir, { recursive: true });
        renameSync(
          path.join(bridgeDir, "requests", `${id}.json`),
          path.join(outDir, "request.json"),
        );
        setTimeout(() => {
          writeFileSync(
            path.join(outDir, "result.json"),
            JSON.stringify({ id, exitCode: 0, error: null, note: null }),
          );
        }, 250);
        return { ok: true, output: "SUCCESS" };
      },
      pickupTimeoutMs: 50,
      timeoutMs: 10_000,
      pollMs: 20,
    });
    expect(outcome.status).toBe("done");
    expect(outcome.result).toMatchObject({ id, exitCode: 0 });
    expect(existsSync(cancelledFile(id))).toBe(false);
  });

  test("the cancel never reports 'cancelled' for a request the real runner took", async () => {
    // The real runner, started late (after the pickup timeout): whichever
    // rename wins, the outcome and the files agree.
    let runner: Promise<unknown> | undefined;
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      id: "race-2",
      runTask: () => {
        runner = new Promise((resolve) =>
          setTimeout(() => resolve(startRunner()), 60),
        );
        return { ok: true, output: "SUCCESS" };
      },
      pickupTimeoutMs: 60,
      timeoutMs: 10_000,
      pollMs: 10,
    });
    // The runner may still be cleaning up after losing the race: wait for
    // it before looking at the files (second re-review 2).
    await runner;
    if (outcome.status === "cancelled") {
      expect(existsSync(cancelledFile("race-2"))).toBe(true);
      expect(existsSync(path.join(bridgeDir, "out", "race-2"))).toBe(false);
    } else {
      expect(outcome.status).toBe("done");
      expect(existsSync(cancelledFile("race-2"))).toBe(false);
    }
  });

  test("a request another trigger's sweep moved away is reported cancelled, not taken (second re-review 3)", async () => {
    const id = "swept-away";
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      id,
      runTask: () => {
        // Another trigger's sweep got there first.
        const cancelled = path.join(bridgeDir, "requests", "cancelled");
        mkdirSync(cancelled, { recursive: true });
        renameSync(
          path.join(bridgeDir, "requests", `${id}.json`),
          path.join(cancelled, `${id}.json`),
        );
        return { ok: true, output: "SUCCESS" };
      },
      pickupTimeoutMs: 50,
      timeoutMs: 3_000,
      pollMs: 20,
    });
    expect(outcome.status).toBe("cancelled");
  });

  test("cancelRequest reads a file already in cancelled\\ as cancelled", async () => {
    const requests = path.join(bridgeDir, "requests");
    mkdirSync(path.join(requests, "cancelled"), { recursive: true });
    writeFileSync(path.join(requests, "cancelled", "gone-1.json"), "{}");
    expect(await cancelRequest(requests, "gone-1.json")).toEqual({
      outcome: "cancelled",
    });
    expect(await cancelRequest(requests, "never-1.json")).toEqual({
      outcome: "claimed",
    });
  });

  test("a timeout after the request was taken keeps it and says so", async () => {
    const id = "taken-1";
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      id,
      runTask: () => {
        // Claimed by a runner that hasn't finished.
        const outDir = path.join(bridgeDir, "out", id);
        mkdirSync(outDir, { recursive: true });
        renameSync(
          path.join(bridgeDir, "requests", `${id}.json`),
          path.join(outDir, "request.json"),
        );
        return { ok: true, output: "SUCCESS" };
      },
      pickupTimeoutMs: 50,
      timeoutMs: 200,
      pollMs: 20,
    });
    expect(outcome.status).toBe("timeout");
    expect(outcome.message).toMatch(/has not finished/);
  });

  test("a held runner.lock fails at once as busy and writes nothing (review finding 2)", async () => {
    await writeFile(
      path.join(bridgeDir, "runner.lock"),
      JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
    );
    const calls: string[] = [];
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      runTask: fakeTask(calls),
    });
    expect(outcome.status).toBe("busy");
    expect(outcome.message).toMatch(/another run/);
    expect(calls).toEqual([]);
    expect(pendingFiles()).toEqual([]);
  });

  test("a stale runner.lock doesn't block the trigger", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(
      path.join(bridgeDir, "runner.lock"),
      JSON.stringify({ pid: dead, at: new Date().toISOString() }),
    );
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      runTask: fakeTask([]),
      pollMs: 20,
      timeoutMs: 10_000,
    });
    expect(outcome.status).toBe("done");
  });

  test("refuses to send while another request is pending (review finding 1)", async () => {
    await mkdir(path.join(bridgeDir, "requests"), { recursive: true });
    const left = path.join(bridgeDir, "requests", "left-behind.json");
    await writeFile(left, "{}");
    const calls: string[] = [];
    const outcome = await trigger({
      bridgeDir,
      action: "probe",
      runTask: fakeTask(calls),
    });
    expect(outcome.status).toBe("pending-requests");
    expect(outcome.message).toMatch(/left-behind/);
    expect(calls).toEqual([]);
    expect(pendingFiles()).toEqual(["left-behind.json"]);
  });

  async function leaveRequest(
    name: string,
    body: unknown,
    mtimeOffsetMs = 0,
  ): Promise<string> {
    const dir = path.join(bridgeDir, "requests");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, name);
    await writeFile(file, JSON.stringify(body));
    const t = new Date(Date.now() + mtimeOffsetMs);
    await utimes(file, t, t);
    return file;
  }

  test("an expired leftover request is cancelled and the new one is sent (re-review finding B)", async () => {
    // A trigger killed after writing its request, before the task ran.
    await leaveRequest(
      "left-1.json",
      {
        id: "left-1",
        action: "fleet-upgrade-candidate",
        args: ["v0.8.1-rc.1"],
        createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      },
      -10 * 60_000,
    );
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      runTask: fakeTask([]),
      pollMs: 20,
      timeoutMs: 10_000,
    });
    expect(outcome.status).toBe("done");
    expect(outcome.result).toMatchObject({ action: "status", exitCode: 0 });
    expect(outcome.swept).toEqual([
      expect.objectContaining({ file: "left-1.json", reason: "expired" }),
    ]);
    expect(existsSync(cancelledFile("left-1"))).toBe(true);
    expect(existsSync(path.join(bridgeDir, "out", "left-1"))).toBe(false);
  });

  test.each([
    ["bad name.json", { id: "bad name" }, 0, "invalid id"],
    [
      "future-1.json",
      {
        id: "future-1",
        action: "status",
        args: [],
        createdAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
      10 * 60_000,
      "future-dated",
    ],
    ["old-garbage.json", "not json", -10 * 60_000, "expired"],
  ])("a leftover %s is cancelled (%s)", async (name, body, offset, reason) => {
    await leaveRequest(name, body, offset);
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      runTask: fakeTask([]),
      pollMs: 20,
      timeoutMs: 10_000,
    });
    expect(outcome.status).toBe("done");
    expect(outcome.swept).toEqual([
      expect.objectContaining({ file: name, reason }),
    ]);
    expect(
      existsSync(path.join(bridgeDir, "requests", "cancelled", name)),
    ).toBe(true);
  });

  test("a fresh pending request still blocks, and the message names it", async () => {
    await leaveRequest("fresh-1.json", {
      id: "fresh-1",
      action: "status",
      args: [],
      createdAt: new Date().toISOString(),
    });
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      runTask: fakeTask([]),
    });
    expect(outcome.status).toBe("pending-requests");
    expect(outcome.message).toMatch(/fresh-1\.json \(fresh, \d+ s old/);
    expect(outcome.message).not.toMatch(/next run refuses/);
    expect(pendingFiles()).toEqual(["fresh-1.json"]);
  });

  test("the request carries a createdAt", async () => {
    let seen: Record<string, unknown> | undefined;
    await trigger({
      bridgeDir,
      action: "status",
      id: "c1",
      runTask: () => {
        seen = JSON.parse(
          readFileSync(path.join(bridgeDir, "requests", "c1.json"), "utf8"),
        );
        return { ok: false, output: "stop here" };
      },
    });
    expect(Date.now() - Date.parse(String(seen?.createdAt))).toBeLessThan(
      10_000,
    );
  });
});

describe("ids and CLI", () => {
  test("generated ids are valid and unique", async () => {
    const { ID_PATTERN } = await import("./runner.mjs");
    const a = newRequestId();
    const b = newRequestId();
    expect(a).toMatch(ID_PATTERN);
    expect(a).not.toBe(b);
  });

  test("parseCli", () => {
    expect(
      parseCli([
        "fleet-upgrade-candidate",
        "v0.8.1-rc.1",
        "--timeout-s",
        "60",
        "--bridge-dir",
        "X:\\b",
      ]),
    ).toEqual({
      action: "fleet-upgrade-candidate",
      args: ["v0.8.1-rc.1"],
      timeoutMs: 60_000,
      bridgeDir: "X:\\b",
    });
    expect(parseCli([])).toBeNull();
    expect(parseCli(["status", "--timeout-s", "-1"])).toBeNull();
  });
});

describe("formatDone", () => {
  const base = {
    status: "done" as const,
    id: "x",
    stdout: "out\n",
    stderr: null,
  };

  test("a timed-out rollout exits 4 and prints the note last, on stderr", () => {
    const shown = formatDone({
      ...base,
      result: {
        exitCode: null,
        timedOut: true,
        error: "timed out after 300 ms; the homefleet CLI was killed",
        note: ROLLOUT_TIMEOUT_NOTE,
      },
    });
    expect(shown.exitCode).toBe(4);
    expect(shown.stderr).toMatch(/^\nOUTCOME UNKNOWN \(timed out\): /);
    expect(shown.stderr).toContain(ROLLOUT_TIMEOUT_NOTE);
    expect(shown.stdout).toContain('"timedOut": true');
  });

  test("success exits 0, a failure 1, without a note", () => {
    expect(
      formatDone({ ...base, result: { exitCode: 0, error: null, note: null } }),
    ).toMatchObject({ exitCode: 0, stderr: "" });
    expect(
      formatDone({ ...base, result: { exitCode: 2, error: null, note: null } }),
    ).toMatchObject({ exitCode: 1, stderr: "" });
  });
});

describe.runIf(process.platform === "win32")(
  "a cancel that hits a held file (re-review finding C)",
  () => {
    test("retries, then reports cancel-failed (may still run), never 'failed'", async () => {
      let release: (() => Promise<void>) | undefined;
      try {
        const outcome = await trigger({
          bridgeDir,
          action: "status",
          id: "busy-1",
          runTask: async () => {
            // The task "started" (exit 0) but never claims; someone holds the file.
            release = await holdFile(
              path.join(bridgeDir, "requests", "busy-1.json"),
            );
            return { ok: true, output: "SUCCESS" };
          },
          pickupTimeoutMs: 50,
          cancelRetryMs: 300,
          expiryMs: 1_500,
          pollMs: 20,
          timeoutMs: 10_000,
        });
        expect(outcome.status).toBe("cancel-failed");
        expect(outcome.message).toMatch(/may still run/);
        expect(outcome.message).toMatch(/out[\\/]busy-1/);
        // Still pending: nothing claimed it, nothing moved it.
        expect(pendingFiles()).toEqual(["busy-1.json"]);
      } finally {
        await release?.();
      }
    });

    test("a hold released during the retries still cancels", async () => {
      const outcome = await trigger({
        bridgeDir,
        action: "status",
        id: "busy-2",
        runTask: async () => {
          const release = await holdFile(
            path.join(bridgeDir, "requests", "busy-2.json"),
          );
          setTimeout(() => void release(), 300);
          return { ok: true, output: "SUCCESS" };
        },
        pickupTimeoutMs: 50,
        cancelRetryMs: 5_000,
        pollMs: 20,
        timeoutMs: 10_000,
      });
      expect(outcome.status).toBe("cancelled");
      expect(existsSync(cancelledFile("busy-2"))).toBe(true);
    });

    test("the sweep leaves a held leftover pending, so it still blocks", async () => {
      const file = path.join(bridgeDir, "requests", "held-left.json");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "{}");
      const old = new Date(Date.now() - 10 * 60_000);
      await utimes(file, old, old);
      const release = await holdFile(file);
      try {
        const outcome = await trigger({
          bridgeDir,
          action: "status",
          runTask: fakeTask([]),
          cancelRetryMs: 200,
        });
        expect(outcome.status).toBe("pending-requests");
        // Named with its real reason, not as a fresh request (second re-review 4).
        expect(outcome.message).toMatch(
          /held-left\.json \(expired, but another process holds it/,
        );
        expect(outcome.message).not.toMatch(/less than/);
      } finally {
        await release();
      }
    });
  },
);
