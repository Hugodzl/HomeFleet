# Devlog 028: three tasks, one coordinator

**2026-12-12**

v0.8.1 is a small patch: upgrades check the Node version first, and the
release cache stops growing. It was also the first time one Claude session ran
a week of work without writing any of it. A coordinator session split three
tasks across three sessions, ran an independent review on each of the two that
needed one, sent the findings back, and had only the fixes reviewed again.

Release: [v0.8.1](../docs/releases/v0.8.1.md). PRs:
[43](https://github.com/Hugodzl/HomeFleet/pull/43) (Node check),
[42](https://github.com/Hugodzl/HomeFleet/pull/42) (cache pruning),
[41](https://github.com/Hugodzl/HomeFleet/pull/41) (`AGENTS.md`) and
[45](https://github.com/Hugodzl/HomeFleet/pull/45) (release prep).

## The setup

Each task got its own session on Opus, in its own worktree off `main`, with a
brief written to stand alone: the backlog item, the files, the review
checklist it would face, and what done looks like. The two code tasks both
touched `packages/daemon/src/upgrade/`, so each brief named the other and
said who rebases: whichever merges second.

The coordinator wrote no product code. It read each report, checked the PR
and its CI itself, wrote the reviewers' briefs, relayed findings, and
merged. Hugo made four decisions all week: which findings to fix, patch or
minor, the merges, and (still ahead) the rig.

## A: upgrades check the Node version first

v0.8.0 raised the floor to Node 20.19 or 22.12 (`@peculiar/x509` 3), and npm
only *warns* on `engines`. A node on an older Node would install the release,
fail to start, and roll back. Now every node reads `engines.node` from the
release's own `package.json`, after the signature and hash checks and before
anything is stopped or installed, and refuses with the range and its own
version.

In a fleet push the check runs in each peer's daemon. A peer can only check
after it fetches the tarball, which is after it answered `202`, so the
refusal travels back as a new optional `LastUpgrade.code: "node-engines"`.
The pushing node counts it as refused and moves on to the next peer.

The range parser is hand-written: the daemon has no `semver` dependency. The
reviewer ran it against npm's own semver on 923 ranges × 550 versions, and
they never disagreed where HomeFleet accepts a range. The re-review found one
deliberate difference: a release candidate of the minimum Node itself
(`22.12.0-rc.2`) is accepted here and ranked below `22.12.0` by npm.

**Patch or minor.** That `code` field is, on paper, a protocol change. The
RFC says a node must not send fields its protocol version doesn't define,
every earlier field bumped the minor, and `releasing.md` allowed a patch only
with no protocol change. At runtime nothing changes for an older node: the
schemas aren't strict, so it drops the field. Hugo kept v0.8.1, and the RFC
and `releasing.md` now name the exception: an optional status field that
older peers ignore, noted in the RFC changelog.

## B: the release cache stops growing

Since v0.8.0 every candidate and final a node fetched stayed in
`upgrades/releases/<sha256>/`, and the pre-0.8 `upgrades/<version>/` folders
were never deleted. Now the daemon prunes at boot. It keeps the release it
runs, which is also the next upgrade's rollback copy, plus anything
`upgrade-state.json` points into, because the updater that launched this
daemon may still be health-checking it. Boot is the only time pruning runs:
nothing can be preparing, serving a tarball to peers, or about to install,
so the guards that no lock can express hold by construction.

**The review's should-fix.** The prune ran before the daemon bound its ports,
and only the CLI checks for a running daemon. So a second `homefleetd`
started on a live data dir (the at-logon task on a second logon, a manual
start) would delete the live daemon's cache and *then* fail on the port. The
reviewer proved it with a throwaway test. The fix moved the prune after the
HFP bind, which also covers a hung daemon still holding its port.

**And the re-review's catch.** The re-review tried a second daemon on the same
port with a different `hfp.host`. Windows lets `0.0.0.0:P` and `127.0.0.1:P`
both bind, so the bind is a lock only for the same host. Reaching that needs
an edited config and a second start past the CLI's check, so it went to the
backlog with the real fix (a data-dir lock file), and the code comment that
had called the bind "the instance lock" now says when it isn't.

B also folded in N3 from the v0.8.0 review: two prepares of the same bytes
could replace each other's cache entry over a momentary antivirus lock. The
entry is now re-verified before anything happens to it, and placing an entry
happens one prepare at a time.

## C: `AGENTS.md`

The rules these sessions follow (independent review before a risky merge,
the release flow, never running the real daemon from a Claude shell, testing
everything on one machine) lived only in Hugo's private Claude memory. They
are now in [`AGENTS.md`](../AGENTS.md), linked from the README and
`releasing.md`, each with the incident that made it a rule. Docs only, so no
review. The one fix the coordinator asked for was a count: the PR 22 review
found two must-fix bugs and a should-fix, not three must-fix.

## The review loop, in numbers

| | First review | Fixed | Re-review of the fix diff |
|---|---|---|---|
| A (PR 43) | clean, 5 follow-ups | 1 follow-up (pre-release Node builds) | clean, 2 follow-ups |
| B (PR 42) | 1 should-fix, 5 follow-ups | S1, F1, F6, F4 | clean, 3 follow-ups |

Every reviewer was a fresh session that hadn't seen the code, with a brief
naming the risky areas, not just "review this PR". Both first reviews ran
the full suite on a throwaway merge of A and B, so the second merge was
known to be clean before anyone rebased. Everything deferred is in the
[backlog](../docs/backlog.md).

## The rig check

Passed on 2026-12-13, on both nodes. This was the first candidate pushed
between nodes: v0.8.0 went on by hand, because v0.7.0 had no `--candidate`.

The first `homefleet fleet upgrade --candidate v0.8.1-rc.1` printed
"Rolling out 0.8.1 to this node only." and upgraded only the pushing node,
to sha256 `d33aa72bb212`. The other node wasn't reachable at that moment,
and the default selection drops such a peer before the rollout starts,
without a word. The rollout only reports a peer as unreachable once it is
already in the list. A second push with `--nodes <name>` reached it.
Telling "unreachable" apart from "already on this release" took a folder
listing, so the [backlog](../docs/backlog.md) now has an entry to name
every skipped peer with its reason.

What the rig showed for B:

- The pushing node logged `release cache pruned: removed 12 dirs, kept
  releases/687217b8b37d, releases/d33aa72bb212`: every legacy `0.x.y`
  folder from v0.5 onwards, gone in one pass.
- Both nodes kept the same two entries: rc.1, and the pre-upgrade release
  that the updater downloads as its rollback copy. Same hashes on both
  nodes, so they cached the same bytes.
- `upgrades\` has no `0.x.y` folders left on either node. The state files
  survived: `updater.log` and `upgrade-state.json` on both, and
  `rollout-status.json` on the pushing node. Only a node that drives a
  rollout writes that file.
- A `homefleet daemon restart` on each node logged no second prune.
  Pruning converges.

For A, the rig showed no false Node refusal on real tarballs. It couldn't
show the check firing: the check runs in the upgrading daemon, and here
that was still v0.8.0. That waits for the next candidate, as does B's
rollback to a pruned-cache entry.

The second node's `releases` folder had no "before" listing: the push
reached it before the snapshot was taken. Its prune line and the two kept
entries stand in for it.

## After the rig: a bridge for the next one

Every rig step this week went through Hugo's own terminal, because a
Claude shell on Windows runs inside the app's MSIX package (rule 3). PR 47
adds a Task Scheduler bridge, `scripts/rig-bridge/`. Hugo registers a task
once. An agent writes a request file and triggers the task. A hash-pinned
runner outside the package runs one allowlisted action: `probe`, `status`,
`collect`, or a candidate push, the push only on Hugo's go for that run.

It took one review and three re-reviews. The first review found that an
upgrade request left behind by a killed trigger ran at the next trigger of
any action. The fixes then added a runner that spun on a file it couldn't
claim. The fix for that stopped at the first brief hold, such as an
antivirus scan. Each round found a bug the round before had made. The third
re-review came back clean, and PR 47 merged on 2026-12-13. Its real-hardware
check is in the addendum below.

## Notes for next time

- A brief that names the other session working in the same module, and who
  rebases, was enough: the two code PRs merged with no conflicts.
- The second review earned its place again. Its one real finding (the
  host-dependent bind) was in the fix, not the original code.
- Background waits in a Claude shell need tools that are actually there:
  this bash has no `jq`, and two CI-wait loops spun silently until stopped.
  `gh pr checks --watch` needs nothing else.

## Addendum, 2026-12-15: the bridge on real hardware

Hugo registered the bridge on the laptop with
`scripts\rig-bridge\register-task.ps1`, from his own terminal. It uses the
default `D:\HomeFleetRig` and a task named "HomeFleet Rig Bridge".

The checks, in order:

1. **Hugo's probe, from his own terminal.** The result was `inPackage: false`
   and `appDataVirtualized: false`, with no copies of the marker in any
   package's LocalCache. `GetCurrentPackageFullName` returned 15700 ("no
   package"), as it also does inside a Claude shell. That is why the marker
   check, not the API, decides the verdict.
2. **The same probe, triggered from a Claude shell inside the MSIX package.**
   This is the case the bridge exists for, and it gave the same verdict. The
   trigger only writes a request on `D:\` and calls `schtasks /Run`. The Task
   Scheduler service starts the runner, so nothing in the package's process
   tree launches it.
3. **`status` and `collect` from the Claude shell.** `status` returned the
   real daemon: 0.8.1, `releaseSha256` `d33aa72bb212`, `lastUpgrade 0.8.0 →
   0.8.1 succeeded`. `collect` read the real data dir: the same prune line
   and release folders Hugo had checked by hand on the 13th. All of these
   runs reported the same installed runner hash.
4. **Explorer, the observer outside the package.** Each probe keeps only its
   own marker and deletes the earlier ones. After a second probe from the
   Claude shell, Explorer showed the new marker and no longer showed the old
   one. A new file plus a deleted one is two effects that only a process
   acting on the real disk could make.

Read-only rig checks on the laptop can now come from agents. A candidate
push still runs only on Hugo's go for that run (AGENTS.md rule 3). The tower
had no bridge yet; registering it there is next.

Earlier that day, `homefleet status` from a Claude shell couldn't reach the
laptop daemon, because it was not running. Hugo started it from his own
terminal. Why it stopped after the 13th is not known yet.
