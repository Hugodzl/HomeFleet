/**
 * Drives `runCli` end to end against FAKE deps for every subcommand — no
 * real fs, no real network, no real daemon. `setup` in particular is proof
 * that it needs neither (per the Unit brief): its fake `loadConfig` /
 * `ensureIdentity` never touch disk, and no `makeControlClient` call is even
 * exercised in the setup tests.
 */
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { DaemonConfig } from "../config/config.js";
import type { ControlStatus } from "../control/control-server.js";
import type { PeerRolloutStatus, RolloutStatus } from "../upgrade/rollout.js";
import { DAEMON_VERSION } from "../version.js";
import { type CliDeps, type CliIdentity, runCli } from "./cli.js";
import type {
  ControlClientLike,
  PairBeginResult,
  PairConnectInput,
} from "./control-client.js";
import {
  ControlRequestError,
  DaemonUnreachableError,
} from "./control-client.js";

const FAKE_DEVICE_ID = "a".repeat(64);
const FAKE_PEER_DEVICE_ID = "b".repeat(64);

function fakeConfig(overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  return {
    discovery: {
      mdnsEnabled: true,
      udpEnabled: true,
      udpPort: 56371,
      multicastGroup: "239.1.2.3",
      announceIntervalMs: 60_000,
      staticNodes: [],
    },
    workspace: {
      allowedRepoIds: [],
      maxBundleBytes: 1,
      maxCachedCheckouts: 1,
      gcAfterFetches: 1,
      gitTimeoutMs: 1000,
    },
    node: {},
    hfp: { host: "0.0.0.0", port: 56370 },
    mcp: { host: "127.0.0.1", port: 56372 },
    control: { host: "127.0.0.1", port: 56373, dashboard: true },
    executors: {},
    models: [],
    jobs: {},
    upgrade: { allowRemote: false },
    repos: [],
    ...overrides,
  } as DaemonConfig;
}

/** A fully-functional fake control client; individual methods overridden per test. */
function fakeControlClient(
  overrides: Partial<ControlClientLike> = {},
): ControlClientLike {
  return {
    pairBegin: async (): Promise<PairBeginResult> => ({
      code: "ABCDEFGH",
      expiresAt: Date.now() + 600_000,
    }),
    pairConnect: async (_input: PairConnectInput) => ({
      accepted: true,
      deviceId: FAKE_PEER_DEVICE_ID,
      name: "peer-node",
    }),
    status: async () => ({
      deviceId: FAKE_DEVICE_ID,
      name: "test-node",
      platform: "linux",
      daemonVersion: "0.1.0",
      protocolVersion: "0.3.0",
      hfpPort: 56370,
      mcpPort: 56372,
      controlPort: 56373,
      roles: ["execution"],
      executors: ["command"],
      models: [{ id: "test-model" }],
      activeJobs: 1,
      maxConcurrentJobs: 4,
    }),
    nodes: async () => [],
    unpair: async (deviceId: string) => ({
      deviceId,
      name: "peer-node",
      canceledJobs: 0,
    }),
    checkUpgrade: async () => ({
      current: "0.5.0",
      latest: "0.5.0",
      available: false,
    }),
    upgrade: async () => ({ from: "0.5.0", to: "0.5.1" }),
    prepareUpgrade: async () => ({
      current: "0.5.0",
      target: "0.5.1",
      verified: true,
      size: 1234,
    }),
    upgrades: async () => null,
    shutdown: async () => ({ pid: 1234, alreadyStopping: false }),
    ...overrides,
  };
}

interface Harness {
  deps: CliDeps;
  stdoutLines: string[];
  stderrLines: string[];
  controlClient: ControlClientLike;
  makeControlClientCalls: Array<{ host: string; port: number }>;
  /** The `token` option each makeControlClient call received, in order. */
  makeControlClientTokens: Array<
    (() => string | undefined) | string | undefined
  >;
}

function makeHarness(
  options: {
    config?: DaemonConfig;
    identity?: CliIdentity;
    controlClient?: ControlClientLike;
  } = {},
): Harness {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const config = options.config ?? fakeConfig();
  const identity = options.identity ?? { deviceId: FAKE_DEVICE_ID };
  const controlClient = options.controlClient ?? fakeControlClient();
  const makeControlClientCalls: Array<{ host: string; port: number }> = [];
  const makeControlClientTokens: Harness["makeControlClientTokens"] = [];
  const deps: CliDeps = {
    dataDir: "/fake/data-dir",
    loadConfig: async (dataDir: string) => {
      expect(dataDir).toBe("/fake/data-dir");
      return config;
    },
    ensureIdentity: async (dataDir: string) => {
      expect(dataDir).toBe("/fake/data-dir");
      return identity;
    },
    makeControlClient: (opts) => {
      makeControlClientCalls.push({ host: opts.host, port: opts.port });
      makeControlClientTokens.push(opts.token);
      return controlClient;
    },
    stdout: (line) => stdoutLines.push(line),
    stderr: (line) => stderrLines.push(line),
    nodeExecPath: "C:\\fake\\node.exe",
    daemonEntryPath: "C:\\fake\\homefleetd.ts",
    fileExists: () => true,
  };
  return {
    deps,
    stdoutLines,
    stderrLines,
    controlClient,
    makeControlClientCalls,
    makeControlClientTokens,
  };
}

describe("usage / unknown", () => {
  test("--help prints usage and returns 0", async () => {
    const { deps, stdoutLines } = makeHarness();
    const code = await runCli(["--help"], deps);
    expect(code).toBe(0);
    expect(stdoutLines.join("\n")).toContain("Usage:");
    expect(stdoutLines.join("\n")).toContain("--version");
  });

  test("no subcommand prints usage to STDERR and returns 2", async () => {
    const { deps, stdoutLines, stderrLines } = makeHarness();
    const code = await runCli([], deps);
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain("Usage:");
    // Only the successful --help path writes to stdout.
    expect(stdoutLines).toEqual([]);
  });

  test("unknown subcommand prints usage to STDERR and returns 2", async () => {
    const { deps, stdoutLines, stderrLines } = makeHarness();
    const code = await runCli(["bogus"], deps);
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain("Usage:");
    expect(stdoutLines).toEqual([]);
  });
});

describe("--version", () => {
  test("prints 'homefleet <DAEMON_VERSION>' and returns 0, touching neither config nor the network", async () => {
    const { deps, stdoutLines, makeControlClientCalls } = makeHarness();
    deps.loadConfig = async () => {
      throw new Error("--version must not load config");
    };
    const code = await runCli(["--version"], deps);
    expect(code).toBe(0);
    expect(stdoutLines).toEqual([`homefleet ${DAEMON_VERSION}`]);
    expect(makeControlClientCalls).toEqual([]);
  });
});

