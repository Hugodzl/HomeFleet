# Working rules for agents

HomeFleet is built mostly by coding agents (Claude Code sessions), with Hugo
deciding what ships. These are the rules those agents follow, written down so
any agent or contributor can see them. Each rule is short; the detail lives in
[`docs/reference/releasing.md`](docs/reference/releasing.md), and each *why*
points at the incident that made it a rule.

## 1. Independent review before a risky merge

**A change is risky when it:**

- touches auth, tokens or permissions;
- kills, restarts or supervises processes;
- adds or changes a protocol, API or control route;
- involves concurrency or retries;
- or is over about 500 changed lines.

Docs-only and small patch PRs skip this.

**The loop:**

1. A separate session with fresh context, one that didn't write the change,
   reviews the PR with `/code-review high`. Its brief names the risky areas
   specifically and includes the checklist in
   [Reviewing a risky change](docs/reference/releasing.md#reviewing-a-risky-change).
2. The review returns a verdict and findings ranked by severity, each with
   `file:line`, a concrete failure scenario and a fix. It says what was
   verified and what was only reasoned about.
3. Fixes go back to the author session, which has the context.
4. A new review session re-reviews **only the fix diff**
   (`<reviewed sha>..<fix sha>`): does each fix hold, and what did it break?
5. Offer the merge only once that re-review is clean and CI is green on the
   fix commit.

Hugo decides which findings to fix and whether to merge. Deferred findings go
into [`docs/backlog.md`](docs/backlog.md), not only into chat.

**Why:** PR 22 (`homefleet daemon`) had green CI on Ubuntu and Windows and
1332 passing tests, and the review still found two must-fix bugs and a
should-fix, in scenarios nobody had written a test for: the same request
twice, a check enforced only in the CLI, and a reused pid. A re-review then
caught gaps the fixes had left
([devlog 026](devlog/2026-11-08-daemon-command.md)).

## 2. Release flow

Full flow: [Release flow](docs/reference/releasing.md#release-flow) and
[Release candidates](docs/reference/releasing.md#release-candidates).

- **Code PRs end in a release.** Anything under `packages/` ships in one;
  docs-only PRs don't.
- **Patch bumps ride on the merge approval. Ask Hugo before a minor or
  major**, once, together with the merge.
- **Release prep is part of the job**, not a separate request: the four
  version places plus the RFC example, `docs/releases/vX.Y.Z.md`, and the
  README Status, Install and Roadmap. `pnpm check:docs` enforces the
  mechanical part.
- **A candidate (`vX.Y.Z-rc.1`) comes first** for every minor and major, and
  for a patch that touches the upgrade path, daemon start/stop/restart, the
  HFP protocol, or auth.
- **Agents never approve the signing gate.** The `sign` job waits on the
  `release` environment; approving it is Hugo's call, after he checks the
  run's commit is on `main`.

**Why:** v0.5.3, v0.6.1 and v0.7.0 reached the rig only after anyone could
install them, because there was no pre-release channel. Candidates let the
rig run the exact bytes that later ship
([devlog 027](devlog/2026-11-28-release-candidates.md)).

## 3. Rig safety: no real `homefleetd` from a Claude shell on Windows

The Claude desktop app is an MSIX package. Processes started from its shells
run in the package context:

- writes to `%LOCALAPPDATA%` are virtualized into a private copy, so a daemon
  started there reads the wrong data dir;
- the processes die when the app closes or updates, so the daemon vanishes
  without a log line.

Agents never start, stop, restart or upgrade the real rig daemons from the
app's shells. Hugo does that from his own terminal or from Task Scheduler.
Tests and reviews use temp data dirs.

**The rig bridge is the one way in.** Once Hugo has registered it on a node,
an agent may run its allowlisted actions there with
`scripts/rig-bridge/trigger.mjs` ([Rig bridge](docs/reference/rig-bridge.md)).
Task Scheduler runs them outside the package.

- `status` and `collect` only read, and `probe` writes only its own marker
  under `%LOCALAPPDATA%\homefleet-probe\`. Agents may run these three as
  needed.
- `fleet-upgrade-candidate` runs only after Hugo's explicit go in chat for
  that specific run. A go for one tag or one run doesn't cover the next.
- Agents never register, edit or re-register the task, and never edit the
  installed runner.
- Agents still never approve the `sign` environment (rule 2).

**Why:** in October 2026 a rig daemon disappeared twice with no trace. It had
been running inside the app's package since July, on a virtualized identity,
and died each time the app restarted
([devlog 023](devlog/2026-10-23-first-fleet-push.md)).

## 4. Single-machine testability

Every feature must be verifiable multi-node on **one** machine: N daemon
processes on temp data dirs and different ports, faked capabilities, a mock
OpenAI-compatible endpoint, fake signed releases. Never design something that
needs both physical machines to verify.

What genuinely needs hardware goes into the PR as numbered steps for Hugo.

**Why:** agents work from one machine and never touch the rig (rule 3), so a
feature that can only be checked on two machines can't be tested by the
session that builds it. This has been a hard constraint since the
[design doc](docs/specs/2026-07-06-homefleet-design.md#testing-strategy).

## Working in this repo

- **Before pushing:** `pnpm lint && pnpm typecheck && pnpm test`, and
  `pnpm check:docs`.
- **`main` takes PRs only.** It requires a pull request with three passing
  checks: `test (ubuntu-latest)`, `test (windows-latest)` and `zizmor`
  ([Branch rule](docs/reference/releasing.md#branch-rule-on-main)).
- **Devlogs and ADRs are deliverables**, not extras. A milestone (a minor or
  major release, a first rig run) gets a [devlog](devlog/) entry; an
  architecture decision gets an [ADR](docs/adr/).
- **Docs match the code.** The README, specs and backlog name only things
  that exist.
