# ADR-0009: A separate GitHub identity for agents

- **Status:** proposed (2026-12-17). Not set up yet; this records the decision
  so the setup and the later docs follow it.
- **Date:** 2026-12-17

## Context

HomeFleet is built mostly by coding agents, with Hugo deciding what ships
([AGENTS.md](../../AGENTS.md)). Today every agent session acts on GitHub as
Hugo's own account. So an agent can open, merge and tag anything Hugo can, the
history can't tell Hugo's actions from an agent's, and `main` requires a pull
request with **0 approvals**, because GitHub never lets an author approve their
own PR and the author is always Hugo. Hugo's "yes, merge it" in chat is the
only gate. GitHub doesn't enforce it and nothing records it.

## Decision

**Agents act as a GitHub App, `homefleet-claude[bot]`,** owned by Hugo's
account and installed on this repository only. Then:

- **GitHub enforces the approval.** A ruleset on `main` requires one review
  from a code owner (`CODEOWNERS` names Hugo), dismisses approvals on a new
  push, and requires approval of the most recent push. The App has no bypass.
  Hugo keeps an admin bypass for pull requests only, never for direct pushes.
- **The history shows who did what:** who wrote a change, who approved it and
  who merged and tagged it.
- **Agents get only the permissions the App is granted.** Contents, Pull
  requests, Workflows and Actions (read and write), plus Issues, Checks,
  Commit statuses and Metadata (read). Never Administration, Secrets or
  Environments, so an agent can't change settings, rulesets or collaborators.
- **Short-lived credentials.** The App mints one-hour installation tokens from
  a private key kept outside the repo. Hugo's own credentials are not stored
  where an agent's shell can use them.
- **Secrets stay in environments.** Workflows write lets the App push a branch
  whose workflow reads any *repository-level* secret, so the repo keeps none.
  The release signing key is already an environment secret that waits for
  Hugo's approval (ADR-0008), and that doesn't change.
- **Releases keep their gate.** Agents keep tagging; Hugo's approval of the
  `sign` environment stays the gate. A tag ruleset blocks moving `v*` tags.

**What this guards against:** mistakes and blurred records, such as merging
something Hugo hadn't approved, acting on a misread "yes", or a history where
everything looks like Hugo. It is **not a sandbox.** Agents run as Hugo's
operating-system user, on machines where he is signed in to GitHub, so a
determined agent could still act as him through a browser or read the App's
key. Two standing rules cover the gap: an agent never approves, merges or
changes settings on github.com through the browser as Hugo, and Hugo's own
GitHub work happens in a browser or a login agents can't read.

**Out of scope:** agent sessions started from claude.ai act through Hugo's own
GitHub connection, so they stay Hugodzl and Hugo merges their pull requests
with his admin bypass. Bringing them under the App would put its key where a
cloud session can reach it.

## Considered and rejected

- **A machine account** (a second GitHub user for the agent): fine-grained
  tokens can't be used on a repository where the account is only a
  collaborator, so it would need a classic token carrying its whole write
  role, plus an account with a password and 2FA that someone could take over.
  An App has exact permissions and expiring tokens, and nobody can sign in as
  it.
- **Status quo with a stricter chat habit:** nothing enforces it and nothing
  records it, which is the problem.
- **Only Hugo creates `v*` tags:** closes the gap where an agent tags a branch
  commit whose workflow drops `pack`'s on-`main` check, but Hugo would tag
  every release and candidate. Hugo's check of the run's commit before
  approving `sign` covers it for now, and moving to this later is one ruleset.
- **Isolating agents in their own OS user or VM, or holding the key in a
  signing service:** the real fix for the not-a-sandbox gap, and more than the
  risk is worth today.

## Consequences

- Every PR to `main`, including Dependabot's, needs Hugo's click on GitHub. A
  fix pushed after his approval needs a new one, and an agent brings a branch
  up to date before asking.
- The setup adds a token-minting script and a repo-local git credential
  helper that agents depend on. If it breaks, agents can't push until it is
  fixed, and nothing else depends on it.
- The private key doesn't expire and is replaced by hand, yearly or at once if
  a machine is lost.
- When this is set up, [`releasing.md`](../reference/releasing.md)'s branch
  rule and release flow sections change to match, and AGENTS.md says agents
  act as the App. This ADR stays the *why*.
