# Nibble Review

An AI pull-request reviewer you add to any repository with one workflow file and one secret. It reads the code around a diff, gives the change to six focused reviewers, audits their findings, and publishes one GitHub review.

It runs entirely inside your GitHub Actions job: no GitHub App, no container image, no server. Agents run through [pi](https://pi.dev), so any model pi supports works. The default ([OpenCode Go](https://opencode.ai/docs/go/) DeepSeek V4.1 Flash) measured **$0.03–$0.21 per full review** at pi catalog rates — two runs on 2026-10-19, from a one-line workflow diff to a medium feature diff, both inside the weekday peak tariff (07:00 UTC); off-peak runs roughly halve it. Cost scales with diff size and tariff window; the eval harness records corpus-measured figures in [eval/README.md](eval/README.md).

```yaml
- uses: adlrocha/nibble-review@v1
  with:
    api-key: ${{ secrets.OPENCODE_API_KEY }}
```

The reviewer is written with [Agent Markup Language (AML)](https://agent-markup-language.com/). The review tree is declarative; TypeScript owns the GitHub snapshot, finding queue, validation, verdict, and publication. It started as a fork of [we-are-singular/singular-code-review-agent](https://github.com/we-are-singular/singular-code-review-agent) and now evolves independently.

## Quick start

1. Add your model provider key as a repository (or organization) secret, for example `OPENCODE_API_KEY`.
2. Copy [examples/nibble-review.yml](examples/nibble-review.yml) to `.github/workflows/nibble-review.yml`.
3. Open a pull request, or comment `@nibble-review` on one.

That's it. Reviews post as `github-actions[bot]` using the job's own `GITHUB_TOKEN`; the workflow's `permissions` block grants exactly `contents: read`, `issues: write`, and `pull-requests: write`.

The example triggers on opened, ready-for-review, and updated pull requests from the same repository, on manual dispatch, and on `@nibble-review` comments from owners, members, and collaborators. An owner, member, or collaborator can skip a review by starting the PR title with `[skip]`, or by putting `@nibble-review skip` on its own line in the PR body. Directives on PRs opened by bots, Apps, or outside contributors are ignored. A skipped review still passes the job, so if `review / agent` is a required check, set `allow-skip: "false"` so that the check always means a review ran.

## What a review produces

A full run publishes:

- specific problems as comments on changed lines;
- replies beside existing review threads when the author asked there;
- a short top-level summary that does not repeat every inline comment;
- one application-derived verdict: `⛔ Block`, `⚠️ Request changes`, or `✅ LGTM`.

Follow-up events do not always need another full review. The gate can answer a direct question or return a quick `✅ LGTM` when the current head was already reviewed and the new change is safely contained. This also works after a rebase or force-push: before any repository code runs, the action fetches the previously reviewed commits by SHA, so the gate can compare the old and new patches. If GitHub no longer serves a commit, the follow-up gets a full review. So does one where the base branch brought in code since the last review, because code that merges cleanly can still break the change.

## How a review runs

```mermaid
flowchart TB
    event["PR event, workflow dispatch,<br/>or trusted @mention"] --> preflight{"Preflight"}
    preflight -->|Reject| stop["Stop before checkout<br/>or any model call"]
    preflight -->|Accept| snapshot["Freeze the PR head and gather<br/>one GitHub snapshot"]

    subgraph review["src/review.tsx"]
      direction TB
      context["Materialize pr.md, pr.diff,<br/>history.md, and issues.md"] --> acknowledgement["Acknowledge the request<br/>(best effort)"]
      acknowledgement --> router{"ReviewRouter"}
      router -->|Gate: answer or safe follow-up| publication
      router -->|Gate: full review| parallel["Parallel: six specialist lanes"]
      parallel --> queue["ReviewQueue: typed findings"]
      parallel --> audit
      queue --> audit["ReviewAudit: merge, demote, drop"]
      audit --> finalization["ReviewQueue: finalize anchors,<br/>reply targets, duplicates"]
      finalization --> synthesis["ReviewSynthesis: summary,<br/>next steps, and verdict"]
      synthesis --> publication["ReviewPublication: verify head<br/>and execute one plan"]
    end

    snapshot --> context
    publication --> github["GitHub review, thread replies,<br/>or issue comment"]
```

The `src/review.tsx` section maps directly to the component tree in [src/review.tsx](src/review.tsx):

```tsx
<Workspace>
  <ReviewContextFiles />
  <ReviewAcknowledgement />
  <ReviewRouter>
    <ReviewSynthesis>
      <ReviewAudit>
        <Parallel>
          <IntentContractLane />
          <StandardsArchitectureLane />
          <CodePathBugHunterLane />
          <CorrectnessRiskTestingLane />
          <DocumentationCommentaryLane />
          <MaintainabilityEleganceLane />
        </Parallel>
      </ReviewAudit>
    </ReviewSynthesis>
  </ReviewRouter>
  <ReviewPublication />
</Workspace>
```

AML reads the model tree from the leaves back to the trunk. The nesting defines the review and publication boundaries:

- `<Parallel>` makes the six investigations concurrent and fails the review if any lane fails. Native fragments keep each authored heading and lane in one branch; every lane records typed findings through Tools and returns a short terminal handoff.
- `<ReviewAudit>` explicitly resolves all six children before it freezes the staged queue. It skips the audit Agent when no finding exists and otherwise gives that Agent the ordered lane handoffs, read-only full-comment lookup, and the merge, demote, and drop queue Tools.
- Finding anchors and reply targets are validated when lane Tools add them. `<ReviewSynthesis>` finalizes duplicate and prior-comment handling directly from the queue, runs the typed synthesis Agent, derives the verdict, and returns the composed JSX body to its parent.
- `<ReviewRouter>` is the intentional conditional boundary. It obtains the deterministic or typed gate decision, evaluates only the selected route, and completes one routed body through the request Context API.
- AML evaluates `<ReviewPublication>` next in authored order. Publication reads the completed route, derives the publication draft from it and the queue, verifies that GitHub still points to the reviewed commit, and executes one deterministic write plan.

The shared review Context carries request-scoped dependencies plus small APIs for the typed queue, completed routing handoff, and final publication outcome. Its top-level value is not reactive state: components share the same request binding, and mutable workflow transitions remain behind the owning APIs. Audited and validated snapshots are derived from the queue where they are consumed instead of being copied into phase-owned Context fields.

The [AML source is on GitHub](https://github.com/we-are-singular/aml); this reviewer runs its Agents through AML's [pi](https://pi.dev) provider. Its `Agent`, `Block`, `File`, `Include`, `Parallel`, `Tool`, and `Workspace` components describe the model-facing work without taking ownership of trusted application state.

### The six lanes

| Lane | Question it owns |
| --- | --- |
| Intent and contract | Does the patch satisfy the stated requirement and the strongest active repository contract? |
| Standards and architecture | Does it follow package ownership, canonical sources, repository rules, and established design? |
| Code-path bugs | Can a changed value or state transition break a real caller or consumer? |
| Correctness, risk, and testing | Are security, authorization, data integrity, compatibility, concurrency, rollout, performance, and tests adequate? |
| Documentation and commentary | Do active docs, examples, release guidance, and non-obvious comments still tell the truth? |
| Maintainability and elegance | Is the change locally clear, well placed, and free of needless concepts or indirection? |

Each lane can read the checkout and the same frozen PR evidence through pi's read-only `read`, `grep`, `find`, and `ls` tools. Shell and network access are disabled. Narrow read-only GitHub tools are available when the change depends on linked GitHub evidence. Findings reach the author only through typed review tools.

The snapshot includes GitHub closing issues and explicit `related to` or `relates to` references to issues and pull requests. References accept local numbers, `owner/repository#number`, and GitHub issue or PR URLs. Related PRs supply their descriptions, files, commits, and discussion history; gathering stops after one hop. The `get_pr` Tool returns nested PR inventories as name-only `changedFiles` and `ignoredFiles` arrays; `get_pr_diff` supplies their patches when needed. Related references load in bounded batches that retain every reference. Closing issues define claimed requirements, while related issues and PRs provide context. Publication rechecks referenced issue timestamps and related PR timestamps and heads.

### Model judgment and application authority

| Model work                          | Application work                              |
| ----------------------------------- | --------------------------------------------- |
| Classify an ambiguous follow-up     | Reject untrusted triggers and fork heads      |
| Investigate the six review concerns | Freeze one PR head and snapshot               |
| Audit staged findings               | Own the typed finding queue                   |
| Write the short review summary      | Validate anchors, replies, and duplicates     |
| Suggest useful next steps           | Derive the verdict and GitHub payload         |
|                                     | Verify the head and execute idempotent writes |

Models investigate and write. They do not decide which commit was reviewed, whether a comment can be posted, what verdict a severity produces, or whether a GitHub mutation should be retried.

## Configuration

| Input | Default | Purpose |
| --- | --- | --- |
| `api-key` | required | Model provider key. Pass it from a secret. |
| `api-key-env` | `OPENCODE_API_KEY` | Variable pi reads the key from, e.g. `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. Must end in `_API_KEY`. |
| `model` | `opencode-go/deepseek-v4.1-flash` | pi model as `provider/model`. Run `pi --list-models` to see what is available. |
| `fallback-model` | `opencode-go/minimax-m3` | Retried once when the primary model fails before anything is published. Empty disables the retry. |
| `github-token` | `${{ github.token }}` | Token used to read the PR and publish the review. |
| `app-client-id`, `app-private-key` | empty | Optional GitHub App credentials; reviews then post as the App's bot. |
| `command` | `@nibble-review` | Mention that requests a review in a PR comment. |
| `pr-number` | from the event | Pull request to review. |
| `allow-skip` | `true` | Honor `[skip]` titles and `@nibble-review skip` body lines from trusted human authors. Set `false` when the review check is required for merging. |
| `install-dependencies` | `false` | Install the repository's npm/pnpm/yarn dependencies first. Runs their install scripts. |
| `emojis` | `true` | Prefix inline comments with severity emojis. |
| `land` | `false` | Report whether a fixed rule stops each head from merging without a person. See [Land](#land). |
| `timeout-minutes` | `30` | Upper bound for each review attempt. |
| `reuse-lanes` | `true` | Let the fallback attempt reuse the lanes the failed attempt finished, within the same job. See below. |

Use another provider by changing two inputs:

```yaml
- uses: adlrocha/nibble-review@v1
  with:
    api-key: ${{ secrets.ANTHROPIC_API_KEY }}
    api-key-env: ANTHROPIC_API_KEY
    model: anthropic/claude-haiku-5-5
    fallback-model: ""
```

If you change `command`, change the mention in your workflow's `if:` filter to match.

A review that has published nothing a minute before `timeout-minutes` gives up and hands over to the fallback model, so a slow primary model doesn't fail the check. Publication failures, and timeouts after publishing has started, never trigger the fallback, because their GitHub mutation outcome may be ambiguous. The job's own `timeout-minutes` should cover two attempts (the example uses 75). **Upgrading from v1.1.x:** the attempt default rose from 20 to 30 minutes, so raise a job timeout of 45 to 75, or set `timeout-minutes: 20` on the action to keep the old budget. Each run writes a job summary with the model, Agent turns, token usage, estimated cost (from pi's model catalog, not a reconciled bill), comment counts, and publication status.

**A busy provider.** Accounts limit how many requests run at once, and two reviews can reach that limit. An Agent that is turned away waits and tries again for about six minutes before its lane fails and the fallback model takes over.

**Lane reuse.** One slow lane used to throw away an attempt's other five finished lanes, and the fallback then ran all six again. Each lane is now saved the moment it finishes, so the fallback attempt runs only the lanes that did not finish. The saved lanes live in a fresh temporary directory of the review step, deleted when it ends: they are never cached or shared with another run, so a re-run reviews from scratch. If every lane finished and a later step failed on its own, the lanes are dropped, so the fallback model reviews from scratch rather than inheriting output that may have caused the failure. Reuse is off when `install-dependencies` is on, because install scripts run in this job.

## Land

Land answers one question for each pull-request head: does anything fixed stop this exact commit from merging without a person? It's off unless a workflow sets `land: "true"`, and it runs after the review as a separate step with no model. The commit status also needs `statuses: write`; without it you still get the comment, plus a warning. **The action never merges or blocks anything.** It only reports, so a failure is a warning, and removing the input turns it all off.

```yaml
- uses: adlrocha/nibble-review@v1
  with:
    api-key: ${{ secrets.OPENCODE_API_KEY }}
    land: "true"
```

Each run updates one `## Risk` comment and posts a `nibble-review/land` commit status, which is always `success`. The review also gains a `## Where to look` list, and a hidden record of the verdict for its commit.

Land counts only reviews published since it was enabled, because older ones have no verdict record. A pull request already open at that point reports "no full review" until its next full review.

A head has one of three outcomes:

| Outcome | Meaning | When |
| --- | --- | --- |
| Not ready | The agent still has work to do | No LGTM on this exact commit; no full review yet; the last full review blocked it, or raised a high or critical finding, and no full review has cleared it since; an unresolved review thread |
| Needs you | A fixed rule needs a person | A bot or App opened it, or someone outside `authors`; no `required_checks` are set; it touches a path the profile or `always_human` protects; it is over `max_lines`, if set |
| Ready for the judge | No fixed rule stops it | Everything else |

Review rounds and size decide nothing on their own. Counted lines leave out Markdown and text files, snapshots, lockfiles, and files every common layout would call a test; code counts in any folder, `dist/` and `docs/` included. Weakened tests (a removed or renamed-away test file, removed assertions, a skip or focus marker) and severe findings closed by a reply alone are listed for the judge to weigh.

Merging is left to a local tool. `node dist/cli/land.js --json`, with `GH_TOKEN`, `GITHUB_REPOSITORY` and `PR_NUMBER` set, prints the decision as JSON, adding what only matters at merge time: the pull request is open, not a draft, and free of conflicts; no check on the head failed or is still running; every one of `required_checks` is a check run that succeeded, not one that was skipped; nobody's review asks for changes; it targets the default branch and did so when it was reviewed; and the base branch hasn't changed the same files. It also carries the evidence a judge reads: the diff, linked issues, reviews, threads, comments, and the repository's `.nibble/risk.md`. It writes nothing. [`nibble land`](https://github.com/adlrocha/nibble/blob/main/docs/land.md) uses it to judge and merge.

Settings live in the `[land]` table of `.nibble/sdlc.toml`, read from the default branch so a pull request can't relax its own rules. Every setting is optional, and other tables belong to other tools:

```toml
[land]
mode = "shadow"               # "off" stops the report, "enforce" lets a local tool merge
profile = "standard"          # "side-project", "standard" or "critical" (the default)
required_checks = ["test"]    # needed for anything to merge unattended
authors = ["adlrocha"]        # whose pull requests may merge unattended; empty means any human
always_human = ["src/auth/**"]
reviewer = "nibble-review[bot]" # the account reviews post as, if not github-actions[bot]
main_is_staging = false       # true when merging only reaches a staging environment
# max_lines = 400             # a hard size limit; unset by default

[land.ask_when]               # situations the judge must send to a person
newsletter = "Changes who gets an email, or when"
```

| Profile | Paths that always need a person |
| --- | --- |
| `side-project` | `.nibble/sdlc.toml`, workflows, and local actions, which no profile can drop: a workflow in the pull request could post as the reviewer |
| `standard` | Also other CI settings, the rest of `.nibble/`, database migrations and schemas, agent instructions and settings (`AGENTS.md`, `.claude/`, `.mcp.json`, and similar), git hooks, `.env` files, `CODEOWNERS`, and `.gitmodules` |
| `critical` | Also dependency manifests and lockfiles, build and install scripts, containers, and infrastructure |

Patterns match inside dot directories and ignore letter case, and a folder name covers everything in it. The exact lists are `PROFILE_PATHS` in [src/lib/land.ts](src/lib/land.ts).

**What land can't prove.** Reviews post as `github-actions[bot]`, and anyone who can push a branch can run a workflow that posts as it. The path rules stop that from inside the pull request, not from another branch. Use the App identity if people you don't trust can push. `max_review_rounds` is accepted in older files and no longer read.

## Fixer (experimental)

`adlrocha/nibble-review/fix@v1` fixes one pull request's failing checks and unresolved review threads, then pushes one commit. See [examples/nibble-fix.yml](examples/nibble-fix.yml).

**Don't run it unattended on dependency updates.** The Agent reads the code that changed, and a dependency update is exactly where a supply-chain attacker controls that code. Text in the update can steer the Agent. The sandbox stops it from taking credentials, but whatever it writes is pushed. Start it by hand (the example uses `workflow_dispatch`), pair it with a human merge rather than auto-merge, and give its App no `Workflows` permission. Hand failing dependency PRs to an agent you supervise instead.

```yaml
- uses: adlrocha/nibble-review/fix@v1
  with:
    pr-number: ${{ inputs.pr_number }}
    api-key: ${{ secrets.OPENCODE_API_KEY }}
    app-client-id: ${{ secrets.NIBBLE_APP_CLIENT_ID }}
    app-private-key: ${{ secrets.NIBBLE_APP_PRIVATE_KEY }}
    verify: |
      npm run lint
      npm test
```

It returns `result` (`fixed`, `gave-up`, or `nothing-to-do`), `reason`, and `commit-sha`. One invocation is one attempt; the caller counts attempts and labels the PR for a human on `gave-up`.

The fixer needs a shell, so it runs inside a sandbox:

- **Steps hold only what they need.** A trusted step gathers failing check logs and threads with a read token. Dependencies install inside the sandbox image with network but no secrets. The Agent runs inside the sandbox with only the model key. The verify commands run inside the sandbox with no keys. The App token is minted last, for a step that runs no repository code.
- **Network.** The Agent's container sits on an internal Docker network. Its only route out is an allowlist proxy that tunnels HTTPS to the model API host taken from pi's catalog (`egress-allow` overrides it). It cannot reach package registries, so a fix that needs a new dependency gives up.
- **Git.** The checkout's `.git` is mounted read-only in the sandbox. The commit is built through the GitHub API by comparing files with a pristine copy taken before any repository code ran, so no git command runs in a checkout that dependency scripts could have tampered with.
- **Scope.** Changes under `.github/` are refused. A `fixed` result is only pushed when the verify commands pass, and it is pushed fast-forward only.

Use a GitHub App for `app-client-id`/`app-private-key`: pushes made with the default `GITHUB_TOKEN` do not trigger CI. The App needs `Contents: write` and `Pull requests: write`, and nothing more. Never grant it `Workflows`, which would let a leaked key rewrite CI and read every Actions secret. Install it only on the repositories that run the fixer,. The job needs `actions: read`, `checks: read`, `contents: read`, and `pull-requests: read`, plus Docker on the runner (GitHub-hosted Ubuntu runners have it).

## Trust and failure boundaries

- The example workflow and the reviewer's preflight reject fork pull requests before credentials reach PR code, and the workflow uses `pull_request`/`issue_comment`, never `pull_request_target`.
- Mention triggers accept repository owners, organization members, and collaborators only.
- pi starts with `--no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files`, and the reviewed repository's `.pi/` directory is moved aside during the run, so PR content cannot load pi extensions or make pi install packages.
- pi receives an allowlisted environment: provider `*_API_KEY` credentials, never `GITHUB_TOKEN` or Actions runtime tokens.
- Every Agent runs with read-only filesystem access and no shell or network.
- Every published body is scrubbed of secret-looking environment values and carries a hidden `<!-- nibble-review -->` marker, so a shared `github-actions[bot]` login is never confused with other workflows' comments.
- Every model phase sees the same cached GitHub snapshot and filtered diff. A failed lane, audit, finalization, synthesis, or model run leaves nothing to publish.
- Lanes reused by the fallback attempt come only from the same review step, in a temporary directory that is removed when it ends and never cached. They are signed with a key derived from the provider key, pass the same finding schema and anchor checks as a live lane, and must match the exact head, base and PR contract. Reuse is off in a job that runs repository install scripts.
- The CLI is dry-run by default; live GitHub mutations require `--publish`. Publication re-checks the PR head and never replays an ambiguous failed mutation.

Pull request text, comments, diffs, repository files, and linked GitHub content are untrusted evidence. They cannot grant tools or change the review contract. Dependency installation is opt-in because package scripts run with the job's credentials available.

## Run it locally

Requirements: Node.js 26.15.1 or later (26.15.1 fixes [CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability)), a GitHub token (`GH_TOKEN`, or `gh auth token`), and a model key.

```bash
npm ci
npm run build
git clone https://github.com/OWNER/REPO /tmp/review && git -C /tmp/review fetch origin pull/123/head && git -C /tmp/review checkout FETCH_HEAD
GH_TOKEN=$(gh auth token) OPENCODE_API_KEY=... node dist/cli/review.js --repo OWNER/REPO --pr 123 --workspace /tmp/review
```

Without `--publish` nothing is written to GitHub; the full result, including the exact review that would be posted, is printed as JSON.

### Review a branch before pushing it

`--local` reviews the commits checked out in the workspace, without a pull request:

```bash
GH_TOKEN=$(gh auth token) OPENCODE_API_KEY=... node dist/cli/review.js --local --repo OWNER/REPO --base origin/main --workspace /tmp/review --description /tmp/description.md
```

It runs the same lanes, audit and verdict as a live review, on the diff since the branch left `--base`. `--description` is a file that stands in for the pull request body; without it, the commit messages do. Issues the description closes or relates to are still read from GitHub, and nothing is ever written there.

Commit first, and use a checkout nothing else is writing to, such as a temporary `git worktree`: agents read files from it, and the reviewer adds its `.nibble-review/` evidence there.

It prints one JSON object: `version`, `headSha`, `verdict` (`lgtm`, `request-changes` or `block`), `model`, `findings` (how many the report lists), `durationMs`, `scope` (`full` or `follow-up`), `open` (the findings left, for the next run), and `report`, the review as Markdown. Exit code 2 means no review was produced and another model may be tried. To answer a finding instead of fixing it, put the reason in the description.

Save that JSON and pass it to the next run with `--previous <path>`, and one Agent reviews only what changed since, instead of the six lanes reviewing everything again. It checks each open finding against the current code and can raise new ones. The application decides the verdict: a finding the Agent doesn't answer stays open. The run falls back to a full review, and says why on stderr, when the file can't be read, git can't compare the two commits, or the change since is over 80,000 characters. Code that only came in by merging the base branch doesn't count and isn't reviewed again, but the author's own edits in that merge are reviewed. Leaving it out needs git 2.38 or newer. A second Agent checks whether the change still works with that new code, starting from the files both sides edited and the names the base branch changed that the change uses. A follow-up never judges the change as a whole, so keep a full review as the last gate.

Set `NIBBLE_REVIEW_LANE_CACHE` to a directory to keep finished lanes between local runs of the same head; they are signed with the key named by `API_KEY_ENV` (default `OPENCODE_API_KEY`). Reuse ignores the model, so use a fresh directory when comparing models.

## Development

```bash
npm ci
npm run lint
npm run format:check
npm test
```

CI also runs `shellcheck`, `actionlint` and the sandbox check. `nibble check` ([adlrocha/nibble](https://github.com/adlrocha/nibble)) runs all of them plus a local review, from the `[check]` table in `.nibble/sdlc.toml`; it needs [mise](https://mise.jdx.dev) for the two linters, Docker, `OPENCODE_API_KEY`, and a signed-in GitHub CLI (`gh auth login`). [eval/README.md](eval/README.md) documents the evaluation harness used to compare models and reviewer changes on a fixed PR corpus.

## Versioning

Releases are tagged `vX.Y.Z`, and the `v1` tag moves to the latest compatible release. Pin `@v1` for automatic fixes, or a full version for fully reproducible reviews.

## Project documents

- [PRD.md](PRD.md) defines the review engine's product and safety contract.
- [eval/README.md](eval/README.md) documents repeatable model and reviewer evaluation.
- [FUTURE.md](FUTURE.md) tracks remaining work.

## License

[MIT](LICENSE). Derived from Singular's `singular-code-review-agent`.
