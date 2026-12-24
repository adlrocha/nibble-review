import { execFile } from "node:child_process"
import { promisify } from "node:util"

import type { PullRequestCommit, RepositoryCommit } from "../github/client.js"

const execFileAsync = promisify(execFile)

/** Large enough for any diff worth reviewing; git fails loudly beyond it. */
const MAX_GIT_OUTPUT_BYTES = 256 * 1024 * 1024

/** Sha, author name, date and message, split by the one byte git never allows in a commit. */
const COMMIT_FORMAT = "--format=%H%x00%an%x00%aI%x00%B"
const COMMIT_FIELDS = 4

/** A branch that has no pull request yet, read from its checkout. */
export type LocalChange = {
  workspace: string
  title: string
  description: string
  baseRef: string
  /** Where the branch left the base, so later base commits don't show as reverted. */
  mergeBase: string
  headRef: string
  headSha: string
  diff: string
  /** Oldest first, as GitHub lists them. */
  commits: PullRequestCommit[]
}

/** What the caller knows and git doesn't. */
export type LocalChangeOptions = {
  workspace: string
  base: string
  /** Name shown for the head; a detached worktree has no branch name of its own. */
  head?: string | undefined
  title?: string | undefined
  /** Stands in for the pull request body; the commit messages are used without it. */
  description?: string | undefined
}

/** Runs git in the checkout, naming the command when it fails. */
async function git(workspace: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", workspace, ...args], {
      encoding: "utf8",
      maxBuffer: MAX_GIT_OUTPUT_BYTES
    })
    return stdout
  } catch (cause) {
    throw new Error(`git ${args[0]} failed in ${workspace}`, { cause })
  }
}

/** Splits output whose every field ends in NUL, as `-z` prints it, into records. */
function records(output: string, size: number): string[][] {
  const fields = output.split("\0").slice(0, -1)
  return Array.from({ length: Math.floor(fields.length / size) }, (_, index) =>
    fields.slice(index * size, (index + 1) * size)
  )
}

/** Parses the commits `git log -z` printed with COMMIT_FORMAT. */
function parseCommits(log: string): PullRequestCommit[] {
  return records(log, COMMIT_FIELDS).map(([sha = "", name = "", date = "", message = ""]) => ({
    sha,
    commit: { message: message.trim(), author: { name, date }, committer: { name, date } }
  }))
}

const COMMIT_STATUS: Readonly<Record<string, string>> = { A: "added", D: "removed" }

/**
 * Reads one commit from the checkout, or null when the checkout doesn't have it.
 *
 * Merges are compared with their first parent, as GitHub does.
 */
export async function readLocalCommit(workspace: string, ref: string): Promise<RepositoryCommit | null> {
  let sha: string
  try {
    sha = (await git(workspace, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).trim()
  } catch {
    return null
  }
  // Without renames, both listings name each file once and in the same order.
  const show = [
    "show",
    "-z",
    "--diff-merges=first-parent",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--format="
  ]
  const [log, statuses, counts] = await Promise.all([
    git(workspace, ["log", "-z", "-1", COMMIT_FORMAT, sha]),
    git(workspace, [...show, "--name-status", sha]),
    git(workspace, [...show, "--numstat", sha])
  ])
  const churn = new Map(
    records(counts, 1).map(([line = ""]) => {
      const [additions, deletions, ...name] = line.split("\t")
      // Binary files print "-" instead of a count.
      return [name.join("\t"), { additions: Number(additions) || 0, deletions: Number(deletions) || 0 }] as const
    })
  )
  return {
    ...parseCommits(log)[0],
    files: records(statuses, 2).map(([status = "", filename = ""]) => ({
      filename,
      status: COMMIT_STATUS[status] ?? "modified",
      ...churn.get(filename)
    }))
  }
}

/**
 * Reads the committed change between `base` and the checked-out head.
 *
 * Uncommitted edits are not part of it: Agents read files from the checkout, so
 * the caller hands over a clean one.
 *
 * @example
 * await readLocalChange({ workspace: "/work/repo", base: "origin/main" })
 */
export async function readLocalChange(options: LocalChangeOptions): Promise<LocalChange> {
  const { workspace, base } = options
  const headSha = (await git(workspace, ["rev-parse", "--verify", "HEAD^{commit}"])).trim()
  const mergeBase = (await git(workspace, ["merge-base", "--end-of-options", base, headSha])).trim()
  const range = `${mergeBase}..${headSha}`
  const [log, diff, branch] = await Promise.all([
    git(workspace, ["log", "-z", "--reverse", COMMIT_FORMAT, range]),
    // Spelled out, so a personal git config can't change what the reviewer parses.
    git(workspace, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--find-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      range
    ]),
    git(workspace, ["rev-parse", "--abbrev-ref", "HEAD"])
  ])
  const commits = parseCommits(log)
  if (!diff.trim()) {
    throw new Error(`nothing to review: ${headSha} changes nothing since it left ${base}`)
  }
  const messages = commits.map(commit => String(commit.commit?.message || ""))
  return {
    workspace,
    title: options.title?.trim() || messages[0]?.split(/\r?\n/u)[0] || "Local change",
    description: options.description?.trim() || messages.join("\n\n"),
    baseRef: base,
    mergeBase,
    headRef: options.head?.trim() || branch.trim(),
    headSha,
    diff,
    commits
  }
}
