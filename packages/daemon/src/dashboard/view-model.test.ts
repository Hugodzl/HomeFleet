import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { ControlJobs, ControlStatus } from "../control/control-server.js";
import type { NodeDirectoryEntry } from "../mcp/node-directory.js";
import {
  COLUMNS,
  checkSummary,
  compareVersions,
  confirmSummary,
  currentRollout,
  fleetRows,
  fleetSummary,
  HELP,
  helpText,
  jobRows,
  jobStatusKind,
  modelChips,
  progressTitle,
  relativeTime,
  reloadDecision,
  renderErrorText,
  renderIsolated,
  restartBannerState,
  rolloutSteps,
  selfUpgrade,
  shortId,
  shouldKeepWatching,
  startOutcome,
  statusPills,
  stepKind,
  upgradeBanner,
  versionParts,
} from "./assets/view-model.js";

const SELF: ControlStatus = {
  deviceId: "a".repeat(64),
  name: "laptop",
  platform: "win32",
  daemonVersion: "0.3.1",
  protocolVersion: "0.3.0",
  hfpPort: 56370,
  mcpPort: 56372,
  controlPort: 56373,
  roles: ["execution"],
  executors: ["command", "agent"],
  models: [
    { id: "qwen3.5:4b", label: "Qwen 4B", status: "ok" },
    { id: "bare" },
  ],
  activeJobs: 1,
  maxConcurrentJobs: 2,
};

describe("formatting helpers", () => {
  test("shortId truncates long ids with an ellipsis and leaves short ones", () => {
    expect(shortId("a".repeat(64))).toBe(`${"a".repeat(12)}…`);
    expect(shortId("abc")).toBe("abc");
  });

  test("relativeTime buckets seconds/minutes/hours/days; undefined is a dash", () => {
    const now = 1_000_000_000;
    expect(relativeTime(undefined, now)).toBe("—");
    expect(relativeTime(now - 5_000, now)).toBe("5s ago");
    expect(relativeTime(now - 3 * 60_000, now)).toBe("3m ago");
    expect(relativeTime(now - 2 * 3_600_000, now)).toBe("2h ago");
    expect(relativeTime(now - 3 * 86_400_000, now)).toBe("3d ago");
    expect(relativeTime(now + 5_000, now)).toBe("0s ago"); // clock skew clamps
  });
});

function fleetPeer(
  over: {
    name?: string;
    reachable?: boolean;
    version?: string;
    models?: Array<{ id: string; label?: string; status?: string }>;
    activeJobs?: number;
    releaseSha256?: string;
    allowRemote?: boolean;
    deviceId?: string;
  } = {},
): NodeDirectoryEntry {
  const deviceId = over.deviceId ?? "b".repeat(64);
  const name = over.name ?? "tower";
  if (over.reachable === false) {
    return { deviceId, name, reachable: false };
  }
  return {
    deviceId,
    name,
    host: "192.168.68.73",
    port: 56370,
    reachable: true,
    nodeInfo: {
      deviceId,
      name,
      daemonVersion: over.version ?? "0.3.1",
      protocolVersion: "0.3.0",
      platform: "win32",
      roles: ["inference"],
      executors: ["command", "agent"],
      models: over.models ?? [{ id: "qwen3.6-35b-a3b" }],
      hardware: { cpu: "Ryzen", ramBytes: 1, gpus: [] },
      maxConcurrentJobs: 2,
      activeJobs: over.activeJobs ?? 0,
      upgrade: { allowRemote: over.allowRemote ?? true },
      ...(over.releaseSha256 !== undefined
        ? { releaseSha256: over.releaseSha256 }
        : {}),
    },
  } as NodeDirectoryEntry;
}

