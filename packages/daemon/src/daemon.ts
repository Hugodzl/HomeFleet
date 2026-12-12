/**
 * The daemon assembly (M9): one `Daemon` class that wires every module —
 * identity, trust, pairing, HFP transport, discovery, workspace store,
 * write-artifact store, job manager, NodeInfo, and the MCP front — into a
 * runnable `homefleetd` process. Construction order is load-bearing and
 * documented inline; the matching teardown order lives in
 * {@link Daemon.stop}.
 */
import path from "node:path";
import {
  AgentExecutor,
  CommandExecutor,
  type Executor,
  type FinalizeWriteFn,
  WriteExecutor,
} from "@homefleet/executors";
import { HFP_PROTOCOL_VERSION, type NodeInfo } from "@homefleet/protocol";
import type { DaemonConfig } from "./config/config.js";
import {
  type ControlJobs,
  type ControlStatus,
  type ControlSurface,
  type PairConnectSummary,
  type ShutdownResult,
  startControlServer,
  type UnpairSummary,
} from "./control/control-server.js";
import {
  generateControlToken,
  writeControlToken,
} from "./control/control-token.js";
import { decideShutdown } from "./control/shutdown.js";
import { DiscoveryAggregator } from "./discovery/aggregator.js";
import { KnownNodesRegistry } from "./discovery/known-nodes.js";
import { loadOrCreateIdentity } from "./identity/identity.js";
import { JobManager } from "./jobs/job-manager.js";
import { registerJobRoutes } from "./jobs/routes.js";
import { createArtifactApplier } from "./mcp/artifact-applier.js";
import { DelegationRegistry } from "./mcp/delegation-registry.js";
import { startMcpHttpServer } from "./mcp/http-transport.js";
import {
  endpointSourceFromDiscovery,
  NodeDirectory,
} from "./mcp/node-directory.js";
import { createRepoResolver } from "./mcp/repo-resolver.js";
import { createMcpServer } from "./mcp/server.js";
import {
  advertisedModels,
  buildCatalog,
  DEFAULT_CATALOG_PROBE_TIMEOUT_MS,
  makeModelResolver,
  validateCatalog,
} from "./node/catalog.js";
import { startModelReprobe } from "./node/model-reprobe.js";
import { createNodeInfoProvider } from "./node/node-info.js";
import { PairingManager } from "./pairing/pairing.js";
import { HfpClient, type PairTarget } from "./transport/client.js";
import { NodeServer } from "./transport/server.js";
import { TrustStore } from "./trust/trust-store.js";
import { createAvailableUpgrade } from "./upgrade/available-upgrade.js";
import { pruneReleaseCache } from "./upgrade/cache-prune.js";
import {
  UpgradeCoordinator,
  type UpgradeCoordinatorOptions,
} from "./upgrade/coordinator.js";
import {
  readInstalledReleaseSync,
  readRolloutStatusSync,
  readUpgradeResultSync,
  toLastUpgrade,
  upgradesDir,
  writeRolloutStatus,
} from "./upgrade/files.js";
import {
  createFleetUpgradeSurface,
  type ServedRelease,
} from "./upgrade/fleet-upgrade.js";
import { prepareRelease } from "./upgrade/prepare.js";
import {
  GitHubReleaseSource,
  type ReleaseSource,
} from "./upgrade/release-source.js";
import { FleetRollout, restoreRolloutStatus } from "./upgrade/rollout.js";
import { createRolloutPeers } from "./upgrade/rollout-peers.js";
import { registerUpgradeRoutes } from "./upgrade/routes.js";
import { DAEMON_VERSION } from "./version.js";
import { ArtifactStore } from "./workspace/artifact-store.js";
import { registerWorkspaceRoutes } from "./workspace/routes.js";
import { WorkspaceStore } from "./workspace/workspace-store.js";

// Re-exported so existing consumers of the daemon assembly (this module's
// public surface) keep working; the string itself is owned by ./version.js.
export { DAEMON_VERSION };

