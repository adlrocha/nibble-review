import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { DeterministicAgentProvider } from "@aml-jsx/sdk/testing"

import { main } from "../../dist/cli/review.js"
import { renderLocalReview } from "../../dist/lib/render/local-review.js"
import { runReview } from "../../dist/run-review.js"
import { NotAnIssueError } from "../../dist/services/github/client.js"
import { readLocalChange, readLocalCommit } from "../../dist/services/local/change.js"
import { closingReferences, createLocalClient, LOCAL_CHANGE_NUMBER } from "../../dist/services/local/client.js"

const REPOSITORY = "owner/repository"

function git(workspace, ...args) {
  return execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim()
}

/** A branch with two commits, whose base moved on after it was cut. */
function branchFixture(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "local-review-"))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  const commit = (file, text, message) => {
    fs.writeFileSync(path.join(workspace, file), text)
    git(workspace, "add", file)
    git(workspace, "commit", "-m", message)
    return git(workspace, "rev-parse", "HEAD")
  }
  git(workspace, "init", "--initial-branch=main")
  git(workspace, "config", "user.email", "author@example.com")
  git(workspace, "config", "user.name", "Author Person")
  git(workspace, "config", "commit.gpgsign", "false")
  const forkPoint = commit("example.ts", "export const stable = true\n", "base")
  git(workspace, "switch", "-c", "feature")
  commit("example.ts", "export const stable = true\nexport const changed = true\n", "Change behavior\n\nFixes #12")
  const head = commit("other.ts", "export const other = 1\n", "Add other")
  git(workspace, "switch", "main")
  commit("unrelated.ts", "export const unrelated = 1\n", "unrelated base work")
  git(workspace, "switch", "feature")
  return { workspace, forkPoint, head }
}

/** GitHub with issue 12 and pull request 13. Anything else, writes included, fails the test. */
function githubStub() {
  const allowed = {
    getIssue: async number => {
      if (number === 13) throw new NotAnIssueError("13 is a pull request")
      return { number, title: "The contract", body: "Must stay stable.", updated_at: "2026-12-01T00:00:00Z" }
    },
    listIssueComments: async () => [],
    listIssueTimeline: async () => [],
    getPullRequest: async number => ({ number, title: "remote" })
  }
  const names = [
    "getPullRequestDiff",
    "listPullRequestCommits",
    "listPullRequestClosingIssues",
    "listPullRequestComments",
    "listReviewComments",
    "listReviews",
    "listPullRequestTimeline",
    "listReviewThreads",
    "createPullRequestComment",
    "submitReview"
  ]
  const refused = Object.fromEntries(names.map(name => [name, async () => assert.fail(`${name} reached GitHub`)]))
  return { ...refused, ...allowed }
}

test("a local change covers only the branch's own commits", async t => {
  const { workspace, forkPoint, head } = branchFixture(t)
  const change = await readLocalChange({ workspace, base: "main" })
  assert.equal(change.mergeBase, forkPoint)
  assert.equal(change.headSha, head)
  assert.equal(change.headRef, "feature")
  assert.equal(change.title, "Change behavior")
  assert.equal(change.description, "Change behavior\n\nFixes #12\n\nAdd other")
  assert.equal(change.commits[0].commit.author.name, "Author Person")
  assert.deepEqual(
    change.commits.map(commit => commit.commit.message.split("\n")[0]),
    ["Change behavior", "Add other"]
  )
  assert.match(change.diff, /^diff --git a\/example\.ts b\/example\.ts$/mu)
  assert.doesNotMatch(change.diff, /unrelated/u)
})

test("control characters in a commit message don't shift the fields after them", async t => {
  const { workspace } = branchFixture(t)
  git(workspace, "commit", "--allow-empty", "-m", "Odd \u001e subject\u001f here")
  const last = git(workspace, "rev-parse", "HEAD")
  const { commits } = await readLocalChange({ workspace, base: "main" })
  assert.equal(commits.length, 3)
  assert.equal(commits[2].sha, last)
  assert.equal(commits[2].commit.message, "Odd \u001e subject\u001f here")
})

