import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";

// The fork's history is a patch stack: serspace is upstream/main plus one commit per
// maintained feature. This rehearses the same rebase that .github/workflows/sync-upstream.yml
// runs, so a local check and a CI sync produce the same history. It never merges upstream:
// a merge commit here would interleave fork and upstream work and the next sync would
// have to replay it.
//
// It never moves serspace. Without --pr nothing leaves the machine; --pr publishes the
// candidate branch and opens a pull request for review and CI only.

const DEFAULT_BASE = "refs/remotes/origin/serspace";
const DEFAULT_UPSTREAM = "refs/remotes/upstream/main";

// --resolve hands a conflicted rebase to an AI agent instead of aborting. The agent gets the
// committed contract below and the stopped worktree; everything it produces is then checked
// mechanically here, because the agent's own report is not evidence. See docs/fork-automation.md.
const RESOLVER_CONTRACT = ".github/sync-resolver.md";
// Inference goes through Cloudflare AI Gateway, like every other model call in this repository
// (docs/ai-gateway-billing.md) and like bonk.yml's agent, rather than straight at a provider.
const GATEWAY_PROVIDER = "cloudflare-ai-gateway";
// The gateway namespaces models by upstream provider, so the id carries both: an `anthropic/`
// less id is rejected with "Model unavailable". `opencode models cloudflare-ai-gateway` lists them.
const DEFAULT_RESOLVER_MODEL = `${GATEWAY_PROVIDER}/anthropic/claude-opus-5`;
// opencode reads the gateway's account, gateway name and token from these. Named reads, not
// `process.env[name]`: scripts/env-passthrough.test.ts inventories the workspace's env surface by
// name, and a dynamic lookup would hide these from it.
const gatewayCredentials = () => [
  ["CLOUDFLARE_ACCOUNT_ID", process.env.CLOUDFLARE_ACCOUNT_ID],
  ["CLOUDFLARE_GATEWAY_ID", process.env.CLOUDFLARE_GATEWAY_ID],
  ["CLOUDFLARE_API_TOKEN", process.env.CLOUDFLARE_API_TOKEN],
] as const;
const RESOLVER_TIMEOUT_MINUTES = 45;
// `opencode run --auto` approves whatever is not explicitly denied, which is the only workable
// stance when nobody can answer a prompt -- so these denials are the entire policy. They are the
// resolver contract's hard rules, enforced rather than merely asserted, plus a cordon against an
// agent holding gateway credentials installing anything, reaching the network, or running freshly
// merged upstream code. Resolution is a text problem; ci.yml on the candidate proves the rest.
const RESOLVER_DENIED_COMMANDS = [
  "git push", "git merge", "git rebase --skip", "git reset --hard",
  "pnpm", "npm", "npx", "yarn", "bun", "node",
  "gh", "curl", "wget", "ssh",
];

// A pull request must target the fork. `gh` with no default repository picks a remote on its
// own, and this repository has an `upstream` remote, so every gh call passes --repo explicitly.
function originSlug(url: string) {
  const match = /^(?:git@[^:]+:|(?:ssh|git|https?):\/\/[^/]+\/)(.+?)(?:\.git)?$/.exec(url.trim());
  if (!match) throw new Error(`Cannot read an owner/repo from origin's URL: ${url}`);
  const slug = match[1];
  if (!/^[^/]+\/[^/]+$/.test(slug)) throw new Error(`Unexpected owner/repo in origin's URL: ${url}`);
  return slug;
}

interface Resolution {
  model: string;
  conflicts: string[];
  rangeDiff?: string;
}

const subjects = (log: string) => log.split("\n").filter(Boolean);

// Runs the resolver agent inside the stopped worktree. Nothing here decides whether the result is
// acceptable: main() verifies the stack the agent produced. The agent can read and write the
// checkout, so a resolved candidate is reviewed before it is trusted, never promoted on its word.
// opencode v2 reads its configuration from files, not from OPENCODE_CONFIG_CONTENT (verified with
// `opencode debug config`, which does not list env-supplied content as a source). So the rules go
// into a scratch config home that the agent is pointed at, which has the second benefit of
// insulating a sync from whatever a developer keeps in ~/.config/opencode -- a different default
// model, an `edit: ask` rule that would stall the run, a plugin.
type Git = (cwd: string, args: string[], allowed?: number[]) => { output: string; status: number | null };

