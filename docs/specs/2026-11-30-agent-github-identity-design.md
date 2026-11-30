# A separate GitHub identity for Claude — design

**Status:** proposed 2026-11-30, not started. Nothing here is set up yet.

## Why

Today every Claude session acts on GitHub as **Hugodzl**: `gh` and Git
Credential Manager on both rig machines hold Hugo's token. So Claude can open,
merge and tag anything Hugo can, and the history can't tell Hugo's actions
from Claude's. `main` requires a PR with **0 approvals**, because GitHub never
lets an author approve their own PR, and the author is always Hugo.

In practice Hugo's "yes, merge it" in chat is the gate. GitHub doesn't
enforce it, and nothing records it.

This design gives Claude its own account. Then:

- **GitHub enforces Hugo's approval.** Every PR to `main`, Claude's and
  Dependabot's, needs Hugo's review before it can merge.
- **The history shows who did what:** who wrote a change, who approved it,
  who merged and who tagged.
- **Claude gets less power:** it gets write access, not admin, so it can't
  change settings, rules, secrets or environments.

It also fits the portfolio goal (see the project goals). A repo built mostly
by an AI agent should show the same separation the industry uses for coding
agents.

## What others do

- **GitHub's Copilot coding agent** opens PRs under its own identity. The
  person who asked for the change can't be the one who approves it.
  ([docs](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/review-copilot-prs))
- **Anthropic's `claude-code-action`** runs as a GitHub App, so its work shows
  up as a `[bot]` account, and a human reviews and merges.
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

Real isolation would need a separate OS user or machine for Claude. That's
out of scope.

## Design

### Identity: a machine account, not a GitHub App (for now)

| | Machine account + token | GitHub App |
|---|---|---|
| Shows as | a user, for example `hugodzl-claude` | `homefleet-claude[bot]` |
| Token | lasts up to a year; Hugo sets the expiry | lasts 1 hour, minted from the App's private key |
| Local setup | `gh auth login` once per machine | a script that mints a token before each `gh` and `git` use, plus the private key stored on each machine |
| Effort | about 30 minutes | a few hours, plus code to maintain |

**Pick: the machine account.** It gets most of the benefit for a fraction of
the setup, for a solo project run from a local CLI. GitHub's terms allow one
machine account per person.

A GitHub App is the cleaner long-term design: short-lived tokens and a true
bot badge. It goes in the backlog as a later upgrade, not a blocker.

### Account

- **Name:** `hugodzl-claude`, or whatever Hugo picks. The profile says it's
  the automation account for HomeFleet, run by Hugodzl.
- **Security:** 2FA on. Recovery codes in Hugo's password manager.
- **Access:** a collaborator on `Hugodzl/HomeFleet` with **write**. On a
  personal-account repo, write is the only collaborator role, so it can't
  get admin.
- **Write lets it:** push branches, open, comment on and merge PRs once the
  rules pass, push tags and start workflows.
- **Write doesn't let it:** change settings, rulesets, environments,
  secrets or collaborators, or approve the `release` environment.

### Token

- **First choice: a fine-grained token.**
  - Resource owner: Hugodzl. Repository: only `HomeFleet`.
  - Permissions:
    - Contents, Pull requests, Workflows: read and write.
    - Actions: read and write, for the dry run's `workflow_dispatch` and
      re-runs.
    - Issues: read and write.
    - Metadata: read.
  - Expiry: 90 days, with a calendar reminder to rotate it.
- **Fallback: a classic token** with `repo` and `workflow` scopes. Fine-grained
  tokens for a repo you're only a collaborator on, on a *personal* account,
  are sometimes reported to fail. The account has access only to HomeFleet,
  so the practical scope is close. Rollout step 2 checks which one works.
- **Hugo creates the token and pastes it into `gh` himself.** Claude never
  handles the value.

### Credentials

Do this on both machines where Claude sessions push: the laptop and the
tower.

- **Log in as the new account:** `gh auth login` as `hugodzl-claude`, and
  `gh auth setup-git`, so Git uses `gh` as its credential helper.
- **Remove Hugodzl:**
  - `gh auth logout -u Hugodzl`;
  - delete the `git:https://github.com` entry for Hugodzl in Windows
    Credential Manager.
- **Commit identity:** `git config user.name "HomeFleet Claude"` and
  `user.email` set to the account's noreply address, in the HomeFleet repo
  config only, not global.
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
| Require review from Code Owners | **on**: `CODEOWNERS` names `@Hugodzl`, so only his approval counts. Claude's approval of a Dependabot PR doesn't. |
| Dismiss stale approvals on new commits | on |
| Require approval of the most recent reviewable push | **on**: Claude can't push after Hugo approves |
| Require conversation resolution | off (solo repo) |
| Required checks | `test (ubuntu-latest)`, `test (windows-latest)`, `zizmor`; branch must be up to date |
| Block force pushes, block deletion | on |
| Bypass list | **Repository admin, "for pull requests only"** |

