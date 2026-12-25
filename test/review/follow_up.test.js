import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { DeterministicAgentProvider } from "@aml-jsx/sdk/testing"

import { main } from "../../dist/cli/review.js"
import { parsePreviousReview, stillOpen } from "../../dist/lib/follow-up.js"
import { renderLocalReview } from "../../dist/lib/render/local-review.js"
import { runReview } from "../../dist/run-review.js"
import { readLocalChange } from "../../dist/services/local/change.js"
import { createLocalClient, LOCAL_CHANGE_NUMBER } from "../../dist/services/local/client.js"

const REPOSITORY = "owner/repository"

function git(workspace, ...args) {
  return execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim()
}

function commit(workspace, file, text, ...flags) {
  fs.writeFileSync(path.join(workspace, file), text)
  git(workspace, "add", file)
  git(workspace, "commit", "-m", `Change ${file}`, ...flags)
  return git(workspace, "rev-parse", "HEAD")
}

/** A branch whose one commit adds two lines, already reviewed at `reviewed`. */
function reviewedBranch(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "follow-up-"))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  git(workspace, "init", "--initial-branch=main")
  git(workspace, "config", "user.email", "author@example.com")
  git(workspace, "config", "user.name", "Author")
  git(workspace, "config", "commit.gpgsign", "false")
  commit(workspace, "example.ts", "const a = 1\n")
  git(workspace, "switch", "-c", "feature")
  return { workspace, reviewed: commit(workspace, "example.ts", "const a = 1\nconst b = 2\nconst c = 3\n") }
}

function inline(overrides = {}) {
  return {
    kind: "inline",
    severity: "low",
    body: "This is never read.",
    evidence: "No reader.",
    confidence: "high",
    path: "example.ts",
    line: 2,
    side: "RIGHT",
    ...overrides
  }
}

/** Answers for the follow-up Agent and records every prompt; `stage` may call its Tools. */
function reviewer(answer, stage = async () => undefined, baseStage = async () => undefined) {
  const prompts = []
  const basePrompts = []
  const provider = new DeterministicAgentProvider({
    supportsSandbox: () => true,
    async respond(request, context) {
      if (request.system.includes("base branch just brought in")) {
        basePrompts.push(request.prompt)
        await baseStage((name, input) => request.tools.find(tool => tool.name === name).execute(input, context))
        return { text: "", structured: { summary: "The rounding helper changed." } }
      }
      prompts.push(request.prompt)
      if (request.system.includes("what changed since the last review")) {
        await stage(
          (name, input) => request.tools.find(tool => tool.name === name).execute(input, context),
          request.tools.map(tool => tool.name)
        )
        return { text: "", structured: answer }
      }
      if (request.system.includes("concise pull-request review summary")) {
        return {
          text: "",
          structured: { direct_answer: null, summary: "All of it.", since_last_review: null, recommendation: null }
        }
      }
      return { text: "Checked." }
    }
  })
  return { prompts, basePrompts, provider }
}

async function followUp({ workspace, previous, provider, github = {}, progress }) {
  const change = await readLocalChange({ workspace, base: "main" })
  const result = await runReview(
    {
      request: {
        repository: REPOSITORY,
        prNumber: LOCAL_CHANGE_NUMBER,
        workspace,
        workspaceHeadSha: change.headSha,
        botLogin: "nibble-review[bot]",
        eventName: null,
        eventPath: null,
        actor: null,
        ignoreHistory: true,
        previous
      },
      github: { ...createLocalClient({ github: {}, repository: REPOSITORY, change }), ...github },
      actionMode: "dry-run",
      model: "provider/model",
      maximumConcurrency: 6,
      progress
    },
    () => provider
  )
  return renderLocalReview(result, change.headSha, [])
}