/**
 * Fast-forwards serspace to an approved candidate. This is the only code in the repository that
 * moves serspace, so it re-establishes the invariant from the refs themselves rather than trusting
 * whatever produced the branch: the candidate must sit directly on upstream/main, carry no merge
 * commits, and carry exactly the fork commits serspace has today. A candidate that fails any of
 * that is a bug somewhere upstream of here, and promoting it would bake the bug into the stack.
 *
 * The push is leased on serspace's current commit, so a concurrent push aborts the promotion
 * instead of discarding it.
 */
function promote(branch: string, context: { git: Git; root: string; slug: string; fetch: boolean }) {
  const { git, root, slug } = context;
  // Never able to address serspace, main, or anything a sync did not produce.
  if (!/^sync\/cloudflare-[\w.-]+$/.test(branch)) {
    throw new Error(`Refusing to promote a branch that is not a sync candidate: ${branch}`);
  }
  if (context.fetch) {
    git(root, ["fetch", "--no-tags", "origin",
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      "+refs/heads/serspace:refs/remotes/origin/serspace"]);
    git(root, ["fetch", "--no-tags", "upstream", "+refs/heads/main:refs/remotes/upstream/main"]);
  }
  const candidate = git(root, ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`]).output;
  const current = git(root, ["rev-parse", "--verify", "refs/remotes/origin/serspace^{commit}"]).output;
  const upstream = git(root, ["rev-parse", "--verify", "refs/remotes/upstream/main^{commit}"]).output;
  console.log(`Promoting ${branch}\nCandidate: ${candidate}\nserspace: ${current}\nUpstream: ${upstream}`);
  if (candidate === current) {
    console.log("serspace is already this commit; nothing to promote.");
    return;
  }
  if (git(root, ["merge-base", "--is-ancestor", upstream, candidate], [0, 1]).status !== 0) {
    throw new Error("Refusing to promote: upstream/main is not an ancestor of the candidate. " +
      "Re-run the sync; the candidate is stale or was not produced by a rebase onto upstream.");
  }
  const merges = git(root, ["rev-list", "--merges", `${upstream}..${candidate}`]).output;
  if (merges) throw new Error(`Refusing to promote a candidate with merge commits:\n${merges}`);
  // The fork commits serspace has now, and the ones the candidate carries, must be the same set:
  // a promotion is a replay of the stack onto upstream, never an edit of what the stack contains.
  const forkBase = git(root, ["merge-base", current, upstream]).output;
  const expected = subjects(git(root, ["log", "--format=%s", `${forkBase}..${current}`]).output)
    .filter((subject) => !/^(fixup|squash|amend)! /.test(subject));
  const actual = subjects(git(root, ["log", "--format=%s", `${upstream}..${candidate}`]).output);
  if (expected.join("\n") !== actual.join("\n")) {
    throw new Error("Refusing to promote: the candidate does not carry serspace's stack.\n" +
      `serspace has:\n${expected.map((subject) => `- ${subject}`).join("\n")}\n` +
      `the candidate has:\n${actual.map((subject) => `- ${subject}`).join("\n") || "- (nothing)"}`);
  }
  git(root, ["push", `--force-with-lease=serspace:${current}`, "origin", `${candidate}:refs/heads/serspace`]);
  console.log(`serspace is now ${candidate} (was ${current}).\n` +
    `Stack on upstream:\n${git(root, ["log", "--format=- %h %s", `${upstream}..${candidate}`]).output}`);
  console.log(`Everyone with a checkout of ${slug}: \`git fetch && git reset --hard origin/serspace\`.`);
}

function resolverConfig(root: string) {
  return {
    permissions: [
      { action: "question", resource: "*", effect: "deny" },
      // The checkout is the only directory the agent has any business in.
      { action: "external_directory", resource: "*", effect: "deny" },
      { action: "external_directory", resource: `${root}/*`, effect: "allow" },
      { action: "webfetch", resource: "*", effect: "deny" },
      { action: "websearch", resource: "*", effect: "deny" },
      // Later, more specific rules win, so these sit after the broad ones.
      ...RESOLVER_DENIED_COMMANDS
        .flatMap((command) => [command, `${command} *`])
        .map((resource) => ({ action: "shell", resource, effect: "deny" })),
    ],
  };
}

