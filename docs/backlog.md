# Backlog

Ideas and known follow-ups for releases after v0.1. Nothing here is committed
or ordered — this is the pool that future release brainstorms draw from. The
committed direction is the roadmap in the
[design doc](specs/2026-07-06-homefleet-design.md); items noted in devlogs get
mirrored here so nothing lives only in prose.

**Exception (2026-07-12):** the product ideas below have been clustered and
given an approved build order — see the
[backlog structuring doc](specs/2026-07-12-backlog-structuring.md) (idea keys
A1–A3, B1, C1 and shared seams S1–S5 come from there). The pool itself stays
open and unordered for new entries.

## Product ideas

### Fleet management GUI (A1)

A GUI on the central node to see and manage the other nodes: state,
capabilities, name, parameters, and so on — management, not just a read-only
dashboard. The roadmap's "tray app + web dashboard" covers the viewing half;
this extends it to editing (rename a node, tune its parameters). The daemon's
HTTP API was deliberately designed so a dashboard can be added as a client
(design doc, v0.1 non-goals), so the seam already exists — the brainstorm is
scope (tray vs. web vs. both) and which mutations the API should expose. The
read-only viewing half shipped as the dashboard (spec
`specs/2026-09-24-read-only-dashboard-design.md`); A1 now means the
mutations. The first, upgrade, shipped in v0.6.0 (Upgrade all, per node, this
node, behind a per-boot control token); the rest are still to do.

### Unpair a node

**Shipped (2026-09-25)** as `homefleet unpair <name|deviceId> [--yes]` backed
by `POST /control/unpair` — spec
`specs/2026-09-25-unpair-node-design.md`. One-sided, CLI-first; no dashboard
control yet (that needs the A1 mutation CSRF story). Follow-up candidate:
surface "peer no longer trusts us" as its own directory state instead of
`reachable: false`.

### Control over local models per node (A2)

More control over which local models can be used and installed on each node.
Today a worker drives tasks with whatever its OpenAI-compatible server happens
to serve; this would make the model set an explicit, managed part of node
configuration — an allowlist/catalog per node, surfaced through capability
advertisements so the delegating side can pick (or be denied) a model.

### Workspace-less tasks as node capabilities (C1)

Delegate tasks that don't need the git bundle / repo sync at all — web
searches, calculations, and similar self-contained work — advertised as
capabilities of the node that can perform them. Design hook: make the
workspace optional in the job spec rather than a required stage of dispatch,
and let executors declare whether they need one. This also broadens what a
weak-GPU box can contribute.

### Remote model install from the central node (A3)

Install new models onto other nodes from the main/central node's GUI. Builds
on the two ideas above (GUI + per-node model catalog). Two things to
brainstorm carefully: each model-server type needs its own adapter (Ollama
pull vs. LM Studio vs. llama.cpp have different install stories), and remote
install is a privileged management operation — it needs a deliberate story in
the Syncthing-style trust model (ADR 0004) rather than riding the existing
job-dispatch channel.

### Painless install and fleet expansion (B1)

Getting HomeFleet running for the first time is complicated today (clone,
pnpm, build, run bins with bare `node`), and so is managing the fleet and
expanding it onto new machines. Goal: someone should be able to install and
get up and running quickly, with as few CLI steps as possible — ideally
"run an installer, see the other machines, enter a pair code." Brainstorm
threads: real packaging (npm global install is already in the debt list
below; a single binary or winget/platform installers go further), a guided
first-run experience instead of hand-edited config, and making
add-a-new-machine a one-step flow on both ends (install on the new box,
approve from an existing one — the fleet GUI above is the natural surface
for the approval side).

### Fleet rollout: keep the final status across the requester's restart

**Fixed in v0.5.4 (2026-10-23)** — takes effect once the *requesting* node already runs v0.5.4 (the 0.5.3 → 0.5.4 rig push still showed the old behavior, since it ran in a 0.5.3 daemon and CLI; devlog 023 addendum). The rollout saves its final status to
`<dataDir>/upgrades/rollout-status.json` (on every final step and at the self
hand-off), the restarted daemon serves it from `GET /control/upgrades` with
the self step settled, and the CLI re-reads it after the restart.

