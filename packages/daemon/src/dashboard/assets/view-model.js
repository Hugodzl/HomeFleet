/**
 * Pure display helpers for the HomeFleet dashboard: control-API JSON in,
 * plain strings/objects out. NO DOM access here — app.js owns rendering, and
 * this module stays unit-testable under vitest (see ../view-model.test.ts).
 * Shipped to the browser unmodified (served at /dashboard/view-model.js).
 */

const DASH = "—";

/** @param {string} id */
export function shortId(id) {
  return id.length > 12 ? `${id.slice(0, 12)}…` : id;
}

/** @param {string[]} items */
function list(items) {
  return items.length > 0 ? items.join(", ") : "(none)";
}

/** @param {number} n */
function jobs(n) {
  return `${n} ${n === 1 ? "job" : "jobs"}`;
}

/** @param {string} v strict X.Y.Z only */
function isSemver(v) {
  return /^\d+\.\d+\.\d+$/.test(v);
}

/**
 * @param {number | undefined} epochMs
 * @param {number} nowMs
 */
export function relativeTime(epochMs, nowMs) {
  if (epochMs === undefined) {
    return DASH;
  }
  const seconds = Math.max(0, Math.round((nowMs - epochMs) / 1000));
  if (seconds < 60) {
    return `${seconds}s ago`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Strict X.Y.Z comparison, self-contained (this file ships to the browser
 * with no imports). Anything that is not X.Y.Z sorts lowest.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareVersions(a, b) {
  const parse = (/** @type {string} */ v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa === undefined || pb === undefined) {
    return pa === pb ? 0 : pa === undefined ? -1 : 1;
  }
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) {
      return pa[i] < pb[i] ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Upgrade badge for one node. `label` is only set when eligible; `why`
 * explains an ineligible node (shown in the confirm dialog).
 * @param {{reachable: boolean, nodeInfo?: any}} node
 * @param {string | undefined} target
 */
function peerUpgrade(node, target) {
  const info = node.reachable ? node.nodeInfo : undefined;
  /** @param {string} why */
  const no = (why) => ({ eligible: false, label: "", why });
  if (target === undefined) {
    return no("no upgrade available");
  }
  if (info === undefined) {
    return no("unreachable");
  }
  if (info.upgrade === undefined) {
    return no("too old for remote upgrade");
  }
  if (!info.upgrade.allowRemote) {
    return no("remote upgrades off");
  }
  if (!isSemver(info.daemonVersion)) {
    return no("unknown version");
  }
  if (compareVersions(info.daemonVersion, target) >= 0) {
    return no("already up to date");
  }
  return { eligible: true, label: `⬆ ${target} available`, why: "" };
}

/** @param {any} status a ControlStatus (daemonVersion, availableUpgrade?) */
export function selfUpgrade(status) {
  const target = status.availableUpgrade;
  if (target === undefined) {
    return { eligible: false, label: "", why: "no upgrade available" };
  }
  if (!isSemver(status.daemonVersion)) {
    return { eligible: false, label: "", why: "unknown version" };
  }
  if (compareVersions(status.daemonVersion, target) >= 0) {
    return { eligible: false, label: "", why: "no upgrade available" };
  }
  return { eligible: true, label: `⬆ ${target} available`, why: "" };
}

/** Models shown before "+N more" (the rest wait behind the expander). */
export const COLLAPSED_CHIPS = 3;

/** @param {string} status a model's catalog status */
function modelNote(status) {
  return status === "not_served" ? "not served" : status;
}

/**
 * The chips for one node's model catalog, in the node's own order. Collapsed,
 * only the first COLLAPSED_CHIPS show and `hidden` counts the rest; expanded
 * shows them all. A catalog that fits needs neither control (`canExpand`).
 * @param {Array<{id: string, label?: string, status?: string}>} models
 * @param {boolean} expanded
 */
export function modelChips(models, expanded) {
  const canExpand = models.length > COLLAPSED_CHIPS;
  const open = expanded && canExpand;
  const shown = open ? models : models.slice(0, COLLAPSED_CHIPS);
  return {
    total: models.length,
    canExpand,
    expanded: open,
    hidden: open ? 0 : Math.max(0, models.length - COLLAPSED_CHIPS),
    chips: shown.map((model) => {
      const bad = model.status !== undefined && model.status !== "ok";
      return {
        id: model.id,
        // A bad catalog status is spelled out on the chip, never colour alone.
        note: bad ? modelNote(String(model.status)) : "",
        warn: bad,
        title:
          model.label !== undefined && model.label !== model.id
            ? `${model.label} (${model.id})`
            : model.id,
      };
    }),
    summary: `${models.length} ${models.length === 1 ? "model" : "models"}`,
  };
}

/**
 * Extra status pills for model servers that are down or drifted: one per
 * distinct non-ok catalog status ("1 model unreachable", "2 models not served").
 * @param {Array<{status?: string}>} models
 */
function modelProblems(models) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const model of models) {
    if (model.status !== undefined && model.status !== "ok") {
      counts.set(model.status, (counts.get(model.status) ?? 0) + 1);
    }
  }
  return [...counts].map(([status, n]) => ({
    kind: "warn",
    text: `${n} ${n === 1 ? "model" : "models"} ${modelNote(status)}`,
  }));
}

/**
 * The status pills of one node: a primary pill (idle / "1 of 2 busy" /
 * offline) and, when online, one warn pill per model-catalog problem. Every
 * pill carries its meaning as text; colour only reinforces it.
 * @param {{online: boolean, activeJobs: number, maxJobs: number, models: Array<{status?: string}>}} node
 * @returns {Array<{kind: "ok" | "busy" | "offline" | "warn", text: string}>}
 */
export function statusPills({ online, activeJobs, maxJobs, models }) {
  if (!online) {
    return [{ kind: "offline", text: "offline" }];
  }
  const primary =
    activeJobs > 0
      ? {
          kind: /** @type {const} */ ("busy"),
          text: `${activeJobs} of ${maxJobs} busy`,
        }
      : {
          kind: /** @type {const} */ ("ok"),
          // The limit stays visible for an idle node too.
          text:
            maxJobs > 0
              ? `idle · up to ${maxJobs} ${maxJobs === 1 ? "job" : "jobs"}`
              : "idle",
        };
  return [primary, ...modelProblems(models)];
}

/**
 * The version cell as separate parts: the version itself, the upgrade target
 * (shown as an arrow) and the "differs from ours" warning. The arrow wins
 * whenever the node can take the upgrade; the warning only shows when it
 * cannot.
 * @param {{version: string, skew: boolean, upgrade: {eligible: boolean}, upgradeTarget?: string}} row
 * @returns {{version: string, target: string | undefined, warn: string | undefined}}
 */
export function versionParts(row) {
  if (row.upgrade.eligible && row.upgradeTarget !== undefined) {
    return { version: row.version, target: row.upgradeTarget, warn: undefined };
  }
  return {
    version: row.version,
    target: undefined,
    warn: row.skew ? "differs from ours" : undefined,
  };
}

/** @param {any} info a NodeInfo-like object (`releaseSha256?`) */
function shortRelease(info) {
  return typeof info?.releaseSha256 === "string"
    ? info.releaseSha256.slice(0, 12)
    : "";
}

/**
 * One row per node, this node first, then every paired peer: the shape both
 * the fleet table and (later) a node detail page render. The same fields
 * describe either kind of node.
 * @param {any} status a ControlStatus
 * @param {any[]} nodes NodeDirectoryEntry[]
 */
export function fleetRows(status, nodes) {
  const target = status.availableUpgrade;
  const mine = selfUpgrade(status);
  const self = {
    key: status.deviceId,
    isSelf: true,
    name: status.name,
    fullId: status.deviceId,
    online: true,
    activeJobs: status.activeJobs,
    maxJobs: status.maxConcurrentJobs,
    models: status.models,
    version: status.daemonVersion,
    release: shortRelease(status),
    skew: false,
    upgrade: mine,
    upgradeTarget: mine.eligible ? target : undefined,
    detail: `${status.platform} · HFP ${status.hfpPort} · MCP ${status.mcpPort} · control ${status.controlPort}`,
    executors: list(status.executors),
  };
  const peers = nodes.map((node) => {
    const info = node.reachable ? node.nodeInfo : undefined;
    const upgrade = peerUpgrade(node, target);
    const endpoint =
      node.host !== undefined && node.port !== undefined
        ? `${node.host}:${node.port}`
        : DASH;
    return {
      key: node.deviceId,
      isSelf: false,
      name: node.name,
      fullId: node.deviceId,
      online: info !== undefined,
      activeJobs: info?.activeJobs ?? 0,
      maxJobs: info?.maxConcurrentJobs ?? 0,
      models: info?.models ?? [],
      version: info?.daemonVersion ?? DASH,
      release: shortRelease(info),
      skew: info !== undefined && info.daemonVersion !== status.daemonVersion,
      upgrade,
      upgradeTarget: upgrade.eligible ? target : undefined,
      detail: endpoint,
      executors: info !== undefined ? list(info.executors) : DASH,
    };
  });
  return [self, ...peers].map((row) => ({
    ...row,
    pills: statusPills(row),
  }));
}

/**
 * The top bar's numbers: nodes online / offline (this node counts as online)
 * and jobs running across the online ones.
 * @param {Array<{online: boolean, activeJobs: number}>} rows
 */
export function fleetSummary(rows) {
  const online = rows.filter((r) => r.online);
  return {
    online: online.length,
    offline: rows.length - online.length,
    jobs: online.reduce((sum, r) => sum + r.activeJobs, 0),
  };
}

/** @param {string} why an UpgradeBadge.why */
function reasonLabel(why) {
  return why === "unreachable" ? "offline" : why;
}

/**
 * The one upgrade banner: null when no node can take an upgrade, otherwise
 * the headline ("v0.8.2 available, 2 of 3 nodes can take it (1 offline)")
 * counting this node too.
 * @param {Array<{upgrade: {eligible: boolean, why: string}}>} rows
 * @param {string | undefined} target
 */
export function upgradeBanner(rows, target) {
  const eligible = rows.filter((r) => r.upgrade.eligible).length;
  if (target === undefined || eligible === 0) {
    return null;
  }
  /** @type {Map<string, number>} */
  const reasons = new Map();
  for (const row of rows) {
    if (!row.upgrade.eligible) {
      const label = reasonLabel(row.upgrade.why);
      reasons.set(label, (reasons.get(label) ?? 0) + 1);
    }
  }
  const why = [...reasons].map(([label, n]) => `${n} ${label}`).join(", ");
  return {
    target,
    eligible,
    total: rows.length,
    text: `v${target} available, ${eligible} of ${rows.length} ${
      rows.length === 1 ? "node" : "nodes"
    } can take it${why !== "" ? ` (${why})` : ""}`,
  };
}

/**
 * Runs each named render section on its own, so one that throws neither
 * skips the others nor looks like a failed poll. Returns what failed.
 * @param {Array<[string, () => void]>} sections
 * @returns {Array<{name: string, message: string}>}
 */
export function renderIsolated(sections) {
  /** @type {Array<{name: string, message: string}>} */
  const failures = [];
  for (const [name, run] of sections) {
    try {
      run();
    } catch (error) {
      failures.push({
        name,
        message: error instanceof Error ? error.message : "render failed",
      });
    }
  }
  return failures;
}

/** @param {Array<{name: string, message: string}>} failures */
export function renderErrorText(failures) {
  return `Page error: could not draw ${failures
    .map((f) => `${f.name} (${f.message})`)
    .join(", ")}. The daemon answered; this is a bug in the dashboard.`;
}

/** @param {string} status a job status */
export function jobStatusKind(status) {
  switch (status) {
    case "succeeded":
      return "ok";
    case "running":
      return "busy";
    case "failed":
      return "bad";
    case "queued":
    case "canceled":
      return "offline";
    default:
      return "offline";
  }
}

/**
 * Worker (in) and delegated (out) jobs merged into one list, newest first.
 * An "out" row's status is the last one an MCP tool saw, so it carries a
 * `statusNote` saying when (or that nothing has checked yet): that nuance
 * stays visible without a caveat paragraph.
 * @param {{worker: any[], delegated: any[]}} jobs
 * @param {number} nowMs
 */
export function jobRows(jobs, nowMs) {
  const incoming = jobs.worker.map((job) => ({
    sortAt: job.createdAt,
    row: {
      key: `in:${job.jobId}`,
      dir: "in",
      jobId: shortId(job.jobId),
      type: job.type,
      peer: job.ownerName ?? shortId(job.ownerDeviceId),
      repoId: job.repoId,
      status: job.status,
      statusNote: "",
      when: relativeTime(job.createdAt, nowMs),
      // Visible text under the When cell, so no tooltip or mouse is needed.
      timing: `started ${relativeTime(job.startedAt, nowMs)} · finished ${relativeTime(job.terminalAt, nowMs)}`,
      detail: job.errorCode ?? "",
    },
  }));
  const outgoing = jobs.delegated.map((job) => ({
    sortAt: job.recordedAt,
    row: {
      key: `out:${job.jobId}`,
      dir: "out",
      jobId: shortId(job.jobId),
      type: job.type,
      peer: job.targetName ?? shortId(job.targetDeviceId),
      repoId: job.repoId,
      status: job.lastStatus,
      statusNote:
        // The registry stamps lastStatusAt at record time; only a later
        // value means an MCP tool has actually looked at the job.
        job.lastStatusAt <= job.recordedAt
          ? "not checked yet"
          : `last seen ${relativeTime(job.lastStatusAt, nowMs)}`,
      when: relativeTime(job.recordedAt, nowMs),
      timing: "",
      detail: job.appliedBranch ?? "",
    },
  }));
  return [...incoming, ...outgoing]
    .sort((a, b) => (b.sortAt ?? 0) - (a.sortAt ?? 0))
    .map((entry) => entry.row);
}

/**
 * Everything the confirm dialog shows. Peers are the rows the dialog targets;
 * busy peers are listed as refused because remote pushes never force.
 * @param {{
 *   prepared?: {target: string},
 *   error?: string,
 *   peers: Array<{name: string, activeJobs: number, upgrade: {eligible: boolean, why: string}}>,
 *   self: {included: boolean, version: string, activeJobs: number},
 *   forceSelf: boolean,
 * }} input
 */
export function confirmSummary({ prepared, error, peers, self, forceSelf }) {
  if (error !== undefined || prepared === undefined) {
    return {
      // A verified release that then failed to start is not a prepare error.
      title:
        prepared === undefined ? "Upgrade failed to prepare" : "Upgrade failed",
      lines: [error ?? "No verified release"],
      canConfirm: false,
    };
  }
  const target = prepared.target;
  const lines = [`v${target} — signature verified`];
  let anyEligible = false;
  for (const peer of peers) {
    if (!peer.upgrade.eligible) {
      lines.push(`${peer.name}: not eligible (${peer.upgrade.why})`);
    } else if (peer.activeJobs > 0) {
      lines.push(
        `${peer.name}: busy (${jobs(peer.activeJobs)}) — will be refused`,
      );
    } else {
      anyEligible = true;
      lines.push(`${peer.name}: will upgrade`);
    }
  }
  if (self.included) {
    if (compareVersions(self.version, target) >= 0) {
      lines.push(`This node: already on ${self.version}`);
    } else if (self.activeJobs > 0 && !forceSelf) {
      lines.push(
        `This node: busy (${jobs(self.activeJobs)}) — will be refused unless forced`,
      );
    } else {
      anyEligible = true;
      lines.push(
        forceSelf && self.activeJobs > 0
          ? "This node: will upgrade last (forced)"
          : "This node: will upgrade last",
      );
    }
  }
  return { title: `Upgrade to v${target}`, lines, canConfirm: anyEligible };
}

/** @param {string} state a rollout step state */
export function stepKind(state) {
  switch (state) {
    case "succeeded":
      return "ok";
    case "pushing":
    case "restarting":
      return "busy";
    case "refused":
    case "too-old":
    case "unreachable":
      return "warn";
    case "rolled-back":
    case "failed":
    case "timeout":
      return "bad";
    default:
      // pending, skipped
      return "offline";
  }
}

/**
 * The rollout as a stepper: the peers in the order they are pushed to, then
 * this node, always last. Peers the rollout left out are listed apart with
 * their reasons (absent on records from older daemons). `null` for no rollout.
 * @param {any} rollout RolloutStatus | null
 */
export function rolloutSteps(rollout) {
  if (rollout === null || rollout === undefined) {
    return null;
  }
  const peers = rollout.peers.map((/** @type {any} */ p) => ({
    name: p.name,
    state: p.state,
    reason: p.reason ?? "",
    last: false,
  }));
  const steps = [
    ...peers,
    {
      name: "This node",
      state: rollout.self.state,
      reason: rollout.self.reason ?? "",
      last: true,
    },
  ].map((step, index) => ({
    ...step,
    order: index + 1,
    kind: stepKind(step.state),
  }));
  const skipped = (Array.isArray(rollout.skipped) ? rollout.skipped : []).map(
    (/** @type {any} */ p) => ({ name: p.name, reason: p.reason ?? "" }),
  );
  return { steps, skipped };
}

/**
 * Heading over the progress table: the daemon also serves the saved record of
 * a finished rollout, which may be days old.
 * @param {{state: string}} rollout
 */
export function progressTitle(rollout) {
  return rollout.state === "running" ? "Upgrade progress" : "Last rollout";
}

/**
 * The line next to "Check for updates": the answer of the uncached
 * `GET /control/upgrade/check`, or why it failed.
 * @param {{current: string, latest: string, available: boolean} | Error} result
 */
export function checkSummary(result) {
  if (result instanceof Error) {
    return `Check failed: ${result.message}`;
  }
  return result.available
    ? `⬆ ${result.latest} available`
    : `Up to date (latest release: ${result.latest})`;
}

/** @param {{status?: number, code?: string, message: string}} error */
export function startOutcome(error) {
  return error.code === "locked"
    ? { kind: "already-running" }
    : { kind: "error", message: error.message };
}

/**
 * Reload the page after an upgrade changed the daemon under it (new version
 * or a per-boot token that no longer matches), at most once per 10 s.
 * @param {{loadedVersion: string, statusVersion: string, badToken: boolean, lastReloadAt: number, now: number}} input
 */
export function reloadDecision({
  loadedVersion,
  statusVersion,
  badToken,
  lastReloadAt,
  now,
}) {
  return (
    (statusVersion !== loadedVersion || badToken) &&
    now - lastReloadAt >= 10_000
  );
}

/**
 * Whether the "Restarting…" banner applies: this node's step is restarting,
 * or a progress poll failed after a confirmed self/fleet start. A refused or
 * stopped rollout never restarts this node, so it gets no banner.
 * @param {{confirmedSelfOrFleet: boolean, rollout: any, pollFailed: boolean}} input
 */
export function restartBannerState({
  confirmedSelfOrFleet,
  rollout,
  pollFailed,
}) {
  // A persisted record can keep self "restarting" after the fact; only a
  // rollout that is still running means this node is about to restart.
  if (rollout?.state === "running" && rollout.self?.state === "restarting") {
    return true;
  }
  return pollFailed && confirmedSelfOrFleet;
}

const SELF_WATCH_MS = 90_000;

/**
 * GET /control/upgrades falls back to the persisted record of an OLD rollout
 * when none is in memory. A record that started before the user's confirm is
 * not the one they started, so it is ignored.
 * @param {any} rollout RolloutStatus | null
 * @param {number} confirmedAt epoch ms of the confirm, 0 when none
 */
export function currentRollout(rollout, confirmedAt) {
  if (rollout === null || rollout === undefined) {
    return null;
  }
  return confirmedAt > 0 && Date.parse(rollout.startedAt) < confirmedAt
    ? null
    : rollout;
}

/**
 * Whether the progress poller keeps going: while a rollout runs, or for 90 s
 * after a confirmed self/fleet start that has no current record yet (a
 * self-only upgrade never creates one — the daemon just goes down).
 * @param {{confirmedSelfOrFleet: boolean, confirmedAt: number, now: number, rollout: any}} input
 */
export function shouldKeepWatching({
  confirmedSelfOrFleet,
  confirmedAt,
  now,
  rollout,
}) {
  const current = currentRollout(rollout, confirmedAt);
  if (current !== null) {
    return current.state === "running";
  }
  return confirmedSelfOrFleet && now - confirmedAt < SELF_WATCH_MS;
}

/**
 * Table columns as [row key, header], per table. The renderers take headers
 * from here and each header's tooltip from HELP under the same scope + key.
 * @type {Record<string, Array<[string, string]>>}
 */
export const COLUMNS = {
  fleet: [
    ["name", "Node"],
    ["status", "Status"],
    ["models", "Models"],
    ["version", "Version"],
  ],
  jobs: [
    ["dir", "Direction"],
    ["jobId", "Job"],
    ["type", "Type"],
    ["peer", "Peer"],
    ["repoId", "Repo"],
    ["status", "Status"],
    ["when", "When"],
    ["detail", "Detail"],
  ],
  progress: [
    ["name", "Node"],
    ["state", "State"],
    ["reason", "Detail"],
  ],
};

const JOB_TYPES =
  "recon = read-only look at a repo; command = runs a command; write = makes code changes on a branch.";

/**
 * Every tooltip on the page, in one place for review. Table scopes match
 * COLUMNS; `page` and `dialog` are named by data-help="scope.key" attributes
 * in index.html.
 * @type {Record<string, Record<string, string>>}
 */
export const HELP = {
  page: {
    updated:
      "Time of the last successful refresh. The page refreshes every 3 s while this tab is visible.",
    summary:
      "Nodes online and offline (this node counts as online) and the jobs running on the online ones.",
    refresh: "Fetch status, nodes and jobs now.",
    checkUpdates:
      "Ask GitHub for the newest release now. The upgrade banner otherwise rechecks only every 6 hours.",
    upgradeAll:
      "Upgrade every eligible paired node to the newest signed release, then this node last. You confirm in a dialog first.",
    progress:
      "The upgrade rollout this node ran. 'Last rollout' means it has finished; that record may be days old.",
    fleet:
      "This node and the devices paired with it. On each refresh this node says hello to every peer it has an address for; live details need a successful hello.",
    jobs: "Jobs in both directions. In = a peer sent it to this node, which ran it. Out = this node sent it to a peer. Both lists are kept in memory only and reset when the daemon restarts. Out jobs include only delegations made through the daemon's HTTP MCP endpoint; the homefleet-mcp-stdio shim keeps its own registry, which does not appear here.",
  },
  fleet: {
    name: "The node's name. Its device ID (the pinned certificate fingerprint), address and enabled executors are in the tooltip on the name; this node shows its platform and ports under the name, a peer its address.",
    status:
      "idle (with the node's job limit) or 'N of M busy' = running jobs out of maxConcurrentJobs. offline = no hello answered: no known address, or the hello failed or timed out (asleep, wrong identity). A model pill means a catalog entry failed its startup check: unreachable = no endpoint or the probe failed; not served = the server answered but does not list it.",
    models:
      "The node's model catalog in its own order, advertised so peers can delegate jobs that name a model. Checked once at daemon startup; restart the daemon to re-check.",
    version:
      "The installed daemon version. An arrow means this node can push that signed release (the node is older and has remote upgrades on). 'differs from ours' = not the version this node runs. The grey hash tells two builds of one version apart.",
  },
  jobs: {
    dir: "in = a peer sent the job here; out = this node sent it to a peer.",
    jobId: "Start of the job ID.",
    type: JOB_TYPES,
    peer: "The peer that sent the job (in) or that it was sent to (out).",
    repoId: "Repository the job works on.",
    status:
      "queued, running, succeeded, failed or canceled. For out jobs it is the last status an MCP tool (job_status / job_result) saw, not live; queued until one checks.",
    when: "When the job arrived (in) or was sent (out). The tooltip adds start and finish for in jobs.",
    detail:
      "Error code for a failed in job; the applied branch for an out job.",
  },
  progress: {
    name: "Node in the rollout. Peers go one at a time; this node goes last.",
    state:
      "pending, pushing, restarting, succeeded; refused = the node said no (busy, remote upgrades off, or its Node is too old for the release); too-old = no remote-upgrade support; rolled-back = the new version did not come up, old one restored; timeout = not back within 3 min; skipped = this node was not included.",
    reason: "Why a step was refused or failed.",
  },
  dialog: {
    title:
      "The release is downloaded and its signature verified before anything starts. Nothing changes until you press Confirm.",
    lines:
      "will upgrade = takes the push; not eligible = cannot take it (reason in brackets); busy = running jobs, and a remote push never forces, so it will be refused.",
    force:
      "Upgrade this node even while it runs jobs. Only this node can be forced; the restart interrupts its running jobs.",
  },
};

/**
 * Tooltip text for "scope.key", or "" when there is none.
 * @param {string} key
 */
export function helpText(key) {
  const dot = key.indexOf(".");
  if (dot < 0) {
    return "";
  }
  const text = HELP[key.slice(0, dot)]?.[key.slice(dot + 1)];
  return typeof text === "string" ? text : "";
}