describe("fleetRows", () => {
  test("this node comes first and has the same shape as a peer", () => {
    const rows = fleetRows(SELF, [fleetPeer()]);
    expect(rows.map((r) => r.isSelf)).toEqual([true, false]);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
      Object.keys(rows[1] ?? {}).sort(),
    );
    expect(rows[0]).toMatchObject({
      key: "a".repeat(64),
      name: "laptop",
      online: true,
      activeJobs: 1,
      maxJobs: 2,
      version: "0.3.1",
      detail: "win32 · HFP 56370 · MCP 56372 · control 56373",
      models: SELF.models,
    });
  });

  test("a peer keeps its full device ID off the row text and its address as detail", () => {
    const row = fleetRows(SELF, [fleetPeer()])[1];
    expect(row).toMatchObject({
      fullId: "b".repeat(64),
      name: "tower",
      detail: "192.168.68.73:56370",
      version: "0.3.1",
      skew: false,
      executors: "command, agent",
    });
  });

  test("an unreachable peer is offline with dashes, no models, no jobs", () => {
    const row = fleetRows(SELF, [fleetPeer({ reachable: false })])[1];
    expect(row).toMatchObject({
      online: false,
      version: "—",
      models: [],
      activeJobs: 0,
      detail: "—",
      skew: false,
      pills: [{ kind: "offline", text: "offline" }],
    });
  });

  test("skew is set when a peer's version differs from ours", () => {
    expect(fleetRows(SELF, [fleetPeer({ version: "0.3.0" })])[1]?.skew).toBe(
      true,
    );
  });

  test("release hash is the first 12 hex chars, or empty", () => {
    const SHA = "abcdef012345".padEnd(64, "9");
    expect(
      fleetRows(SELF, [fleetPeer({ releaseSha256: SHA })])[1]?.release,
    ).toBe("abcdef012345");
    expect(fleetRows(SELF, [fleetPeer()])[1]?.release).toBe("");
    expect(fleetRows({ ...SELF, releaseSha256: SHA }, [])[0]?.release).toBe(
      "abcdef012345",
    );
  });

  test("upgrade target rides only on rows that can take it", () => {
    const status = { ...SELF, availableUpgrade: "0.4.0" };
    const rows = fleetRows(status, [
      fleetPeer({ version: "0.3.0" }),
      fleetPeer({ name: "off", reachable: false, deviceId: "c".repeat(64) }),
    ]);
    expect(rows.map((r) => r.upgradeTarget)).toEqual([
      "0.4.0",
      "0.4.0",
      undefined,
    ]);
  });
});

describe("statusPills", () => {
  const pills = (
    online: boolean,
    activeJobs: number,
    models: Array<{ status?: string }> = [],
  ) => statusPills({ online, activeJobs, maxJobs: 2, models });

  test("idle, busy ('N of M busy') and offline all carry text", () => {
    expect(pills(true, 0)).toEqual([
      { kind: "ok", text: "idle · up to 2 jobs" },
    ]);
    expect(pills(true, 1)).toEqual([{ kind: "busy", text: "1 of 2 busy" }]);
    expect(pills(true, 2)).toEqual([{ kind: "busy", text: "2 of 2 busy" }]);
    expect(pills(false, 0)).toEqual([{ kind: "offline", text: "offline" }]);
  });

  test("model servers that are down or drifted add a warn pill with text", () => {
    expect(
      pills(true, 0, [
        { status: "ok" },
        { status: "unreachable" },
        { status: "unreachable" },
        { status: "not_served" },
        {},
      ]),
    ).toEqual([
      { kind: "ok", text: "idle · up to 2 jobs" },
      { kind: "warn", text: "2 models unreachable" },
      { kind: "warn", text: "1 model not served" },
    ]);
  });

  test("an offline node shows no model pills (its catalog is unknown)", () => {
    expect(pills(false, 0, [{ status: "unreachable" }])).toEqual([
      { kind: "offline", text: "offline" },
    ]);
  });
});

describe("versionParts", () => {
  const parts = (skew: boolean, eligible: boolean, upgradeTarget?: string) =>
    versionParts({
      version: "0.5.2",
      skew,
      upgrade: { eligible },
      ...(upgradeTarget !== undefined ? { upgradeTarget } : {}),
    });

  test("the version, the arrow target and the warning are separate fields", () => {
    expect(parts(true, true, "0.6.1")).toEqual({
      version: "0.5.2",
      target: "0.6.1",
      warn: undefined,
    });
    expect(parts(true, false)).toEqual({
      version: "0.5.2",
      target: undefined,
      warn: "differs from ours",
    });
    expect(parts(false, false)).toEqual({
      version: "0.5.2",
      target: undefined,
      warn: undefined,
    });
  });

  test("the arrow wins over the warning when the node can take the upgrade", () => {
    expect(parts(true, true, "0.6.1").warn).toBeUndefined();
    // Eligible but no target known: never invent an arrow.
    expect(parts(false, true).target).toBeUndefined();
  });
});