Found in the v0.5.3 rig run (devlog 023). When the requesting node upgrades
itself as the last step of `homefleet fleet upgrade`, its daemon restarts and
the in-memory rollout status is lost. If peers settle between two CLI polls,
for example a fast `refused`, the CLI only ever saw their earlier states and
reports them wrong (`tower: pushing` instead of `refused (…UPGRADE_DISABLED…)`).
The exit code stays correct. Fix: write the final `RolloutStatus` to the data
directory right before the self-upgrade hands off, and have the restarted
daemon serve it from `GET /control/upgrades` as the last rollout. The CLI then
re-reads it after the restart instead of summarizing a stale poll. Pairs with
the Phase 4 dashboard, which needs the same persisted status. The v0.6.0
dashboard reads it.

### Fleet rollout: name the peers it skips, and why

Found in the v0.8.1-rc.1 rig run (devlog 028).
`homefleet fleet upgrade` without `--nodes` only selects peers that are
reachable, report a version, and aren't already on the target
(`packages/daemon/src/upgrade/rollout.ts`, `select`). Every other known
peer is dropped before the rollout starts, without a word.

On the rig, the second node was unreachable, and the CLI printed only
"Rolling out 0.8.1 to this node only." The same line would appear if that
node were already on the release, so telling the two apart took a folder
listing.

**Shipped in v0.8.2.** The rollout status gains an optional `skipped` list
(`{ deviceId, name, from?, code, reason }`; codes `unreachable`,
`already-on-release`, `version-unknown`, and `not-in-directory` for a
`--nodes` name the directory doesn't know). The CLI prints "Skipping
laptop: unreachable." before the plan, and the dashboard lists them as
`skipped` rows in the progress table. A record or daemon without the field
reads as "none recorded". With `--nodes`, a named peer is always pushed to, so
an already-current one still reports itself as "already running these bytes".

### Node lifecycle automation (daemon + model server)

Keeping a node running is still hand work. The v0.5.0 rig rollout
(2026-10-22) hit every step:

- `npm i -g` replaces the files but not the running daemon; the tower kept
  serving nothing on 56370 until homefleetd was found and restarted by hand.
- Starting the installed daemon detached means a long `Start-Process node
  "<npm root -g>\homefleet\dist\bin\homefleetd.js" …` line, and finding the
  live process means a `Get-CimInstance` query (`daemon.pid` goes stale
  across reboots). `homefleet setup` prints an at-logon Task Scheduler
  command, but nothing applies or checks it.
- llama-server doesn't come back after a reboot, and it must be up BEFORE
  homefleetd: model status is probed once at startup, so a model server that
  starts late stays `unreachable` until the daemon restarts.
- Checking any of this needs the control API: `homefleet nodes` and
  `homefleet status` don't show peer versions or per-model status.

Brainstorm threads, roughly from cheapest to largest:

- ~~**`homefleet daemon start|stop|restart|status`**~~ **done, v0.7.0**
  ([spec](specs/2026-11-05-daemon-lifecycle-command-design.md)). The live
  daemon reports its own pid over the control API (no pid file), `stop` is a
  graceful `POST /control/shutdown`, and on Windows `start` runs the
  `HomeFleet Daemon` task when it is registered. Without the task, `start`
  refuses inside a packaged (MSIX) app. Follow-ups from the PR 22 review:
  - **Trust the task less.** The task path trusts the task by name: it
    never checks that `/TR` points at this install, and any answering
    daemon counts as success. Warn when `daemonVersion` differs from the
    CLI, optionally compare `schtasks /Query /XML`, and on timeout print the
    task's Last Result. A stale "Running" instance plus IgnoreNew makes
    `/Run` succeed and start nothing.
  - **Tell this data dir's daemon from another one.** The status probe is
    unauthenticated, so a daemon of another data dir on the same control
    port shows as "already running", and `stop` then gives a misleading
    bad-token message. Add a non-secret data-dir fingerprint to status.
  - **Keep polling on unexpected answers.** A foreign service on the port
    makes `start` stop at the first non-Unreachable error, with no log
    tails.
  - **Test gaps.** The task path, MSIX detection in a real packaged shell,
    and the kill fallback against a real hung daemon are covered only by
    fakes (the integration test sets `HOMEFLEET_DATA_DIR`, so it never takes
    the task path).
  - **Packaged shell, stale config or token.** The task path is allowed
    inside MSIX, but the CLI there reads the virtualized config and token,
    and the packaged note prints only in `status`. Print it in `start` and
    `stop` too, or refuse when the private copy of the data dir differs.
  - **Shutdown body schema is strict.** `POST /control/shutdown` parses
    `{ force? }` with a strict schema, so a future CLI that adds a field gets
    400 from this daemon. That's a choice for now; loosen it (or version
    the body) the first time the request grows.