export interface DaemonOptions {
  /** The data directory (identity, trust, config, workspaces live here). */
  dataDir: string;
  /** The loaded (validated) daemon config. */
  config: DaemonConfig;
  /**
   * Receives background failures that must not crash the daemon: the
   * DiscoveryAggregator's background errors, and failures thrown by
   * individual {@link Daemon.stop} teardown steps (so one component's
   * shutdown error doesn't prevent the daemon from reporting it while still
   * tearing down the rest). Defaults to a no-op.
   *
   * Known v0 limitation: NodeServer and the MCP front's post-listen async
   * socket errors are NOT routed here — those servers swallow their own
   * post-listen errors and take no onError param yet. The WorkspaceStore's
   * diagnostics are informational strings rather than errors, so they go to
   * {@link onDiagnostic} instead of here.
   */
  onError?: (error: unknown) => void;
  /**
   * Receives informational component diagnostics — operator-facing one-line
   * strings that are not failures (so they don't belong in {@link onError}).
   * Current sources: the WorkspaceStore's `logger` sink (eviction/gc notes
   * and the startup warning about a legacy pre-0.1 workspace cache layout,
   * which docs/reference/configuration.md promises the daemon logs) and the
   * DiscoveryAggregator's mDNS notices (collision- and watchdog-triggered
   * renames, rename-budget exhaustion). Defaults to a no-op.
   */
  onDiagnostic?: (message: string) => void;
  /**
   * Asks the hosting process for its normal graceful shutdown — homefleetd
   * passes its signal handler. The upgrade flow calls it after starting the
   * detached updater. Absent (tests, embedders) → upgrades are refused with
   * `unsupported`, since nothing would restart the daemon.
   */
  requestShutdown?: (reason: string) => void;
  /** Where upgrades come from; defaults to GitHub Releases. Tests inject a fake. */
  releaseSource?: ReleaseSource;
  /**
   * TEST-ONLY override of `DAEMON_VERSION`, applied to both the advertised
   * NodeInfo and the upgrade coordinator's `currentVersion`, so a test daemon
   * can be "older" than a fixture release. Never set in production.
   */
  daemonVersion?: string;
  /**
   * TEST-ONLY seams passed straight to the upgrade coordinator (fake install
   * runtime, recording updater spawn, test signing keys). Never set in
   * production.
   */
  upgradeSeams?: Pick<
    UpgradeCoordinatorOptions,
    "runtime" | "spawnUpdater" | "publicKeys" | "shutdownDelayMs"
  >;
}

/**
 * Everything a started daemon holds. Grouped in one object so "started" is a
 * single nullable field, not a dozen individually-nullable ones.
 */
interface DaemonRuntime {
  deviceId: string;
  trustStore: TrustStore;
  knownNodes: KnownNodesRegistry;
  pairingManager: PairingManager;
  nodeInfoProvider: () => NodeInfo;
  hfpClient: HfpClient;
  jobManager: JobManager;
  workspaceStore: WorkspaceStore;
  hfpPort: number;
  mcpPort: number;
  controlPort: number;
}

/**
 * The control API's outbound pairing attempt (`POST /control/pair/connect`):
 * performs the HFP pair handshake against `input.host:input.port` and, only
 * on acceptance, adds the peer to the LIVE trust store — the same trust
 * store `nodeServer` consults on every incoming request, so a paired-from-
 * the-CLI device is immediately usable, not just persisted to disk.
 *
 * Trusts the TLS-OBSERVED `serverDeviceId`, never the peer's claimed
 * `nodeInfo.deviceId` — `HfpClient.pair` already throws
 * `FingerprintMismatchError` if an accepted response's claimed identity
 * disagrees with the certificate presented, so by the time we get here the
 * two are guaranteed equal; this mirrors `PairingManager.handlePairRequest`,
 * which trusts the responder-side TLS-observed peer identity the same way.
 *
 * A rejected pairing (wrong/expired code) resolves `{accepted: false}` — it
 * is NOT an error. A thrown error (unreachable peer, TLS/timeout failure)
 * propagates to the caller, which turns it into a clean 4xx/5xx HTTP
 * response (see control-server.ts); it must never reach here as a stack
 * trace.
 *
 * A LOCAL trust-store failure AFTER the peer has already accepted is a
 * different animal from a peer/network failure: the peer's acceptance is an
 * irreversible remote side effect (its own trust store already has us), so
 * if `trustStore.add` then throws here, the two devices are left in a
 * one-sided trust state (peer trusts us; we don't yet trust it back). That
 * is thrown as a distinguishable error carrying `.status = 500` — not left
 * to fall into `pairingErrorStatus`'s generic 502 "the peer/attempt failed"
 * bucket — so a caller (and eventually the CLI/user) can tell "the peer
 * never accepted" apart from "the peer accepted but our local bookkeeping
 * failed", which calls for retrying THIS side, not a fresh pairing attempt.
 *
 * After trust is established, this ALSO seeds `knownNodes` with the peer's
 * HFP endpoint (the `input.host:input.port` this function just dialed) —
 * `NodeDirectory`'s endpoint source falls back to `knownNodes.list()` (see
 * `endpointSourceFromDiscovery`), so without this a freshly CLI-paired peer
 * reports `reachable: false` until live mDNS/UDP discovery independently
 * finds it, which is a known-flaky/blockable path (Windows firewalls in
 * particular). This is purely an accelerator, not the source of truth —
 * trust already came from `trustStore.add` above — so a `knownNodes.record`
 * failure must not fail the pairing; see the try/catch around it below.
 * (The inbound/responder side, `PairingManager.handlePairRequest`, cannot be
 * seeded the same way: it only ever observes the peer's ephemeral outbound
 * TCP source port, never the peer's HFP *listening* port, so this fix is
 * necessarily outbound-only.)
 *
 * Only `hfpClient.pair`, `trustStore.add`, and `knownNodes.record` are used,
 * narrowed via `Pick` so tests can pass minimal fakes instead of real
 * client/store/registry instances.
 */