describe("modelChips", () => {
  const models = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `model-${i + 1}` }));

  test("three or fewer models: all chips, no expander", () => {
    for (const n of [0, 1, 3]) {
      const view = modelChips(models(n), false);
      expect(view.chips).toHaveLength(n);
      expect(view).toMatchObject({ canExpand: false, hidden: 0 });
      expect(modelChips(models(n), true).expanded).toBe(false);
    }
  });

  test("collapsed: the first three in the node's own order plus a hidden count", () => {
    const view = modelChips(models(6), false);
    expect(view.chips.map((c) => c.id)).toEqual([
      "model-1",
      "model-2",
      "model-3",
    ]);
    expect(view).toMatchObject({
      total: 6,
      canExpand: true,
      expanded: false,
      hidden: 3,
      summary: "6 models",
    });
  });

  test("expanded: every chip, nothing hidden", () => {
    const view = modelChips(models(6), true);
    expect(view.chips.map((c) => c.id)).toEqual(models(6).map((m) => m.id));
    expect(view).toMatchObject({
      expanded: true,
      hidden: 0,
      summary: "6 models",
    });
  });

  test("a non-ok catalog status is spelled out on the chip", () => {
    const view = modelChips(
      [
        { id: "a", status: "ok" },
        { id: "b", status: "not_served" },
        { id: "c", status: "unreachable", label: "Big C" },
        { id: "d" },
      ],
      true,
    );
    expect(view.chips.map((c) => [c.warn, c.note])).toEqual([
      [false, ""],
      [true, "not served"],
      [true, "unreachable"],
      [false, ""],
    ]);
    expect(view.chips[2]?.title).toBe("Big C (c)");
    expect(view.chips[0]?.title).toBe("a");
  });

  test("a single model is '1 model'", () => {
    expect(modelChips(models(1), false).summary).toBe("1 model");
  });
});

describe("fleetSummary and upgradeBanner", () => {
  test("counts online and offline nodes (this one included) and running jobs", () => {
    const rows = fleetRows(SELF, [
      fleetPeer({ activeJobs: 2 }),
      fleetPeer({ reachable: false, deviceId: "c".repeat(64), name: "off" }),
    ]);
    expect(fleetSummary(rows)).toEqual({ online: 2, offline: 1, jobs: 3 });
  });

  test("the banner names the target, who can take it, and why the rest cannot", () => {
    const status = {
      ...SELF,
      daemonVersion: "0.8.1",
      availableUpgrade: "0.8.2",
    };
    const rows = fleetRows(status, [
      fleetPeer({ version: "0.8.1" }),
      fleetPeer({ reachable: false, deviceId: "c".repeat(64), name: "off" }),
    ]);
    expect(upgradeBanner(rows, "0.8.2")).toEqual({
      target: "0.8.2",
      eligible: 2,
      total: 3,
      text: "v0.8.2 available, 2 of 3 nodes can take it (1 offline)",
    });
  });

  test("everyone eligible: no parenthesis; one node: singular", () => {
    const status = {
      ...SELF,
      daemonVersion: "0.8.1",
      availableUpgrade: "0.8.2",
    };
    expect(upgradeBanner(fleetRows(status, []), "0.8.2")?.text).toBe(
      "v0.8.2 available, 1 of 1 node can take it",
    );
    expect(
      upgradeBanner(
        fleetRows(status, [fleetPeer({ version: "0.8.1" })]),
        "0.8.2",
      )?.text,
    ).toBe("v0.8.2 available, 2 of 2 nodes can take it");
  });

  test("other reasons are counted too; no eligible node or no target hides it", () => {
    const status = {
      ...SELF,
      daemonVersion: "0.8.1",
      availableUpgrade: "0.8.2",
    };
    const rows = fleetRows(status, [
      fleetPeer({ version: "0.8.2" }),
      fleetPeer({
        version: "0.8.1",
        allowRemote: false,
        deviceId: "c".repeat(64),
      }),
    ]);
    expect(upgradeBanner(rows, "0.8.2")?.text).toBe(
      "v0.8.2 available, 1 of 3 nodes can take it (1 already up to date, 1 remote upgrades off)",
    );
    expect(upgradeBanner(fleetRows(SELF, [fleetPeer()]), undefined)).toBeNull();
    expect(
      upgradeBanner(
        fleetRows({ ...SELF, daemonVersion: "0.8.2" }, []),
        "0.8.2",
      ),
    ).toBeNull();
  });
});

