# A separate GitHub identity for Claude — design

**Status:** proposed 2026-11-30, revised 2026-12-12: Hugo chose a GitHub App
over a machine account, named `homefleet-claude`. Not started. Nothing here is
set up yet.

## Why

Today every Claude session acts on GitHub as **Hugodzl**: `gh` and Git
Credential Manager on both rig machines hold Hugo's token. So Claude can open,
merge and tag anything Hugo can, and the history can't tell Hugo's actions
from Claude's. `main` requires a PR with **0 approvals**, because GitHub never
lets an author approve their own PR, and the author is always Hugo.

In practice Hugo's "yes, merge it" in chat is the gate. GitHub doesn't
enforce it, and nothing records it.

This design gives Claude its own identity, a GitHub App. Then:

- **GitHub enforces Hugo's approval.** Every PR to `main`, Claude's and
  Dependabot's, needs Hugo's review before it can merge.
- **The history shows who did what:** who wrote a change, who approved it,
  who merged and who tagged.
- **Claude gets less power:** it gets only the permissions the App is
  granted, and no Administration, so it can't change settings, rules,
  secrets or environments.

It also fits the portfolio goal (see the project goals). A repo built mostly
by an AI agent should show the same separation the industry uses for coding
agents.

## What others do

- **GitHub's Copilot coding agent** opens PRs under its own identity. The
  person who asked for the change can't be the one who approves it.
  ([docs](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/review-copilot-prs))
- **Anthropic's `claude-code-action`** runs as a GitHub App, so its work shows
  up as a `[bot]` account, and a human reviews and merges.
- **GitHub's own guidance:** for long-lived integrations it recommends a
  GitHub App over personal access tokens. Apps use short-lived tokens and
  fine-grained permissions, and don't depend on a user account.
  ([docs](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/deciding-when-to-build-a-github-app))
