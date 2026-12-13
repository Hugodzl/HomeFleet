# Rig bridge

The rig bridge lets a Claude Code session run a short allowlist of rig
actions **outside** the Claude desktop app's MSIX package, through one
scheduled task that Hugo registers once per node. It lives in
[`scripts/rig-bridge/`](../../scripts/rig-bridge/) and doesn't ship in a
release.

## Why it exists

The Claude desktop app is an MSIX package, and every shell it starts runs
inside that package (see [AGENTS.md](../../AGENTS.md), rule 3):

- writes under `%LOCALAPPDATA%` (and the rest of AppData) go to a private
  copy under `%LOCALAPPDATA%\Packages\Claude_…\LocalCache`;
- child processes die when the app closes or updates.

So an agent can't start the real `homefleetd`, upgrade it, or even reliably
read its data dir. The Task Scheduler service starts the bridge's task
outside the package: it sees the real `%LOCALAPPDATA%` and outlives the app.
Other drives aren't virtualized, so requests and results go through a plain
folder on `D:\`.

## How it works

```
agent (in the app)                        Task Scheduler (outside the app)
------------------                        --------------------------------
trigger.mjs writes requests\<id>.json
trigger.mjs runs schtasks /Run /TN ...  -> node <bridge>\bin\runner.mjs
                                             checks its own sha256
                                             takes runner.lock
                                             validates the oldest request
                                             runs it (argv only, no shell)
                                             writes out\<id>\result.json
trigger.mjs prints result.json        <-     appends runs.log
```

The bridge dir (default `D:\HomeFleetRig`) holds:

| Path | What |
| --- | --- |
| `bin\runner.mjs`, `bin\runner.sha256` | The installed runner and its hash, written by `install.mjs` |
| `requests\<id>.json` | Pending requests, `{ "id", "action", "args" }` |
| `requests\rejected\` | Request files the runner refused to read (bad file name, reused id) |
| `out\<id>\request.json` | The request, moved here when a run takes it |
| `out\<id>\result.json` | `id`, `action`, `args`, `exitCode`, `timedOut`, `note`, `startedAt`, `endedAt`, `error`, `runnerSha256`, `output` |
| `out\<id>\stdout.txt`, `stderr.txt` | What the action printed (`probe` and `collect` print their report as JSON) |
| `runs.log` | Append-only, one JSON line per event: `done`, `idle`, `refused`, `stale-lock`, `rejected-file`, `claim-failed` |
| `runner.lock` | Held while a run is in progress |

**Rules the runner enforces:**

- **One request per run**, the oldest. Each `schtasks /Run` handles one.
- **Strict validation.** An id is 1–64 letters, digits, `-` or `_`, and must
  equal the file name. The body has exactly `id`, `action` and `args`. The
  action is on the allowlist, `args` is an array of strings, and the count
  and format match the action. Anything else gets a `result.json` with
  `exitCode: null` and an `error`, and nothing runs.
- **No shell.** `homefleet` is started as `node <homefleet.js> <argv…>`, with
  argv built by the runner from validated args.
- **One run at a time.** A run that finds `runner.lock` held writes a
  "another run holds the bridge lock" result and runs nothing. A lock is
  stale when its pid is gone or it is over 90 minutes old; a stale lock is
  logged and taken over.
- **Timeouts.** `probe` and `collect` 1 minute, `status` 2 minutes,
  `fleet-upgrade-candidate` 60 minutes. A command past its timeout is killed
  and reported with `timedOut: true`. Killing the CLI doesn't stop a rollout
  the daemon is already running.
- **A timed-out `fleet-upgrade-candidate` is "outcome unknown", not
  "failed".** Its `result.json` has `timedOut: true` and a `note` saying that
  only the CLI was stopped and the rollout may still be running inside the
  daemon. The real outcome is in this node's `upgrades\rollout-status.json`:
  run `collect` and read `rolloutStatus` before any retry, and never retry
  while its `state` is `running`.
- **Hash check.** The task passes the sha256 recorded at install time. If
  `bin\runner.mjs` no longer matches, the runner logs `refused` and touches
  no request.

## Actions

| Action | Args | Runs |
| --- | --- | --- |
| `probe` | none | Proves the run is outside the package (below) |
| `status` | none | `homefleet status` |
| `collect` | none | A read-only report on this node's data dir (below) |
| `fleet-upgrade-candidate` | one tag matching `^v\d+\.\d+\.\d+-rc\.\d+$` | `homefleet fleet upgrade --candidate <tag>` |

**`probe`** reports:

- `getCurrentPackageFullNameCode`: the result of `GetCurrentPackageFullName`,
  called from a child PowerShell through P/Invoke. 15700
  (`APPMODEL_ERROR_NO_PACKAGE`) means no package identity.
- `markerPath`: a marker file written to `%LOCALAPPDATA%\homefleet-probe\`.
- `virtualizedCopies`: copies of that marker found under
  `%LOCALAPPDATA%\Packages\*\LocalCache\Local\`, where the package
  redirects writes.
- `inPackage`: true when the process has a package identity **or** its
  marker was redirected.

The identity check alone isn't enough. A Claude desktop shell gets 15700 (no
identity), but its AppData writes are still redirected. This was checked on
2026-12-12: run from a Claude shell, the probe reported `packageIdentity:
false`, `appDataVirtualized: true`, `inPackage: true`. A run from the task
should report all three false, and Hugo should see the marker at
`markerPath` in Explorer (Explorer shows the real disk).

**`collect`** resolves the data dir the way the daemon does
(`HOMEFLEET_DATA_DIR`, else `%LOCALAPPDATA%\homefleet`; see
[`paths.ts`](../../packages/daemon/src/config/paths.ts)) and reports, without
writing anything:

- `pruneLines`: the release cache prune lines from `homefleetd.err.log`
  (the last 8 MiB of it at most);
- `upgrades` and `releases`: listings of `upgrades\` and
  `upgrades\releases\` (name, type, size, mtime);
- `files`: whether `rollout-status.json`, `updater.log` and
  `upgrade-state.json` exist in `upgrades\`;
- `rolloutStatus` and `upgradeState`: the contents of those two JSON files
  (`null` when missing, `{ "unparsed": "…" }` when not valid JSON).

## The other node

There is no `homefleet fleet status`, and `homefleet status` only reports
the node it runs on. `fleet-upgrade-candidate` run on one node reports every
peer's outcome in its output and in that node's `rollout-status.json`, but
`collect` and `status` on the **other** node need the bridge registered
there too, and a session on that machine to trigger it.

## Setup (Hugo, once per node)

Run these from your own terminal, not from a Claude desktop shell. The
registration must see the real AppData, and the task must not be created
from inside the package.

1. Install HomeFleet with `npm i -g` as usual. The script finds the CLI at
   `<npm root -g>\homefleet\dist\bin\homefleet.js` (pass `-HomefleetJs` to
   override).
2. Register the task:

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\rig-bridge\register-task.ps1
   ```

   Options: `-BridgeDir` (default `D:\HomeFleetRig`) and `-TaskName`
   (default `HomeFleet Rig Bridge`). The script copies `runner.mjs` into
   `<bridge>\bin`, records its sha256, and registers a task with no trigger
   (on demand only). The task runs as you, only while you're logged on (no
   stored password), without highest privileges, with a 2-hour limit and
   one instance at a time. A console window may flash while it runs.