describe("jobRows", () => {
  const now = 10_000_000;
  const jobs: ControlJobs = {
    worker: [
      {
        jobId: "11111111-1111-4111-8111-111111111111",
        type: "command",
        ownerDeviceId: "b".repeat(64),
        repoId: "homefleet",
        status: "failed",
        createdAt: now - 120_000,
        startedAt: now - 60_000,
        terminalAt: now - 1_000,
        errorCode: "INTERNAL",
      },
      {
        jobId: "33333333-3333-4333-8333-333333333333",
        type: "command",
        ownerDeviceId: "b".repeat(64),
        ownerName: "tower",
        repoId: "homefleet",
        status: "running",
        createdAt: now - 5_000,
        startedAt: now - 4_000,
      },
    ],
    delegated: [
      {
        jobId: "22222222-2222-4222-8222-222222222222",
        type: "write",
        targetDeviceId: "b".repeat(64),
        targetName: "tower",
        repoId: "homefleet",
        recordedAt: now - 30_000,
        lastStatus: "succeeded",
        lastStatusAt: now - 2_000,
        appliedBranch: "homefleet/222222222222",
      },
      {
        jobId: "44444444-4444-4444-8444-444444444444",
        type: "write",
        targetDeviceId: "b".repeat(64),
        repoId: "homefleet",
        recordedAt: now - 90_000,
        lastStatus: "queued",
        lastStatusAt: now - 90_000,
      },
    ],
  };

  test("both directions in one list, newest first, with a direction on each", () => {
    expect(jobRows(jobs, now).map((r) => [r.dir, r.jobId])).toEqual([
      ["in", "33333333-333…"],
      ["out", "22222222-222…"],
      ["out", "44444444-444…"],
      ["in", "11111111-111…"],
    ]);
  });

  test("in rows: owner name or short ID, error code, times in the tooltip", () => {
    const [running, , , failed] = jobRows(jobs, now);
    expect(running).toMatchObject({
      key: "in:33333333-3333-4333-8333-333333333333",
      peer: "tower",
      status: "running",
      statusNote: "",
      timing: "started 4s ago · finished —",
      when: "5s ago",
      detail: "",
    });
    expect(failed).toMatchObject({
      peer: `${"b".repeat(12)}…`,
      status: "failed",
      detail: "INTERNAL",
      when: "2m ago",
      timing: "started 1m ago · finished 1s ago",
    });
  });

  test("out rows keep the 'last seen' nuance, or say nothing has checked", () => {
    const rows = jobRows(jobs, now);
    expect(rows[1]).toMatchObject({
      dir: "out",
      peer: "tower",
      status: "succeeded",
      statusNote: "last seen 2s ago",
      when: "30s ago",
      detail: "homefleet/222222222222",
    });
    expect(rows[2]).toMatchObject({
      peer: `${"b".repeat(12)}…`,
      status: "queued",
      statusNote: "not checked yet",
      detail: "",
    });
  });

  test("empty lists give no rows; job status maps to a pill kind", () => {
    expect(jobRows({ worker: [], delegated: [] }, now)).toEqual([]);
    expect(
      ["succeeded", "running", "failed", "queued", "canceled", "weird"].map(
        jobStatusKind,
      ),
    ).toEqual(["ok", "busy", "bad", "offline", "offline", "offline"]);
  });
});

function peer(
  version: string,
  opts: {
    reachable?: boolean;
    allowRemote?: boolean | null;
    activeJobs?: number;
  } = {},
): NodeDirectoryEntry {
  const reachable = opts.reachable ?? true;
  const allowRemote = opts.allowRemote === undefined ? true : opts.allowRemote;
  const info = {
    deviceId: "d".repeat(64),
    name: "peer",
    daemonVersion: version,
    protocolVersion: "0.4.0",
    platform: "win32",
    roles: ["execution"],
    executors: ["command"],
    models: [],
    hardware: { cpu: "x", ramBytes: 1, gpus: [] },
    maxConcurrentJobs: 2,
    activeJobs: opts.activeJobs ?? 0,
    ...(allowRemote === null ? {} : { upgrade: { allowRemote } }),
  };
  return {
    deviceId: "d".repeat(64),
    name: "peer",
    reachable,
    ...(reachable ? { nodeInfo: info } : {}),
  } as NodeDirectoryEntry;
}

