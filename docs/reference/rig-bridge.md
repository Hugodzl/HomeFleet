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
trigger.mjs checks runner.lock and
  that no request is pending
trigger.mjs writes requests\<id>.json
trigger.mjs runs schtasks /Run /TN ...  -> node <bridge>\bin\runner.mjs
                                             checks its own sha256
                                             takes runner.lock
                                             claims the oldest request
                                             refuses it if invalid or expired
                                             runs it (argv only, no shell)
                                             writes out\<id>\result.json
trigger.mjs prints result.json        <-     appends runs.log
```

The bridge dir (default `D:\HomeFleetRig`) holds:

| Path | What |
| --- | --- |
| `bin\runner.mjs`, `bin\runner.sha256` | The installed runner and its hash, written by `install.mjs` |
| `bin\runner-errors.log` | Runner usage errors and crashes (its stderr goes nowhere under Task Scheduler) |
| `requests\<id>.json` | Pending requests, `{ "id", "action", "args", "createdAt" }` |
| `requests\rejected\` | Request files the runner refused to read (bad file name, reused id) |
| `requests\cancelled\` | Requests the trigger cancelled before any run took them |
| `out\<id>\request.json` | The request, moved here when a run takes it |
| `out\<id>\result.json` | `id`, `action`, `args`, `exitCode`, `timedOut`, `note`, `startedAt`, `endedAt`, `error`, `runnerSha256`, `stdout`, `stderr` (the names of the two files below, or `null`), `output` |
| `out\<id>\stdout.txt`, `stderr.txt` | What the action printed (`probe` and `collect` print their report as JSON) |
| `runs.log` | Append-only, one JSON line per event: `done`, `idle`, `refused`, `stale-lock`, `rejected-file`, `claim-failed` |
| `runner.lock` | Held while a run is in progress |

**Rules the runner enforces:**

- **At most one action per run.** The runner takes pending requests oldest
  first. Each one it refuses (invalid, expired, busy, hash mismatch) gets
  its result and the runner moves on; the first one that actually runs ends
  the run.
- **Strict validation.** An id is 1–64 letters, digits, `-` or `_`, and must
  equal the file name. The body has exactly `id`, `action`, `args` and
  `createdAt` (an ISO date). The action is on the allowlist, `args` is an
  array of strings, and the count and format match the action. Anything else
  gets a `result.json` with `exitCode: null` and an `error`, and nothing
  runs.
- **Requests expire after 5 minutes.** A request's age counts from the
  **older** of its `createdAt` and its file's modification time, so neither a
  stale file with a fresh `createdAt` nor a future `createdAt` keeps it
  alive. An expired request gets a `refused: expired` result and never runs.
  A request born more than 60 seconds in the future (both its `createdAt`
  and its mtime set ahead) gets `refused: future-dated`, since it would
  otherwise never age. This is what stops a request left behind by a killed
  trigger from running at some later trigger.
- **A claim that fails ends the run.** If another process holds a request
  file (EBUSY, EPERM or EACCES, say an antivirus scan of the new file), the
  runner retries the claim for up to 3 seconds. If it still can't move the
  request into its out folder, it logs one `claim-failed` line with
  `"stopped": true` and ends the run; the request stays pending. Only
  ENOENT, meaning the trigger cancelled it first, lets the run go on to the
  next request.
- **No shell.** `homefleet` is started as `node <homefleet.js> <argv…>`, with
  argv built by the runner from validated args.
- **One run at a time.** The task is registered with `IgnoreNew`: while a run
  is in progress, Task Scheduler drops a new `schtasks /Run` and still
  reports success. So the **trigger** checks `runner.lock` before sending
  and fails at once as busy (see [Using it](#using-it-agents)). The runner
  also writes an "another run holds the bridge lock" result if it ever finds
  the lock held, but `IgnoreNew` makes that path unreachable in practice. A
  lock is stale when its pid is gone or it is over 90 minutes old; a stale
  lock is logged and taken over. Two runs at once aren't safe, which
  `IgnoreNew` prevents; see the backlog entry "From the PR 47 review".
- **Timeouts.** They differ by action:
  - `status` (2 minutes) and `fleet-upgrade-candidate` (60 minutes) run the
    `homefleet` CLI as a child process. Past its timeout the CLI is killed
    and the result has `timedOut: true`. Killing the CLI doesn't stop a
    rollout the daemon is already running.
  - `probe` runs in the runner itself. Only its PowerShell package query has
    a timeout (60 seconds; past it the query fails and so does the probe).
  - `collect` runs in the runner itself, with no timeout. It only reads
    files, and at most the last 8 MiB of `homefleetd.err.log`.

  The task's own 2-hour limit bounds the whole run.
- **A timed-out `fleet-upgrade-candidate` is "outcome unknown", not
  "failed".** Its `result.json` has `timedOut: true` and a `note` saying that
  only the CLI was stopped and the rollout may still be running inside the
  daemon. The real outcome is in this node's `upgrades\rollout-status.json`:
  run `collect` and read `rolloutStatus` before any retry, and never retry
  while its `state` is `running`.
- **Hash check.** The task passes the sha256 recorded at install time. If
  `bin\runner.mjs` no longer matches, the runner runs nothing. It logs
  `refused` and answers every pending request with a `refused: runner
  sha256 … does not match` result, so the trigger isn't left waiting.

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
- `markerKept`: whether the marker is still on disk. The probe keeps only
  its own marker, and only when it ran outside a package, so it can be
  checked in Explorer. Earlier `probe-*.txt` markers are deleted. In a
  package, the marker and its redirected copies are deleted too.

The probe fails closed. Only a missing `Packages` folder counts as "not
redirected". If listing `Packages`, or checking a package's copy, fails for
any other reason, the verdict is unknown: the result has `exitCode: 1`, an
error, and `inPackage: null`.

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

   Options: `-BridgeDir` (default `D:\HomeFleetRig`; an absolute folder on a
   drive, normalized without a trailing backslash) and `-TaskName` (default
   `HomeFleet Rig Bridge`). The script copies `runner.mjs` into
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

Options: `--bridge-dir`, `--task-name`, `--timeout-s`. The helper:

1. validates the request locally;
2. sends nothing, and says why, when `runner.lock` is held (**busy**);
3. cancels leftover pending requests the runner would refuse anyway: a bad
   file name, or an age verdict of expired or future-dated (the runner's
   own `requestAge` rule). Each one is moved into `requests\cancelled\` and
   reported as swept;
4. sends nothing while any request is still pending
   (`pending-requests`). The message lists each file with its reason:
   either fresh (another trigger may be waiting on it), or one the sweep
   would have moved but couldn't because another process holds it;
5. writes the request (with `createdAt`) and runs `schtasks /Run`;
6. waits for `result.json` and prints it with the captured output.

If the task hasn't claimed the request within 60 seconds, or `schtasks`
fails, the helper cancels it with one rename into `requests\cancelled\`.
The runner claims with a rename of the same file, so only one of the two
can win. If the runner won, the helper reports nothing as cancelled and
keeps waiting for the result. If the file is gone because another
trigger's sweep moved it into `requests\cancelled\`, the helper reports
`cancelled`.

If the cancel can't happen because another process holds the request file,
the helper retries for 3 seconds. After that it keeps polling for a result
and retrying the cancel until the request's 5-minute expiry. If neither
comes by then, it reports **cancel-failed**: the request may still have run
or be running, so check `out\<id>` and `runs.log` before sending anything
again. It never reports a request that may still run as failed.

A helper killed before it can cancel (Ctrl-C, a tool timeout) can leave its
request pending. If the task already started, the runner still handles it.
If not, later triggers refuse to send for up to 5 minutes, then sweep it
into `requests\cancelled\` and go on. To drop it sooner, move it there by
hand.

Statuses and exit codes:

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | `done` | The action ran and exited 0. |
| 1 | `done` | The action ran and failed, or the runner refused it (invalid, expired, future-dated, hash mismatch). The `result.json` `error` says which. |
| 1 | `refused-locally` | The helper's own validation refused the request; nothing was written. |
| 1 | `busy` | `runner.lock` is held; nothing was sent. |
| 1 | `pending-requests` | A request is still pending (fresh, or held so the sweep couldn't move it); nothing was sent. The message gives each file's reason. |
| 1 | `trigger-failed` | `schtasks /Run` failed and the request was cancelled. |
| 1 | `cancelled` | The task never picked the request up, and it was cancelled. |
| 2 | (none) | A usage error. |
| 3 | `timeout` | The runner took the request but didn't finish in time. |
| 4 | `done` | A `fleet-upgrade-candidate` CLI timed out and the outcome is unknown. The helper prints the note last, and the next step is `collect`, not a retry. |
| 5 | `cancel-failed` | The request couldn't be cancelled (a held file) and may still run. |

On `cancelled`, `cancel-failed` or `timeout`, the helper shows the last
lines of `runs.log` and of `bin\runner-errors.log`.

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
