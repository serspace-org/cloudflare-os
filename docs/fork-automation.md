# Serspace fork automation

The fork keeps upstream workflows for easier syncing, but holds them back in two layers, because
they stop different things:

1. **Triggers (`on:`) decide whether a run is created.** The fork's copy of an upstream-only
   workflow is narrowed to `workflow_dispatch`, so nothing on this fork can start one. No workflow
   in the fork is scheduled at all. This is the layer GitHub's fork heuristic reads — see
   [When GitHub disables the fork's Actions](#when-github-disables-the-forks-actions).
2. **Job guards (`if:`) decide whether a created run does any work.** Cloudflare-specific jobs run
   only when `github.repository == 'cloudflare/cloudflare-os'`. Skipped jobs are intentional, not
   passing substitutes for checks that actually ran.
3. **Concurrency groups decide how long a superseded run keeps burning compute.** Every
   fork-reachable workflow cancels its own obsolete runs. This is the layer the first two miss
   entirely, and measured against the run history it is where the fork's compute actually went --
   see [When GitHub disables the fork's Actions](#when-github-disables-the-forks-actions).

All three are committed files, so all three survive a sync and a re-fork.
`scripts/fork-workflows.test.ts` enforces all three.

| Workflows | Fork policy | Fork triggers |
| --- | --- | --- |
| `ci.yml` | Keep lint, build, types and tests on pull requests and pushes to `serspace`. Fork addition: a concurrency group, so a superseded pull request run is cancelled rather than running to its 20-minute cap. | As upstream, plus `serspace`, `sync/cloudflare-*` and `workflow_dispatch`. |
| `label-pr.yml` | Keep generic changed-area labels. Fork addition: a concurrency group, same reasoning. | As upstream (`pull_request_target`). |
| `google-wider-tests.yml` | Keep the wider Google Docs test run: the same generated tests as `ci.yml`'s Google leg, over more seeds and larger tables. | **As upstream** (`pull_request` on `packages/gatekeeper-google/**`, plus `workflow_dispatch`). Wanted on the fork: no cron, no secrets, path-scoped, and `cancel-in-progress`. Its `on:` is left verbatim, so it adds no sync conflict surface. |
| `github-contract.yml` | Keep optional contract tests; actual tests require an explicitly configured disposable repository and token. | `workflow_dispatch` only — upstream's weekly cron is dropped. |
| `contribution-policy.yml` | Upstream-only contributor administration. | `workflow_dispatch` only. |
| `bonk.yml`, `bonk-pr.yml` | Upstream-only review service and gateway configuration. | `workflow_dispatch` only. |
| `preview.yml` | Upstream-only deployment infrastructure. | `workflow_dispatch` only — upstream's nightly sweep cron is dropped. |
| `workshop-evals.yml` | Upstream-only paid inference and reporting. | `workflow_dispatch` only (as upstream). |
| `workshop-evals-pr.yml` | Upstream-only paid inference and reporting. | **As upstream.** Reviewed exception: its two duplicated `paths:` lists move whenever upstream adds an eval-relevant source path, and rewriting them here would conflict on every sync for a list the fork does not care about. Reachable only by a fork pull request touching those paths; every job carries the guard. |
| `sync-upstream.yml` | Fork-only triggered rebase of the serspace patch stack onto upstream main. | `workflow_dispatch` only, guarded to `serspace-org/cloudflare-os`. |
| `fork-guard.yml` | Fork-only check on the *shape of the history*, which the policy test cannot see: a linear stack, `upstream/main` as an ancestor, and no published `fixup!`/`squash!`. | `pull_request`, `push` on `serspace`, `workflow_dispatch`. Wanted on the fork: it is the committed half of the patch-stack invariant. |

## Dependency updates are off

`.github/dependabot.yml` keeps upstream's groups and ignores intact but sets
`open-pull-requests-limit: 0` on both ecosystems, which disables version updates. The fork takes
bumps from upstream through the rebase, so Dependabot here would only duplicate work Cloudflare
has already done -- at roughly 25 job-minutes of CI per pull request, up to ten on the 1st and the
15th.

The file-level switch is deliberate. The repository's Dependabot setting is repository state and
does not survive a re-fork, exactly as the Actions per-workflow states do not. `0` disables
*version* updates only; Dependabot security updates are a separate setting and are unaffected.

## The patch-stack invariant

`serspace` is always `upstream/main` plus one commit per maintained feature, replayed by rebase:

> Never merge upstream into the fork — always rebase the stack onto it. Never merge a pull
> request into `serspace` — always squash it into a single commit.

Both halves matter. A merge commit from an upstream sync interleaves fork and upstream work, and
a merge commit from a fork pull request means the next sync has to replay a merge. Either one
turns the stack into a history where "our changes" and "Cloudflare's changes" can no longer be
separated, and every later sync inherits the tangle. Everything in this document — the workflow,
the rehearsal script, and the repository settings below — exists to keep that from happening.

Verify the invariant at any time:

```sh
git fetch upstream && git merge-base --is-ancestor upstream/main origin/serspace &&
  git rev-list --merges upstream/main..origin/serspace
```

The first command must succeed and the second must print nothing.

## Triggered sync (sync-upstream.yml)

The **Sync upstream** workflow (Actions → Sync upstream → Run workflow) performs the rebase in CI:

- **mode=check** (default): rebases the stack (with `--autosquash`, so `fixup!` commits fold into
  their topic commits), pushes the result as a `sync/cloudflare-*` branch, and dispatches CI on it.
  `serspace` is untouched. When that CI is green, re-run with mode=apply.
- **mode=apply**: repeats the rebase and force-pushes `serspace` (with a lease on the commit it
  started from, so a concurrent push aborts it), then dispatches CI on `serspace`. Everyone must
  then `git fetch && git reset --hard origin/serspace`.

The workflow never resolves conflicts: a conflicted rebase fails with the stopped commit and the
conflicted files in the job summary. Resolve locally — `git fetch upstream && git rebase -i
--autosquash upstream/main`, fix inside the topic commit the rebase stops on so the resolution
becomes part of that patch, run the affected tests, and `git push --force-with-lease origin
serspace`. Keep `rerere` out of rebases (`-c rerere.enabled=false`): stale recorded resolutions
from old merge-based syncs can silently revert fork changes.

## Upstream sync checklist

### Local setup

Configure the checkout so routine commands cannot produce a merge:

```sh
git config pull.rebase true
git config rebase.autosquash true
git config rebase.updateRefs true
git config fetch.prune true
```

Without `pull.rebase`, a single `git pull` on `serspace` after a sync force-push creates a merge
commit and silently breaks the invariant. `rebase.autosquash` makes `fixup!` commits fold into
their topic commit, which is how a fix to an existing fork feature stays one commit.

### Local rebase rehearsal

From a checkout of this fork, using Node 24.19 or newer and Git:

```sh
pnpm sync:upstream
```

This fetches `origin` branch `serspace` and `upstream` branch `main`, prints their
exact commits, and replays the stack onto upstream in a disposable detached
worktree under `.worktrees/` — the same `rebase -i --autosquash` the workflow
runs, so a local check and a CI sync produce the same history. It preserves your
current branch, staged/unstaged changes, and untracked files. Without `--pr` it
never pushes, opens a pull request, changes the deployment submodule pin, or
moves local `serspace`. Fetching updates remote-tracking refs and Git objects;
this is not a fully read-only operation.

`--help` lists every flag. `pnpm sync:upstream --pr` is the full local path from a
check to a reviewable candidate; `--base`/`--upstream` exercise the rebase against
arbitrary commits when there is nothing to sync.

Verify `origin` points to `serspace-org/cloudflare-os` and `upstream` points to
`cloudflare/cloudflare-os` before running. The script uses those configured
remotes, not hardcoded GitHub URLs. Use `--repo PATH` to target another checkout,
including the deployment's `cloudflare-os` submodule. `--no-fetch` rehearses
existing remote-tracking commits without network access; those refs may be stale.

To retain a successful rebase for review and verification:

```sh
pnpm sync:upstream --prepare
```

The script prints the new `sync/cloudflare-<fork SHA>-<upstream SHA>` branch — the
same name the workflow uses for the same pair of commits — the worktree path, the
rebased stack head, and the stack itself, with the commit count before and after
autosquash so a folded `fixup!` is visible rather than silent. It refuses to
overwrite an existing candidate. Hooks are disabled for worktree creation, branch
switching and the rebase, `rerere` is disabled, and commit signing is disabled for
the replayed commits, which keep their original authors and take your configured
Git identity as committer. No upstream application code is run during the
rehearsal. Review before installing or testing upstream code.

Stale `rerere` resolutions are a real hazard here: a resolution recorded during the
fork's old merge-based syncs can silently revert fork changes when replayed, so the
script and the workflow both run with `rerere.enabled=false`. Keep it that way.

### Publishing a candidate (`--pr`)

```sh
pnpm sync:upstream --pr
```

On a clean rebase this pushes the `sync/cloudflare-*` branch to `origin` and opens a
pull request against `serspace`, so the candidate gets review and CI from a local
run. It implies `--prepare`, so the worktree is kept for investigation. A second run
on the same pair of commits force-pushes the branch and reports the open pull
request rather than failing. Needs an authenticated `gh`.

**That pull request must not be merged.** Merging it would put a merge commit on
`serspace`. It is a review and CI artifact; promote a green candidate by force-push —
Actions → **Sync upstream** → `mode=apply`, or
`git push --force-with-lease=serspace:<fork SHA> origin <branch>:serspace` — then close
it. The pull request body repeats this, with the exact command filled in.

Guardrails, all checked before any rebase work happens:

- The candidate branch name is always `sync/cloudflare-*`; the script cannot address
  `serspace`, and the only ref it ever pushes is that candidate.
- Every `gh` call pins `--repo` to `origin`'s owner and repository. This matters: with
  an `upstream` remote present and no default repository set, `gh` picks a repository
  itself and can target `cloudflare/cloudflare-os`.
- `--pr` refuses to combine with `--base`/`--upstream`, so a rehearsal of arbitrary
  commits can never be published as a real sync.
- A conflicted rebase pushes nothing and keeps no branch.

### Exercising the rebase with nothing to sync

When `serspace` is already on top of `upstream/main` the script reports that and stops,
which leaves nothing to test. `--base` and `--upstream` rehearse any two commits:

```sh
# Replay the current stack over the last 25 upstream commits.
git branch old-fork upstream/main~25
git switch old-fork && git cherry-pick origin/serspace~7..origin/serspace && git switch -
pnpm sync:upstream --no-fetch --base old-fork --upstream upstream/main --prepare
```

The prepared candidate's tree should be identical to `origin/serspace`
(`git diff --quiet <stack head> origin/serspace`), its oldest commit's parent should be
`upstream/main`, and `git rev-list --merges upstream/main..<stack head>` should be empty.
Overrides print a `rehearsal override` banner, skip fetching, and cannot be published.
Delete the branch and worktree afterwards.

Options pass directly through the pnpm command, for example
`pnpm sync:upstream --no-fetch` or `pnpm sync:upstream --repo PATH`.
The underlying `node scripts/sync-upstream.ts` entry point remains available
without installing dependencies. In a deployment checkout, after its submodule
pin includes this script, use `pnpm --dir cloudflare-os sync:upstream`.

Exit codes: **0** = up to date or clean rebase; **1** = rebase conflicts (the
stopped commit and conflicted file names printed); **2** = configuration/Git/usage
error. A conflicted rehearsal aborts the rebase and removes the disposable
worktree; resolve conflicts in your own checkout, inside the topic commit the
rebase stops on, so the resolution becomes part of that patch. A killed process
can leave a `sync-check-*` directory; inspect it before removing that worktree
with Git.

**A clean rebase is not verified compatibility.** In the prepared worktree,
install dependencies with `pnpm install`, review the rebased diff, and run the
checklist below before promoting a candidate. Publishing a candidate and promoting
it to `serspace` remain separate operator actions. Remove a retained candidate with
`git worktree remove <printed-path>` when no longer needed; the branch remains
until explicitly deleted. Do not force-remove a worktree with work to preserve.

Regression tests (no network or GitHub credentials needed):

```sh
node --test scripts/sync-upstream.test.ts
```

### Verification before accepting a sync

1. Start from the current remote `serspace` and rebase it onto upstream `main`. The result must
   have `upstream/main` as an ancestor and contain no merge commits.
2. Preserve every upstream-only job's repository guard, including cleanup and bypass jobs.
3. Classify new workflows in `scripts/fork-workflows.test.ts`, and narrow their `on:` triggers in
   the fork's copy. New deployment, review or paid evaluation automation must not run in the fork
   without an explicit configuration decision. A new cron is never acceptable in the fork's copy.
   An upstream change that re-adds a dropped trigger arrives as a rebase conflict in the `on:`
   block; resolve it by keeping the fork's narrowed version, not upstream's.
4. Regenerate, do not hand-merge, the generated and fixture files the stack touches. A conflict in
   any of these means upstream regenerated the same artefact, so resolving it by hand produces a
   file that matches neither side:

   | File | Resolution |
   | --- | --- |
   | `pnpm-lock.yaml` | Take upstream's, then `pnpm install`. |
   | `packages/*/wrangler.jsonc` | Take upstream's, then `pnpm configs:generate`. |
   | `packages/*/worker-configuration.d.ts` | Take upstream's, then `pnpm types:generate`. |
   | `scripts/release/testdata/golden-manifest.json` | Take upstream's, then regenerate the fixture. |

   Then confirm `pnpm configs:check` is clean, which is what CI asserts.
5. Run `node --test scripts/fork-workflows.test.ts`, `node --test scripts/sync-upstream.test.ts`,
   `pnpm lint`, and workspace tests. Do not disable quality checks or weaken assertions to obtain a
   green sync.
6. Review GitHub CI results and keep validation failures visible in the PR. `Fork guard` must be
   green: it is the only check that reads the shape of the history.

The regression test runs in the normal scripts test task (the `other packages` CI leg) and
therefore in GitHub's quality CI. It detects unclassified workflows, missing job guards, top-level
ORs that bypass the guards, any `schedule:` trigger anywhere in the fork, any upstream-only
workflow that has gained a trigger the fork can reach, any fork-reachable workflow with no
per-ref concurrency group, and any fork-reachable workflow that both runs privileged
(`pull_request_target`, `issue_comment`, `pull_request_review_comment`) and checks out code. It does not read step conditions, so a
guarded job that gains a side effect in a step is the reviewer's problem, not the test's. This
prevents accidental reintroduction from passing CI; it cannot prevent an administrator from
deliberately bypassing CI or changing workflow settings.

## When GitHub disables the fork's Actions

GitHub has disabled Actions on this fork twice, showing *"Workflows on this fork have been
disabled — GitHub disabled workflows on this forked repository to reduce the amount of compute
that is wasted."* The second time stopped every run from 2026-11-25 to 2026-11-30, `sync-upstream`
included.

GitHub does not document the heuristic. Two things were wrong, and their relative size matters,
because the first is the one that gets remembered and the second is the one that was actually
spending the compute.

**Inherited crons** are the only triggers that fire with nobody asking:

| Workflow | Cron | Runs on this fork |
| --- | --- | --- |
| `preview.yml` | `37 4 * * *` (nightly) | Six runs, 2026-10-22 to 2026-10-28, each `skipped`, until it was disabled by hand. |
| `github-contract.yml` | `23 5 * * 1` (weekly) | `success` on 2026-10-26, 11-09, 11-16 and 11-23 — still armed when Actions were disabled. |

A job guard does not help there: `skipped` is what those `Preview` runs reported, and the run was
still created. GitHub counts runs, not minutes. Per [GitHub's
documentation](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows),
scheduled workflows are disabled by default when a public repository is forked, and are disabled
again after 60 days without repository activity. So the crons had to go, and they are gone.

**But the crons were about ten runs in total, and none of them wasteful.** Counted from the run
history, the compute was ordinary human-triggered CI with no concurrency group, so every superseded
run went to its 20-minute cap:

| Date | CI runs | Approx. job-minutes |
| --- | --- | --- |
| 2026-11-11 | 9 | ~225 |
| 2026-11-14 | 18 | ~450 |
| 2026-11-22 | 15 | ~375 |
| 2026-11-24 | 7 | ~175 |

(One CI run is seven jobs and roughly 25 job-minutes.) 2026-11-14 is two days before the blackout
began. Dropping the crons removed the trigger that can fire while nobody is working — necessary,
and what makes the fork safe to leave alone — but it did not touch the volume. `ci.yml` and
`label-pr.yml` now carry concurrency groups, and the policy test requires one on every
fork-reachable workflow.

Do not expect a warning next time. Actions minutes are free on a public repository, so no billing
gauge moves, and a fork-wide disable is invisible to the API, which keeps reporting
`enabled: true`. It is detectable only by the absence of runs you expected, which is a job for
something outside this repository — a cron in here is precisely what is forbidden.

Both crons are dropped from the fork's copies and the test forbids reintroducing one, so there is
nothing left on this fork that can start a run unprompted. Re-enabling the repository switch does
not re-arm schedules — which is the wanted behaviour here, since the fork has none.

### Recovery

Re-enabling is a one-time action once the trigger narrowing is on `serspace`:

1. Actions tab → **I understand my workflows, go ahead and re-enable them**.
2. Confirm the per-workflow states, which the fork-wide switch does not restore:

   ```sh
   gh api repos/serspace-org/cloudflare-os/actions/workflows \
     --jq '.workflows[] | "\(.state)\t\(.path)"'
   ```

   `ci.yml`, `fork-guard.yml`, `label-pr.yml`, `google-wider-tests.yml`, `github-contract.yml`
   and `sync-upstream.yml` should be `active`;
   the upstream-only workflows stay `disabled_manually` (`gh workflow disable <file> --repo
   serspace-org/cloudflare-os`). Note that bare `gh` targets `cloudflare/cloudflare-os` — always
   pass `--repo`.
3. Check what the blackout hid: no commit can have reached `serspace` with a green CI run it never
   got.

   ```sh
   gh api "repos/serspace-org/cloudflare-os/actions/runs?event=schedule&per_page=100" \
     --jq '.total_count'
   ```

   That count must stop increasing. If it grows, a cron came back in a sync — find it with
   `node --test scripts/fork-workflows.test.ts`.

## Repository settings

Narrowed triggers and job guards are committed files and survive everything. Disabling the
upstream-only workflows in the Actions UI is a further layer that holds even when an upstream
change rewrites a guard — but it is repository state, not a file, so it does **not** survive a
re-fork and did not stop GitHub from disabling Actions fork-wide. Keep it as belt-and-braces; do
not treat it as the fix.

A `pull_request_target` job runs the trusted base-branch revision, so a guard added in a pull
request does not govern that pull request's own run; it takes effect once it reaches the base
branch. The same applies to comment-triggered workflows and new comment events.

Verified on 2026-11-30 in `serspace-org/cloudflare-os`:

- Six upstream-only workflows — `contribution-policy.yml`, `bonk.yml`, `bonk-pr.yml`,
  `preview.yml`, `workshop-evals.yml`, `workshop-evals-pr.yml` — are `disabled_manually`.
  `cla.yml` is no longer one of them: Cloudflare deleted the CLA Assistant workflow upstream in
  `e08850f7` (#1172) because contributors are no longer asked to sign the Cloudflare CLA.
- `ci.yml`, `label-pr.yml`, `google-wider-tests.yml`, `github-contract.yml` and
  `sync-upstream.yml` are active.
- The default branch is `serspace`. `main` has been **deleted**: it was byte-identical to
  `upstream/main` with nothing of its own, and its only remaining effect was that a *Sync fork*
  click spent a full CI matrix validating upstream code this fork does not ship. Restore it from
  `upstream/main` if a local mirror is ever wanted; nothing here depends on it, and the sync
  tooling reads the `upstream` remote, never the fork's `main`.
- **Merge commits are disabled** (`allow_merge_commit: false`), squash and rebase merging are
  enabled, and `delete_branch_on_merge` is on.

Disabling a workflow does not remove a required check or erase old failed results. If a ruleset
ever requires an upstream-only check such as `bonk`, remove the requirement rather than trying
to satisfy it. Do not fabricate passing checks to clear old results.

### Settings the patch-stack invariant depends on

These are repository settings, not committed files, so nothing in this repository can enforce
them. They are the mechanical half of the invariant above. `fork-guard.yml` is the committed
half, and it is what survives a re-fork — but a failing check reports a violation that has
already been published, where a ruleset refuses the push. Keep both.

- **Default branch `serspace`.** ✅ In place. It is where fork work belongs and what pull requests
  target by default.
- **`main` is not a fork branch.** ✅ Deleted, as recorded above.
- **Merge commits disabled** for pull requests — squash only, so each fork feature lands as one
  commit. ✅ In place. Rebase merging stays enabled for a deliberately multi-commit feature.
- **Linear history required on `serspace`**, which makes a merge commit on the branch impossible
  rather than merely discouraged. Add `required_linear_history` to the `Primary` ruleset alongside
  the existing deletion rule, with no bypass actors. It is compatible with the sync workflow: the
  rule rejects merge commits, not force-pushes, and `mode=apply` pushes a linear rebased stack.
- **Required status checks are *not* straightforwardly compatible with the sync workflow**, and
  this is worth knowing before anyone tries. A ruleset's required checks gate every update of the
  ref, not just pull request merges. `mode=apply` force-pushes a freshly rebased stack that has no
  checks against its new SHAs, so the push is refused. The obvious escape — a bypass actor for the
  GitHub Actions app — is rejected by the API: *"Actor GitHub Actions integration must be part of
  the ruleset source or owner organization."* The workable options are:
    1. Give `sync-upstream.yml` a token belonging to an actor that *can* be a bypass actor (a
       GitHub App installed in `serspace-org`, or a PAT for an admin account), then add the checks
       with that actor bypassing. Costs a secret to manage and rotate.
    2. Require the checks and accept that a conflicted stack can only be promoted by an admin,
       since a maintainer's local `--force-with-lease` is refused for the same reason.
    3. Leave the checks unrequired and rely on the pull request UI showing them red. This is where
       the repository is today.

  Until one is chosen, `Lint` and `Build and test` are advisory. Note that the one check a ruleset
  would most obviously require, `Build and test`, aggregates only the `test` matrix — `Lint`
  carries the type check, the generated-config check and the release build, and must be required
  separately.
- **Force pushes allowed on `serspace`** for the actor the sync workflow runs as, and for fork
  maintainers resolving a conflicted stack locally. ✅ In place: the `Primary` ruleset carries no
  `non_fast_forward` rule. Do not add one. The workflow always pushes with a lease, so a
  concurrent push aborts the sync instead of discarding it.

A force-push to `serspace` rewrites commits everyone has. After any `mode=apply` sync, every
checkout must `git fetch && git reset --hard origin/serspace`; a `git pull` there merges the old
stack back in, which is what `pull.rebase true` above prevents.
