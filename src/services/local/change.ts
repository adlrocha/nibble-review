import { execFile } from "node:child_process"
import { promisify } from "node:util"

import type { PullRequestCommit } from "../github/client.js"

const execFileAsync = promisify(execFile)

/** Large enough for any diff worth reviewing; git fails loudly beyond it. */
const MAX_GIT_OUTPUT_BYTES = 256 * 1024 * 1024

/** Separates fields and records in `git log`, since neither byte can appear in a commit message. */
const FIELD = "\u001f"
const RECORD = "\u001e"

/** A branch that has no pull request yet, read from its checkout. */
export type LocalChange = {
  title: string
  description: string
  baseRef: string
  /** Where the branch left the base, so later base commits don't show as reverted. */
  mergeBase: string
  headRef: string
  headSha: string
  author: string | null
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

/** Parses the commits `git log` printed with the FIELD and RECORD separators. */
function parseCommits(log: string): PullRequestCommit[] {
  return log
    .split(RECORD)
    .map(record => record.trim())
    .filter(Boolean)
    .map(record => {
      const [sha = "", name = "", date = "", message = ""] = record.split(FIELD)
      return { sha, commit: { message: message.trim(), author: { name, date }, committer: { name, date } } }
    })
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
    git(workspace, ["log", "--reverse", `--format=%H${FIELD}%an${FIELD}%aI${FIELD}%B${RECORD}`, range]),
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
    title: options.title?.trim() || messages[0]?.split(/\r?\n/u)[0] || "Local change",
    description: options.description?.trim() || messages.join("\n\n"),
    baseRef: base,
    mergeBase,
    headRef: options.head?.trim() || branch.trim(),
    headSha,
    author: commits.at(-1)?.commit?.author?.name || null,
    diff,
    commits
  }
}