- ~~**Re-probe models periodically**~~ **shipped in v0.5.5** (every 60 s; on-demand probing not done) so a late model server
  turns `ok` without a daemon restart.
- **Show versions and model status in the CLI** (`nodes`, `status`).
- **Install the autostart for real:** `homefleet setup --apply` registers
  the at-logon task (or a proper Windows service) and verifies it.
- **Supervise the model server:** an optional per-model `launch` command the
  daemon starts, health-checks and restarts (llama-server first; Ollama
  already restarts itself). It runs a local process from config, so it
  needs the same fail-closed treatment as `executors.*`.
- **Restart a peer remotely** from the central node. It rides on fleet
  upgrade Phase 3 (HFP push) and the A1 mutation story, and is a privileged
  operation like A3.

Overlaps B1 (painless install) and the fleet-upgrade spec
(`specs/2026-09-25-fleet-upgrade-design.md`): `homefleet upgrade` already
does the stop → install → relaunch → health-check for upgrades; this item is
the same lifecycle for everything else.

### Coordination ideas

Patterns borrowed from multi-agent products; the analysis is in
[devlog 018](../devlog/2026-09-24-multi-agent-coordination-patterns.md).

#### Mid-job clarification requests

Let a worker's local model pause and ask instead of guessing or silently
failing: a new `question` `JobEvent` on the existing SSE stream plus an
endpoint to answer it (`POST /hfp/v0/jobs/{id}/answer`). The question
surfaces to the front agent via MCP, which answers or escalates to the user.
Brainstorm threads: timeout/default-answer semantics, how the job status
reflects "waiting for input", replay of unanswered questions after a
reconnect (`seq` / `Last-Event-ID` already give us that), and a per-job
"never ask" flag for fully unattended runs.

#### Job chaining without front-agent round-trips

Pipe one job's output straight into the next — e.g. recon on node A feeds a
write task on node B — without the intermediate result passing through the
front agent's context. Saves cloud tokens, which is the core value
proposition, and is a natural first slice of the roadmap's "multi-node
fan-out". Brainstorm threads: where the chain is defined (a `delegate_task`
pipeline spec vs. a follow-up referencing a prior `jobId`), which node holds
the hand-off, and failure/cancellation propagation along the chain.

#### Automatic node routing

`delegate_task` with `node: "auto"`: the daemon picks a node from the
capability catalog (model, executors, current load/queue depth) instead of
the front agent choosing. Grok's orchestrator "involves only the relevant
specialists"; this is the same idea over the model catalog (A2). Needs a
clear, explainable selection rule and a way to report *why* a node was
chosen or why none qualified.

#### Saved task templates