- **Security write-ups agree on four things:**
  - the agent gets its own least-privilege identity;
  - its tokens are short-lived where possible;
  - required reviews stay on, and the agent can't bypass them;
  - approvals are dismissed on a new push.

  ([WorkOS](https://workos.com/blog/ai-coding-agent-github-merge-policies),
  [Mercari](https://engineering.mercari.com/en/blog/entry/20241217-github-branch-protection))
- I found no primary docs on how OpenAI Codex or Google Jules set approvals,
  so this design doesn't rely on them.

## Threat model

This guards against **mistakes and blurred records**, not a hostile agent:

- Claude merging something Hugo hadn't actually approved.
- Claude acting on a misread "yes".
- A session on the wrong branch.
- A history where every action looks like Hugo's.

It is **not** a sandbox. Claude runs as Hugo's Windows user, and Claude in
Chrome drives Hugo's real browser, which is signed in to GitHub as Hugodzl. A
determined agent could approve through that browser. So two things must hold
together:

1. **Hugo's GitHub credentials are not stored where Claude's shell can use
   them** (see [Credentials](#credentials)).
2. **A standing rule:** Claude never approves, merges, changes settings or
   creates tokens on github.com through the browser as Hugo. Hugo can also
   leave github.com off Claude in Chrome's allowed sites.

The App's private key is on the same machines, readable by Claude's shell,
because the minting script needs it. So a leaked key is the main credential
risk: it doesn't expire until Hugo revokes it. The App's permissions cap what
it can do.

Real isolation would need a separate OS user or machine for Claude, with the
key held outside it. That's out of scope.

## Design

### Identity: a GitHub App

| | GitHub App | Machine account |
|---|---|---|
| Shows as | `homefleet-claude[bot]` | a user, for example `hugodzl-claude` |
| Token | lasts 1 hour, minted from the App's private key | a **classic** token (see below), up to Hugo's chosen expiry |
| Permissions | chosen one by one; a token can ask for fewer | everything write access allows |
| Something to take over | no: nobody can sign in as an App | a full account with a password and 2FA |
| Local setup | a script that mints tokens, plus the private key on each machine | `gh auth login` once per machine |
| Effort | a few hours, plus a small script to maintain | about 30 minutes |

**Pick: the GitHub App** (Hugo, 2026-12-12). It is the pattern GitHub
recommends and the one agent products use, its limits are exact, and its
tokens expire on their own.

**Why not the machine account:** GitHub's docs list contributing "to
repositories where the user is an outside or repository collaborator" among
the things fine-grained tokens can't do. So on a personal-account repo the
account would need a classic token with the `repo` scope, which carries its
whole write role.
([docs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens))

### The App

- **Name:** `homefleet-claude` (Hugo, 2026-12-12). Its commits and PRs show
  as `homefleet-claude[bot]`. App names are unique across GitHub, so if it's
  taken when Hugo creates the App, he picks another and this doc follows.
- **Owner:** Hugodzl's personal account. "Where can this GitHub App be
  installed": **only on this account**.
- **Installed on:** `Hugodzl/HomeFleet` only, not "All repositories".
- **Webhook:** off. Nothing listens for events.
- **Description:** the automation identity for HomeFleet's Claude Code
  sessions, run by Hugodzl.
- **Repository permissions:**
  - Contents, Pull requests, Workflows: read and write.
  - Actions: read and write, for the dry run's `workflow_dispatch` and
    re-runs.
  - Issues: read only (Hugo, 2026-12-12). Claude can read issues but not
    open, edit or comment on them. Comments on PRs need only Pull requests
    write.
  - Checks, Commit statuses: read, so `gh pr checks` works.
  - Metadata: read (required).
  - **Not granted:** Administration, Secrets, Environments, Variables,
    Deployments. Everything else stays at no access.
- **Account permissions:** none.

What the App can do: push branches and tags, open, comment on and merge PRs
once the rules pass, and start, re-run or cancel workflows. Actions write also
lets it disable a workflow and delete run logs and artifacts; none of that
gets a change past the required checks or Hugo's approval. What it can't do:
change settings, rulesets, environments, secrets or collaborators, approve the
`release` environment, or touch any other repo.

**Secrets stay in environments.** "No Secrets permission" only stops the App
reading secrets through the API. With Workflows write it can push a branch
whose workflow reads any **repository-level** secret. Environment secrets are
safe from that: `release` admits only `main` and `v*` tags and waits for
Hugo. So every secret lives in an environment, as `HOMEFLEET_RELEASE_KEY`
already does, and the repo has no repository-level secrets. Hugo confirms
that under Settings → Secrets and variables → Actions in rollout step 1,
before the App can push anything.

When Claude needs a permission the App doesn't have, Hugo adds it in the
App's settings and accepts the change on the installation. Claude never edits
the App.

### Tokens and the private key

- **Private key:** Hugo generates it on the App's page. It's a `.pem` file
  saved outside any repo, for example `%USERPROFILE%\.homefleet\claude-app.pem`,
  on each machine where Claude sessions push.
  - It doesn't expire. Hugo replaces it **yearly**, or straight away if a
    machine is lost or the file may have leaked: generate a new key, swap the
    file, then delete the old key on GitHub. GitHub allows several keys at
    once, so this needs no downtime.
  - Claude never copies, prints or commits the key.
- **Minting script:** `scripts/gh-app-token.mjs`, Node with `node:crypto`
  only, no new dependencies.
  1. Signs a JWT with the private key (RS256): `iss` is the App's client ID,
     `iat` 60 seconds in the past against clock drift, and `exp` 9 minutes
     ahead. GitHub refuses an `exp` more than 10 minutes out.
  2. Exchanges it for an installation token limited to `HomeFleet`.
  3. Prints the token, and caches it in a file next to the key until 5
     minutes before it expires.
  - It reads the client ID, installation ID and key path from a small config
    file next to the key, not from the repo.
  - It can ask for **fewer permissions** than the App holds, for example a
    read-only token for a review session.
- **Tokens last 1 hour.** Nothing to renew by hand.

### Credentials

Do this on both machines. Claude sessions work and push from the laptop and
the tower alike (Hugo, 2026-12-12), so each has its own copy of the key, the
minting script and the credential helper.

- **`gh`:** Claude's sessions run `gh` with `GH_TOKEN` set from the minting
  script, through a small wrapper. `gh auth login` isn't used.
- **Git:** a credential helper for `https://github.com` in the HomeFleet
  repo config that calls the minting script and answers with
  `x-access-token` and the token.
  - Git asks every configured helper in turn, global ones first, so the repo
    config starts with an empty `credential.helper` entry, which clears the
    list, then adds the minting helper. Without it, Git Credential Manager
    answers first, and once Hugo's entry is gone it opens a browser sign-in
    as Hugo.
- **Remove Hugodzl:**
  - `gh auth logout -u Hugodzl`;
  - delete the `git:https://github.com` entry for Hugodzl in Windows
    Credential Manager.
- **Commit identity**, in the HomeFleet repo config only, not global:
  `user.name "homefleet-claude[bot]"` and `user.email` set to the bot's
  noreply address, `<bot user ID>+homefleet-claude[bot]@users.noreply.github.com`.
  The bot user ID comes from `gh api /users/homefleet-claude%5Bbot%5D`.
  - Hugo's own commits, made elsewhere, keep his identity.
  - The `Co-Authored-By: Claude` trailer stays.

**Hugo's own GitHub work** then happens in the browser: reviews, approvals,
settings and the `release` approval. If he needs a CLI as himself, he uses a
`gh` login that Claude's sessions can't read. Options:

- a separate Windows user;
- a `GH_TOKEN` he sets only for that one terminal.

### Rules on `main`

Replace the classic branch protection with a **ruleset** on `main`:

| Rule | Setting |
|---|---|
| Require a pull request | on |
| Required approvals | **1** |
| Require review from Code Owners | **on**: `CODEOWNERS` names `@Hugodzl`, so only his approval counts. The App isn't a code owner, so its approval of a Dependabot PR doesn't count. |
| Dismiss stale approvals on new commits | on |
| Require approval of the most recent reviewable push | **on**: Claude can't push after Hugo approves |
| Require conversation resolution | off (solo repo) |
| Required checks | `test (ubuntu-latest)`, `test (windows-latest)`, `zizmor`; branch must be up to date |
| Block force pushes, block deletion | on |
| Bypass list | **Repository admin, "for pull requests only"** |

- **Why the bypass:** only Hugo holds the admin role, so only he can bypass.
  "For pull requests only" means he can merge his own rare PRs without a
  second person, but can't push to `main` directly.
- **The App gets no bypass.** It never goes on any bypass list.
- **Settings to confirm:** under Settings → Actions → General, "Allow GitHub
  Actions to create and approve pull requests" is **off**.

Add `.github/CODEOWNERS`:

```
*  @Hugodzl
```

### Tags and the release gate

Two options:

- **A. Claude keeps tagging; Hugo's `sign` approval stays the gate.**
  - The release flow stays as it is: Claude merges, tags and cuts rc
    candidates.
  - Before approving `sign`, Hugo checks that the run's commit is on `main`,
    as he does today.
  - What's left open: Claude can push a `v*` tag on a branch commit whose
    edited workflow drops `pack`'s on-`main` check. Hugo's check before
    approving is what catches that.
- **B. Only Hugo creates `v*` tags.**
  - A tag ruleset restricts creating, updating and deleting `v*` tags, with a
    Repository admin bypass.
  - This closes the gap in A, but Hugo has to tag every release and rc. And
    with his credentials off Claude's machines, he needs his own CLI login
    (see [Credentials](#credentials)), since GitHub's web UI only creates a
    tag by drafting a Release, which clashes with the workflow creating the
    Release.

**Pick: A for now.** Add a tag ruleset that only blocks *updates* to `v*`
tags, so a tag can't be moved after its run. Deletion stays allowed, because
[If the tag was wrong](../reference/releasing.md#if-the-tag-was-wrong) needs
it.

- Deleting a tag and creating it again on another commit still moves it in
  effect, and the App can do both. That's the same gap as above, and Hugo's
  check before approving `sign` catches it.
- Once a Release is published, its tag is locked anyway: Releases here are
  immutable, so their tag can't be moved or deleted.

- **Moving to B** is a one-ruleset change, if the gap ever matters more than
  the friction.
- **A follow-up that hardens A:** have `sign` itself check, through the API,
  that the tagged commit is on `main`. That isn't fully safe either, since an
  edited workflow can drop it. So Hugo's check stays the real gate.

## What changes in how we work

| Step | Today | After |
|---|---|---|
| Claude opens a PR | as Hugodzl | as `homefleet-claude[bot]` |
| Approval | Hugo says "yes" in chat | Hugo clicks **Approve** on GitHub (and can still say yes in chat) |
| Merge | Claude merges as Hugodzl | Claude merges as the App, only after Hugo's approval |
| Dependabot PRs | Claude merges | Hugo approves, then Claude merges |
| Tag and release | Claude tags; Hugo approves `sign` | same, under the App |
| Settings, rulesets, secrets | Claude could change them through `gh` | only Hugo, in the browser |
| `gh api` protection reads | 403 with the current token | still 403; Hugo checks in the browser |
| Claude sessions from claude.ai | act as Hugodzl | unchanged; Hugo merges their PRs with his admin bypass |

The costs:

- **One click per PR.** That includes the weekly Dependabot group and each
  major-version PR.
- **The review loop:** a fix pushed after Hugo approves dismisses his
  approval, so he approves again.
- **Keeping up with `main`:** `main` requires an up-to-date branch, so if
  `main` moves after Hugo approves, Claude's update of the branch is a new
  push and needs his approval again. Claude brings the branch up to date
  before asking for the approval, not after.
- **Upkeep for Hugo:** replace the private key yearly, and approve any new
  App permission. No token renewals and no second password or 2FA.
- **Upkeep for Claude:** the minting script. If it breaks, Claude can't push
  until it's fixed; nothing else depends on it.

### Docs and memory to update

- **[`docs/reference/releasing.md`](../reference/releasing.md):**
  - the branch rule section;
  - release flow step 4: merge after Hugo's GitHub approval;
  - who tags.
- **The README**, if it mentions how changes land: a short "how this repo is
  built" note naming the App.
- **Memory:**
  - `homefleet-github-repo`: the App, its permissions, the ruleset and the
    credentials layout (key path, minting script, wrapper);
  - `homefleet-release-flow`: wait for Hugo's approval on GitHub before
    merging.
- **Hugo's global rule `git-commit-push-allowed`:** add "merging needs the
  required approval; never bypass".
- **`docs/backlog.md`:**
  - the tag-only-by-Hugo option (B);
  - a yearly reminder to replace the App's private key;
  - holding the key outside Claude's reach (a separate OS user or a signing
    service), if the threat model ever needs it.

## Rollout

Each step can be checked before the next. **Steps for Hugo** involve creating
the App, handling the private key or changing settings. Claude must not do
those.

1. **Hugo:**
   - Confirm the repo has no repository-level Actions secrets (see
     [The App](#the-app)), and move any it has into an environment first.
   - Create the App under Settings → Developer settings → GitHub Apps, with
     the name, permissions and settings in [The App](#the-app).
   - Install it on `HomeFleet` only.
2. **Hugo:** Generate a private key and save it at the agreed path on the
   laptop. Note the App's client ID and the installation ID in the config
   file next to it.
3. **Claude:** Write `scripts/gh-app-token.mjs`, the `gh` wrapper and the
   git credential helper, and check they work:
   - `gh api /installation/repositories` lists only `HomeFleet`;
   - a token asked for with read-only permissions can't push;
   - nothing prints the key.
4. **Claude:** Set the repo-local commit identity. Open a small PR that adds
   the script, `CODEOWNERS` and this design's doc changes, pushed as the App.
5. **Hugo, in the browser:**
   - Create the `main` ruleset.
   - Turn off the classic protection only **after** the ruleset is active,
     so `main` is never unprotected.
   - Add the tag-update ruleset, and confirm the Actions approval setting is
     off.
6. **Checks.** Claude and Hugo confirm:
   - The step 4 PR shows **"Review required"**, and Claude's
     `gh pr merge` is refused.
   - Hugo approves; Claude pushes one more commit; the approval is dismissed.
   - Hugo approves again; Claude merges.
   - Then, with `CODEOWNERS` on `main`: Claude's `gh pr review --approve` on
     a Dependabot PR doesn't make it mergeable. GitHub reads `CODEOWNERS`
     from the PR's base branch, so this check, and the code-owner rule
     itself, only hold once the step 4 PR has merged. Until then Claude
     approves no PR.
   - A direct `git push` to `main` by Claude is refused.
   - `gh api -X PUT repos/Hugodzl/HomeFleet/...` changing a setting returns
     403.
7. **Hugo:**
   - Remove the Hugodzl credentials from `gh` and Credential Manager on the
     laptop.
   - Repeat steps 2 and 3, and the credential removal above, on the tower, so Claude sessions there can push
     as the App too.
8. **The first release under the App:** the next patch or rc confirms that
   tagging and Hugo's `sign` approval still work.

**Rollback:**

- Turn the ruleset off and the classic protection back on.
- Log `gh` back in as Hugodzl and remove the repo-local credential helper.
- Suspend or uninstall the App.
- Nothing in the code or the workflows depends on the identity.

## Not in scope

- Isolating Claude in its own OS user or VM, or holding the private key in a
  separate signing service.
- Signing commits as the bot. Commits made through the API's
  `createCommitOnBranch` are signed by GitHub; that could come later.
- Changing who approves the `release` environment. It stays Hugo.
- **Claude sessions started from claude.ai** (Hugo, 2026-12-12). They reach
  GitHub through Hugo's own claude.ai GitHub connection, so they act as
  Hugodzl, and this design leaves them that way. Hugo can't approve a PR he
  authored, so he merges theirs with his Repository admin bypass.
  - Why: bringing them under the App would put its private key where a cloud
    session can reach it, beyond the two machines Hugo controls.
  - Their history still shows Hugodzl; only the laptop and the tower get the
    separate identity.

## Open questions for Hugo

None.

Settled on 2026-12-12:

- A GitHub App, not a machine account.
- The App is named `homefleet-claude`.
- Claude sessions on the tower push too, so the tower gets the key and the
  script like the laptop.
- Tags follow option A unless Hugo says otherwise.
- The token-expiry question is replaced by replacing the private key yearly.
- Claude sessions started from claude.ai stay out of scope and keep acting
  as Hugodzl (see [Not in scope](#not-in-scope)).