describe("setup", () => {
  test("prints identity, ports, firewall/profile/autostart commands, without a control client", async () => {
    const { deps, stdoutLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(["setup"], deps);
    expect(code).toBe(0);
    // setup must never talk to the daemon.
    expect(makeControlClientCalls).toEqual([]);

    const output = stdoutLines.join("\n");
    expect(output).toContain(FAKE_DEVICE_ID);
    // Firewall ALLOW commands (Unit 8), using this config's ports.
    expect(output).toContain("New-NetFirewallRule");
    expect(output).toContain("-LocalPort 56370");
    expect(output).toContain("-LocalPort 56371");
    expect(output).toContain("ELEVATED PowerShell");
    // Public-profile check + warning.
    expect(output).toContain("Get-NetConnectionProfile");
    expect(output).toContain("WARNING");
    // Autostart create command, using the injected node/daemon paths.
    expect(output).toContain("schtasks /Create");
    expect(output).toContain("node.exe");
    expect(output).toContain("homefleetd.ts");
  });

  test("setup hints how to enable remote upgrades only while they are off", async () => {
    const hint =
      'Remote upgrades are off. To let a paired node upgrade this one, add "upgrade": { "allowRemote": true } to config.json.';
    const off = makeHarness();
    expect(await runCli(["setup"], off.deps)).toBe(0);
    expect(off.stdoutLines.join("\n")).toContain(hint);

    const on = makeHarness({
      config: fakeConfig({ upgrade: { allowRemote: true } }),
    });
    expect(await runCli(["setup"], on.deps)).toBe(0);
    expect(on.stdoutLines.join("\n")).not.toContain(hint);
  });

  test("autostart command defaults to the built homefleetd.js entry (not .ts)", async () => {
    // With no injected daemonEntryPath, setup must reference the BUILT daemon
    // entry — the bare-node-runnable homefleetd.js, never the .ts source (which
    // would produce an autostart task that cannot run under plain `node`).
    const { deps, stdoutLines } = makeHarness();
    deps.daemonEntryPath = undefined;
    const code = await runCli(["setup"], deps);
    expect(code).toBe(0);
    const output = stdoutLines.join("\n");
    expect(output).toContain("homefleetd.js");
    expect(output).not.toContain("homefleetd.ts");
  });

  test("works with no dataDir/network side effects even without a configured node name", async () => {
    const { deps, stdoutLines } = makeHarness({
      config: fakeConfig({ node: {} }),
    });
    const code = await runCli(["setup"], deps);
    expect(code).toBe(0);
    expect(stdoutLines.join("\n")).toContain(
      "(unset — falls back to this machine's hostname",
    );
  });

  test("prints no build hint when the daemon entry path exists", async () => {
    const { deps, stdoutLines } = makeHarness();
    const fileExistsCalls: string[] = [];
    deps.fileExists = (path: string) => {
      fileExistsCalls.push(path);
      return true;
    };
    const code = await runCli(["setup"], deps);
    expect(code).toBe(0);
    expect(fileExistsCalls).toEqual(["C:\\fake\\homefleetd.ts"]);
    const output = stdoutLines.join("\n");
    expect(output).not.toContain("was not found");
    expect(output).not.toContain("pnpm build");
  });

  test("prints a build hint when the daemon entry path is missing", async () => {
    const { deps, stdoutLines } = makeHarness();
    deps.fileExists = () => false;
    const code = await runCli(["setup"], deps);
    expect(code).toBe(0);
    const output = stdoutLines.join("\n");
    expect(output).toContain("homefleetd.js was not found at the path above");
    expect(output).toContain("Running from source?");
    expect(output).toContain("pnpm build");
  });
});

describe("pair begin", () => {
  test("prints the code and connect instructions, using config.control for the client", async () => {
    const { deps, stdoutLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(["pair", "begin"], deps);
    expect(code).toBe(0);
    const output = stdoutLines.join("\n");
    expect(output).toContain("ABCDEFGH");
    expect(output).toContain("homefleet pair connect");
    expect(output).toContain("56370"); // this node's hfp port from config
    expect(makeControlClientCalls).toEqual([
      { host: "127.0.0.1", port: 56373 },
    ]);
  });

  test("omits the Expires line when the daemon doesn't report expiresAt", async () => {
    const controlClient = fakeControlClient({
      pairBegin: async () => ({ code: "ABCDEFGH" }),
    });
    const { deps, stdoutLines } = makeHarness({ controlClient });
    const code = await runCli(["pair", "begin"], deps);
    expect(code).toBe(0);
    const output = stdoutLines.join("\n");
    expect(output).toContain("ABCDEFGH");
    expect(output).not.toContain("Expires:");
  });

  test("extra positional argument is a usage error (exit 2)", async () => {
    const { deps, stderrLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(["pair", "begin", "bogus-arg"], deps);
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain("unexpected extra argument");
    expect(makeControlClientCalls).toEqual([]);
  });

  test("DaemonUnreachableError yields a friendly stderr message and exit 1", async () => {
    const controlClient = fakeControlClient({
      pairBegin: async () => {
        throw new DaemonUnreachableError(
          "127.0.0.1",
          56373,
          new Error("ECONNREFUSED"),
        );
      },
    });
    const { deps, stderrLines } = makeHarness({ controlClient });
    const code = await runCli(["pair", "begin"], deps);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain("Is homefleetd running?");
    expect(stderrLines.join("\n")).not.toContain("ECONNREFUSED");
    expect(stderrLines.join("\n")).not.toMatch(/at .*control-client/); // no stack
  });
});

describe("pair connect", () => {
  test("accepted pairing prints peer name and short id, using config.control for the client", async () => {
    const { deps, stdoutLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(
      ["pair", "connect", "192.168.1.50", "56370", "ABCDEFGH"],
      deps,
    );
    expect(code).toBe(0);
    expect(stdoutLines.join("\n")).toContain("peer-node");
    expect(makeControlClientCalls).toEqual([
      { host: "127.0.0.1", port: 56373 },
    ]);
  });

  test("accepted pairing without a deviceId falls back to 'unknown'", async () => {
    const controlClient = fakeControlClient({
      pairConnect: async () => ({ accepted: true, name: "peer-node" }),
    });
    const { deps, stdoutLines } = makeHarness({ controlClient });
    const code = await runCli(
      ["pair", "connect", "192.168.1.50", "56370", "ABCDEFGH"],
      deps,
    );
    expect(code).toBe(0);
    expect(stdoutLines.join("\n")).toContain(
      'Paired with "peer-node" (unknown).',
    );
  });

  test("passes --expect through as expectedDeviceId", async () => {
    let received: PairConnectInput | undefined;
    const controlClient = fakeControlClient({
      pairConnect: async (input) => {
        received = input;
        return { accepted: true, deviceId: FAKE_PEER_DEVICE_ID, name: "peer" };
      },
    });
    const { deps } = makeHarness({ controlClient });
    const code = await runCli(
      [
        "pair",
        "connect",
        "192.168.1.50",
        "56370",
        "ABCDEFGH",
        "--expect",
        FAKE_PEER_DEVICE_ID,
      ],
      deps,
    );
    expect(code).toBe(0);
    expect(received).toEqual({
      host: "192.168.1.50",
      port: 56370,
      code: "ABCDEFGH",
      expectedDeviceId: FAKE_PEER_DEVICE_ID,
    });
  });

  test("rejected pairing (wrong/expired code) prints a clear message and returns nonzero", async () => {
    const controlClient = fakeControlClient({
      pairConnect: async () => ({ accepted: false }),
    });
    const { deps, stderrLines } = makeHarness({ controlClient });
    const code = await runCli(
      ["pair", "connect", "192.168.1.50", "56370", "WRONGCOD"],
      deps,
    );
    expect(code).not.toBe(0);
    expect(stderrLines.join("\n")).toMatch(/wrong|expired/i);
  });

  test("missing positional args is a usage error (exit 2), no control client built", async () => {
    const { deps, stderrLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(["pair", "connect", "192.168.1.50"], deps);
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain("usage");
    expect(makeControlClientCalls).toEqual([]);
  });

  test("empty host is a usage error (exit 2), no control client built", async () => {
    const { deps, stderrLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(
      ["pair", "connect", "", "56370", "ABCDEFGH"],
      deps,
    );
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain("host must not be empty");
    expect(makeControlClientCalls).toEqual([]);
  });

  test("extra positional argument (e.g. a forgotten --expect) is a usage error, not silently dropped", async () => {
    const { deps, stderrLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(
      [
        "pair",
        "connect",
        "192.168.1.50",
        "56370",
        "ABCDEFGH",
        FAKE_PEER_DEVICE_ID,
      ],
      deps,
    );
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain("unexpected extra argument");
    expect(makeControlClientCalls).toEqual([]);
  });

  test("--expect with no following value is a usage error (exit 2)", async () => {
    const { deps, stderrLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(
      ["pair", "connect", "192.168.1.50", "56370", "ABCDEFGH", "--expect"],
      deps,
    );
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain("requires a deviceId argument");
    expect(makeControlClientCalls).toEqual([]);
  });

  test("invalid port is a usage error (exit 2) with a specific message", async () => {
    const { deps, stderrLines } = makeHarness();
    const code = await runCli(
      ["pair", "connect", "host", "not-a-port", "ABCDEFGH"],
      deps,
    );
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain('invalid port "not-a-port"');
  });

  test("DaemonUnreachableError yields friendly stderr and exit 1", async () => {
    const controlClient = fakeControlClient({
      pairConnect: async () => {
        throw new DaemonUnreachableError("127.0.0.1", 56373, new Error("boom"));
      },
    });
    const { deps, stderrLines } = makeHarness({ controlClient });
    const code = await runCli(
      ["pair", "connect", "192.168.1.50", "56370", "ABCDEFGH"],
      deps,
    );
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain("Is homefleetd running?");
  });

  test("a peer-unreachable ControlRequestError (502) prints a labeled message, not a raw errno string", async () => {
    const controlClient = fakeControlClient({
      pairConnect: async () => {
        throw new ControlRequestError(
          502,
          "connect ECONNREFUSED 192.168.1.50:56370",
        );
      },
    });
    const { deps, stderrLines } = makeHarness({ controlClient });
    const code = await runCli(
      ["pair", "connect", "192.168.1.50", "56370", "ABCDEFGH"],
      deps,
    );
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain(
      "Could not reach the peer at 192.168.1.50:56370",
    );
    expect(stderrLines.join("\n")).toContain(
      "connect ECONNREFUSED 192.168.1.50:56370",
    );
  });
});

describe("pair (unknown subcommand)", () => {
  test("unknown pair subcommand is a usage error", async () => {
    const { deps, stderrLines } = makeHarness();
    const code = await runCli(["pair", "bogus"], deps);
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain(
      "usage: homefleet pair <begin|connect>",
    );
  });
});

describe("nodes", () => {
  test("empty directory prints a clear message, using config.control for the client", async () => {
    const { deps, stdoutLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(["nodes"], deps);
    expect(code).toBe(0);
    expect(stdoutLines.join("\n")).toMatch(/no paired nodes/i);
    expect(makeControlClientCalls).toEqual([
      { host: "127.0.0.1", port: 56373 },
    ]);
  });

  test("extra positional argument is a usage error (exit 2), no control client built", async () => {
    const { deps, stderrLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(["nodes", "bogus"], deps);
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain("unexpected extra argument");
    expect(makeControlClientCalls).toEqual([]);
  });

  test("prints an aligned table with one row per node", async () => {
    const controlClient = fakeControlClient({
      nodes: async () => [
        {
          deviceId: FAKE_PEER_DEVICE_ID,
          name: "workstation",
          host: "192.168.1.51",
          port: 56370,
          reachable: true,
          nodeInfo: {
            deviceId: FAKE_PEER_DEVICE_ID,
            name: "workstation",
            daemonVersion: "0.1.0",
            protocolVersion: "0.3.0",
            platform: "win32",
            roles: ["execution"],
            executors: ["command"],
            models: [{ id: "gpt-oss" }],
            hardware: { cpu: "x", ramBytes: 1, gpus: [] },
            maxConcurrentJobs: 2,
            activeJobs: 0,
          },
        },
        {
          deviceId: "c".repeat(64),
          name: "sleepy-laptop",
          reachable: false,
        },
      ],
    });
    const { deps, stdoutLines } = makeHarness({ controlClient });
    const code = await runCli(["nodes"], deps);
    expect(code).toBe(0);
    const output = stdoutLines.join("\n");
    expect(output).toContain("workstation");
    expect(output).toContain("sleepy-laptop");
    expect(output).toContain("yes");
    expect(output).toContain("no");
    expect(output).toContain("command");
    expect(output).toContain("gpt-oss");
  });

  test("DaemonUnreachableError yields friendly stderr and exit 1", async () => {
    const controlClient = fakeControlClient({
      nodes: async () => {
        throw new DaemonUnreachableError("127.0.0.1", 56373, new Error("boom"));
      },
    });
    const { deps, stderrLines } = makeHarness({ controlClient });
    const code = await runCli(["nodes"], deps);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain("Is homefleetd running?");
  });
});

describe("status", () => {
  test("prints key: value lines for every field, using config.control for the client", async () => {
    const { deps, stdoutLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(["status"], deps);
    expect(code).toBe(0);
    const output = stdoutLines.join("\n");
    expect(output).toContain(`deviceId: ${FAKE_DEVICE_ID}`);
    expect(output).toContain("name: test-node");
    expect(output).toContain("platform: linux");
    expect(output).toContain("hfpPort: 56370");
    expect(output).toContain("mcpPort: 56372");
    expect(output).toContain("controlPort: 56373");
    expect(output).toContain("roles: execution");
    expect(output).toContain("executors: command");
    expect(output).toContain("models: test-model");
    expect(output).toContain("activeJobs: 1");
    expect(output).toContain("maxConcurrentJobs: 4");
    expect(makeControlClientCalls).toEqual([
      { host: "127.0.0.1", port: 56373 },
    ]);
  });

  test("extra positional argument is a usage error (exit 2), no control client built", async () => {
    const { deps, stderrLines, makeControlClientCalls } = makeHarness();
    const code = await runCli(["status", "bogus"], deps);
    expect(code).toBe(2);
    expect(stderrLines.join("\n")).toContain("unexpected extra argument");
    expect(makeControlClientCalls).toEqual([]);
  });

  test("empty roles/executors/models fall back to '(none)'", async () => {
    const controlClient = fakeControlClient({
      status: async () => ({
        deviceId: FAKE_DEVICE_ID,
        name: "test-node",
        platform: "linux",
        daemonVersion: "0.1.0",
        protocolVersion: "0.3.0",
        hfpPort: 56370,
        mcpPort: 56372,
        controlPort: 56373,
        roles: [],
        executors: [],
        models: [],
        activeJobs: 0,
        maxConcurrentJobs: 4,
      }),
    });
    const { deps, stdoutLines } = makeHarness({ controlClient });
    const code = await runCli(["status"], deps);
    expect(code).toBe(0);
    const output = stdoutLines.join("\n");
    expect(output).toContain("roles: (none)");
    expect(output).toContain("executors: (none)");
    expect(output).toContain("models: (none)");
  });

  test("DaemonUnreachableError yields a friendly stderr message and exit 1, no stack", async () => {
    const controlClient = fakeControlClient({
      status: async () => {
        throw new DaemonUnreachableError(
          "127.0.0.1",
          56373,
          new Error("ECONNREFUSED"),
        );
      },
    });
    const { deps, stderrLines } = makeHarness({ controlClient });
    const code = await runCli(["status"], deps);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain(
      "Could not reach the homefleet daemon on 127.0.0.1:56373",
    );
    expect(stderrLines.join("\n")).toContain("Is homefleetd running?");
  });
});

describe("unexpected errors", () => {
  test("a non-DaemonUnreachableError from loadConfig is reported cleanly (no stack) and returns 1", async () => {
    const { deps, stderrLines } = makeHarness();
    deps.loadConfig = async () => {
      throw new Error("config.json is not valid JSON");
    };
    const code = await runCli(["status"], deps);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain("config.json is not valid JSON");
    expect(stderrLines.join("\n")).not.toMatch(/at .*\.ts:\d+/);
  });
});

describe("dashboard", () => {
  test("prints the URL from the live control port and opens it", async () => {
    const harness = makeHarness({
      controlClient: fakeControlClient({
        status: async () => ({
          ...(await fakeControlClient().status()),
          controlPort: 56399,
        }),
      }),
    });
    const opened: string[] = [];
    harness.deps.openUrl = async (url) => {
      opened.push(url);
    };
    const code = await runCli(["dashboard"], harness.deps);
    expect(code).toBe(0);
    expect(harness.stdoutLines).toContain(
      "HomeFleet dashboard: http://127.0.0.1:56399/",
    );
    expect(opened).toEqual(["http://127.0.0.1:56399/"]);
  });

  test("--no-open prints but does not open", async () => {
    const harness = makeHarness();
    const opened: string[] = [];
    harness.deps.openUrl = async (url) => {
      opened.push(url);
    };
    expect(await runCli(["dashboard", "--no-open"], harness.deps)).toBe(0);
    expect(opened).toEqual([]);
    expect(harness.stdoutLines.join("\n")).toContain("http://127.0.0.1:56373/");
  });

  test("an opener failure is a hint, not a failure", async () => {
    const harness = makeHarness();
    harness.deps.openUrl = async () => {
      throw new Error("no browser");
    };
    expect(await runCli(["dashboard"], harness.deps)).toBe(0);
    expect(harness.stderrLines.join("\n")).toContain("no browser");
  });

  test("IPv6 control host is bracketed in the URL", async () => {
    const harness = makeHarness({
      config: fakeConfig({
        control: { host: "::1", port: 56373, dashboard: true },
      } as Partial<DaemonConfig>),
    });
    expect(await runCli(["dashboard", "--no-open"], harness.deps)).toBe(0);
    expect(harness.stdoutLines.join("\n")).toContain("http://[::1]:56373/");
  });

  test("disabled in config exits 1 with an explanation", async () => {
    const harness = makeHarness({
      config: fakeConfig({
        control: { host: "127.0.0.1", port: 56373, dashboard: false },
      } as Partial<DaemonConfig>),
    });
    expect(await runCli(["dashboard"], harness.deps)).toBe(1);
    expect(harness.stderrLines.join("\n")).toContain("control.dashboard");
  });

  test("daemon not running reports unreachable", async () => {
    const harness = makeHarness({
      controlClient: fakeControlClient({
        status: async () => {
          throw new DaemonUnreachableError("127.0.0.1", 56373, new Error("x"));
        },
      }),
    });
    expect(await runCli(["dashboard"], harness.deps)).toBe(1);
    expect(harness.stderrLines.join("\n")).toContain("Is homefleetd running?");
  });

  test("unknown extra argument is a usage error", async () => {
    const harness = makeHarness();
    expect(await runCli(["dashboard", "--nope"], harness.deps)).toBe(2);
  });
});

describe("unpair", () => {
  const PEER = {
    deviceId: FAKE_PEER_DEVICE_ID,
    name: "peer-node",
    reachable: true,
  };
  const STALE = {
    deviceId: "c".repeat(64),
    name: "peer-node",
    reachable: false,
  };

  function clientWith(
    nodes: Array<{ deviceId: string; name: string; reachable: boolean }>,
    overrides: Partial<ControlClientLike> = {},
  ): { client: ControlClientLike; unpaired: string[] } {
    const unpaired: string[] = [];
    const client = fakeControlClient({
      nodes: async () => nodes,
      unpair: async (deviceId) => {
        unpaired.push(deviceId);
        return { deviceId, name: "peer-node", canceledJobs: 0 };
      },
      ...overrides,
    });
    return { client, unpaired };
  }

  test("no argument is a usage error (exit 2), no control client built", async () => {
    const h = makeHarness();
    expect(await runCli(["unpair"], h.deps)).toBe(2);
    expect(h.stderrLines.join("\n")).toMatch(/usage: homefleet unpair/);
    expect(h.makeControlClientCalls).toEqual([]);
  });

  test("two positional arguments is a usage error (exit 2)", async () => {
    const h = makeHarness();
    expect(await runCli(["unpair", "a", "b", "--yes"], h.deps)).toBe(2);
    expect(h.makeControlClientCalls).toEqual([]);
  });

  test("an unknown option is a usage error (exit 2)", async () => {
    const h = makeHarness();
    expect(await runCli(["unpair", "peer-node", "--force"], h.deps)).toBe(2);
    expect(h.stderrLines.join("\n")).toMatch(/unknown option.*--force/);
  });

  test("without --yes it previews, changes nothing, and exits 1", async () => {
    const { client, unpaired } = clientWith([PEER]);
    const h = makeHarness({ controlClient: client });
    expect(await runCli(["unpair", "peer-node"], h.deps)).toBe(1);
    expect(h.stdoutLines).toEqual([
      `Would unpair peer-node (${FAKE_PEER_DEVICE_ID}).`,
    ]);
    expect(h.stderrLines).toEqual([
      "Nothing changed. Re-run with --yes to confirm.",
    ]);
    expect(unpaired).toEqual([]);
  });

  test("with --yes it unpairs the resolved full deviceId and explains one-sidedness", async () => {
    const { client, unpaired } = clientWith([PEER]);
    const h = makeHarness({ controlClient: client });
    expect(await runCli(["unpair", "--yes", "bbbbbbbb"], h.deps)).toBe(0);
    expect(unpaired).toEqual([FAKE_PEER_DEVICE_ID]);
    expect(h.stdoutLines).toEqual([
      `Unpaired peer-node (${FAKE_PEER_DEVICE_ID}).`,
      'peer-node may still list this node as paired; run "homefleet unpair" there too to end trust both ways.',
    ]);
  });

  test("reports canceled jobs when there were any", async () => {
    const { client } = clientWith([PEER], {
      unpair: async (deviceId) => ({
        deviceId,
        name: "peer-node",
        canceledJobs: 2,
      }),
    });
    const h = makeHarness({ controlClient: client });
    expect(await runCli(["unpair", "peer-node", "--yes"], h.deps)).toBe(0);
    expect(h.stdoutLines).toContain(
      "Canceled 2 job(s) it had queued or running here.",
    );
  });

  test("no match exits 1 with a pointer to `homefleet nodes`", async () => {
    const { client, unpaired } = clientWith([PEER]);
    const h = makeHarness({ controlClient: client });
    expect(await runCli(["unpair", "desktop", "--yes"], h.deps)).toBe(1);
    expect(h.stderrLines).toEqual([
      'No paired node matches "desktop". Run "homefleet nodes" to list them.',
    ]);
    expect(unpaired).toEqual([]);
  });

  test("an ambiguous name exits 1 listing every candidate with its full id", async () => {
    const { client, unpaired } = clientWith([PEER, STALE]);
    const h = makeHarness({ controlClient: client });
    expect(await runCli(["unpair", "peer-node", "--yes"], h.deps)).toBe(1);
    expect(h.stderrLines).toEqual([
      '"peer-node" matches 2 paired nodes:',
      `  peer-node  ${FAKE_PEER_DEVICE_ID}`,
      `  peer-node  ${"c".repeat(64)}`,
      "Re-run with the full device ID.",
    ]);
    expect(unpaired).toEqual([]);
  });

  test("a 404 from the daemon (raced another unpair) exits 1 with a clear line", async () => {
    const { client } = clientWith([PEER], {
      unpair: async () => {
        throw new ControlRequestError(404, "no paired node with deviceId …");
      },
    });
    const h = makeHarness({ controlClient: client });
    expect(await runCli(["unpair", "peer-node", "--yes"], h.deps)).toBe(1);
    expect(h.stderrLines).toEqual(["peer-node is no longer paired."]);
  });

  test("a 500 from the daemon is reported cleanly (no stack) and exits 1", async () => {
    const { client } = clientWith([PEER], {
      unpair: async () => {
        throw new ControlRequestError(500, "removal was not saved");
      },
    });
    const h = makeHarness({ controlClient: client });
    expect(await runCli(["unpair", "peer-node", "--yes"], h.deps)).toBe(1);
    expect(h.stderrLines.join("\n")).toMatch(/removal was not saved/);
    expect(h.stderrLines.join("\n")).not.toMatch(/\bat .*\.ts:\d+/);
  });

  test("DaemonUnreachableError yields the friendly message and exit 1", async () => {
    const { client } = clientWith([], {
      nodes: async () => {
        throw new DaemonUnreachableError(
          "127.0.0.1",
          56373,
          new Error("ECONNREFUSED"),
        );
      },
    });
    const h = makeHarness({ controlClient: client });
    expect(await runCli(["unpair", "peer-node", "--yes"], h.deps)).toBe(1);
    expect(h.stderrLines.join("\n")).toMatch(/Is homefleetd running\?/);
  });

  test("usage text lists the command", async () => {
    const h = makeHarness();
    await runCli(["--help"], h.deps);
    expect(h.stdoutLines.join("\n")).toMatch(
      /homefleet unpair <name\|deviceId> \[--yes\]/,
    );
  });
});

describe("upgrade", () => {
  function statusAt(
    daemonVersion: string,
    extra: Partial<ControlStatus> = {},
  ): ControlStatus {
    return {
      deviceId: FAKE_DEVICE_ID,
      name: "n",
      platform: "win32",
      daemonVersion,
      protocolVersion: "0.3.0",
      hfpPort: 1,
      mcpPort: 2,
      controlPort: 3,
      roles: [],
      executors: [],
      models: [],
      activeJobs: 0,
      maxConcurrentJobs: 1,
      ...extra,
    };
  }

  /** Harness with a fake clock: every sleep advances it. */
  function upgradeHarness(client: ControlClientLike) {
    const h = makeHarness({ controlClient: client });
    let clock = 1_000;
    h.deps.now = () => clock;
    h.deps.sleep = async (ms) => {
      clock += ms;
    };
    return h;
  }

  test("--check reports an available upgrade", async () => {
    const h = makeHarness({
      controlClient: fakeControlClient({
        checkUpgrade: async () => ({
          current: "0.5.0",
          latest: "0.5.1",
          available: true,
        }),
      }),
    });
    expect(await runCli(["upgrade", "--check"], h.deps)).toBe(0);
    expect(h.stdoutLines).toEqual(["Upgrade available: 0.5.0 → 0.5.1"]);
  });

  test("--check when up to date", async () => {
    const h = makeHarness();
    expect(await runCli(["upgrade", "--check"], h.deps)).toBe(0);
    expect(h.stdoutLines[0]).toMatch(/^Up to date \(0\.5\.0/);
  });

  test("passes --to and --force, waits through the restart, reports success", async () => {
    const calls: unknown[] = [];
    const statuses = [
      () =>
        Promise.reject(
          new DaemonUnreachableError("127.0.0.1", 56373, undefined),
        ),
      () => Promise.resolve(statusAt("0.5.1")),
    ];
    const h = upgradeHarness(
      fakeControlClient({
        upgrade: async (input) => {
          calls.push(input);
          return { from: "0.5.0", to: "0.5.1" };
        },
        status: () =>
          (statuses.shift() ?? (() => Promise.resolve(statusAt("0.5.1"))))(),
      }),
    );
    expect(await runCli(["upgrade", "--to", "0.5.1", "--force"], h.deps)).toBe(
      0,
    );
    expect(calls).toEqual([{ targets: "self", version: "0.5.1", force: true }]);
    expect(h.stdoutLines.at(-1)).toBe("Upgraded to 0.5.1.");
  });

  test("a rollback is reported with its reason and exit 1", async () => {
    const h = upgradeHarness(
      fakeControlClient({
        status: async () =>
          statusAt("0.5.0", {
            lastUpgrade: {
              from: "0.5.0",
              to: "0.5.1",
              outcome: "rolled-back",
              reason: "health check failed",
              at: 5_000,
            },
          }),
      }),
    );
    expect(await runCli(["upgrade"], h.deps)).toBe(1);
    expect(h.stderrLines.at(-1)).toBe(
      "Upgrade to 0.5.1 failed and was rolled back to 0.5.0: health check failed",
    );
  });

  test("an old lastUpgrade from a previous run is ignored", async () => {
    const statuses = [
      statusAt("0.5.0", {
        lastUpgrade: { from: "0.4.9", to: "0.5.1", outcome: "failed", at: 10 },
      }),
      statusAt("0.5.1"),
    ];
    const h = upgradeHarness(
      fakeControlClient({
        status: async () => statuses.shift() ?? statusAt("0.5.1"),
      }),
    );
    expect(await runCli(["upgrade"], h.deps)).toBe(0);
  });

  test("a refusal prints the daemon's reason", async () => {
    const h = makeHarness({
      controlClient: fakeControlClient({
        upgrade: async () => {
          throw new ControlRequestError(
            409,
            "1 job(s) running; wait or pass --force",
            "busy",
          );
        },
      }),
    });
    expect(await runCli(["upgrade"], h.deps)).toBe(1);
    expect(h.stderrLines).toEqual([
      "Upgrade refused: 1 job(s) running; wait or pass --force",
    ]);
  });

  test("times out when the daemon never comes back", async () => {
    const h = upgradeHarness(
      fakeControlClient({
        status: () =>
          Promise.reject(
            new DaemonUnreachableError("127.0.0.1", 56373, undefined),
          ),
      }),
    );
    expect(await runCli(["upgrade"], h.deps)).toBe(1);
    expect(h.stderrLines.at(-1)).toMatch(
      /^Timed out waiting for homefleetd to come back on 0\.5\.1/,
    );
  });

  test("the timeout path reads the result file when there is one", async () => {
    const h = upgradeHarness(
      fakeControlClient({
        status: () =>
          Promise.reject(
            new DaemonUnreachableError("127.0.0.1", 56373, undefined),
          ),
      }),
    );
    h.deps.readUpgradeResult = () => ({
      from: "0.5.0",
      to: "0.5.1",
      outcome: "failed",
      reason: "rollback unavailable",
      at: 999_999_999,
    });
    expect(await runCli(["upgrade"], h.deps)).toBe(1);
    expect(h.stderrLines.at(-1)).toBe(
      "Upgrade to 0.5.1 failed: rollback unavailable",
    );
  });

  test.each([[["--to"]], [["--to", "latest"]], [["--bogus"]]])(
    "bad args %j → exit 2",
    async (args) => {
      const h = makeHarness();
      expect(await runCli(["upgrade", ...args], h.deps)).toBe(2);
    },
  );
});

describe("upgrade visibility (v0.5.1)", () => {
  const baseStatus: ControlStatus = {
    deviceId: FAKE_DEVICE_ID,
    name: "test-node",
    platform: "win32",
    daemonVersion: "0.5.1",
    protocolVersion: "0.3.0",
    hfpPort: 56370,
    mcpPort: 56372,
    controlPort: 56373,
    roles: ["execution"],
    executors: ["command"],
    models: [],
    activeJobs: 0,
    maxConcurrentJobs: 2,
  };

  function statusOutput(status: ControlStatus): Promise<string[]> {
    const h = makeHarness({
      controlClient: fakeControlClient({ status: async () => status }),
    });
    return runCli(["status"], h.deps).then((code) => {
      expect(code).toBe(0);
      return h.stdoutLines;
    });
  }

  test("nodes shows each peer's VERSION and per-model status", async () => {
    const h = makeHarness({
      controlClient: fakeControlClient({
        nodes: async () => [
          {
            deviceId: FAKE_PEER_DEVICE_ID,
            name: "tower",
            host: "192.168.68.73",
            port: 56370,
            reachable: true,
            nodeInfo: {
              deviceId: FAKE_PEER_DEVICE_ID,
              name: "tower",
              daemonVersion: "0.5.1",
              protocolVersion: "0.3.0",
              platform: "win32",
              roles: ["inference"],
              executors: ["write"],
              models: [{ id: "qwen", status: "not_served" }, { id: "plain" }],
              hardware: { cpu: "x", ramBytes: 1, gpus: [] },
              maxConcurrentJobs: 2,
              activeJobs: 0,
            },
          },
          { deviceId: "c".repeat(64), name: "sleepy", reachable: false },
        ],
      }),
    });
    expect(await runCli(["nodes"], h.deps)).toBe(0);
    const [header, tower, sleepy] = h.stdoutLines;
    expect(header).toMatch(
      /^NAME\s+DEVICE ID\s+REACHABLE\s+VERSION\s+ROLES\s+EXECUTORS\s+MODELS$/,
    );
    expect(tower).toMatch(/\byes\s+0\.5\.1\s+inference\b/);
    expect(tower).toMatch(/qwen \(not_served\),plain$/);
    expect(sleepy).toMatch(/\bno\s+-\s+-/);
  });

  test("status shows per-model status", async () => {
    const lines = await statusOutput({
      ...baseStatus,
      models: [
        { id: "a", status: "ok" },
        { id: "b", status: "unreachable" },
        { id: "c" },
      ],
    });
    expect(lines).toContain("models: a (ok), b (unreachable), c");
  });

  test("status reports no upgrade when none ever ran", async () => {
    expect(await statusOutput(baseStatus)).toContain("lastUpgrade: (none)");
  });

  test("status reports a successful last upgrade", async () => {
    const lines = await statusOutput({
      ...baseStatus,
      lastUpgrade: {
        from: "0.5.0",
        to: "0.5.1",
        outcome: "succeeded",
        at: Date.UTC(2026, 9, 22, 10, 0, 0),
      },
    });
    expect(lines).toContain(
      "lastUpgrade: 0.5.0 → 0.5.1 succeeded at 2026-10-22T10:00:00.000Z",
    );
  });

  test("status reports a rolled-back upgrade with its reason", async () => {
    const lines = await statusOutput({
      ...baseStatus,
      daemonVersion: "0.5.1",
      lastUpgrade: {
        from: "0.5.1",
        to: "0.5.2",
        outcome: "rolled-back",
        reason: "the 0.5.2 daemon did not report its version within 60000 ms",
        at: Date.UTC(2026, 9, 22, 11, 0, 0),
      },
    });
    expect(lines).toContain(
      "lastUpgrade: 0.5.1 → 0.5.2 rolled-back at 2026-10-22T11:00:00.000Z " +
        "(the 0.5.2 daemon did not report its version within 60000 ms)",
    );
  });
});

describe("fleet upgrade", () => {
  const PEER_A = `a1${"0".repeat(62)}`;
  const PEER_B = `b2${"0".repeat(62)}`;
  const PEER_B2 = `b2${"0".repeat(10)}${"1".repeat(52)}`;

  function peer(
    deviceId: string,
    name: string,
    state: PeerRolloutStatus["state"],
    extra: Partial<PeerRolloutStatus> = {},
  ): PeerRolloutStatus {
    return { deviceId, name, from: "0.5.0", state, ...extra };
  }

  function rollout(
    peers: PeerRolloutStatus[],
    self: RolloutStatus["self"],
    state: RolloutStatus["state"] = "running",
  ): RolloutStatus {
    return {
      id: "r1",
      target: "0.5.2",
      startedAt: "2026-10-22T12:00:00.000Z",
      state,
      peers,
      self,
    };
  }

  function statusAt(daemonVersion: string): ControlStatus {
    return {
      deviceId: FAKE_DEVICE_ID,
      name: "n",
      platform: "win32",
      daemonVersion,
      protocolVersion: "0.4.0",
      hfpPort: 1,
      mcpPort: 2,
      controlPort: 3,
      roles: [],
      executors: [],
      models: [],
      activeJobs: 0,
      maxConcurrentJobs: 1,
    };
  }

  function nodeEntry(deviceId: string, name: string) {
    return { deviceId, name, reachable: true };
  }

  /** Harness with a fake clock: every sleep advances it. */
  function harness(client: ControlClientLike) {
    const h = makeHarness({ controlClient: client });
    let clock = 1_000;
    h.deps.now = () => clock;
    h.deps.sleep = async (ms) => {
      clock += ms;
    };
    return h;
  }

  /** `upgrades()` replays `polls` in order, repeating the last one. */
  function replay(polls: Array<RolloutStatus | Error | null>) {
    return async (): Promise<RolloutStatus | null> => {
      const next = polls.length > 1 ? polls.shift() : polls[0];
      if (next instanceof Error) {
        throw next;
      }
      return next ?? null;
    };
  }

  test("prints the plan and per-peer progress, then waits for self", async () => {
    const statuses = [statusAt("0.5.0"), statusAt("0.5.0"), statusAt("0.5.2")];
    const h = harness(
      fakeControlClient({
        status: async () => statuses.shift() ?? statusAt("0.5.2"),
        upgrade: async () =>
          rollout(
            [peer(PEER_A, "alpha", "pending"), peer(PEER_B, "beta", "pending")],
            { state: "pending" },
          ),
        upgrades: replay([
          rollout(
            [
              peer(PEER_A, "alpha", "restarting"),
              peer(PEER_B, "beta", "pending"),
            ],
            { state: "pending" },
          ),
          rollout(
            [
              peer(PEER_A, "alpha", "succeeded"),
              peer(PEER_B, "beta", "succeeded"),
            ],
            { state: "pending" },
          ),
          rollout(
            [
              peer(PEER_A, "alpha", "succeeded"),
              peer(PEER_B, "beta", "succeeded"),
            ],
            { state: "restarting" },
          ),
        ]),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(0);
    expect(h.stdoutLines).toEqual([
      "Rolling out 0.5.2 to: alpha (0.5.0), beta (0.5.0); this node last.",
      "  alpha: restarting",
      "  alpha: succeeded",
      "  beta: succeeded",
      "Upgraded to 0.5.2.",
      "Rollout complete: 3 upgraded.",
    ]);
  });

  test("a peer refused between polls, then self restarts: the summary re-reads the saved rollout", async () => {
    const statuses = [statusAt("0.5.0"), statusAt("0.5.2")];
    const refused = peer(PEER_A, "tower", "refused", {
      reason: "UPGRADE_DISABLED: remote upgrades are disabled on this node",
    });
    const h = harness(
      fakeControlClient({
        status: async () => statuses.shift() ?? statusAt("0.5.2"),
        upgrade: async () =>
          rollout([peer(PEER_A, "tower", "pending")], { state: "pending" }),
        upgrades: replay([
          // The last poll before this node's restart: tower still pushing.
          rollout([peer(PEER_A, "tower", "pushing")], { state: "pending" }),
          // The daemon went down: tower was refused, self handed off.
          new DaemonUnreachableError("127.0.0.1", 1, new Error("down")),
          // The restarted daemon serves the rollout it saved.
          rollout([refused], { state: "succeeded" }, "done"),
        ]),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(1);
    expect(h.stdoutLines).toContain("Upgraded to 0.5.2.");
    expect(h.stderrLines).toContain(
      "Rollout finished with problems: 1 upgraded.",
    );
    expect(h.stderrLines).toContain(
      "tower: refused (UPGRADE_DISABLED: remote upgrades are disabled on this node)",
    );
    expect(h.stderrLines.join("\n")).not.toContain("pushing");
  });

  test("after the restart, a daemon without the saved rollout falls back to the last poll", async () => {
    const statuses = [statusAt("0.5.0"), statusAt("0.5.2")];
    const h = harness(
      fakeControlClient({
        status: async () => statuses.shift() ?? statusAt("0.5.2"),
        upgrade: async () =>
          rollout([peer(PEER_A, "alpha", "pending")], { state: "pending" }),
        upgrades: replay([
          rollout([peer(PEER_A, "alpha", "succeeded")], {
            state: "restarting",
          }),
          null,
        ]),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(0);
    expect(h.stdoutLines.at(-1)).toBe("Rollout complete: 2 upgraded.");
  });

  test("stops and exits 1 when a peer rolls back", async () => {
    const h = harness(
      fakeControlClient({
        upgrade: async () =>
          rollout(
            [peer(PEER_A, "alpha", "pending"), peer(PEER_B, "beta", "pending")],
            { state: "pending" },
          ),
        upgrades: replay([
          rollout(
            [
              peer(PEER_A, "alpha", "rolled-back", {
                reason: "health check failed",
              }),
              peer(PEER_B, "beta", "pending"),
            ],
            { state: "pending" },
            "stopped",
          ),
        ]),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(1);
    expect(h.stdoutLines).toContain(
      "  alpha: rolled-back (health check failed)",
    );
    expect(h.stderrLines).toContain("Rollout stopped at alpha: rolled-back.");
  });

  test("a rollout stopped with only a self reason prints that reason", async () => {
    const h = harness(
      fakeControlClient({
        upgrade: async () =>
          rollout([peer(PEER_A, "alpha", "pending")], { state: "pending" }),
        upgrades: replay([
          rollout(
            [peer(PEER_A, "alpha", "succeeded")],
            { state: "pending", reason: "peer list failed: boom" },
            "stopped",
          ),
        ]),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(1);
    expect(h.stderrLines).toContain("Rollout stopped: peer list failed: boom");
  });

  test("a refused peer does not stop the rollout but makes the exit 1", async () => {
    const h = harness(
      fakeControlClient({
        upgrade: async () =>
          rollout(
            [peer(PEER_A, "alpha", "pending"), peer(PEER_B, "beta", "pending")],
            { state: "skipped" },
          ),
        upgrades: replay([
          rollout(
            [
              peer(PEER_A, "alpha", "refused", {
                reason: "remote upgrades off",
              }),
              peer(PEER_B, "beta", "succeeded"),
            ],
            { state: "skipped" },
            "done",
          ),
        ]),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(1);
    expect(h.stdoutLines).toContain("  alpha: refused (remote upgrades off)");
    expect(h.stderrLines.join("\n")).toContain("alpha: refused");
  });

  test("--nodes resolves names and prefixes to full ids", async () => {
    const calls: unknown[] = [];
    const h = harness(
      fakeControlClient({
        nodes: async () =>
          [nodeEntry(PEER_A, "alpha"), nodeEntry(PEER_B, "beta")] as never,
        upgrade: async (input) => {
          calls.push(input);
          return rollout([peer(PEER_A, "alpha", "pending")], {
            state: "skipped",
          });
        },
        upgrades: replay([
          rollout(
            [peer(PEER_A, "alpha", "succeeded")],
            { state: "skipped" },
            "done",
          ),
        ]),
      }),
    );
    const code = await runCli(
      [
        "fleet",
        "upgrade",
        "--to",
        "0.5.2",
        "--force-local",
        "--nodes",
        "alpha",
        PEER_B.slice(0, 8),
      ],
      h.deps,
    );
    expect(code).toBe(0);
    expect(calls).toEqual([
      { targets: [PEER_A, PEER_B], version: "0.5.2", forceLocal: true },
    ]);
  });

  test("--nodes with an ambiguous prefix exits 2", async () => {
    let upgraded = false;
    const h = harness(
      fakeControlClient({
        nodes: async () =>
          [nodeEntry(PEER_B, "beta"), nodeEntry(PEER_B2, "gamma")] as never,
        upgrade: async () => {
          upgraded = true;
          return rollout([], { state: "skipped" });
        },
      }),
    );
    expect(
      await runCli(["fleet", "upgrade", "--nodes", "b2000000"], h.deps),
    ).toBe(2);
    expect(upgraded).toBe(false);
  });

  test("bad arguments exit 2", async () => {
    const h = harness(
      fakeControlClient({
        nodes: async () => [nodeEntry(PEER_A, "alpha")] as never,
      }),
    );
    expect(
      await runCli(["fleet", "upgrade", "--nodes", "nobody"], h.deps),
    ).toBe(2);
    expect(await runCli(["fleet", "upgrade", "--nodes"], h.deps)).toBe(2);
    expect(await runCli(["fleet", "upgrade", "--bogus"], h.deps)).toBe(2);
    expect(await runCli(["fleet"], h.deps)).toBe(2);
  });

  test("rollout survives the local restart", async () => {
    const statuses = [statusAt("0.5.0"), statusAt("0.5.2")];
    const h = harness(
      fakeControlClient({
        status: async () => statuses.shift() ?? statusAt("0.5.2"),
        upgrade: async () =>
          rollout([peer(PEER_A, "alpha", "pending")], { state: "pending" }),
        upgrades: replay([
          rollout([peer(PEER_A, "alpha", "succeeded")], { state: "pending" }),
          new DaemonUnreachableError("127.0.0.1", 56373, undefined),
        ]),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(0);
    expect(h.stdoutLines.at(-1)).toBe("Rollout complete: 2 upgraded.");
  });

  test("an unexpected null rollout while self is pending falls back to waiting", async () => {
    const statuses = [statusAt("0.5.0"), statusAt("0.5.2")];
    const h = harness(
      fakeControlClient({
        status: async () => statuses.shift() ?? statusAt("0.5.2"),
        upgrade: async () =>
          rollout([peer(PEER_A, "alpha", "succeeded")], { state: "pending" }),
        upgrades: replay([null]),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(0);
  });

  test("a locked fleet is reported as refused", async () => {
    const h = harness(
      fakeControlClient({
        upgrade: async () => {
          throw new ControlRequestError(409, "an upgrade is running", "locked");
        },
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(1);
    expect(h.stderrLines).toEqual([
      "Fleet upgrade refused: an upgrade is running",
    ]);
  });

  test("nothing to do", async () => {
    const h = harness(
      fakeControlClient({
        upgrade: async () => rollout([], { state: "skipped" }, "done"),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(0);
    expect(h.stdoutLines).toEqual(["Everything is already on 0.5.2."]);
  });

  test("names each skipped peer and why, before the plan", async () => {
    const h = harness(
      fakeControlClient({
        upgrade: async () => ({
          ...rollout([], { state: "skipped" }, "done"),
          skipped: [
            {
              deviceId: PEER_A,
              name: "laptop",
              code: "unreachable",
              reason: "unreachable",
            },
            {
              deviceId: PEER_B,
              name: "nuc",
              code: "already-on-release",
              reason: "already on 0.5.2 (abcdef012345)",
            },
          ],
        }),
      }),
    );
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(0);
    expect(h.stdoutLines).toEqual([
      "Skipping laptop: unreachable.",
      "Skipping nuc: already on 0.5.2 (abcdef012345).",
      "Everything is already on 0.5.2.",
    ]);
  });

  test("skipped peers and a rollout to this node only", async () => {
    const h = harness(
      fakeControlClient({
        upgrade: async () => ({
          ...rollout([], { state: "pending" }, "running"),
          skipped: [
            {
              deviceId: PEER_A,
              name: "laptop",
              code: "unreachable",
              reason: "unreachable",
            },
          ],
        }),
        upgrades: async () => ({
          ...rollout([], { state: "restarting" }),
        }),
      }),
    );
    await runCli(["fleet", "upgrade"], h.deps);
    expect(h.stdoutLines.slice(0, 2)).toEqual([
      "Skipping laptop: unreachable.",
      "Rolling out 0.5.2 to this node only.",
    ]);
  });
});

describe("control token on upgrade (v0.6.0)", () => {
  const BAD_TOKEN_MESSAGE =
    "Refused: the daemon's control token didn't match " +
    `(${path.join("/fake/data-dir", "control-token")}). ` +
    "Is homefleetd v0.6.0+ running from this data directory?";

  function badToken(): ControlClientLike {
    return fakeControlClient({
      upgrade: async () => {
        throw new ControlRequestError(
          403,
          "control token required",
          "bad-token",
        );
      },
    });
  }

  test("the client factory gets a token getter backed by readControlToken", async () => {
    const h = makeHarness();
    const reads: string[] = [];
    h.deps.readControlToken = (dataDir) => {
      reads.push(dataDir);
      return "T";
    };
    await runCli(["status"], h.deps);
    const getter = h.makeControlClientTokens[0];
    expect(typeof getter).toBe("function");
    expect(typeof getter === "function" && getter()).toBe("T");
    expect(reads).toEqual(["/fake/data-dir"]);
  });

  test("without readControlToken the getter yields undefined", async () => {
    const h = makeHarness();
    await runCli(["status"], h.deps);
    const getter = h.makeControlClientTokens[0];
    expect(typeof getter === "function" && getter()).toBeUndefined();
  });

  test("homefleet upgrade explains a bad-token refusal", async () => {
    const h = makeHarness({ controlClient: badToken() });
    expect(await runCli(["upgrade"], h.deps)).toBe(1);
    expect(h.stderrLines).toEqual([BAD_TOKEN_MESSAGE]);
  });

  test("homefleet fleet upgrade explains a bad-token refusal", async () => {
    const h = makeHarness({ controlClient: badToken() });
    expect(await runCli(["fleet", "upgrade"], h.deps)).toBe(1);
    expect(h.stderrLines).toEqual([BAD_TOKEN_MESSAGE]);
  });
});

describe("release candidates (--candidate)", () => {
  const S = "5".repeat(64);
  const OLD = "6".repeat(64);
  const TAG = "v0.8.0-rc.2";

  function statusOf(
    daemonVersion: string,
    releaseSha256?: string,
  ): ControlStatus {
    return {
      deviceId: FAKE_DEVICE_ID,
      name: "n",
      platform: "win32",
      daemonVersion,
      protocolVersion: "0.5.0",
      hfpPort: 1,
      mcpPort: 2,
      controlPort: 3,
      roles: [],
      executors: [],
      models: [],
      activeJobs: 0,
      maxConcurrentJobs: 1,
      ...(releaseSha256 !== undefined ? { releaseSha256 } : {}),
    };
  }

  function clocked(client: ControlClientLike) {
    const h = makeHarness({ controlClient: client });
    let clock = 1_000;
    h.deps.now = () => clock;
    h.deps.sleep = async (ms) => {
      clock += ms;
    };
    return h;
  }

  test("upgrade --candidate sends the tag and waits for the candidate's hash, not just the version", async () => {
    const calls: unknown[] = [];
    const statuses = [statusOf("0.8.0", OLD), statusOf("0.8.0", S)];
    const h = clocked(
      fakeControlClient({
        upgrade: async (input) => {
          calls.push(input);
          return { from: "0.8.0", to: "0.8.0", sha256: S, candidate: true };
        },
        status: async () =>
          (statuses.length > 1
            ? statuses.shift()
            : statuses[0]) as ControlStatus,
      }),
    );
    expect(await runCli(["upgrade", "--candidate", TAG], h.deps)).toBe(0);
    expect(calls).toEqual([{ targets: "self", candidate: TAG }]);
    expect(h.stdoutLines.at(-1)).toBe(
      `Upgraded to 0.8.0 (sha256 ${S.slice(0, 12)}).`,
    );
  });

  test("upgrade --candidate never succeeds on the old hash", async () => {
    const h = clocked(
      fakeControlClient({
        upgrade: async () => ({
          from: "0.8.0",
          to: "0.8.0",
          sha256: S,
          candidate: true,
        }),
        status: async () => statusOf("0.8.0", OLD),
      }),
    );
    expect(await runCli(["upgrade", "--candidate", TAG], h.deps)).toBe(1);
    expect(h.stderrLines.at(-1)).toMatch(/^Timed out/);
  });

  test.each([
    [["upgrade", "--candidate", TAG, "--to", "0.8.0"]],
    [["upgrade", "--to", "0.8.0", "--candidate", TAG]],
    [["upgrade", "--candidate", "0.8.0"]],
    [["upgrade", "--candidate", "v0.8.0-rc.0"]],
    [["upgrade", "--candidate"]],
    [["fleet", "upgrade", "--candidate", TAG, "--to", "0.8.0"]],
    [["fleet", "upgrade", "--candidate", "v0.8.0-beta.1"]],
  ])("%j is a usage error (exit 2)", async (argv) => {
    const h = makeHarness();
    expect(await runCli(argv, h.deps)).toBe(2);
    expect(h.stderrLines.join("\n")).toMatch(/--candidate/);
  });

  test("same-release prints Already running and exits 0", async () => {
    const h = clocked(
      fakeControlClient({
        upgrade: async () => {
          throw new ControlRequestError(
            409,
            `already running 0.8.0 (sha256 ${S.slice(0, 12)})`,
            "same-release",
          );
        },
        status: async () => statusOf("0.8.0", S),
      }),
    );
    expect(await runCli(["upgrade", "--candidate", TAG], h.deps)).toBe(0);
    expect(h.stdoutLines).toEqual([
      `Already running ${TAG} (sha256 ${S.slice(0, 12)}).`,
    ]);
  });

  test("an old daemon that refuses the candidate field gets a clear message", async () => {
    const h = clocked(
      fakeControlClient({
        upgrade: async () => {
          throw new ControlRequestError(
            400,
            'invalid upgrade request: (body): Unrecognized key: "candidate"',
          );
        },
        status: async () => statusOf("0.7.0"),
      }),
    );
    expect(await runCli(["upgrade", "--candidate", TAG], h.deps)).toBe(1);
    expect(h.stderrLines).toEqual([
      "The running homefleetd (0.7.0) does not support --candidate; upgrade it to a release first.",
    ]);
  });

  test("fleet upgrade --candidate sends the tag and waits for this node's hash", async () => {
    const calls: unknown[] = [];
    const statuses = [
      statusOf("0.8.0", OLD), // before
      statusOf("0.8.0", OLD), // restarting
      statusOf("0.8.0", S),
    ];
    const rollout: RolloutStatus = {
      id: "r1",
      target: "0.8.0",
      candidateSha256: S,
      startedAt: "2026-11-20T12:00:00.000Z",
      state: "running",
      peers: [],
      self: { state: "restarting" },
    };
    const h = clocked(
      fakeControlClient({
        upgrade: async (input) => {
          calls.push(input);
          return rollout;
        },
        status: async () =>
          (statuses.length > 1
            ? statuses.shift()
            : statuses[0]) as ControlStatus,
        upgrades: async () => ({ ...rollout, state: "done" }),
      }),
    );
    expect(await runCli(["fleet", "upgrade", "--candidate", TAG], h.deps)).toBe(
      0,
    );
    expect(calls).toEqual([{ targets: "fleet", candidate: TAG }]);
    expect(h.stdoutLines).toContain(
      `Upgraded to 0.8.0 (sha256 ${S.slice(0, 12)}).`,
    );
  });

  test("fleet upgrade against an old daemon refusing candidate gets the clear message", async () => {
    const h = clocked(
      fakeControlClient({
        upgrade: async () => {
          throw new ControlRequestError(
            400,
            'invalid upgrade request: (body): Unrecognized key: "candidate"',
          );
        },
        status: async () => statusOf("0.7.0"),
      }),
    );
    expect(await runCli(["fleet", "upgrade", "--candidate", TAG], h.deps)).toBe(
      1,
    );
    expect(h.stderrLines).toEqual([
      "The running homefleetd (0.7.0) does not support --candidate; upgrade it to a release first.",
    ]);
  });

  test("status prints the release hash, or unknown", async () => {
    const known = makeHarness({
      controlClient: fakeControlClient({
        status: async () => statusOf("0.8.0", S),
      }),
    });
    expect(await runCli(["status"], known.deps)).toBe(0);
    expect(known.stdoutLines).toContain(`releaseSha256: ${S.slice(0, 12)}`);
    const unknown = makeHarness({
      controlClient: fakeControlClient({
        status: async () => statusOf("0.8.0"),
      }),
    });
    expect(await runCli(["status"], unknown.deps)).toBe(0);
    expect(unknown.stdoutLines).toContain("releaseSha256: unknown");
  });
});