Named, reusable delegations stored on the daemon (e.g. "run tests +
summarize failures", "recon: summarize module X") and exposed as MCP prompts
or tools. The analogue of Grok's routines/skills. Cheap, and makes common
workflows one call instead of a hand-written prompt each time.

#### Node roles

A node advertises a specialist role (reviewer, test-runner, docs-writer) —
a system prompt + model + executor bundle — in its capability advertisement,
so the front agent (or auto routing) can delegate by role. Pairs with A2
(per-node model control) and C1 (workspace-less tasks).

#### Per-repo worker memory

Workers cache recon summaries per repo, keyed by commit, and seed later jobs
with them so repeat recon starts warm. Lowest priority: staleness is the
real risk — the brainstorm is invalidation (commit distance, touched paths)
and making reuse visible in the job result so it's never silent.

### Dashboard upgrade UI: follow-ups from the v0.6.0 final review

- (Done in v0.8.3: `app.js` is split, with the dialog and progress wiring in
  `upgrade-ui.js`, and `assets.scan.test.ts` scans every `.js` in the assets
  dir.)
- (Done in v0.6.1: a finished rollout is titled "Last rollout"; start errors
  are titled "Upgrade failed".)
- The dialog should prepare `{version: status.availableUpgrade}`, so the badge
  and the dialog agree and an offline dialog can use the cache.
- Start progress polling for a rollout begun from the CLI or another tab.
- Match the progress record by the returned rollout id instead of `startedAt`.

### Dashboard redesign: follow-ups from the v0.8.3 re-review

Both are nits from the v0.8.3 review of the dashboard redesign (PR 51).
Neither is a hole: `api.js` still refuses any POST path it doesn't list.

- The v0.8.3 release notes' list of removed information omits the protocol
  version. The old "This node" card showed it (`· protocol N`); the page
  shows it nowhere now. Add it to the list in `docs/releases/v0.8.3.md`, or
  bring it back (the tooltip that now holds the executors would fit).
- `assets.scan.test.ts` misses `globalThis['fetch'](p, { method: 'DELETE' })`:
  the scan blanks the string, so `fetch(` never appears. Its `//` string and
  comment stripping also mishandles some cases (`const a = '//'; ...` hides
  the rest of the line). Harden the bare-identifier check, or scan for
  computed access to `fetch` and `globalThis`/`window`.

### Flaky Windows test: oversized-body 413 in `mcp/http-transport.test.ts`

**Fixed in v0.5.5:** the test now sends only the headers of the oversized request (the content-length fast path refuses on the declared size), so there is no unread body for the server's close to reset.

"rejects an oversized body via an honest large content-length (413), stays
up" occasionally fails on the Windows CI runner with `expected 'errored' to
be 413`. The server answers 413 and closes the socket, and the client sees
the reset before it reads the response. Seen on the v0.5.4 release-prep PR
(passed on re-run) and probably the one-off failure during Phase 3; the test
and the transport are unchanged since M9. Fix: let the client finish reading
the 413 before the server destroys the socket (e.g. `res.end()` then destroy
on `finish`, or read with `Connection: close`), or assert "413 or a reset
after the 413 was written" in the test.

## Release and CI follow-ups (from the 2026-11-12 design)

Proposed in [the release-candidates design](specs/2026-11-12-release-candidates-design.md),
not yet scheduled.

- ~~**Root `AGENTS.md`**~~ **done (2026-11-30):** the agent working rules
  (independent review, release flow, rig safety, single-machine testability)
  are in [`AGENTS.md`](../AGENTS.md) instead of only in Hugo's private Claude
  memory.
- **Mutation testing** (e.g. Stryker), non-blocking, on `upgrade/` and the
  auth code, reported per PR. Agents write both the code and its tests, so
  coverage alone proves little.
- **`pnpm release:prep X.Y.Z`:** one script for the four-place version bump.
- **OpenSSF Scorecard run:** explain the expected ceiling for a solo repo
  rather than chase it.
- ~~**`upgrade` checks the Node version first:**~~ **shipped in v0.8.1.**
  Every node reads `engines.node` from the verified tarball's `package.json`
  and refuses (`node-engines`) before installing; a refusing peer is listed
  as refused and the rollout continues. Found when `@peculiar/x509` 3 raised
  the floor to `^20.19.0 || >=22.12.0`.
  - Follow-up: the dashboard's pre-rollout plan cannot predict this refusal
    (`NodeInfo` carries no Node version), so a too-old peer still shows
    "will upgrade" until it is pushed.

Deferred from the PR 43 review (the `engines.node` check):

- **Duplicate `package/package.json` in the tarball**
  (`packages/daemon/src/upgrade/engines.ts`, `readTarballPackageJson`): the
  check reads the first copy, npm installs the last. Only matters for a
  signed tarball that has duplicates. Fix: use the last match, or refuse a
  tarball with duplicates.
- **Malformed `engines` values** (`checkNodeEngines`): `engines: null` or an
  array is refused as unreadable, and a string `engines` (`">=20"`) is used
  as the Node range, while npm ignores all three. Fix: treat any non-object
  `engines` as "no `engines.node`".
- **A release candidate of the minimum Node itself is accepted**
  (`engines.ts`, the running-version parse; from the fix re-review): a
  running `22.12.0-rc.2` or `20.19.0-rc.1` is judged by its X.Y.Z and
  passes `^20.19.0 || >=22.12.0`, while npm's semver ranks it below
  `22.12.0`. Deliberate for now (a pre-release Node build is judged by its
  X.Y.Z); with `engine-strict` set, such a node's upgrade would fail as a
  plain `failed` instead of a `node-engines` refusal. Hugo's call. Fix if
  wanted: rank a pre-release just below its X.Y.Z.
- **`upgrade --check` doesn't check the Node range**
  (`packages/daemon/src/upgrade/coordinator.ts`, the check path): it reports
  an upgrade as available, and the upgrade itself is then refused
  `node-engines`. Fix: fetch and check before saying "available", or say
  "available, needs Node X".
- **Missing test:** a busy node, or a source checkout, on an old Node keeps
  its own refusal message rather than the Node one. The code is right today
  (the guards run before the Node check); only the test is missing.

Deferred from PR 2 (release candidates):

- ~~**Release cache pruning:**~~ **shipped in v0.8.1.** At boot the daemon
  prunes `upgrades/releases/<sha256>/` to the running release (every entry of
  the running version when its hash is unknown) plus whatever
  `upgrade-state.json` points into. See `upgrade/cache-prune.ts`.
  - Still open: pruning runs only at boot, so a node that rolls out to its
    peers without upgrading itself (`includeSelf: false`) keeps what it
    fetched until its next restart.
- ~~**Legacy cache cleanup:**~~ **shipped in v0.8.1:** pre-0.8
  `upgrades/<X.Y.Z>/` dirs are deleted at boot, unless an updater's state
  points into one (a v0.7.0 updater health-checking this daemon).
- **Stale hash after a manual reinstall:** a manual `npm i -g` of the same
  version with other bytes leaves `installed-release.json` naming the old
  hash. Workaround: delete the file. A fix could compare against npm's
  recorded `integrity` for the installed package.
- **The record is per data dir, the install per machine:** two data dirs on
  one machine share the npm install but each keeps its own
  `installed-release.json`.
- ~~**A transient read error can replace a cache entry**~~ (review round 1,
  N3) **fixed in v0.8.1:** the second prepare re-verifies the existing entry
  once more before replacing it, and replaces it by moving it aside whole,
  never by deleting it in place.
- **A same-version stale record is trusted** (N5): a manual `npm i -g` of
  another build of the same version keeps the old hash in
  `installed-release.json`, so a candidate rollout may time out on that node
  or see it as already done. Documented workaround in `releasing.md`: delete
  the file.
- **A new rollout switches what the tarball route serves** (N6): a peer still
  downloading from an earlier, stopped rollout of the same version gets the
  new bytes and fails verification (safe, but the message is confusing).
- **An old `--nodes` peer can time out** (N9): with no directory entry and a
  failed pre-push hello, a v0.7.0 peer's starting version is unknown, so
  coming back on the target without a hash is not counted as done.

From the PR 42 review (release cache pruning):

- **Pruning pins compare paths by spelling** (F2): the pins come from
  `tarballPath`/`rollbackTarballPath` through `path.relative`. If the
  state names the cache through another spelling of the data dir (a
  junction or symlink alias), the pin misses and the rollback entry is
  deleted. Confirmed on Windows with a junction; no real trigger found (the
  old daemon, the updater and the new daemon resolve `dataDir` the same
  way). Fix: also pin `releases/<toSha256>` and `releases/<fromSha256>` from
  the hashes the state already records.
- **A forward clock jump can make a fresh lock look stale** (F3): with an
  unreadable state, a jump of more than `STALE_LOCK_MS` (10 min) lets a
  prune run with no pins under a live updater. Practically unreachable: the
  state is written before the updater spawns, so an unreadable one is a
  partial write and no updater ran. A backward jump is safe (the prune is
  skipped).
- **The HFP bind is the instance lock only for the same `hfp.host`** (R1,
  fix re-review; `daemon.ts`, the boot prune): Windows lets `0.0.0.0:P` and
  `127.0.0.1:P` (or `0.0.0.0` and `::`) both bind, so a second daemon on a
  live data dir whose `hfp.host` was edited between the two starts binds,
  prunes the live daemon's running entry, and only then fails on the control
  port. `hfp.port: 0` has no lock either. Confirmed with a throwaway daemon
  test. Fix: a data-dir instance lock file next to the bind, or prune only
  after all three ports are bound.
- **The prune/prepare gate test has a 500 ms bound** (R2): without the gate,
  a prepare slower than 500 ms would still pass, so a regression could slip
  through on a slow machine (never a false failure).

Rig bridge: follow-ups from the PR 47 review (`scripts/rig-bridge/`):

- **Two runner instances at once aren't safe** (finding 7). This can't
  happen today: the task is registered with `MultipleInstances IgnoreNew`.
  It becomes must-fix if the task ever moves to `Parallel`.
  - Taking over a stale lock is `rm` then create, so two runs can both take
    it over.
  - A reused pid keeps a dead run's lock "held" for up to 90 minutes
    (`LOCK_STALE_MS`), so the trigger reports busy for that long.

  The third gap the review named, picking the request before taking the
  lock, was fixed in the PR: `runOnce` now takes the lock first. Fix: take
  over with an atomic rename of the stale lock, and record the holder's
  process start time next to its pid.
- **The sweep calls every cancel error "held"** (final re-review;
  `trigger.mjs`, `sweepPending`). It catches any `cancelRequest` error as
  busy, so the `pending-requests` message says "another process holds it"
  even when the error was something else. Fix: carry the error code
  through, and say "could not be moved (<code>)" when it isn't EBUSY, EPERM
  or EACCES.
- **"Cancelled" doesn't say who cancelled** (final re-review). When another
  trigger's sweep moved this trigger's request into `requests\cancelled\`,
  the message still says "the bridge never picked up request X within N s,
  so it was cancelled", as if this trigger did it. Fix: have
  `cancelRequest` return a hint (moved here or found already moved), so the
  message can say another trigger cancelled it as a leftover.
- **No test for a request that expires during the claim retry** (final
  re-review). The runner retries a held claim for up to 3 s, and the age
  check runs after the claim, so a request that crosses its expiry while
  held is refused. That's correct by reading but not pinned. Test: a held
  file plus an injected `now` past expiry, expecting `refused: expired`.

## Known technical debt (from v0.1)

Carried over from the [v0.1 release-polish devlog](../devlog/2026-07-09-v01-release-polish.md).
**Audited 2026-09-21** — this list had gone stale; status is now recorded
against each item.

- ~~`registerExistingCheckouts` populated-dir filter~~ — **done** (`e394923`,
  2026-07-10): the startup scan skips dirs with no `.git` gitlink, so a
  half-created checkout no longer counts against `maxCachedCheckouts`.
- ~~Per-iteration stop-check in workspace eviction~~ — **done** (`e394923`,
  2026-07-10): `evictToCapacity` re-checks `stopped` every iteration, and
  again inside the repo lock.
- mDNS same-hostname probe race — **open, and bigger than it reads.** The
  local mitigation (self-echo watchdog, `SELF_ECHO_DEADLINE_MS`) works and is
  tested; "at the source" means bonjour-service, which on a probe conflict
  calls `service.stop()` and `console.log`s an `Error` — no event, no rename.
  Re-checked 2026-09-21: **1.4.4, the current latest, is byte-identical on
  this path**, so there is no version to upgrade into. Real options are an
  upstream PR, a pinned `pnpm.patchedDependencies` patch, or replacing the
  library — none of them small. Not a quick win; decide deliberately.
- ~~npm packaging (v0.1 installs from source only)~~ — **done** (S1,
  2026-09-22): GitHub Releases tarball via `v*` tag; see
  [releasing](reference/releasing.md). Public npm registry publish is still
  deliberately deferred.