test("commits that were never pushed are read from the checkout, others from GitHub", async t => {
  const { workspace } = branchFixture(t)
  git(workspace, "rm", "-q", "other.ts")
  fs.writeFileSync(path.join(workspace, "example.ts"), "export const stable = false\n")
  fs.writeFileSync(path.join(workspace, "logo.bin"), Buffer.from([0, 1, 2]))
  git(workspace, "add", ".")
  git(workspace, "commit", "-m", "Rework")
  const change = await readLocalChange({ workspace, base: "main" })
  const github = { ...githubStub(), getCommit: async (ref, repository) => ({ sha: `${repository}@${ref}` }) }
  const client = createLocalClient({ github, repository: REPOSITORY, change })

  const commit = await client.getCommit(change.headSha.slice(0, 10), REPOSITORY)
  assert.equal(commit.sha, change.headSha)
  assert.equal(commit.commit.message, "Rework")
  assert.deepEqual(commit.files, [
    { filename: "example.ts", status: "modified", additions: 1, deletions: 2 },
    { filename: "logo.bin", status: "added", additions: 0, deletions: 0 },
    { filename: "other.ts", status: "removed", additions: 0, deletions: 1 }
  ])
  assert.equal((await client.getCommit("--all")).sha, `${REPOSITORY}@--all`)
  assert.equal((await client.getCommit(change.headSha, "other/repo")).sha, `other/repo@${change.headSha}`)
})

test("a merge commit lists only what it brought into the branch", async t => {
  const { workspace } = branchFixture(t)
  git(workspace, "merge", "--no-ff", "-m", "Merge main", "main")
  const { files } = await readLocalCommit(workspace, "HEAD")
  assert.deepEqual(files, [{ filename: "unrelated.ts", status: "added", additions: 1, deletions: 0 }])
})

test("a personal git config can't change the diff the reviewer parses", async t => {
  const { workspace } = branchFixture(t)
  const plain = await readLocalChange({ workspace, base: "main" })
  git(workspace, "config", "diff.noprefix", "true")
  git(workspace, "config", "color.diff", "always")
  git(workspace, "config", "diff.external", "false")
  assert.equal((await readLocalChange({ workspace, base: "main" })).diff, plain.diff)
})

test("given titles, descriptions and branch names win over git's", async t => {
  const { workspace } = branchFixture(t)
  const change = await readLocalChange({ workspace, base: "main", head: "topic", title: "Title", description: "Why" })
  assert.deepEqual([change.headRef, change.title, change.description], ["topic", "Title", "Why"])
})

test("an empty branch or an unknown base fails with the reason", async t => {
  const { workspace } = branchFixture(t)
  await assert.rejects(readLocalChange({ workspace, base: "HEAD" }), /nothing to review/u)
  await assert.rejects(readLocalChange({ workspace, base: "missing" }), /git merge-base failed/u)
  await assert.rejects(readLocalChange({ workspace, base: "--all" }), /git merge-base failed/u)
})

test("closing references follow GitHub's keywords and appear once", () => {
  const description = "Fixes #1, closes: #2 and resolved other/repo#3. fix #1 again. Prefixes #4, see #5, closes #0."
  assert.deepEqual(closingReferences(description, REPOSITORY), [
    { repository: REPOSITORY, number: 1 },
    { repository: REPOSITORY, number: 2 },
    { repository: "other/repo", number: 3 }
  ])
})

test("closing references also match issue links", () => {
  const description = [
    "Fixes https://github.com/other/repo/issues/12.",
    `Closes: http://github.com/${REPOSITORY}/issues/7#issuecomment-1 and closes #7`,
    "See https://github.com/other/repo/issues/13, fixes https://example.com/other/repo/issues/14"
  ].join("\n")
  assert.deepEqual(closingReferences(description, REPOSITORY), [
    { repository: "other/repo", number: 12 },
    { repository: REPOSITORY, number: 7 }
  ])
})

test("the local client serves the change, delegates references and refuses writes", async t => {
  const { workspace } = branchFixture(t)
  const change = await readLocalChange({ workspace, base: "main", description: "Closes #12 and fixes #13" })
  const client = createLocalClient({ github: githubStub(), repository: REPOSITORY, change })

  assert.equal((await client.getPullRequest(LOCAL_CHANGE_NUMBER)).headRefOid, change.headSha)
  assert.equal((await client.getPullRequest(LOCAL_CHANGE_NUMBER)).author, null)
  assert.equal((await client.getPullRequest(7)).title, "remote")
  assert.equal((await client.getPullRequest(LOCAL_CHANGE_NUMBER, "other/repo")).title, "remote")
  assert.deepEqual(
    (await client.listPullRequestClosingIssues(LOCAL_CHANGE_NUMBER)).map(issue => issue.number),
    [12]
  )
  for (const write of [
    "createIssueCommentReaction",
    "createPullRequestComment",
    "submitReview",
    "submitReply",
    "updateIssueComment",
    "createCommitStatus"
  ]) {
    await assert.rejects(client[write](), /never writes to GitHub/u)
  }
})