test("a fix is reviewed by one agent that sees only the new change", async t => {
  const { workspace, reviewed } = reviewedBranch(t)
  commit(workspace, "example.ts", "const a = 1\nconst b = 2\nconst c = 4\n")
  const { prompts, provider } = reviewer({
    previous: [{ id: "PREV-1", status: "fixed", reason: "It is read now." }],
    summary: "The value is read."
  })
  const review = await followUp({ workspace, provider, previous: { headSha: reviewed, open: [inline()] } })

  assert.equal(prompts.length, 1)
  const delta = prompts[0].split("change-since-last-review")[1]
  assert.match(delta, /^\+const c = 4$/mu)
  assert.doesNotMatch(delta, /^\+const b = 2$/mu)
  assert.match(prompts[0], /PREV-1[\s\S]*This is never read\./u)
  assert.deepEqual([review.scope, review.verdict, review.open], ["follow-up", "lgtm", []])
  assert.match(review.report, /## Since last review\n\nThe value is read\.\n\n## Verdict\n\n✅ LGTM/u)
})

test("an open finding and a new one both keep the change from passing", async t => {
  const { workspace, reviewed } = reviewedBranch(t)
  commit(workspace, "example.ts", "const a = 1\nconst b = 2\nconst c = 4\n")
  const { provider } = reviewer(
    { previous: [{ id: "PREV-1", status: "open", reason: "Still unread." }], summary: "One remains." },
    async (call, names) => {
      assert.deepEqual(names.toSorted(), ["add_review_blocker", "add_review_comment"])
      const { kind: _kind, ...finding } = inline({ line: 3, severity: "high", body: "The value is wrong." })
      await call("add_review_comment", finding)
    }
  )
  const review = await followUp({ workspace, provider, previous: { headSha: reviewed, open: [inline()] } })
  assert.equal(review.verdict, "request-changes")
  assert.deepEqual(
    review.open.map(finding => finding.body),
    ["This is never read.", "The value is wrong."]
  )
  assert.match(review.report, /### example\.ts:2\n\n.*\*\*low:\*\* This is never read\./u)
  assert.match(review.report, /### example\.ts:3\n\n.*\*\*high:\*\* The value is wrong\./u)
  // The report is what the next round continues from.
  assert.deepEqual(parsePreviousReview(JSON.stringify(review)).open, review.open)
})

test("a finding the agent skips, or answers both ways, stays open", () => {
  const previous = ["a", "b", "c", "d", "e"].map((body, index) => ({
    id: `PREV-${index + 1}`,
    finding: inline({ body })
  }))
  const answer = {
    summary: "Done.",
    previous: [
      { id: "PREV-1", status: "fixed", reason: "Gone." },
      { id: "PREV-1", status: "open", reason: "Not gone." },
      { id: "PREV-3", status: "settled", reason: "Documented." },
      { id: "PREV-5", status: "fixed", reason: "Gone." },
      { id: "PREV-5", status: "settled", reason: "Documented." },
      { id: "PREV-4", status: "fixed", reason: "Gone." },
      { id: "PREV-9", status: "open", reason: "Invented." }
    ]
  }
  assert.deepEqual(
    stillOpen(previous, answer).map(finding => finding.body),
    ["a", "b", "e"]
  )
})

test("an amended commit is compared with the one it replaced", async t => {
  const { workspace, reviewed } = reviewedBranch(t)
  commit(workspace, "example.ts", "const a = 1\nconst b = 2\nconst c = 5\n", "--amend")
  const { prompts, provider } = reviewer({ previous: [], summary: "Amended." })
  const review = await followUp({ workspace, provider, previous: { headSha: reviewed, open: [] } })
  assert.equal(review.scope, "follow-up")
  assert.match(prompts[0], /rebase_compare[\s\S]*const c = 5/u)
})

test("code merged from the base branch is left out, but the author's own edits in the merge are not", async t => {
  const { workspace, reviewed } = reviewedBranch(t)
  git(workspace, "switch", "main")
  commit(workspace, "from-main.ts", "export const line = 1\n".repeat(5000))
  commit(workspace, "example.ts", "const a = 1\nconst fromMain = 9\n")
  git(workspace, "switch", "feature")
  commit(workspace, "before-merge.ts", "export const beforeMerge = true\n")
  assert.throws(() => git(workspace, "merge", "main"))
  fs.writeFileSync(path.join(workspace, "slipped-in.ts"), "export const slipped = true\n")
  git(workspace, "add", "slipped-in.ts")
  commit(workspace, "example.ts", "const a = 1\nconst fromMain = 9\nconst b = 2\nconst c = 7\n")
  const { prompts, basePrompts, provider } = reviewer({ previous: [], summary: "Merged main." })
  const review = await followUp({ workspace, provider, previous: { headSha: reviewed, open: [] } })

  assert.equal(review.scope, "follow-up")
  assert.equal(prompts.length, 1)
  const comparison = prompts[0].split("<comparison>")[1]
  assert.match(comparison, /base branch was merged in between/u)
  assert.doesNotMatch(comparison, /from-main\.ts/u)
  assert.match(comparison, /^\+export const beforeMerge = true$/mu)
  assert.match(comparison, /^\+export const slipped = true$/mu)
  assert.match(comparison, /^\+const c = 7$/mu)
  assert.equal(basePrompts.length, 1)
  assert.match(basePrompts[0], /"sharedFiles": \[\s*"example\.ts"\s*\]/u)
})

test("code the base branch brought in can break the change, even when it merges cleanly", async t => {
  const { workspace } = reviewedBranch(t)
  git(workspace, "switch", "main")
  commit(workspace, "money.ts", "export function toCents(euros) {\n  return euros * 100\n}\n")
  git(workspace, "switch", "-c", "payout")
  const reviewed = commit(workspace, "payout.ts", "send(toCents(amount))\n")
  git(workspace, "switch", "main")
  commit(workspace, "money.ts", "export function toCents(cents) {\n  return cents\n}\n")
  git(workspace, "switch", "payout")

  for (const update of ["merge", "rebase"]) {
    git(workspace, "switch", "-C", update, "payout")
    git(workspace, update, "main")
    const { prompts, basePrompts, provider } = reviewer(
      { previous: [], summary: "Nothing of its own." },
      undefined,
      async call => {
        const { kind: _kind, ...finding } = inline({
          path: "payout.ts",
          line: 1,
          severity: "critical",
          body: "Pays 1% of the amount: `toCents` now expects cents."
        })
        await call("add_review_comment", finding)
      }
    )
    const review = await followUp({ workspace, provider, previous: { headSha: reviewed, open: [] } })
    // A clean merge leaves the author's change as it was, so only the base update is reviewed.
    assert.deepEqual([review.scope, prompts.length, basePrompts.length], ["follow-up", update === "merge" ? 0 : 1, 1])
    assert.match(basePrompts[0], /"sharedNames": \[\s*"toCents"\s*\]/u)
    assert.match(basePrompts[0], /^\+ {2}return cents$/mu)
    assert.equal(review.verdict, "block")
    assert.match(review.report, /## Base branch update\n\nThe rounding helper changed\./u)
    assert.match(review.report, /Pays 1% of the amount/u)
  }
})

test("a lockfile from the base branch reaches the second agent, whatever git is configured to print", async t => {
  const { workspace } = reviewedBranch(t)
  const reviewed = commit(workspace, "package-lock.json", '{ "is-odd": "1.0.0" }\n')
  git(workspace, "switch", "main")
  commit(workspace, "package-lock.json", '{ "left-pad": "2.0.0" }\n')
  git(workspace, "switch", "feature")
  git(workspace, "merge", "-X", "ours", "main")
  git(workspace, "config", "color.ui", "always")
  const { basePrompts, provider } = reviewer({ previous: [], summary: "Merged main." })
  await followUp({ workspace, provider, previous: { headSha: reviewed, open: [] } })
  assert.match(basePrompts[0], /^\+\{ "left-pad": "2\.0\.0" \}$/mu)
  assert.match(basePrompts[0], /"sharedFiles": \[\s*"package-lock\.json"\s*\]/u)
})

test("documentation from the base branch needs no second agent", async t => {
  const { workspace, reviewed } = reviewedBranch(t)
  git(workspace, "switch", "main")
  commit(workspace, "README.md", "Hello.\n")
  git(workspace, "switch", "feature")
  git(workspace, "merge", "main")
  const { basePrompts, provider } = reviewer({ previous: [], summary: "Merged main." })
  const review = await followUp({ workspace, provider, previous: { headSha: reviewed, open: [] } })
  assert.deepEqual([review.verdict, basePrompts.length], ["lgtm", 0])
})

test("the same commit with nothing open passes without asking a model", async t => {
  const { workspace, reviewed } = reviewedBranch(t)
  const { prompts, provider } = reviewer(null)
  const review = await followUp({ workspace, provider, previous: { headSha: reviewed, open: [] } })
  assert.deepEqual([review.verdict, prompts.length], ["lgtm", 0])
})

test("a commit git doesn't have, or a large change, gets a full review and says why", async t => {
  const { workspace, reviewed } = reviewedBranch(t)
  const run = async previous => {
    const lines = []
    const { prompts, provider } = reviewer(null)
    const review = await followUp({ workspace, provider, previous, progress: line => lines.push(line) })
    assert.equal(review.scope, "full")
    assert.equal(prompts.filter(prompt => prompt.includes("## Your lane is")).length, 6)
    return lines.join("\n")
  }
  assert.match(await run({ headSha: "1".repeat(40), open: [] }), /full review: .*not available in the checkout/u)
  commit(workspace, "large.ts", "export const line = 1\n".repeat(5000))
  assert.match(await run({ headSha: reviewed, open: [] }), /full review: .*too large/u)
})

test("an agent that gives no answer is an error, never a pass", async t => {
  const { workspace, reviewed } = reviewedBranch(t)
  const provider = new DeterministicAgentProvider({
    supportsSandbox: () => true,
    respond: async () => ({ text: "Retry finished, resuming." })
  })
  const previous = { headSha: reviewed, open: [inline()] }
  await assert.rejects(followUp({ workspace, provider, previous }), /review unsuccessful/u)
})

test("a description that changes during the run makes the review out of date", async t => {
  const { workspace, reviewed } = reviewedBranch(t)
  const change = await readLocalChange({ workspace, base: "main" })
  const client = createLocalClient({ github: {}, repository: REPOSITORY, change })
  let changed = false
  const { provider } = reviewer({ previous: [], summary: "Checked." }, async () => {
    changed = true
  })
  const github = {
    getPullRequest: async (...args) => {
      const pullRequest = await client.getPullRequest(...args)
      return changed ? { ...pullRequest, body: "Something else" } : pullRequest
    }
  }
  const previous = { headSha: reviewed, open: [inline()] }
  await assert.rejects(followUp({ workspace, provider, previous, github }), /out of date/u)
})

test("findings without a line are listed, and secrets are hidden from what is kept", () => {
  const blocker = { kind: "blocker", body: "Uses sk-123456789.", evidence: "Found sk-123456789." }
  const review = renderLocalReview(
    {
      status: "followed-up",
      since: "1".repeat(40),
      findings: [blocker],
      verdict: "block",
      body: "Summary.",
      publicationStatus: "completed",
      model: "provider/model",
      durationMs: 1
    },
    "2".repeat(40),
    ["sk-123456789"]
  )
  assert.equal(review.report, "Summary.\n\n## Findings\n\n### Whole change\n\nUses [redacted].\n")
  assert.doesNotMatch(JSON.stringify(review), /sk-123456789/u)
})

test("a report that can't be read is explained, and never stops the run", async t => {
  const { workspace } = reviewedBranch(t)
  const written = []
  t.mock.method(process.stderr, "write", text => written.push(text))
  const flags = ["--repo", REPOSITORY, "--local", "--base", "main", "--workspace", workspace]
  // No model can answer here, so the review itself fails after the fallback.
  const env = { GH_TOKEN: "token", REVIEW_MODEL: "missing/model", NIBBLE_REVIEW_DEADLINE_SECONDS: "1" }
  await assert.rejects(main([...flags, "--previous", path.join(workspace, "none.json")], env), /review unsuccessful/u)
  assert.match(written.join(""), /full review: can't continue from .*none\.json: ENOENT/u)
})

test("follow-up findings respect the emoji setting", () => {
  const result = {
    status: "followed-up",
    findings: [inline()],
    body: "Summary.",
    publicationStatus: "completed",
    durationMs: 1
  }
  assert.match(renderLocalReview(result, "sha", []).report, /:large_orange_diamond:/u)
  assert.doesNotMatch(renderLocalReview(result, "sha", [], false).report, /:large_orange_diamond:/u)
})

test("only a report with a commit and its open findings can be continued", () => {
  for (const text of ["", "{}", '{"headSha":"main","open":[]}', `{"headSha":"${"1".repeat(40)}"}`]) {
    assert.equal(parsePreviousReview(text), null)
  }
})

test("--previous needs --local", async () => {
  const flags = ["--repo", REPOSITORY, "--workspace", ".", "--pr", "4", "--previous", "x.json"]
  await assert.rejects(main(flags, { GH_TOKEN: "token" }), /need --local/u)
})