function runResolver(context: {
  root: string; tree: string; hooks: string; scratch: string;
  base: string; upstream: string; stopped: string; conflicts: string;
}) {
  const contract = join(context.root, RESOLVER_CONTRACT);
  if (!existsSync(contract)) throw new Error(`Missing the resolver contract: ${contract}`);
  const prompt = `${readFileSync(contract, "utf8")}
## This rebase

- Worktree: ${context.tree}
- Fork stack: ${context.base}
- Upstream: ${context.upstream}
- Stopped at: ${context.stopped || "unknown"}
- Conflicted files:
${context.conflicts.split("\n").map((file) => `  - ${file}`).join("\n")}

Finish this rebase in the worktree above. Push nothing.`;
  const configHome = join(context.scratch, "opencode-home");
  const configDir = join(configHome, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify(resolverConfig(context.root)));
  const model = process.env.SYNC_RESOLVER_MODEL || DEFAULT_RESOLVER_MODEL;
  // An override is how the regression tests drive this without a model, and how an operator
  // swaps the agent. It replaces the whole invocation, so it also owns its own credentials.
  const command = process.env.SYNC_RESOLVER_COMMAND;
  if (!command && model.startsWith(`${GATEWAY_PROVIDER}/`)) {
    // Fail here rather than let opencode fail mid-rebase with a provider error: a missing gateway
    // credential is a repository-configuration problem, not a conflict anyone should debug.
    const missing = gatewayCredentials().filter(([, value]) => !value).map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(`${model} needs the AI Gateway credentials in the environment; missing: ` +
        `${missing.join(", ")}. See docs/fork-automation.md. To use another provider or agent, ` +
        "set SYNC_RESOLVER_MODEL or SYNC_RESOLVER_COMMAND.");
    }
  }
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    // `git rebase --continue` must not open an editor, and the agent's own git calls need the
    // same hook, signing and rerere settings this script uses for its own.
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "rerere.enabled",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: context.hooks,
    GIT_CONFIG_KEY_2: "commit.gpgsign",
    GIT_CONFIG_VALUE_2: "false",
    // Both, because opencode resolves its config dir from one or the other depending on platform.
    HOME: configHome,
    XDG_CONFIG_HOME: join(configHome, ".config"),
    SYNC_RESOLVER_PROMPT: prompt,
  };
  const options = {
    cwd: context.tree,
    env,
    stdio: "inherit" as const,
    timeout: RESOLVER_TIMEOUT_MINUTES * 60_000,
  };
  console.log(`Resolver: ${command ?? `opencode run --model ${model}`}`);
  // --standalone: a private server, not the shared background service a developer may be running.
  // --auto: approve anything the config above does not deny, since nothing can answer a prompt.
  // --archived: keep a scripted run out of the session list, as opencode's own help suggests.
  const result = command
    ? spawnSync(command, { ...options, shell: true })
    : spawnSync("opencode",
      ["run", "--standalone", "--auto", "--archived", "--model", model, prompt], options);
  if (result.error) {
    throw new Error(`The resolver could not be run (${command ?? "opencode"}): ${result.error.message}`);
  }
  // A non-zero exit is not the verdict either way; the rebase state below is.
  if (result.status !== 0) {
    console.error(`The resolver exited with status ${result.status}; verifying the rebase anyway.`);
  }
  return command ?? `opencode/${model}`;
}