describe("compareVersions", () => {
  test("orders strict X.Y.Z; non-semver sorts lowest", () => {
    expect(compareVersions("0.5.9", "0.6.0")).toBe(-1);
    expect(compareVersions("0.6.0", "0.6.0")).toBe(0);
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("x", "0.1.0")).toBe(-1);
    expect(compareVersions("0.1.0", "x")).toBe(1);
    expect(compareVersions("x", "y")).toBe(0);
  });
});

describe("upgrade eligibility", () => {
  const up = (n: NodeDirectoryEntry, target: string | undefined = "0.6.0") =>
    fleetRows({ ...SELF, daemonVersion: "0.6.0", availableUpgrade: target }, [
      n,
    ])[1]?.upgrade;

  test("reachable older peer with allowRemote is eligible", () => {
    expect(up(peer("0.5.2"))).toEqual({
      eligible: true,
      label: "⬆ 0.6.0 available",
      why: "",
    });
  });
  test("allowRemote off: no label, says why", () => {
    expect(up(peer("0.5.2", { allowRemote: false }))).toEqual({
      eligible: false,
      label: "",
      why: "remote upgrades off",
    });
  });
  test("peer without the upgrade field is too old", () => {
    expect(up(peer("0.3.0", { allowRemote: null }))).toEqual({
      eligible: false,
      label: "",
      why: "too old for remote upgrade",
    });
  });
  test("unreachable peer is not eligible", () => {
    expect(up(peer("0.5.2", { reachable: false }))?.eligible).toBe(false);
  });
  test("peer at or above the target is not eligible", () => {
    expect(up(peer("0.6.0"))?.eligible).toBe(false);
    expect(up(peer("0.7.0"))?.eligible).toBe(false);
  });
  test("exposes fullId and activeJobs", () => {
    const row = fleetRows(
      { ...SELF, daemonVersion: "0.6.0", availableUpgrade: "0.6.0" },
      [peer("0.5.2", { activeJobs: 3 })],
    )[1];
    expect(row?.fullId).toBe("d".repeat(64));
    expect(row?.activeJobs).toBe(3);
  });
  test("a non-semver daemonVersion is never eligible (no downgrade offer)", () => {
    expect(up(peer("dev-build"))).toEqual({
      eligible: false,
      label: "",
      why: "unknown version",
    });
    expect(
      selfUpgrade({ daemonVersion: "dev-build", availableUpgrade: "0.6.0" }),
    ).toEqual({ eligible: false, label: "", why: "unknown version" });
  });
  test("selfUpgrade compares status version to availableUpgrade", () => {
    expect(
      selfUpgrade({ daemonVersion: "0.5.2", availableUpgrade: "0.6.0" }),
    ).toEqual({ eligible: true, label: "⬆ 0.6.0 available", why: "" });
    expect(selfUpgrade({ daemonVersion: "0.6.0" }).eligible).toBe(false);
    expect(
      selfUpgrade({ daemonVersion: "0.6.0", availableUpgrade: "0.6.0" }).label,
    ).toBe("");
  });
});