- **Why the bypass:** only Hugo holds the admin role, so only he can bypass.
  "For pull requests only" means he can merge his own rare PRs without a
  second person, but can't push to `main` directly.
- **Claude gets no bypass.**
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

- **Moving to B** is a one-ruleset change, if the gap ever matters more than
  the friction.
- **A follow-up that hardens A:** have `sign` itself check, through the API,
  that the tagged commit is on `main`. That isn't fully safe either, since an
  edited workflow can drop it. So Hugo's check stays the real gate.

## What changes in how we work

| Step | Today | After |
|---|---|---|
| Claude opens a PR | as Hugodzl | as `hugodzl-claude` |
| Approval | Hugo says "yes" in chat | Hugo clicks **Approve** on GitHub (and can still say yes in chat) |
| Merge | Claude merges as Hugodzl | Claude merges as `hugodzl-claude`, only after Hugo's approval |
| Dependabot PRs | Claude merges | Hugo approves, then Claude merges |
| Tag and release | Claude tags; Hugo approves `sign` | same, under the new identity |
| Settings, rulesets, secrets | Claude could change them through `gh` | only Hugo, in the browser |
| `gh api` protection reads | 403 with the current token | still 403; Hugo checks in the browser |

The costs:

- **One click per PR.** That includes the weekly Dependabot group and each
  major-version PR.
- **The review loop:** a fix pushed after Hugo approves dismisses his
  approval, so he approves again.

### Docs and memory to update

- **[`docs/reference/releasing.md`](../reference/releasing.md):**
  - the branch rule section;
  - release flow step 4: merge after Hugo's GitHub approval;
  - who tags.
- **The README**, if it mentions how changes land: a short "how this repo is
  built" note naming the bot account.
- **Memory:**
  - `homefleet-github-repo`: the new identity, the ruleset and the
    credentials layout;
  - `homefleet-release-flow`: wait for Hugo's approval on GitHub before
    merging.
- **Hugo's global rule `git-commit-push-allowed`:** add "merging needs the
  required approval; never bypass".
- **`docs/backlog.md`:**
  - the GitHub App upgrade;
  - the tag-only-by-Hugo option (B);
  - token rotation.

## Rollout

Each step can be checked before the next. **Steps for Hugo** involve creating
an account, entering credentials or changing settings. Claude must not do
those.

1. **Hugo:**
   - Create the account in a private window.
   - Turn on 2FA and save the recovery codes.
   - From Hugodzl, invite it to HomeFleet with write access, then accept the
     invite.
2. **Hugo:** Create the token (fine-grained first) and run `gh auth login` as
   the new account on the laptop.
3. **Claude** then checks it works:
   - `gh auth status` shows the new account;
   - `gh api repos/Hugodzl/HomeFleet --jq .permissions` shows `push: true`
     and `admin: false`.

   If the fine-grained token fails, Hugo makes a classic one instead.
4. **Claude:** Set the repo-local commit identity. Open a small PR that adds
   `CODEOWNERS` and this design's doc changes, pushed as the new account.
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
   - Claude's `gh pr review --approve` on a Dependabot PR doesn't make it
     mergeable.
   - A direct `git push` to `main` by Claude is refused.
   - `gh api -X PUT repos/Hugodzl/HomeFleet/...` changing a setting returns
     403.
7. **Hugo:**
   - Remove the Hugodzl credentials from `gh` and Credential Manager on the
     laptop.
   - Repeat steps 2–3 and 7 on the tower.
8. **The first release under the new identity:** the next patch or rc
   confirms that tagging and Hugo's `sign` approval still work.

**Rollback:**

- Turn the ruleset off and the classic protection back on.
- Log `gh` back in as Hugodzl.
- Nothing in the code or the workflows depends on the identity.

## Not in scope

- A GitHub App, and short-lived tokens. That's a backlog item.
- Isolating Claude in its own OS user or VM.
- Signing commits as the bot. That could come later with an SSH signing key
  on the account.
- Changing who approves the `release` environment. It stays Hugo.

## Open questions for Hugo

1. **The account name:** `hugodzl-claude`, or something else?
2. **Tags:** option A (Claude tags; Hugo's `sign` approval is the gate), or B
   (only Hugo tags)?
3. **The tower:** do Claude sessions there push to GitHub, or only the
   laptop? If only the laptop, the tower can have no GitHub login at all.
4. **Token expiry:** 90 days, or longer?