function main() {
  const { values } = parseArgs({ options: {
    repo: { type: "string", default: "." },
    prepare: { type: "boolean", default: false },
    pr: { type: "boolean", default: false },
    resolve: { type: "boolean", default: false },
    promote: { type: "string" },
    base: { type: "string" },
    upstream: { type: "string" },
    "no-fetch": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  } });
  if (values.help) {
    console.log("Usage: node scripts/sync-upstream.ts [options]\n" +
      "Replay the origin/serspace patch stack onto upstream/main in an isolated worktree.\n\n" +
      "  --prepare        keep the rebased branch and worktree on success (local only)\n" +
      "  --resolve        implies --prepare; on conflicts run the resolver agent in the stopped\n" +
      "                   worktree, then verify the stack it produced. Never pushes serspace.\n" +
      "  --pr             implies --prepare; on success push the candidate branch and open a\n" +
      "                   pull request for review and CI. Never pushes serspace. Needs gh.\n" +
      "  --promote BRANCH verify an approved sync/cloudflare-* candidate and fast-forward\n" +
      "                   serspace to it by force-push with a lease. The only mode that moves\n" +
      "                   serspace; does no rebase of its own.\n" +
      "  --base REF       rehearse from REF instead of " + DEFAULT_BASE + "\n" +
      "  --upstream REF   rehearse onto REF instead of " + DEFAULT_UPSTREAM + "\n" +
      "  --no-fetch       use existing remote-tracking refs (possibly stale)\n" +
      "  --repo PATH      operate on another checkout\n\n" +
      "Exit codes: 0 up to date or clean, 1 rebase conflicts or a rejected resolution,\n" +
      "2 configuration/usage error.");
    return;
  }
  // A resolved candidate nobody can review is worthless, so --resolve always keeps the branch.
  const prepare = values.prepare || values.pr || values.resolve;
  const repo = resolve(values.repo);
  const git = (cwd: string, args: string[], allowed = [0]) => {
    const result = spawnSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        // Replay the stack unattended; the todo list and messages are taken as-is.
        GIT_SEQUENCE_EDITOR: "true",
        GIT_EDITOR: "true",
      },
    });
    if (result.error) throw result.error;
    if (!allowed.includes(result.status ?? -1)) {
      throw new Error(`git ${args.join(" ")} failed:\n${result.stderr}${result.stdout}`);
    }
    return { output: result.stdout.trim(), status: result.status };
  };
  const root = git(repo, ["rev-parse", "--show-toplevel"]).output;
  const baseRef = values.base ?? DEFAULT_BASE;
  const upstreamRef = values.upstream ?? DEFAULT_UPSTREAM;
  const rehearsal = baseRef !== DEFAULT_BASE || upstreamRef !== DEFAULT_UPSTREAM;

  // Validate everything --pr and --promote need before spending time on a rebase.
  let slug = "";
  if (values.pr || values.promote !== undefined) {
    if (rehearsal) {
      throw new Error("--pr and --promote act on the real fork and cannot be combined with " +
        "--base/--upstream overrides, which rehearse arbitrary commits.");
    }
    const gh = spawnSync("gh", ["auth", "status"], { encoding: "utf8" });
    if (gh.error || gh.status !== 0) {
      throw new Error("--pr and --promote need an authenticated GitHub CLI. Install gh and run `gh auth login`.\n" +
        `${gh.error ? gh.error.message : gh.stderr + gh.stdout}`.trim());
    }
    slug = originSlug(git(root, ["remote", "get-url", "origin"]).output);
  }

  if (values.promote !== undefined) {
    promote(values.promote, { git, root, slug, fetch: !values["no-fetch"] });
    return;
  }

  console.log(`Target: ${baseRef} rebased onto ${upstreamRef}` +
    (rehearsal ? " (rehearsal override; cannot be published)" : ""));
  if (!values["no-fetch"] && !rehearsal) {
    git(root, ["fetch", "--no-tags", "origin", "+refs/heads/serspace:refs/remotes/origin/serspace"]);
    git(root, ["fetch", "--no-tags", "upstream", "+refs/heads/main:refs/remotes/upstream/main"]);
  }
  const base = git(root, ["rev-parse", "--verify", `${baseRef}^{commit}`]).output;
  const upstream = git(root, ["rev-parse", "--verify", `${upstreamRef}^{commit}`]).output;
  console.log(`Fork: ${base}\nUpstream: ${upstream}`);
  if (git(root, ["merge-base", "--is-ancestor", upstream, base], [0, 1]).status === 0) {
    console.log("Already up to date; no worktree or branch created.");
    if (!rehearsal) {
      console.log("To exercise the rebase against earlier commits, pass --base/--upstream, " +
        "for example --base origin/serspace --upstream upstream/main~20.");
    }
    return;
  }
  // A missing common ancestor is an error, not permission to replay onto an unrelated history.
  const mergeBase = git(root, ["merge-base", base, upstream]).output;
  const worktrees = join(root, ".worktrees");
  const candidate = `sync/cloudflare-${base.slice(0, 8)}-${upstream.slice(0, 8)}`;
  // The candidate is always a sync branch; this script must never be able to move serspace. A
  // resolved candidate takes a suffixed name, so it can never overwrite a hand-made one either.
  const claim = (name: string) => {
    if (!name.startsWith("sync/cloudflare-")) throw new Error(`Refusing to use branch: ${name}`);
    const path = join(worktrees, name.replace("/", "-"));
    if (prepare && (existsSync(path) ||
      git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], [0, 1]).status === 0)) {
      throw new Error(`Refusing to overwrite existing branch/worktree: ${name}, ${path}`);
    }
    return path;
  };
  let branch = candidate;
  let destination = claim(branch);
  mkdirSync(worktrees, { recursive: true });
  const scratch = mkdtempSync(join(worktrees, "sync-check-"));
  const hooks = join(scratch, "empty-hooks");
  mkdirSync(hooks);
  const tree = join(scratch, "tree");
  // Do not run repository hooks, prompt for signing, or consult stale rerere resolutions:
  // a recorded resolution from an old merge-based sync can silently revert fork changes.
  const quiet = ["-c", `core.hooksPath=${hooks}`, "-c", "commit.gpgsign=false", "-c", "rerere.enabled=false"];
  let added = false;
  try {
    git(root, [...quiet, "worktree", "add", "--detach", tree, base]);
    added = true;
    const stackBefore = git(tree, ["rev-list", "--count", `${upstream}..HEAD`]).output;
    const subjectsBefore = subjects(git(tree, ["log", "--format=%s", `${upstream}..HEAD`]).output);
    let resolution: Resolution | undefined;
    const rebase = git(tree, [...quiet, "rebase", "-i", "--autosquash", upstream], [0, 1]);
    if (rebase.status !== 0) {
      const conflicts = git(tree, ["diff", "--name-only", "--diff-filter=U"]).output;
      const stopped = git(tree, ["log", "-1", "--format=%h %s", "REBASE_HEAD"], [0, 128]).output;
      if (!conflicts) {
        git(tree, [...quiet, "rebase", "--abort"], [0, 1, 128]);
        throw new Error(`Rebase failed without file conflicts:\n${rebase.output}`);
      }
      if (!values.resolve) {
        git(tree, [...quiet, "rebase", "--abort"], [0, 1, 128]);
        console.error(`Rebase conflicts; nothing pushed and no branch kept.\nStopped at: ${stopped || "unknown"}\n${conflicts}`);
        console.error("Resolve inside the topic commit the rebase stops on, so the fix stays part of that patch.");
        console.error("To have the resolver agent attempt it instead, re-run with --resolve.");
        process.exitCode = 1;
        return;
      }
      console.log(`Rebase conflicts; handing the stopped rebase to the resolver.\n` +
        `Stopped at: ${stopped || "unknown"}\n${conflicts}`);
      const model = runResolver({ root, tree, hooks, scratch, base, upstream, stopped, conflicts });
      // What the agent says it did is not evidence. The rebase state is: it has to be finished,
      // with every resolution committed into the topic commit the rebase stopped on.
      const unfinished = ["rebase-merge", "rebase-apply"].some((dir) =>
        existsSync(resolve(tree, git(tree, ["rev-parse", "--git-path", dir]).output)));
      if (unfinished) {
        const left = git(tree, ["diff", "--name-only", "--diff-filter=U"]).output;
        git(tree, [...quiet, "rebase", "--abort"], [0, 1, 128]);
        console.error("The resolver left the rebase unfinished; nothing pushed and no branch kept." +
          (left ? `\nStill conflicted:\n${left}` : ""));
        process.exitCode = 1;
        return;
      }
      const dirty = git(tree, ["status", "--porcelain"]).output;
      if (dirty) {
        console.error(`The resolver finished the rebase but left uncommitted changes:\n${dirty}`);
        console.error("Every resolution belongs inside the topic commit the rebase stopped on.");
        process.exitCode = 1;
        return;
      }
      resolution = { model, conflicts: subjects(conflicts) };
    }
    // The replayed stack must sit directly on upstream, with no merge commits reintroduced.
    git(tree, ["merge-base", "--is-ancestor", upstream, "HEAD"]);
    const merges = git(tree, ["rev-list", "--merges", `${upstream}..HEAD`]).output;
    if (merges) throw new Error(`Rebased stack contains merge commits:\n${merges}`);
    const stack = git(tree, ["log", "--format=%h %s", `${upstream}..HEAD`]).output;
    const stackAfter = git(tree, ["rev-list", "--count", `${upstream}..HEAD`]).output;
    // Autosquash folds `fixup!` commits into their topic commit and changes nothing else, so the
    // subjects that survive are exactly the non-fixup ones. A resolution that loses one has
    // dropped a fork feature -- the failure a clean-looking rebase hides best.
    const expected = subjectsBefore.filter((subject) => !/^(fixup|squash|amend)! /.test(subject));
    const actual = subjects(git(tree, ["log", "--format=%s", `${upstream}..HEAD`]).output);
    if (expected.join("\n") !== actual.join("\n")) {
      const report = `Expected the stack to keep:\n${expected.map((s) => `- ${s}`).join("\n")}\n` +
        `Got:\n${actual.map((s) => `- ${s}`).join("\n") || "- (nothing)"}`;
      if (resolution) {
        console.error(`The resolved stack does not preserve the fork's commits.\n${report}`);
        console.error("Nothing pushed and no branch kept. Resolve this one by hand.");
        process.exitCode = 1;
        return;
      }
      // On a clean rebase this means upstream absorbed a fork commit, which is worth seeing but
      // is not a reason to fail the sync.
      console.log(`Note: the replayed stack does not match the fork's commits.\n${report}`);
    }
    if (resolution) {
      // The per-commit diff of what the agent actually changed, which is what a reviewer needs.
      resolution.rangeDiff = git(tree,
        ["range-diff", "--no-color", `${mergeBase}..${base}`, `${upstream}..HEAD`], [0, 1]).output;
      console.log(`Resolved rebase (${resolution.model}). A resolution is not a review: read the\n` +
        "range-diff and the candidate's CI before promoting anything.");
      // A resolved candidate must never be mistaken for a clean one, in review or on the remote.
      branch = `${candidate}-resolved`;
      destination = claim(branch);
    } else {
      console.log("Clean rebase. This does not establish build or test compatibility.");
    }
    console.log(`Stack on upstream (${stackBefore} commits before, ${stackAfter} after autosquash):\n${stack}`);
    if (!prepare) {
      console.log("Check only; no branch kept. Use --prepare to keep a local candidate, --pr to publish one.");
      return;
    }
    const head = git(tree, ["rev-parse", "HEAD"]).output;
    // Create the named branch only after a successful rebase.
    git(tree, [...quiet, "switch", "-c", branch]);
    git(root, ["worktree", "move", tree, destination]);
    added = false;
    console.log(`Prepared branch: ${branch}\nWorktree: ${destination}\nStack head: ${head}`);
    if (!values.pr) {
      console.log("Next: review the diff; install dependencies; run the checks in docs/fork-automation.md. Nothing pushed.");
      return;
    }
    git(destination, ["push", "--force", "origin", `HEAD:refs/heads/${branch}`]);
    console.log(`Pushed ${slug} ${branch}.`);
    const gh = (args: string[], allowed = [0]) => {
      const result = spawnSync("gh", ["--repo", slug, ...args], { encoding: "utf8" });
      if (result.error) throw result.error;
      if (!allowed.includes(result.status ?? -1)) {
        throw new Error(`gh ${args.join(" ")} failed:\n${result.stderr}${result.stdout}`);
      }
      return result.stdout.trim();
    };
    const existing = gh(["pr", "list", "--head", branch, "--state", "open", "--json", "url", "--jq", ".[].url"]);
    if (existing) {
      console.log(`Pull request already open, updated by the push: ${existing}`);
      return;
    }
    const title = resolution
      ? `sync: cloudflare/cloudflare-os main into the serspace stack (conflicts resolved by ${resolution.model})`
      : `sync: cloudflare/cloudflare-os main into the serspace stack`;
    const url = gh(["pr", "create", "--base", "serspace", "--head", branch,
      "--title", title,
      "--body", prBody({ base, upstream, branch, stack, stackBefore, stackAfter, resolution })]);
    console.log(`Opened: ${url}`);
    console.log("This pull request is for review and CI. Approve it to promote it; do not merge it,\n" +
      "since merging cannot leave serspace equal to this candidate. By hand:\n" +
      `  git push --force-with-lease=serspace:${base} origin ${branch}:serspace`);
  } finally {
    if (added) git(root, ["worktree", "remove", "--force", tree]);
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Caps the range-diff embedded in a pull request body. The whole diff is in the run's log; the
// body needs enough for a reviewer to see what the agent decided, not a second copy of the branch.
const RANGE_DIFF_LINES = 200;

function prBody(sync: {
  base: string; upstream: string; branch: string; stack: string; stackBefore: string;
  stackAfter: string; resolution?: Resolution;
}) {
  const folded = sync.stackBefore === sync.stackAfter
    ? ""
    : `\n\`--autosquash\` folded ${Number(sync.stackBefore) - Number(sync.stackAfter)} \`fixup!\` ` +
      `commit(s): ${sync.stackBefore} commits before, ${sync.stackAfter} after.\n`;
  const resolved = sync.resolution ? resolvedSection(sync.resolution) : "";
  return `Rebases the serspace patch stack onto \`cloudflare/cloudflare-os\` main.

| | |
| --- | --- |
| serspace before | \`${sync.base}\` |
| upstream main | \`${sync.upstream}\` |
| candidate | \`${sync.branch}\` |

Replayed stack, now sitting directly on upstream:

\`\`\`
${sync.stack}
\`\`\`
${folded}${resolved}
The rebase has no merge commits and keeps every fork commit, which is not the same as build or
test compatibility — that is what this pull request's CI is for.

## Approve this; do not merge it

**Approving this pull request promotes it**: the sync workflow force-pushes \`serspace\` to this
candidate (leased on \`${sync.base}\`, so a concurrent push aborts instead of being discarded),
dispatches CI on \`serspace\`, then comments here and closes this. Everyone then runs
\`git fetch && git reset --hard origin/serspace\`.

**Merging would break the patch stack.** \`serspace\` is upstream/main plus one commit per fork
feature, and its current commits are not ancestors of this candidate: a merge commit interleaves
fork and upstream work, rebase-merging replays the stack on top of itself, and squashing collapses
the whole upstream delta into one commit. By hand, promotion is
\`git push --force-with-lease=serspace:${sync.base} origin ${sync.branch}:serspace\` or
\`pnpm sync:upstream --promote ${sync.branch}\`.

See \`docs/fork-automation.md\`.`;
}

function resolvedSection(resolution: Resolution) {
  const lines = resolution.rangeDiff?.split("\n") ?? [];
  const shown = lines.slice(0, RANGE_DIFF_LINES).join("\n");
  const elided = lines.length > RANGE_DIFF_LINES
    ? `\n... ${lines.length - RANGE_DIFF_LINES} more lines; see the workflow run's log.`
    : "";
  return `
## Conflicts were resolved by \`${resolution.model}\`, not by a person

The rebase conflicted and an agent resolved it under \`.github/sync-resolver.md\`. **Read the
resolution before trusting this candidate.** Green CI says the result builds and passes tests; it
does not say the agent kept the fork's intent, and a plausible-looking resolution that quietly
drops a fork behaviour is exactly what this needs a human for.

Conflicted files:

${resolution.conflicts.map((file) => `- \`${file}\``).join("\n")}

<details><summary>Per-commit range-diff against the pre-rebase stack</summary>

\`\`\`
${shown}${elided}
\`\`\`

</details>
`;
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