describe("confirmSummary", () => {
  const prepared = {
    current: "0.5.2",
    target: "0.6.0",
    verified: true as const,
    size: 5,
  };
  const row = (name: string, eligible: boolean, activeJobs = 0, why = "") => ({
    name,
    activeJobs,
    upgrade: { eligible, label: "", why },
  });
  const base = {
    prepared,
    peers: [row("tower", true)],
    self: { included: false, version: "0.5.2", activeJobs: 0 },
    forceSelf: false,
  };

  test("lists the verified line and peer outcomes", () => {
    const s = confirmSummary({
      ...base,
      peers: [
        row("tower", true),
        row("busy", true, 2),
        row("old", false, 0, "too old for remote upgrade"),
      ],
    });
    expect(s.canConfirm).toBe(true);
    expect(s.lines).toEqual([
      "v0.6.0 — signature verified",
      "tower: will upgrade",
      "busy: busy (2 jobs) — will be refused",
      "old: not eligible (too old for remote upgrade)",
    ]);
  });
  test("job counts are pluralized", () => {
    const busy = (n: number) =>
      confirmSummary({ ...base, peers: [row("b", true, n)] }).lines.at(-1);
    expect(busy(1)).toBe("b: busy (1 job) — will be refused");
    expect(busy(2)).toBe("b: busy (2 jobs) — will be refused");
  });
  test("self lines: idle, busy, forced, already current", () => {
    const withSelf = (self: object, forceSelf = false) =>
      confirmSummary({
        ...base,
        forceSelf,
        self: { included: true, version: "0.5.2", activeJobs: 0, ...self },
      }).lines.at(-1);
    expect(withSelf({})).toBe("This node: will upgrade last");
    expect(withSelf({ activeJobs: 1 })).toBe(
      "This node: busy (1 job) — will be refused unless forced",
    );
    expect(withSelf({ activeJobs: 1 }, true)).toBe(
      "This node: will upgrade last (forced)",
    );
    expect(withSelf({ version: "0.6.0" })).toBe("This node: already on 0.6.0");
  });
  test("error blocks confirmation and is the only line", () => {
    expect(
      confirmSummary({ ...base, prepared: undefined, error: "no release" }),
    ).toEqual({
      title: "Upgrade failed to prepare",
      lines: ["no release"],
      canConfirm: false,
    });
  });
  test("a start error after a verified prepare is titled as a failed upgrade", () => {
    expect(
      confirmSummary({ ...base, prepared: { target: "0.6.1" }, error: "busy" }),
    ).toEqual({
      title: "Upgrade failed",
      lines: ["busy"],
      canConfirm: false,
    });
  });
  test("no eligible target blocks confirmation", () => {
    expect(
      confirmSummary({ ...base, peers: [row("old", false, 0, "unreachable")] })
        .canConfirm,
    ).toBe(false);
    expect(
      confirmSummary({
        ...base,
        peers: [],
        self: { included: true, version: "0.6.0", activeJobs: 0 },
      }).canConfirm,
    ).toBe(false);
  });
});

describe("rolloutSteps", () => {
  const base = {
    id: "r",
    target: "0.6.0",
    startedAt: "2026-10-23T00:00:00.000Z",
    state: "running" as const,
  };

  test("null for no rollout", () => {
    expect(rolloutSteps(null)).toBeNull();
  });

  test("peers in push order, this node always last, each with a state kind", () => {
    const view = rolloutSteps({
      ...base,
      peers: [
        { deviceId: "a", name: "tower", state: "refused", reason: "busy" },
        { deviceId: "b", name: "nuc", state: "succeeded" },
        { deviceId: "c", name: "pi", state: "restarting" },
      ],
      self: { state: "pending" },
    });
    expect(view?.steps).toEqual([
      {
        name: "tower",
        state: "refused",
        reason: "busy",
        last: false,
        order: 1,
        kind: "warn",
      },
      {
        name: "nuc",
        state: "succeeded",
        reason: "",
        last: false,
        order: 2,
        kind: "ok",
      },
      {
        name: "pi",
        state: "restarting",
        reason: "",
        last: false,
        order: 3,
        kind: "busy",
      },
      {
        name: "This node",
        state: "pending",
        reason: "",
        last: true,
        order: 4,
        kind: "offline",
      },
    ]);
    expect(view?.skipped).toEqual([]);
  });

  test("skipped peers are listed apart, with their reasons", () => {
    const view = rolloutSteps({
      ...base,
      state: "done",
      peers: [],
      skipped: [
        {
          deviceId: "z",
          name: "laptop",
          code: "unreachable",
          reason: "unreachable",
        },
        {
          deviceId: "y",
          name: "nuc",
          code: "already-on-release",
          reason: "already on 0.6.0",
        },
      ],
      self: { state: "succeeded" },
    });
    expect(view?.steps.map((s) => s.name)).toEqual(["This node"]);
    expect(view?.skipped).toEqual([
      { name: "laptop", reason: "unreachable" },
      { name: "nuc", reason: "already on 0.6.0" },
    ]);
  });

  test("a record from an older daemon has no skipped list", () => {
    expect(
      rolloutSteps({ ...base, peers: [], self: { state: "pending" } })?.skipped,
    ).toEqual([]);
  });

  test("every state has a kind; failures are bad, refusals warn", () => {
    expect(
      [
        "pending",
        "pushing",
        "restarting",
        "succeeded",
        "refused",
        "too-old",
        "unreachable",
        "rolled-back",
        "failed",
        "timeout",
        "skipped",
      ].map(stepKind),
    ).toEqual([
      "offline",
      "busy",
      "busy",
      "ok",
      "warn",
      "warn",
      "warn",
      "bad",
      "bad",
      "bad",
      "offline",
    ]);
  });
});