test("a closing issue that can't be read fails the review", async t => {
  const { workspace } = branchFixture(t)
  const change = await readLocalChange({ workspace, base: "main" })
  const github = {
    ...githubStub(),
    getIssue: async () => {
      throw new Error("GitHub is down")
    }
  }
  const client = createLocalClient({ github, repository: REPOSITORY, change })
  await assert.rejects(client.listPullRequestClosingIssues(LOCAL_CHANGE_NUMBER), /GitHub is down/u)
})

test("an unpushed branch goes through the whole review and ends in a verdict", async t => {
  const { workspace, head } = branchFixture(t)
  const change = await readLocalChange({ workspace, base: "main" })
  const provider = new DeterministicAgentProvider({
    supportsSandbox: () => true,
    async respond(request, context) {
      if (request.prompt.includes("## Your lane is `code-path-bug-hunter`")) {
        const tool = request.tools.find(candidate => candidate.name === "add_review_comment")
        await tool.execute(
          {
            path: "example.ts",
            line: 2,
            side: "RIGHT",
            severity: "high",
            confidence: "high",
            body: "This flag is never read.",
            evidence: "No reader in example.ts."
          },
          context
        )
      }
      if (request.system.includes("concise pull-request review summary")) {
        return {
          text: "",
          structured: { direct_answer: null, summary: "Adds a flag.", since_last_review: null, recommendation: null }
        }
      }
      if (request.system.includes("evidence auditor")) {
        return { text: "", structured: { findings: [] } }
      }
      if (request.system.includes("final calibration judge")) {
        return { text: "", structured: { keep: [] } }
      }
      return { text: "Checked." }
    }
  })
  const result = await runReview(
    {
      request: {
        repository: REPOSITORY,
        prNumber: LOCAL_CHANGE_NUMBER,
        workspace,
        workspaceHeadSha: head,
        botLogin: "nibble-review[bot]",
        eventName: null,
        eventPath: null,
        actor: null,
        ignoreHistory: true
      },
      github: createLocalClient({ github: githubStub(), repository: REPOSITORY, change }),
      actionMode: "dry-run",
      model: "opencode-go/deepseek-v4.1-flash",
      maximumConcurrency: 6
    },
    () => provider
  )
  const review = renderLocalReview(result, head, [])
  assert.equal(review.headSha, head)
  assert.match(fs.readFileSync(path.join(workspace, ".nibble-review/issues.md"), "utf8"), /Must stay stable\./u)
  assert.equal(review.verdict, "request-changes")
  assert.equal(review.findings, 1)
  assert.match(review.report, /### example\.ts:2\n\n.*This flag is never read\./u)
  assert.doesNotMatch(review.report, /<!--|Where to look/u)
})

/** The parts of a finished run the report reads. */
function finished(overrides = {}) {
  return {
    status: "reviewed",
    body: "Adds a flag.",
    publicationStatus: "completed",
    publicationError: null,
    verdict: "request-changes",
    model: "provider/model",
    durationMs: 1200,
    audit: { findings: [] },
    payload: {
      comments: [
        { path: "a.ts", line: 9, start_line: 7, side: "RIGHT", body: "Uses sk-123456789." },
        { path: "b.ts", line: 3, side: "LEFT", body: "Needed." }
      ]
    },
    ...overrides
  }
}

test("the report lists every finding under its location and hides secrets", () => {
  const review = renderLocalReview(finished(), "2".repeat(40), ["sk-123456789"])
  assert.equal(review.verdict, "request-changes")
  assert.equal(review.findings, 2)
  assert.equal(
    review.report,
    "Adds a flag.\n\n## Findings\n\n### a.ts:7-9\n\nUses [redacted].\n\n### b.ts:3 (removed)\n\nNeeded.\n"
  )
})

test("a run without a verdict is an error, never a pass", () => {
  assert.throws(() => renderLocalReview(finished({ status: "answered" }), "sha", []), /without a verdict/u)
  const stale = finished({ publicationStatus: "failed", publicationError: "issue #12 changed" })
  assert.throws(() => renderLocalReview(stale, "sha", []), /out of date: issue #12 changed/u)
})

test("the CLI refuses flags that contradict a local review", async () => {
  const env = { GH_TOKEN: "token" }
  const run = (...flags) => main(["--repo", REPOSITORY, "--workspace", ".", ...flags], env)
  await assert.rejects(run("--local"), /--base is required/u)
  await assert.rejects(run("--local", "--base", "main", "--publish"), /can't be combined/u)
  await assert.rejects(run("--local", "--base", "main", "--pr", "4"), /can't be combined/u)
  await assert.rejects(run("--pr", "4", "--title", "x"), /need --local/u)
})