3. Re-run step 2 after you change `runner.mjs`, move Node, or install
   HomeFleet somewhere else. It replaces the task.

To remove the task:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\rig-bridge\unregister-task.ps1
```

This leaves the bridge dir in place.

## Using it (agents)

```
node scripts/rig-bridge/trigger.mjs probe
node scripts/rig-bridge/trigger.mjs status
node scripts/rig-bridge/trigger.mjs collect
node scripts/rig-bridge/trigger.mjs fleet-upgrade-candidate v0.8.1-rc.1
```

Options: `--bridge-dir`, `--task-name`, `--timeout-s`. The helper validates
the request locally, writes it, runs `schtasks /Run`, waits for
`result.json` and prints it with the captured output. Exit code 0 means the
action ran and exited 0. 1 means it failed or was refused, 3 means the bridge
didn't answer in time, and 2 is a usage error. 4 means a
`fleet-upgrade-candidate` CLI timed out with the outcome unknown: the helper
prints the note last, and the next step is `collect`, not a retry. If the task never takes the request (trigger failed,
or timeout before pickup), the helper deletes it, so it can't run later by
surprise.

`fleet-upgrade-candidate` runs only after Hugo's explicit go in chat for
that specific run (AGENTS.md, rule 3). An agent still never approves the
`sign` environment.

## Limits

- **A guardrail, not a security boundary.** Everything runs as the same
  Windows user. That user (or an agent acting as them) can edit the
  installed runner and re-register the task with a new hash, or write their
  own scheduled task. The allowlist and hash check stop accidents and
  surprises. They don't stop a determined same-user actor.
- **Logged-on only.** With no stored password, the task runs only while
  Hugo is logged on to that node.
- **Windows only.** The probe and registration use Windows APIs; the runner
  and its tests run anywhere Node does.
- **Results aren't private.** `out\` holds whatever the actions print,
  including the `homefleet status` output. Treat the bridge dir like any
  other folder in your profile.
