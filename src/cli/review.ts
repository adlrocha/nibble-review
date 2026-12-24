#!/usr/bin/env node
import { execFile } from "node:child_process"
import { appendFileSync, readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs, promisify } from "node:util"
import { fileURLToPath } from "node:url"

import { DEFAULT_REVIEW_CONCURRENCY, DEFAULT_REVIEW_MODEL } from "../config.js"
import { parsePreviousReview, type PreviousReview } from "../lib/follow-up.js"
import { renderGitHubStepSummary } from "../lib/render/github-summary.js"
import { renderLocalReview } from "../lib/render/local-review.js"
import { secretValues } from "../lib/secret-redaction.js"
import { ReviewUnavailableError, runReview } from "../run-review.js"
import { createGitHubClient, type GitHubClient } from "../services/github/client.js"
import type { ReviewRequest, ReviewRunResult } from "../types/review.js"
import { DEFAULT_REVIEW_BOT_LOGIN, REVIEW_COMMAND, ReviewEvidence } from "../services/review-evidence.js"
import { ReviewPreflight } from "../services/review-preflight.js"
import { readLocalChange } from "../services/local/change.js"
import { createLocalClient, LOCAL_CHANGE_NUMBER } from "../services/local/client.js"

type CliOptions = {
  repository: string
  prNumber: number
  workspace: string
  model: string
  concurrency: number
  publish: boolean
  /** Set when the change is an unpushed branch rather than a pull request. */
  local: LocalOptions | null
}

type LocalOptions = {
  base: string
  head: string | undefined
  title: string | undefined
  descriptionFile: string | undefined
  previousFile: string | undefined
}

const execFileAsync = promisify(execFile)

function usage(): string {
  return `usage: review_runner --repo <owner/repo> --pr <number> [options]
       review_runner --repo <owner/repo> --local --base <ref> [options]

Runs the review in memory. GitHub mutations are recorded by default; pass
--publish explicitly to execute the exact validated publication plan.

Options:
  --workspace <path>          checked-out pull request workspace
  --model <provider/model>    pi reviewer model (default: ${DEFAULT_REVIEW_MODEL})
  --concurrency <number>      maximum parallel AML Agents (default: 6)
  --publish                   allow live GitHub mutations

Reviewing a branch that has no pull request:
  --local                     review the commits checked out in the workspace
  --base <ref>                ref the branch will merge into
  --head <name>               branch name to show for a detached checkout
  --title <text>              title to review against (default: first commit subject)
  --description <path>        file that stands in for the pull request body
                              (default: the commit messages)
  --previous <path>           JSON an earlier local run printed; only what changed
                              since it is reviewed, unless that can't be compared

A local run never writes to GitHub. It prints its verdict and Markdown report as JSON.
`
}

function required(value: string | undefined, name: string): string {
  const normalized = value?.trim()
  if (!normalized) {
    throw new Error(`${name} is required`)
  }
  return normalized
}