describe("progressTitle", () => {
  test("a running rollout is progress; a finished one is the last rollout", () => {
    expect(progressTitle({ state: "running" })).toBe("Upgrade progress");
    expect(progressTitle({ state: "done" })).toBe("Last rollout");
    expect(progressTitle({ state: "stopped" })).toBe("Last rollout");
  });
});

describe("checkSummary", () => {
  test("a newer release reads as available; otherwise up to date, naming the latest", () => {
    expect(
      checkSummary({ current: "0.6.3", latest: "0.6.4", available: true }),
    ).toBe("⬆ 0.6.4 available");
    expect(
      checkSummary({ current: "0.6.3", latest: "0.6.3", available: false }),
    ).toBe("Up to date (latest release: 0.6.3)");
  });

  test("a failed check says so with the reason", () => {
    expect(checkSummary(new Error("release lookup failed"))).toBe(
      "Check failed: release lookup failed",
    );
  });
});

describe("startOutcome", () => {
  test("locked means already running; anything else is an error", () => {
    expect(startOutcome({ status: 409, code: "locked", message: "x" })).toEqual(
      { kind: "already-running" },
    );
    expect(startOutcome({ status: 500, message: "boom" })).toEqual({
      kind: "error",
      message: "boom",
    });
  });
});

describe("reloadDecision", () => {
  const base = {
    loadedVersion: "0.5.2",
    statusVersion: "0.5.2",
    badToken: false,
    lastReloadAt: 0,
    now: 60_000,
  };
  test("version change or bad token reloads", () => {
    expect(reloadDecision({ ...base, statusVersion: "0.6.0" })).toBe(true);
    expect(reloadDecision({ ...base, badToken: true })).toBe(true);
  });
  test("throttled within 10 s; no change means no reload", () => {
    expect(
      reloadDecision({ ...base, badToken: true, lastReloadAt: 55_000 }),
    ).toBe(false);
    expect(reloadDecision(base)).toBe(false);
  });
});

describe("restartBannerState", () => {
  const rollout = (state: string, self: string) =>
    ({ state, self: { state: self }, peers: [] }) as never;
  test("shows only for a restarting self or a poll failure after a confirmed self/fleet start", () => {
    expect(
      restartBannerState({
        confirmedSelfOrFleet: true,
        rollout: rollout("running", "restarting"),
        pollFailed: false,
      }),
    ).toBe(true);
    expect(
      restartBannerState({
        confirmedSelfOrFleet: true,
        rollout: null,
        pollFailed: true,
      }),
    ).toBe(true);
  });
  test("no banner when self was refused, the rollout stopped, or nothing failed", () => {
    expect(
      restartBannerState({
        confirmedSelfOrFleet: true,
        rollout: rollout("done", "refused"),
        pollFailed: false,
      }),
    ).toBe(false);
    expect(
      restartBannerState({
        confirmedSelfOrFleet: true,
        rollout: rollout("stopped", "pending"),
        pollFailed: false,
      }),
    ).toBe(false);
    expect(
      restartBannerState({
        confirmedSelfOrFleet: false,
        rollout: null,
        pollFailed: true,
      }),
    ).toBe(false);
  });
});

