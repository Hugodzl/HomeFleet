/**
 * engines.node end to end, on real in-process daemons with temp data dirs, a
 * fake GitHub and a fake updater. Each daemon is told which Node it runs
 * (`upgradeSeams.runtime.nodeVersion`), so one process can host a fleet with
 * an old Node on one peer. The release 0.8.1 declares the real floor
 * `^20.19.0 || >=22.12.0`.
 */
import { expect, test } from "vitest";
import { ControlClient } from "../cli/control-client.js";
import { resolveDataDir } from "../config/paths.js";
import { readControlTokenSync } from "../control/control-token.js";
import { Daemon } from "../daemon.js";
import { createDaemonHarness, HOST } from "../test-fixtures.js";
import {
  readUpgradeResultSync,
  upgradesDir,
  writeInstalledRelease,
} from "./files.js";
import { hashFile } from "./manifest.js";
import { readVerifiedCache } from "./prepare.js";
import type { RolloutStatus } from "./rollout.js";
import {
  FakeReleaseSource,
  makeTestKeys,
  writeSignedRelease,
} from "./test-release.js";

const h = createDaemonHarness({ tempPrefix: "homefleet-engines" });
const keys = makeTestKeys();
const FROM = "0.8.0";
const TO = "0.8.1";
const RC = "v0.8.1-rc.1";
const FLOOR = "^20.19.0 || >=22.12.0";
const OLD_NODE = "20.11.1";
const ENTRY = "/usr/lib/node_modules/homefleet/dist/bin/homefleetd.js";

interface Node {
  name: string;
  // Kept: a stopped daemon no longer answers deviceId.
  deviceId: string;
  nodeVersion: string;
  daemon: Daemon;
  dataDir: string;
  spawned: string[];
}

async function release(): Promise<{ origin: string; sha256: string }> {
  const origin = await h.tempDir("homefleet-engines-origin-");
  const written = await writeSignedRelease(origin, TO, keys, {
    engines: FLOOR,
  });
  return { origin, sha256: (await hashFile(written.tarballPath)).sha256 };
}

async function startNode(
  name: string,
  nodeVersion: string,
  origin: string,
  opts: { version?: string; dataDir?: string; port?: number } = {},
): Promise<Node> {
  const dataDir =
    opts.dataDir ??
    resolveDataDir({
      HOMEFLEET_DATA_DIR: await h.tempDir(`homefleet-engines-${name}-`),
    });
  const spawned: string[] = [];
  const daemon = new Daemon({
    dataDir,
    config: h.testConfig(name, {
      upgrade: { allowRemote: true },
      ...(opts.port !== undefined
        ? { hfp: { host: HOST, port: opts.port } }
        : {}),
    }),
    // GitHub has the final 0.8.1 and its candidate tag, same bytes.
    releaseSource: new FakeReleaseSource(origin, TO, { [RC]: origin }),
    requestShutdown: () => undefined,
    daemonVersion: opts.version ?? FROM,
    upgradeSeams: {
      publicKeys: [keys.publicKey],
      shutdownDelayMs: 0,
      spawnUpdater: (_updater, statePath) => spawned.push(statePath),
      runtime: {
        pid: 4242,
        execPath: process.execPath,
        argv: [process.execPath, ENTRY],
        platform: process.platform,
        nodeVersion,
      },
    },
  });
  await daemon.start();
  h.onCleanup(() => daemon.stop());
  return {
    name,
    deviceId: daemon.deviceId,
    nodeVersion,
    daemon,
    dataDir,
    spawned,
  };
}

async function seed(from: Node, to: Node): Promise<void> {
  await from.daemon.knownNodes.record({
    deviceId: to.daemon.deviceId,
    host: HOST,
    port: to.daemon.hfpPort,
    lastSeenAt: new Date().toISOString(),
    source: "static",
  });
}

function controlOf(node: Node): ControlClient {
  return new ControlClient({
    host: HOST,
    port: node.daemon.controlPort,
    token: readControlTokenSync(node.dataDir),
  });
}

/** The fake updater "installs" 0.8.1: restart the peer on it, same port and data dir. */
async function restartOnTarget(
  node: Node,
  origin: string,
  sha256: string,
): Promise<Node> {
  const port = node.daemon.hfpPort;
  await node.daemon.stop();
  await writeInstalledRelease(node.dataDir, { version: TO, sha256 });
  let restarted: Node | undefined;
  await h.waitUntil(
    async () => {
      try {
        restarted = await startNode(node.name, node.nodeVersion, origin, {
          version: TO,
          dataDir: node.dataDir,
          port,
        });
        return true;
      } catch {
        return false;
      }
    },
    15_000,
    `${node.name} restarted on ${TO}`,
  );
  return restarted as Node;
}

/** A requester and its peers, all on 0.8.0, paired both ways with known endpoints. */
async function fleet(
  origin: string,
  requesterNode: string,
  peerNodes: Record<string, string>,
) {
  const a = await startNode("requester", requesterNode, origin);
  const peers: Node[] = [];
  for (const [name, nodeVersion] of Object.entries(peerNodes)) {
    const p = await startNode(name, nodeVersion, origin);
    await h.pair(a.daemon, p.daemon);
    await seed(a, p);
    await seed(p, a);
    peers.push(p);
  }
  return { a, peers };
}

