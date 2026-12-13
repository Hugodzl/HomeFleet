/**
 * The agent-side trigger helper, with a fake `schtasks` that runs the
 * runner in-process against a temp bridge dir. No scheduled task is used.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ROLLOUT_TIMEOUT_NOTE, runOnce } from "./runner.mjs";
import { formatDone, newRequestId, parseCli, trigger } from "./trigger.mjs";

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

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A fake `schtasks /Run`: starts the runner without waiting for it. */
function fakeTask(calls: string[]) {
  return (taskName: string) => {
    calls.push(taskName);
    void runOnce({
      bridgeDir,
      homefleetJs: fakeHomefleet,
      skipHashCheck: true,
    });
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

  test("a failed schtasks deletes the request so it can't run later", async () => {
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      runTask: () => ({ ok: false, output: "ERROR: task not found" }),
    });
    expect(outcome.status).toBe("trigger-failed");
    expect(outcome.message).toMatch(/task not found/);
    expect(await readdir(path.join(bridgeDir, "requests"))).toEqual([]);
  });

  test("a timeout with the request never taken deletes it", async () => {
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      runTask: () => ({ ok: true, output: "SUCCESS" }),
      timeoutMs: 100,
      pollMs: 20,
    });
    expect(outcome.status).toBe("timeout");
    expect(outcome.message).toMatch(/never took/);
    expect(await readdir(path.join(bridgeDir, "requests"))).toEqual([]);
  });

  test("a timeout after the request was taken keeps it and says so", async () => {
    const id = "taken-1";
    const outcome = await trigger({
      bridgeDir,
      action: "status",
      id,
      runTask: () => {
        // Claimed by a runner that hasn't finished.
        void mkdir(path.join(bridgeDir, "out", id), { recursive: true });
        return { ok: true, output: "SUCCESS" };
      },
      timeoutMs: 150,
      pollMs: 20,
    });
    expect(outcome.status).toBe("timeout");
    expect(outcome.message).toMatch(/has not finished/);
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