function positiveInteger(value: string | undefined, name: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`)
  }
  return parsed
}

function model(options: { configured?: string; env: NodeJS.ProcessEnv }): string {
  const modelEnv = options.env.REVIEW_MODEL
  const configured = options.configured || modelEnv
  if (configured) {
    return required(configured, "REVIEW_MODEL")
  }
  return DEFAULT_REVIEW_MODEL
}

/** Reads the flags that only make sense together with `--local`. */
function localOptions(values: {
  local?: boolean | undefined
  publish?: boolean | undefined
  pr?: string | undefined
  base?: string | undefined
  head?: string | undefined
  title?: string | undefined
  description?: string | undefined
  previous?: string | undefined
}): LocalOptions | null {
  const { base, head, title, description, previous } = values
  if (!values.local) {
    if ([base, head, title, description, previous].some(value => value !== undefined)) {
      throw new Error("--base, --head, --title, --description and --previous need --local")
    }
    return null
  }
  if (values.publish || values.pr) {
    throw new Error("--local can't be combined with --publish or --pr")
  }
  return { base: required(base, "--base"), head, title, descriptionFile: description, previousFile: previous }
}

function parseOptions(argv: string[], env: NodeJS.ProcessEnv): CliOptions | null {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: "string" },
      concurrency: { type: "string" },
      description: { type: "string" },
      head: { type: "string" },
      help: { type: "boolean", short: "h" },
      local: { type: "boolean" },
      model: { type: "string" },
      pr: { type: "string" },
      previous: { type: "string" },
      publish: { type: "boolean" },
      repo: { type: "string" },
      title: { type: "string" },
      workspace: { type: "string" }
    },
    strict: true
  })
  if (values.help) {
    return null
  }
  const repository = required(values.repo || env.GITHUB_REPOSITORY, "GITHUB_REPOSITORY")
  if (!repository.includes("/")) {
    throw new Error("repository must use owner/name format")
  }
  const local = localOptions(values)
  const workspace = resolve(required(values.workspace || env.WORKSPACE || env.GITHUB_WORKSPACE, "WORKSPACE"))
  return {
    repository,
    prNumber: local ? LOCAL_CHANGE_NUMBER : positiveInteger(values.pr || env.PR_NUMBER, "PR_NUMBER"),
    workspace,
    model: model({ configured: values.model, env }),
    concurrency: positiveInteger(
      values.concurrency || env.REVIEW_CONCURRENCY || String(DEFAULT_REVIEW_CONCURRENCY),
      "concurrency"
    ),
    // Live mutation requires an explicit CLI flag; ambient CI variables cannot
    // silently turn a benchmark or local invocation into a publishing run.
    publish: values.publish || false,
    local
  }
}

/** Reads the exact commit whose surrounding source the Agents will inspect. */
async function checkedOutHead(workspace: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", workspace, "rev-parse", "HEAD"], { encoding: "utf8" })
    const head = stdout.trim()
    if (/^[0-9a-f]{40}$/u.test(head)) {
      return head
    }
  } catch (cause) {
    throw new Error(`cannot read the checked-out commit in ${workspace}`, { cause })
  }
  throw new Error(`git returned an invalid checked-out commit in ${workspace}`)
}

/** Whether findings carry their severity emoji. */
function reviewEmojis(env: NodeJS.ProcessEnv): boolean {
  return env.REVIEW_EMOJIS !== "false"
}

/** Runs a review with the settings every entry point shares, bounded by the optional deadline. */
async function review(
  options: CliOptions,
  env: NodeJS.ProcessEnv,
  github: GitHubClient,
  request: Pick<
    ReviewRequest,
    "eventName" | "eventPath" | "actor" | "triggerCommentId" | "ignoreHistory" | "land" | "previous"
  >
): Promise<ReviewRunResult> {
  const deadlineSeconds = reviewDeadlineSeconds(env.NIBBLE_REVIEW_DEADLINE_SECONDS)
  const deadline = new AbortController()
  const timer =
    deadlineSeconds === null
      ? null
      : setTimeout(
          () => deadline.abort(new Error(`review deadline of ${deadlineSeconds}s reached`)),
          deadlineSeconds * 1000
        )
  return runReview({
    request: {
      ...request,
      repository: options.repository,
      prNumber: options.prNumber,
      workspace: options.workspace,
      workspaceHeadSha: await checkedOutHead(options.workspace),
      botLogin: env.REVIEW_BOT_LOGIN || DEFAULT_REVIEW_BOT_LOGIN,
      command: env.REVIEW_COMMAND || REVIEW_COMMAND
    },
    github,
    actionMode: options.publish ? "live" : "dry-run",
    model: options.model,
    ...(env.REVIEW_THINKING_LEVEL?.trim() ? { thinkingLevel: env.REVIEW_THINKING_LEVEL.trim() } : {}),
    reviewEmojis: reviewEmojis(env),
    maximumConcurrency: options.concurrency,
    progress: line => process.stderr.write(`${line}\n`),
    signal: deadline.signal,
    ...laneCheckpointOptions(env)
  }).finally(() => {
    if (timer) {
      clearTimeout(timer)
    }
  })
}

/** Reads the report to continue from. Without a usable one the review is a full one, and stderr says why. */
function readPreviousReview(path: string): PreviousReview | null {
  let reason = "it isn't a report a follow-up can use"
  try {
    const previous = parsePreviousReview(readFileSync(path, "utf8"))
    if (previous) {
      return previous
    }
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error)
  }
  process.stderr.write(`↺ full review: can't continue from ${path}: ${reason}\n`)
  return null
}