/**
 * Drives a rollout to its end: each peer whose fake updater was spawned is
 * restarted on the target, until `done` says the rollout is over.
 */
async function driveRollout(
  control: ControlClient,
  peers: Node[],
  origin: string,
  sha256: string,
  done: (rollout: RolloutStatus) => boolean,
): Promise<RolloutStatus> {
  const restarted = new Set<string>();
  let last: RolloutStatus | undefined;
  await h.waitUntil(
    async () => {
      for (const [i, peer] of peers.entries()) {
        if (peer.spawned.length > 0 && !restarted.has(peer.name)) {
          restarted.add(peer.name);
          peers[i] = await restartOnTarget(peer, origin, sha256);
        }
      }
      last = (await control.upgrades()) ?? undefined;
      return last !== undefined && done(last);
    },
    60_000,
    "the rollout to finish",
  );
  return last as RolloutStatus;
}

function peerState(rollout: RolloutStatus, node: Node) {
  return rollout.peers.find((p) => p.deviceId === node.deviceId);
}

test("fleet upgrade: the peer on an old Node refuses after fetching, the others and the requester upgrade", async () => {
  const { origin, sha256 } = await release();
  const { a, peers } = await fleet(origin, "22.12.0", {
    "old-node": OLD_NODE,
    "node-22": "22.12.0",
    "node-24": "24.13.0",
  });
  const [old, n22, n24] = peers as [Node, Node, Node];
  const control = controlOf(a);

  const started = await control.upgrade({ targets: "fleet", version: TO });
  expect(started).toMatchObject({ state: "running", target: TO });
  const rollout = await driveRollout(
    control,
    peers,
    origin,
    sha256,
    (r) => r.self.state === "restarting" || r.state !== "running",
  );

  expect(peerState(rollout, old)).toMatchObject({ state: "refused" });
  expect(peerState(rollout, old)?.reason).toContain(FLOOR);
  expect(peerState(rollout, old)?.reason).toContain(OLD_NODE);
  expect(peerState(rollout, n22)?.state).toBe("succeeded");
  expect(peerState(rollout, n24)?.state).toBe("succeeded");
  expect(rollout.self.state).toBe("restarting");
  expect(a.spawned).toHaveLength(1);

  // The refusing peer installed nothing; its verified copy stays cached and
  // its lastUpgrade says why, with the code the rollout keyed on.
  expect(old.spawned).toEqual([]);
  expect(
    await readVerifiedCache(upgradesDir(old.dataDir), { version: TO, sha256 }, [
      keys.publicKey,
    ]),
  ).toBeDefined();
  expect(readUpgradeResultSync(old.dataDir)).toMatchObject({
    to: TO,
    outcome: "failed",
    code: "node-engines",
  });
}, 120_000);

test("fleet upgrade --candidate from a requester on an old Node: peers upgrade, the requester refuses itself", async () => {
  const { origin, sha256 } = await release();
  const { a, peers } = await fleet(origin, OLD_NODE, { "node-22": "22.12.0" });
  const [n22] = peers as [Node];
  const control = controlOf(a);

  await control.upgrade({ targets: "fleet", candidate: RC });
  const rollout = await driveRollout(
    control,
    peers,
    origin,
    sha256,
    (r) => r.state !== "running",
  );

  expect(peerState(rollout, n22)?.state).toBe("succeeded");
  expect(rollout.state).toBe("done");
  expect(rollout.self.state).toBe("refused");
  expect(rollout.self.reason).toContain(FLOOR);
  expect(rollout.self.reason).toContain(OLD_NODE);
  expect(a.spawned).toEqual([]);
}, 120_000);

test("homefleet upgrade on an old Node: refused with the range and the running Node, nothing spawned", async () => {
  const { origin } = await release();
  const a = await startNode("solo", OLD_NODE, origin);
  const error = await controlOf(a)
    .upgrade({ targets: "self", version: TO })
    .catch((e: unknown) => e);
  expect(error).toMatchObject({ status: 409, code: "node-engines" });
  expect((error as Error).message).toContain(FLOOR);
  expect((error as Error).message).toContain(OLD_NODE);
  expect(a.spawned).toEqual([]);
});

test("fleet upgrade names the peers it skips: one already on the target, one unreachable", async () => {
  const { origin } = await release();
  const a = await startNode("requester", "22.12.0", origin);
  const current = await startNode("current", "22.12.0", origin, {
    version: TO,
  });
  const down = await startNode("down", "22.12.0", origin);
  for (const p of [current, down]) {
    await h.pair(a.daemon, p.daemon);
    await seed(a, p);
    await seed(p, a);
  }
  await down.daemon.stop();

  const started = await controlOf(a).upgrade({
    targets: "fleet",
    version: TO,
  });
  const rollout = started as RolloutStatus;
  expect(rollout.peers).toEqual([]);
  expect(rollout.skipped).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        deviceId: current.deviceId,
        code: "already-on-release",
        reason: expect.stringContaining(`already on ${TO}`),
      }),
      expect.objectContaining({
        deviceId: down.deviceId,
        code: "unreachable",
        reason: "unreachable",
      }),
    ]),
  );
  expect(rollout.skipped).toHaveLength(2);
}, 60_000);