describe("stale rollout records and the self-only watch", () => {
  const rec = (state: string, self: string, startedAt: string) =>
    ({
      id: "r",
      target: "0.6.0",
      startedAt,
      state,
      self: { state: self },
      peers: [],
    }) as never;
  const t0 = Date.parse("2026-10-23T12:00:00Z");
  const old = rec("done", "succeeded", "2026-10-22T12:00:00Z");

  test("restarting self in a non-running record gets no banner", () => {
    expect(
      restartBannerState({
        confirmedSelfOrFleet: false,
        rollout: rec("done", "restarting", "2026-10-22T12:00:00Z"),
        pollFailed: false,
      }),
    ).toBe(false);
  });
  test("currentRollout drops a record older than the confirm", () => {
    expect(currentRollout(old, t0)).toBeNull();
    expect(currentRollout(old, 0)).toBe(old);
    expect(currentRollout(null, t0)).toBeNull();
    const fresh = rec("running", "pending", "2026-10-23T12:00:01Z");
    expect(currentRollout(fresh, t0)).toBe(fresh);
  });
  test("a stale finished record keeps the watch alive for 90 s, then stops", () => {
    const input = { confirmedSelfOrFleet: true, confirmedAt: t0, rollout: old };
    expect(shouldKeepWatching({ ...input, now: t0 + 30_000 })).toBe(true);
    expect(shouldKeepWatching({ ...input, now: t0 + 90_000 })).toBe(false);
  });
  test("running keeps watching; a fresh finished record stops it", () => {
    const running = rec("running", "pending", "2026-10-23T12:00:01Z");
    const done = rec("done", "refused", "2026-10-23T12:00:01Z");
    const base = {
      confirmedSelfOrFleet: true,
      confirmedAt: t0,
      now: t0 + 500_000,
    };
    expect(shouldKeepWatching({ ...base, rollout: running })).toBe(true);
    expect(shouldKeepWatching({ ...base, now: t0 + 1000, rollout: done })).toBe(
      false,
    );
  });
  test("nothing confirmed and nothing running: no watch", () => {
    expect(
      shouldKeepWatching({
        confirmedSelfOrFleet: false,
        confirmedAt: 0,
        now: t0,
        rollout: null,
      }),
    ).toBe(false);
  });
});

describe("tooltips", () => {
  test("helpText looks up a dotted path; unknown or non-leaf paths are empty", () => {
    expect(helpText("fleet.status")).toBe(HELP.fleet?.status);
    expect(helpText("fleet.status")).not.toBe("");
    expect(helpText("fleet")).toBe("");
    expect(helpText("fleet.nope")).toBe("");
    expect(helpText("nope.nope")).toBe("");
    expect(helpText("")).toBe("");
  });

  test("every table column has a header and a tooltip", () => {
    for (const [scope, columns] of Object.entries(COLUMNS)) {
      expect(columns.length).toBeGreaterThan(0);
      for (const [key, header] of columns) {
        expect({ scope, key, header: header.length > 0 }).toEqual({
          scope,
          key,
          header: true,
        });
        expect({ scope, key, help: helpText(`${scope}.${key}`) }).not.toEqual({
          scope,
          key,
          help: "",
        });
      }
    }
  });

  test("every data-help key in index.html resolves to a tooltip", async () => {
    const html = await readFile(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "assets",
        "index.html",
      ),
      "utf8",
    );
    const keys = [...html.matchAll(/data-help="([^"]+)"/g)].map(
      (m) => m[1] as string,
    );
    expect(keys.length).toBeGreaterThan(5);
    for (const key of keys) {
      expect({ key, help: helpText(key) }).not.toEqual({ key, help: "" });
    }
  });

  test("tooltips are single-line plain text", () => {
    for (const group of Object.values(HELP)) {
      for (const text of Object.values(group)) {
        expect(text).not.toMatch(/[\n<>]/);
      }
    }
  });
});

describe("renderIsolated", () => {
  test("a section that throws is reported and the others still run", () => {
    const ran: string[] = [];
    const failures = renderIsolated([
      [
        "fleet",
        () => {
          ran.push("fleet");
          throw new Error("boom");
        },
      ],
      [
        "jobs",
        () => {
          ran.push("jobs");
        },
      ],
      [
        "summary",
        () => {
          ran.push("summary");
          throw "not an error";
        },
      ],
    ]);
    expect(ran).toEqual(["fleet", "jobs", "summary"]);
    expect(failures).toEqual([
      { name: "fleet", message: "boom" },
      { name: "summary", message: "render failed" },
    ]);
  });

  test("no failures: empty; the text calls it a page error, not an outage", () => {
    expect(renderIsolated([["a", () => undefined]])).toEqual([]);
    const text = renderErrorText([{ name: "fleet", message: "boom" }]);
    expect(text).toContain("fleet (boom)");
    expect(text).not.toMatch(/unreachable/i);
  });
});

describe("idle nodes keep their job limit visible", () => {
  test("idle pill names the limit; no limit known means plain idle", () => {
    expect(
      statusPills({ online: true, activeJobs: 0, maxJobs: 1, models: [] }),
    ).toEqual([{ kind: "ok", text: "idle · up to 1 job" }]);
    expect(
      statusPills({ online: true, activeJobs: 0, maxJobs: 0, models: [] }),
    ).toEqual([{ kind: "ok", text: "idle" }]);
  });
});