/** Reviews an unpushed branch. Ambient CI events and history describe other changes, so none are read. */
async function reviewLocally(options: CliOptions, local: LocalOptions, env: NodeJS.ProcessEnv, github: GitHubClient) {
  const change = await readLocalChange({
    workspace: options.workspace,
    base: local.base,
    head: local.head,
    title: local.title,
    description: local.descriptionFile === undefined ? undefined : readFileSync(local.descriptionFile, "utf8")
  })
  const previous = local.previousFile === undefined ? null : readPreviousReview(local.previousFile)
  const result = await review(options, env, createLocalClient({ github, repository: options.repository, change }), {
    eventName: null,
    eventPath: null,
    actor: null,
    triggerCommentId: null,
    ignoreHistory: true,
    ...(previous ? { previous } : {})
  })
  return renderLocalReview(result, change.headSha, secretValues(env), reviewEmojis(env))
}

/** Parses the executable edge and emits one complete in-memory result. */
export async function main(argv = process.argv.slice(2), env = process.env): Promise<void> {
  const options = parseOptions(argv, env)
  if (!options) {
    process.stdout.write(usage())
    return
  }

  const token = required(env.GH_TOKEN || env.GITHUB_TOKEN, "GH_TOKEN")
  const github = createGitHubClient({ token, repository: options.repository })
  if (options.local) {
    process.stdout.write(`${JSON.stringify(await reviewLocally(options, options.local, env, github))}\n`)
    return
  }
  const trigger = ReviewEvidence.trigger({
    eventName: env.GITHUB_EVENT_NAME || null,
    eventPath: env.GITHUB_EVENT_PATH || null,
    actor: env.GITHUB_ACTOR || null
  })
  const triggerCommentId = env.TRIGGER_COMMENT_ID ? positiveInteger(env.TRIGGER_COMMENT_ID, "TRIGGER_COMMENT_ID") : null
  if (options.publish) {
    // The reusable workflow checks before checkout; direct --publish CLI runs
    // do not, so the mutation boundary repeats the same reusable policy.
    const guard = await new ReviewPreflight({
      github,
      repository: options.repository,
      prNumber: options.prNumber,
      command: env.REVIEW_COMMAND?.trim() || undefined
    }).evaluate(trigger.comment?.id || triggerCommentId)
    if (!guard.shouldReview) {
      process.stdout.write(`${JSON.stringify({ status: "skipped", reason: guard.reason })}\n`)
      return
    }
  }

  const result = await review(options, env, github, {
    eventName: trigger.eventName,
    eventPath: env.GITHUB_EVENT_PATH || null,
    actor: trigger.actor,
    triggerCommentId,
    ignoreHistory: env.REVIEW_IGNORE_HISTORY === "true",
    land: env.REVIEW_LAND === "true"
  })

  // The result stays in memory; only the Agent-readable evidence files are
  // materialized in the isolated review checkout.
  process.stdout.write(`${JSON.stringify(result)}\n`)

  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${renderGitHubStepSummary(result)}\n`)
  }

  if (result.publicationStatus === "failed") {
    throw new Error(`review completed but publication failed: ${result.publicationError}`)
  }
}

/**
 * Parses NIBBLE_REVIEW_DEADLINE_SECONDS, the budget after which an unpublished
 * review gives up so the fallback model can still run inside the attempt timeout.
 */
export function reviewDeadlineSeconds(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") {
    return null
  }
  const seconds = Number(value)
  if (!Number.isInteger(seconds) || seconds < 1) {
    throw new Error("NIBBLE_REVIEW_DEADLINE_SECONDS must be a positive integer")
  }
  return seconds
}

/**
 * Reads where lane checkpoints live and the provider key that signs them; the
 * key is named by API_KEY_ENV, as in the action. Without both, every lane runs.
 */
export function laneCheckpointOptions(env: NodeJS.ProcessEnv): {
  laneCheckpointDirectory?: string
  laneCheckpointSecret?: string
} {
  const directory = env.NIBBLE_REVIEW_LANE_CACHE?.trim()
  const secret = env[env.API_KEY_ENV?.trim() || "OPENCODE_API_KEY"]
  return directory && secret ? { laneCheckpointDirectory: resolve(directory), laneCheckpointSecret: secret } : {}
}

/** Reserves exit code 2 for failures that happened before a publishable review existed. */
export function reviewExitCode(error: unknown): number {
  return error instanceof ReviewUnavailableError ? 2 : 1
}

// Packaged commands enter through a symlink, so compare canonical paths.
const entrypoint = process.argv[1]
if (entrypoint && realpathSync(entrypoint) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    process.stderr.write(`review_runner: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = reviewExitCode(error)
    // A cancelled Agent child may hold the event loop open; exit before the outer
    // timeout turns this fallback-eligible status into a timeout.
    setTimeout(() => process.exit(), 5000).unref()
  })
}