export async function pairWithPeer(options: {
  hfpClient: Pick<HfpClient, "pair">;
  trustStore: Pick<TrustStore, "add">;
  knownNodes: Pick<KnownNodesRegistry, "record">;
  nodeInfoProvider: () => NodeInfo;
  input: {
    host: string;
    port: number;
    code: string;
    expectedDeviceId?: string;
  };
}): Promise<PairConnectSummary> {
  const { hfpClient, trustStore, knownNodes, nodeInfoProvider, input } =
    options;
  const target: PairTarget = {
    host: input.host,
    port: input.port,
    ...(input.expectedDeviceId !== undefined
      ? { expectedDeviceId: input.expectedDeviceId }
      : {}),
  };
  const { response, serverDeviceId } = await hfpClient.pair(
    target,
    input.code,
    nodeInfoProvider(),
  );
  // Schema invariant: `response.nodeInfo` is defined whenever `accepted` is
  // true (see `PairResponseSchema`'s superRefine). Treating the impossible
  // "accepted but no nodeInfo" case as a plain rejection, rather than
  // asserting, keeps this fail-closed even if that invariant is ever broken.
  if (!response.accepted || response.nodeInfo === undefined) {
    return { accepted: false };
  }
  try {
    await trustStore.add({
      deviceId: serverDeviceId,
      name: response.nodeInfo.name,
      addedAt: new Date().toISOString(),
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "unknown error";
    throw Object.assign(
      new Error(
        "peer accepted the pairing but the local trust store failed to " +
          `persist it (the peer now trusts this node; this node does not ` +
          `yet trust the peer back — retry pairing to fix this side): ${message}`,
        { cause },
      ),
      { status: 500 },
    );
  }
  try {
    // Best-effort accelerator, not the source of truth: trust is already
    // established by `trustStore.add` above, so a registry-persist failure
    // here must NOT fail the pairing — the peer simply falls back to live
    // discovery to become reachable, same as any other statically-unknown
    // peer. See this function's doc comment for the full rationale.
    await knownNodes.record({
      deviceId: serverDeviceId,
      name: response.nodeInfo.name,
      host: input.host,
      port: input.port,
      lastSeenAt: new Date().toISOString(),
      source: "static",
    });
  } catch {
    // Swallowed deliberately — see the comment above.
  }
  return {
    accepted: true,
    deviceId: serverDeviceId,
    name: response.nodeInfo.name,
  };
}

/**
 * The control API's unpair (`POST /control/unpair`): revokes a pairing on
 * the LIVE daemon. Order is load-bearing (spec 2026-09-25, ADR-0004
 * addendum):
 *
 * 1. `trustStore.remove` — authoritative. NodeServer re-checks the trust
 *    store on EVERY request, so from here on every HFP request from the
 *    device gets 401, including over already-open keep-alive sockets.
 *    Requests already past that check (an in-flight upload/download/submit)
 *    complete — the spec's accepted bound.
 * 2. `jobManager.cancelOwnedBy` — its queued/running jobs here can never be
 *    fetched again, so they only burn slots; cancelling also ends their SSE
 *    streams. Fire-and-forget (see cancelOwnedBy).
 * 3. `knownNodes.remove` — a discovery hint, not trust: best-effort and
 *    swallowed, exactly like the seeding in {@link pairWithPeer}.
 *
 * Not paired -> `undefined` (the route's 404), touching nothing. The name is
 * read BEFORE removal so the summary can still report it.
 *
 * A trust-store PERSIST failure leaves the device already deleted in memory
 * (TrustStore.remove deletes, then persists): revoked for this run, but back
 * after a restart. Steps 2–3 still run — fail closed, the device is cut off
 * either way — and then a `.status = 500` error says so, so the operator
 * knows to fix the data dir and unpair again after restarting.
 *
 * Narrowed via `Pick` so tests pass minimal fakes (daemon.unpair.test.ts).
 */
export async function unpairPeer(options: {
  trustStore: Pick<TrustStore, "list" | "remove">;
  jobManager: Pick<JobManager, "cancelOwnedBy">;
  knownNodes: Pick<KnownNodesRegistry, "remove">;
  deviceId: string;
}): Promise<UnpairSummary | undefined> {
  const { trustStore, jobManager, knownNodes, deviceId } = options;
  const device = trustStore.list().find((d) => d.deviceId === deviceId);
  if (device === undefined) {
    return undefined;
  }
  let persistFailure: unknown;
  try {
    await trustStore.remove(deviceId);
  } catch (cause) {
    persistFailure = cause;
  }
  const canceledJobs = jobManager.cancelOwnedBy(deviceId);
  try {
    await knownNodes.remove(deviceId);
  } catch {
    // Swallowed deliberately — see step 3 above.
  }
  if (persistFailure !== undefined) {
    const message =
      persistFailure instanceof Error
        ? persistFailure.message
        : "unknown error";
    throw Object.assign(
      new Error(
        `${device.name} is revoked on the running daemon, but the removal was ` +
          "not saved to trusted-devices.json, so it will be trusted again " +
          "after a restart. Fix the data directory, restart homefleetd, and " +
          `run unpair again: ${message}`,
        { cause: persistFailure },
      ),
      { status: 500 },
    );
  }
  return { deviceId, name: device.name, canceledJobs };
}

/**
 * Builds the executor list from config. Nothing configured = run no jobs.
 * `finalizeWrite` is the daemon-assembled write-job finalize closure
 * (workspace-store commit/bundle + ArtifactStore registration); it is only
 * consumed when `executors.write` is configured.
 */
function buildExecutors(
  config: DaemonConfig,
  finalizeWrite: FinalizeWriteFn,
): Executor[] {
  const executors: Executor[] = [];
  const { command, agent, write } = config.executors;
  if (command !== undefined) {
    executors.push(new CommandExecutor({ allowlist: command.allowlist }));
  }
  if (agent !== undefined) {
    executors.push(
      new AgentExecutor(
        agent.commandAllowlist !== undefined
          ? { commandAllowlist: agent.commandAllowlist }
          : {},
      ),
    );
  }
  if (write !== undefined) {
    executors.push(
      new WriteExecutor({
        ...(write.commandAllowlist !== undefined
          ? { commandAllowlist: write.commandAllowlist }
          : {}),
        finalize: finalizeWrite,
      }),
    );
  }
  return executors;
}

export class Daemon {
  private readonly dataDir: string;
  private readonly config: DaemonConfig;
  private readonly onError: (error: unknown) => void;
  private readonly onDiagnostic: (message: string) => void;
  private readonly requestShutdown: ((reason: string) => void) | undefined;
  private readonly releaseSource: ReleaseSource | undefined;
  private readonly daemonVersion: string;
  private readonly upgradeSeams: DaemonOptions["upgradeSeams"];

  private state: "new" | "started" | "stopped" = "new";
  private runtime: DaemonRuntime | null = null;
  /**
   * Teardown steps, pushed as each component starts and popped in REVERSE by
   * {@link stop} — which is exactly the required shutdown order because start
   * order was chosen for it (see the comment in {@link stop}). The same stack
   * unwinds a partially-failed {@link start}, so a daemon that failed to come
   * up never leaks sockets or child processes.
   */
  private readonly teardown: Array<() => Promise<void>> = [];

  constructor(options: DaemonOptions) {
    this.dataDir = options.dataDir;
    this.config = options.config;
    this.onError = options.onError ?? (() => {});
    this.onDiagnostic = options.onDiagnostic ?? (() => {});
    this.requestShutdown = options.requestShutdown;
    this.releaseSource = options.releaseSource;
    this.daemonVersion = options.daemonVersion ?? DAEMON_VERSION;
    this.upgradeSeams = options.upgradeSeams;
  }

  /**
   * Starts every component in dependency order. Not restartable (like the
   * aggregator): a stopped daemon holds burned single-use state, so callers
   * build a fresh instance instead. On partial failure every
   * already-started component is stopped before the error propagates.
   */
  async start(): Promise<void> {
    if (this.state !== "new") {
      throw new Error("Daemon cannot be restarted; create a new instance");
    }
    this.state = "started";
    try {
      await this.startComponents();
    } catch (error) {
      // Unwind: stop whatever came up, in reverse start order, then let the
      // original failure propagate. Unwind failures are secondary — they must
      // not mask the root cause — so they go to onError instead.
      this.state = "stopped";
      this.runtime = null;
      for (const step of this.teardown.splice(0).reverse()) {
        try {
          await step();
        } catch (teardownError) {
          this.onError(teardownError);
        }
      }
      throw error;
    }
  }

  private async startComponents(): Promise<void> {
    const { dataDir, config } = this;

    // Persistent state first: identity (cert + key), trust, known nodes.
    const identity = await loadOrCreateIdentity(dataDir);
    const [trustStore, knownNodes] = await Promise.all([
      TrustStore.load(dataDir),
      KnownNodesRegistry.load(dataDir),
    ]);

    // Workspace store before the JobManager (jobs resolve workspaces from it).
    const workspaceStore = new WorkspaceStore({
      cacheDir: config.workspace.cacheDir ?? path.join(dataDir, "workspaces"),
      allowedRepoIds: config.workspace.allowedRepoIds,
      maxBundleBytes: config.workspace.maxBundleBytes,
      maxCachedCheckouts: config.workspace.maxCachedCheckouts,
      gcAfterFetches: config.workspace.gcAfterFetches,
      gitTimeoutMs: config.workspace.gitTimeoutMs,
      logger: this.onDiagnostic,
    });
    await workspaceStore.init();
    this.teardown.push(() => workspaceStore.stop());

    // Write-job artifact bundles (v0.2): an in-memory index over the bundle
    // files finalizeWriteJob leaves under the workspace cache. Its teardown
    // is a sweep of every registered bundle; pushed here so it runs AFTER
    // jobManager.stop() in the LIFO unwind (stop-fired eviction hooks and
    // removeAll overlap — remove tolerates unknown ids, so the double-reap
    // is a designed no-op).
    const artifactStore = new ArtifactStore({ logger: this.onDiagnostic });
    this.teardown.push(() => artifactStore.removeAll());

    // The write executor's finalize step: commit the job's worktree, bundle
    // the result branch, register the bundle for the artifact route, hand
    // the wire artifact back. Author email uses the daemon's short device id.
    const deviceId8 = identity.deviceId.slice(0, 8);
    const finalizeWrite: FinalizeWriteFn = async (input) => {
      // Free lifecycle invariant (the FinalizeWriteFn doc): the executor's
      // informational workspaceDir must be the very worktree the store
      // registered for this job — a mismatch means the write-job lifecycle
      // (resolve -> execute -> finalize -> release) broke somewhere.
      const registered = workspaceStore.writeJobWorkspace(input.jobId);
      if (registered !== undefined && registered.dir !== input.workspaceDir) {
        throw new Error(
          `write-job finalize invariant violated: executor workspaceDir ` +
            `"${input.workspaceDir}" is not the registered write worktree ` +
            `"${registered.dir}" for job ${input.jobId}`,
        );
      }
      // An unknown jobId falls through to finalizeWriteJob, whose typed
      // NO_WRITE_WORKSPACE error is the documented contract.
      const finalized = await workspaceStore.finalizeWriteJob({
        jobId: input.jobId,
        commitMessage: input.commitMessage,
        deviceId8,
        signal: input.signal,
      });
      if (finalized === null) {
        return null; // clean tree: nothing to register or deliver
      }
      artifactStore.register(input.jobId, {
        bundlePath: finalized.bundlePath,
        headCommit: finalized.artifact.headCommit,
        byteLength: finalized.byteLength,
      });
      return finalized.artifact;
    };

    // The model catalog (config.catalog flattened, endpoints resolved). Built
    // before the JobManager so its resolveModel wiring and the NodeInfo
    // provider below share the same runtime instance.
    const catalog = buildCatalog(config);

    // JobManager: config overrides are spread only when present so the
    // manager's own defaults stay the single owner of those numbers.
    const jobs = config.jobs;
    const jobManager = new JobManager({
      executors: buildExecutors(config, finalizeWrite),
      resolveWorkspace: workspaceStore.createResolver(),
      resolveModel: makeModelResolver(catalog),
      // Evicted job records take their artifact bundle with them. Kept SYNC
      // by ratified design: remove() deletes its map entry before its only
      // await and never rejects, so nothing here can dangle or throw.
      onJobEvicted: (jobId) => {
        void artifactStore.remove(jobId);
      },
      ...(jobs.maxConcurrentJobs !== undefined
        ? { maxConcurrentJobs: jobs.maxConcurrentJobs }
        : {}),
      ...(jobs.maxQueuedJobs !== undefined
        ? { maxQueuedJobs: jobs.maxQueuedJobs }
        : {}),
      ...(jobs.maxRetainedJobs !== undefined
        ? { maxRetainedJobs: jobs.maxRetainedJobs }
        : {}),
    });
    this.teardown.push(() => jobManager.stop());

    // NodeInfo AFTER the JobManager (it advertises live load from it);
    // validates eagerly, so a bad profile fails assembly right here. The
    // catalog is best-effort probed first so the advertised models carry a
    // real ok/not_served/unreachable status from startup.
    const modelStatuses = await validateCatalog(catalog, {
      timeoutMs: DEFAULT_CATALOG_PROBE_TIMEOUT_MS,
    });
    // The bytes this daemon runs, read ONCE: the updater writes the record
    // before launching us, and only a record for our own version counts
    // (a manual npm i -g of another version leaves a stale one).
    const releaseSha256 = readInstalledReleaseSync(dataDir, this.daemonVersion);
    const nodeInfoProvider = createNodeInfoProvider({
      deviceId: identity.deviceId,
      config,
      daemonVersion: this.daemonVersion,
      ...(releaseSha256 !== undefined ? { releaseSha256 } : {}),
      jobs: jobManager,
      lastUpgrade: () => {
        const result = readUpgradeResultSync(dataDir);
        return result && toLastUpgrade(result);
      },
      // A getter: the re-probe below refreshes modelStatuses in place, and
      // each NodeInfo build advertises the current statuses.
      models: () => advertisedModels(catalog, modelStatuses),
    });
    const modelReprobe = startModelReprobe({
      catalog,
      statuses: modelStatuses,
    });
    this.teardown.push(async () => modelReprobe.stop());
    const pairingManager = new PairingManager({
      trustStore,
      nodeInfoProvider,
    });

    // The LAN-facing HFP server. Started before discovery because the
    // announcement must carry the actually-bound port (config may say 0).
    const nodeServer = new NodeServer({
      identity,
      trustStore,
      nodeInfoProvider,
      pairingManager,
      host: config.hfp.host,
      port: config.hfp.port,
    });
    // The artifact route serves write-job bundles from the store finalize
    // registers into; unknown jobIds AND post-eviction both answer 404
    // (eviction is indistinguishable from "never existed" by design).
    registerJobRoutes(nodeServer, jobManager, artifactStore);
    registerWorkspaceRoutes(nodeServer, workspaceStore);
    const { port: hfpPort } = await nodeServer.start();
    this.teardown.push(() => nodeServer.stop());

    // Prune the release cache to the running release (and what the
    // updater's state points into) HERE: right after the HFP bind and
    // before the upgrade routes, the coordinator and the control API exist.
    // - The bind is the instance lock, as long as both daemons bind the same
    //   `hfp.host` and `hfp.port`. A second homefleetd on this data dir (the
    //   at-logon task on a second logon, a manual start) then fails on the
    //   port before it can delete the live daemon's entries, even when the
    //   live one is hung. It is NOT a lock when `hfp.host` was edited between
    //   the two starts (Windows lets 0.0.0.0:P and 127.0.0.1:P both bind) or
    //   with `hfp.port: 0`. A data-dir lock file would close that; see
    //   docs/backlog.md ("From the PR 42 review").
    // - Nothing can be preparing, serving or about to install an entry yet:
    //   the upgrade routes are registered below, after the prune.
    // Best effort and never throws; see upgrade/cache-prune.ts.
    await pruneReleaseCache({
      upgradesDir: upgradesDir(dataDir),
      runningVersion: this.daemonVersion,
      ...(releaseSha256 !== undefined ? { runningSha256: releaseSha256 } : {}),
      log: this.onDiagnostic,
    });

    // Discovery announces the REAL bound port and the resolved node name.
    const aggregator = new DiscoveryAggregator({
      config: config.discovery,
      announcement: {
        deviceId: identity.deviceId,
        name: nodeInfoProvider().name,
        port: hfpPort,
        protocolVersion: HFP_PROTOCOL_VERSION,
      },
      knownNodes,
      onError: this.onError,
      onDiagnostic: this.onDiagnostic,
    });
    await aggregator.start();
    this.teardown.push(() => aggregator.stop());

    // The MCP front (delegating side) comes up second-to-last: it must never
    // accept a delegation against a half-assembled daemon. Collaborators are
    // shared across the per-request MCP servers (the delegation registry is
    // the cross-request state; the servers themselves are stateless).
    const hfpClient = new HfpClient(identity);
    const nodeDirectory = new NodeDirectory({
      trustStore,
      source: endpointSourceFromDiscovery({ aggregator, knownNodes }),
      hfpClient,
      ourNodeInfo: nodeInfoProvider,
    });
    const delegations = new DelegationRegistry();
    // Delegating-side repo mapping (M9 Unit 6): delegate_task syncs a repoId
    // from ITS local path here, resolved from config, before dispatching.
    const repoResolver = createRepoResolver(config.repos);
    const mcpFront = await startMcpHttpServer({
      createServer: () =>
        createMcpServer({
          hfpClient,
          workspaceSync: hfpClient,
          repoResolver,
          nodeDirectory,
          delegations,
          // job_result's lazy write-artifact apply (v0.2): fetch over the
          // pinned HFP client, capped by the same bundle byte limit the
          // worker side puts on inbound sync bundles.
          applyArtifact: createArtifactApplier({
            client: hfpClient,
            maxBundleBytes: config.workspace.maxBundleBytes,
          }),
        }),
      host: config.mcp.host,
      port: config.mcp.port,
    });
    this.teardown.push(() => mcpFront.close());

    // The control API (M9 Unit 7) comes up LAST, after both LAN-facing
    // (`nodeServer`) and delegating (`mcpFront`) fronts are live: pairing
    // and status/nodes reads it serves must reflect a FULLY-assembled
    // daemon. It tears down FIRST (LIFO), alongside the MCP front — both
    // local fronts stop accepting new admin/agent traffic before discovery,
    // the LAN server, and job/workspace teardown run.
    //
    // `controlPort` starts at 0 and is set synchronously right after
    // `startControlServer` resolves, below — before the event loop can hand
    // control back to any in-flight request — so `status()` (read via this
    // closure) never observes a stale 0 once the server can actually be
    // reached.
    let controlPort = 0;
    // Set by the FIRST shutdown request (a stop or an upgrade). homefleetd
    // treats a second requestShutdown as "force exit now", mid-teardown, so
    // every caller in this daemon goes through this flag. A SIGINT/SIGTERM
    // reaches homefleetd's shutdown directly, but it calls `stop()`, which
    // sets `state` synchronously, so `isStopping` covers that path too.
    let shutdownRequested = false;
    const isStopping = (): boolean =>
      shutdownRequested || this.state === "stopped";
    const rawShutdown = this.requestShutdown;
    const requestShutdownOnce =
      rawShutdown === undefined
        ? undefined
        : (reason: string) => {
            if (isStopping()) return;
            shutdownRequested = true;
            rawShutdown(reason);
          };
    const releaseSource = this.releaseSource ?? new GitHubReleaseSource();
    const availableUpgrade = createAvailableUpgrade({
      currentVersion: this.daemonVersion,
      latestVersion: () => releaseSource.latestVersion(),
    });
    const upgrades = new UpgradeCoordinator({
      dataDir,
      currentVersion: this.daemonVersion,
      ...(releaseSha256 !== undefined ? { currentSha256: releaseSha256 } : {}),
      localHfpVersion: HFP_PROTOCOL_VERSION,
      source: releaseSource,
      activeJobs: () => jobManager.activeJobs,
      controlEndpoint: () => ({ host: config.control.host, port: controlPort }),
      isShuttingDown: isStopping,
      ...(requestShutdownOnce !== undefined
        ? { requestShutdown: requestShutdownOnce }
        : {}),
      allowRemote: config.upgrade.allowRemote,
      resolvePeer: (id) => {
        const node = nodeDirectory.resolve(id);
        return node?.host !== undefined && node.port !== undefined
          ? { host: node.host, port: node.port, expectedDeviceId: id }
          : undefined;
      },
      ...this.upgradeSeams,
    });
    // Routes are live-registered, so adding them after `nodeServer.start()`
    // is fine; they need the coordinator, which needs the control endpoint.
    // The fleet surface (below) decides what the tarball route serves; it is
    // built after the routes, so the route reads it through this holder.
    let fleetUpgradesRef: { servedRelease(): ServedRelease | undefined } = {
      servedRelease: () => undefined,
    };
    registerUpgradeRoutes(nodeServer, {
      coordinator: upgrades,
      client: hfpClient,
      upgradesDir: upgradesDir(dataDir),
      servedRelease: () => fleetUpgradesRef.servedRelease(),
      ...(this.upgradeSeams?.publicKeys !== undefined
        ? { publicKeys: this.upgradeSeams.publicKeys }
        : {}),
    });
    const rollout = new FleetRollout({
      peers: createRolloutPeers({
        nodeDirectory,
        client: hfpClient,
        ourNodeInfo: nodeInfoProvider,
      }),
      currentVersion: this.daemonVersion,
      ...(releaseSha256 !== undefined ? { currentSha256: releaseSha256 } : {}),
      upgradeSelf: (input) => upgrades.upgradeSelf(input),
      // Saved on every final step and when this node's own upgrade hands
      // off: that restart would lose the status the CLI is still reading.
      persist: (status) => writeRolloutStatus(dataDir, status),
      previous: () => {
        const saved = readRolloutStatusSync(dataDir);
        return (
          saved &&
          restoreRolloutStatus(saved, {
            daemonVersion: this.daemonVersion,
            releaseSha256,
            lastUpgrade: readUpgradeResultSync(dataDir),
          })
        );
      },
    });
    // A rollout still polling a peer must not outlive the daemon.
    this.teardown.push(() => rollout.abort());
    const fleetUpgrades = createFleetUpgradeSurface({
      rollout,
      coordinator: upgrades,
      currentVersion: this.daemonVersion,
      pairedDeviceIds: () => trustStore.list().map((d) => d.deviceId),
      prepare: (version, prepareOptions = {}) =>
        prepareRelease({
          source: releaseSource,
          upgradesDir: upgradesDir(dataDir),
          version,
          ...(prepareOptions.tag !== undefined
            ? { tag: prepareOptions.tag }
            : {}),
          ...(this.upgradeSeams?.publicKeys !== undefined
            ? { publicKeys: this.upgradeSeams.publicKeys }
            : {}),
        }),
      upgradesDir: upgradesDir(dataDir),
    });
    fleetUpgradesRef = fleetUpgrades;
    const controlSurface: ControlSurface = {
      beginPairing: () => pairingManager.beginPairing(),
      pairWith: (input) =>
        pairWithPeer({
          hfpClient,
          trustStore,
          knownNodes,
          nodeInfoProvider,
          input,
        }),
      status: (opts): ControlStatus => {
        const info = nodeInfoProvider();
        if (opts?.dashboard) {
          availableUpgrade.refreshIfStale();
        }
        const available = opts?.dashboard
          ? availableUpgrade.current()
          : undefined;
        return {
          deviceId: info.deviceId,
          name: info.name,
          platform: info.platform,
          daemonVersion: info.daemonVersion,
          protocolVersion: info.protocolVersion,
          hfpPort,
          mcpPort: mcpFront.port,
          controlPort,
          roles: info.roles,
          executors: info.executors,
          models: info.models,
          activeJobs: info.activeJobs,
          maxConcurrentJobs: info.maxConcurrentJobs,
          ...(() => {
            const lastUpgrade = readUpgradeResultSync(dataDir);
            return lastUpgrade !== undefined ? { lastUpgrade } : {};
          })(),
          ...(available !== undefined ? { availableUpgrade: available } : {}),
          ...(releaseSha256 !== undefined ? { releaseSha256 } : {}),
          pid: process.pid,
        };
      },
      listNodes: () => nodeDirectory.list(),
      listJobs: (): ControlJobs => {
        // Resolve names from the LIVE trust store on every call, so a peer
        // paired or renamed later shows up correctly on the next poll.
        const names = new Map(
          trustStore.list().map((device) => [device.deviceId, device.name]),
        );
        const nameOf = (deviceId: string) => names.get(deviceId);
        return {
          worker: jobManager.list().map(({ owner, ...job }) => {
            const ownerName = nameOf(owner);
            return {
              ...job,
              ownerDeviceId: owner,
              ...(ownerName !== undefined ? { ownerName } : {}),
            };
          }),
          delegated: delegations.list().map(({ deviceId, ...job }) => {
            const targetName = nameOf(deviceId);
            return {
              ...job,
              targetDeviceId: deviceId,
              ...(targetName !== undefined ? { targetName } : {}),
            };
          }),
        };
      },
      unpair: (deviceId) =>
        unpairPeer({ trustStore, jobManager, knownNodes, deviceId }),
      shutdown: ({ force }): ShutdownResult => {
        const { result, request } = decideShutdown({
          pid: process.pid,
          hasShutdownHook: rawShutdown !== undefined,
          upgrading:
            upgrades.busy || fleetUpgrades.upgrades()?.state === "running",
          alreadyRequested: isStopping(),
          activeJobs: jobManager.activeJobs,
          force,
        });
        if (request && requestShutdownOnce !== undefined) {
          // Claim the flag now, so a repeat stop (or an upgrade) inside the
          // delay can't request a second shutdown.
          shutdownRequested = true;
          // Delay like the upgrade flow, so the 202 reaches the CLI first.
          // A signal inside the delay already began stopping: requesting
          // again then would be homefleetd's force-exit.
          setTimeout(() => {
            if (this.state !== "stopped") rawShutdown?.("stop requested");
          }, 250);
        }
        return result;
      },
      checkUpgrade: async () => {
        const check = await upgrades.check();
        // An explicit check (CLI or the dashboard's "Check for updates") is
        // fresher than the 6 h cache behind the dashboard's badge.
        availableUpgrade.record(check.latest);
        return check;
      },
      upgrade: (input) => fleetUpgrades.upgrade(input),
      prepareUpgrade: (input) => fleetUpgrades.prepare(input),
      upgrades: () => fleetUpgrades.upgrades(),
    };
    // Fresh per boot: embedded in the dashboard, required on upgrade POSTs.
    const controlToken = generateControlToken();
    await writeControlToken(dataDir, controlToken);
    const controlServer = await startControlServer({
      surface: controlSurface,
      token: controlToken,
      host: config.control.host,
      port: config.control.port,
      dashboard: config.control.dashboard,
    });
    controlPort = controlServer.port;
    this.teardown.push(() => controlServer.close());

    this.runtime = {
      deviceId: identity.deviceId,
      trustStore,
      knownNodes,
      pairingManager,
      nodeInfoProvider,
      hfpClient,
      jobManager,
      workspaceStore,
      hfpPort,
      mcpPort: mcpFront.port,
      controlPort,
    };
  }

  /**
   * Idempotent, ORDERED teardown (the reverse of start order): close the
   * control API and the MCP front first (no new admin/agent traffic), then
   * discovery (stop announcing), then the LAN server (no new peer
   * requests), then drain/abort jobs, then cancel in-flight git in the
   * workspace store.
   */
  async stop(): Promise<void> {
    if (this.state === "stopped") {
      return;
    }
    this.state = "stopped";
    this.runtime = null;
    // Shielded, like start()'s unwind: a teardown step throwing must not skip
    // the remaining (earlier-started) steps — e.g. jobManager.stop() and
    // workspaceStore.stop() abort running jobs and in-flight git child
    // processes, so dropping them on the floor leaks handles. Every
    // component must get its stop, so failures are routed to onError instead
    // of aborting the loop.
    for (const step of this.teardown.splice(0).reverse()) {
      try {
        await step();
      } catch (error) {
        this.onError(error);
      }
    }
  }

  /** The started runtime, or a clear error when start() has not completed. */
  private get started(): DaemonRuntime {
    if (this.runtime === null) {
      throw new Error("Daemon is not started");
    }
    return this.runtime;
  }

  /** This node's device ID (SHA-256 cert fingerprint). */
  get deviceId(): string {
    return this.started.deviceId;
  }

  /** The actually-bound HFP (LAN, mTLS) port. */
  get hfpPort(): number {
    return this.started.hfpPort;
  }

  /** The actually-bound MCP front (loopback) port. */
  get mcpPort(): number {
    return this.started.mcpPort;
  }

  /** The actually-bound control API (loopback) port. */
  get controlPort(): number {
    return this.started.controlPort;
  }

  /** Exposed for pairing flows (begin/complete a pairing on this node). */
  get pairingManager(): PairingManager {
    return this.started.pairingManager;
  }

  /** Exposed for pairing flows (recording the peer after a client-side pair). */
  get trustStore(): TrustStore {
    return this.started.trustStore;
  }

  /** Exposed for tests seeding peer endpoints (discovery is off in tests). */
  get knownNodes(): KnownNodesRegistry {
    return this.started.knownNodes;
  }

  /** This daemon's outbound HFP client (pairing, workspace sync). */
  get hfpClient(): HfpClient {
    return this.started.hfpClient;
  }

  /** Exposed for tests asserting on job state. */
  get jobManager(): JobManager {
    return this.started.jobManager;
  }

  /** This node's own live NodeInfo profile. */
  nodeInfo(): NodeInfo {
    return this.started.nodeInfoProvider();
  }
}
