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

Pending. `v0.8.1-rc.1` goes onto the rig with
`homefleet fleet upgrade --candidate v0.8.1-rc.1`. It is the first candidate
push between nodes: v0.8.0 went on by hand, because v0.7.0 had no
`--candidate`. The hardware checks are in PRs 42 and 43: no false Node
refusal on real tarballs, a `release cache pruned` line in each node's log,
and no `0.x.y` folders left in `upgrades\`.

## Notes for next time

- A brief that names the other session working in the same module, and who
  rebases, was enough: the two code PRs merged with no conflicts.
- The second review earned its place again. Its one real finding (the
  host-dependent bind) was in the fix, not the original code.
- Background waits in a Claude shell need tools that are actually there:
  this bash has no `jq`, and two CI-wait loops spun silently until stopped.
  `gh pr checks --watch` needs nothing else.
