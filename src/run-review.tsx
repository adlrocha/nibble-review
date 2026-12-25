import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { AmlRuntime, localWorkspace, ParallelError } from "@aml-jsx/sdk"

import { createReviewContextEnvironment, ReviewContextProvider } from "./components/context/review-context.js"
import { LaneCheckpoints } from "./lib/lane-checkpoints.js"
import { quarantineProjectPiConfig } from "./lib/project-pi-config.js"
import { agentFinished, readPiUsage, withPiUsage } from "./lib/pi-sessions.js"
import { rejectUnfinishedAnswers } from "./lib/provider-retries.js"
import { createReviewProvider } from "./lib/review-provider.js"
import type { PublishedReview, ReviewAttempt, ReviewRequest, ReviewRunResult } from "./types/review.js"
import { REVIEW_LANE_NAMES } from "./lib/review-queue.js"
import { ReviewTelemetryCollector, type ReviewUsage } from "./lib/review-telemetry.js"
import { Review } from "./review.js"
import type { GitHubActionMode } from "./services/github/actions.js"
import type { GitHubClient } from "./services/github/client.js"

export type ReviewRuntimeOptions = {
  request: ReviewRequest
  github: GitHubClient
  actionMode: GitHubActionMode
  model: string
  /** pi thinking level; omitted uses pi's default. */
  thinkingLevel?: string
  reviewEmojis?: boolean
  maximumConcurrency: number
  progress?: (line: string) => unknown
  signal?: AbortSignal
  /** Directory that keeps finished lanes between attempts; omitted runs every lane each time. */
  laneCheckpointDirectory?: string
  /** Secret that signs lane checkpoints; checkpoints stay off without it. */
  laneCheckpointSecret?: string
}

const REVIEW_PROVIDER = "pi"

/** Signals that no publishable review exists, so an outer model fallback may start safely. */
export class ReviewUnavailableError extends Error {
  override readonly name = "ReviewUnavailableError"
  /** Preserves this failed attempt's accounting for callers, without claiming a publishable result. */
  usage?: ReviewUsage
}

/** Preserves provider causes and names failed parallel lanes at the CLI boundary. */
function errorMessage(error: unknown): string {
  if (error instanceof ParallelError) {
    return error.failures
      .map(failure => {
        const lane = REVIEW_LANE_NAMES[failure.branchIndex] || `branch ${failure.branchIndex + 1}`
        return `${lane}: ${errorMessage(failure.cause)}`
      })
      .join("; ")
  }
  if (!(error instanceof Error)) {
    return String(error)
  }
  if (error.cause instanceof Error && error.cause.message !== error.message) {
    return `${error.message}: ${errorMessage(error.cause)}`
  }
  return error.message
}

/** Runs one AML review in memory, then publishes exactly its selected draft. */
export async function runReview(
  options: ReviewRuntimeOptions,
  createProvider: typeof createReviewProvider = createReviewProvider
): Promise<ReviewRunResult> {
  const started = Date.now()
  const signal = options.signal || new AbortController().signal
  const telemetry = new ReviewTelemetryCollector({ ...(options.progress ? { progress: options.progress } : {}) })
  // Context construction owns request-scoped GitHub and publication services;
  // the runner retains one environment only to collect their terminal outputs.
  const environment = createReviewContextEnvironment({
    github: options.github,
    request: options.request,
    actionMode: options.actionMode,
    model: options.model,
    reviewEmojis: options.reviewEmojis !== false,
    progress: options.progress,
    checkpoints:
      options.laneCheckpointDirectory && options.laneCheckpointSecret
        ? new LaneCheckpoints(options.laneCheckpointDirectory, options.laneCheckpointSecret, options.progress)
        : null
  })
  const attempts: ReviewAttempt[] = []
  const startedAt = new Date().toISOString()
  let selected: { review: PublishedReview; publicationError: string | null } | null = null
  const restoreProjectPiConfig = quarantineProjectPiConfig(options.request.workspace)
  const sessionDirectory = mkdtempSync(join(tmpdir(), "nibble-review-pi-sessions-"))
  try {
    const provider = createProvider({
      model: options.model,
      workspace: options.request.workspace,
      sessionDirectory,
      ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {})
    })
    const runtime = new AmlRuntime({
      agentProvider: rejectUnfinishedAnswers(provider, reference => agentFinished(sessionDirectory, reference)),
      // Application-owned Include sources resolve beside the compiled reviewer while the provider
      // remains pinned to the repository under review.
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      maxConcurrentAgents: options.maximumConcurrency,
      // The post-order review tree nests lane Agents beneath audit, synthesis,
      // the router, and Workspace while retaining a finite depth budget.
      maxDepth: 24,
      // Keep application-owned Tools under a reviewer-specific model-facing namespace and
      // fail loudly if a granted MCP server ever claims the same name.
      toolPrefix: "review",
      workspaceProvider: localWorkspace({ directory: options.request.workspace }),
      trace: telemetry.trace
    })
    await runtime.evaluate(
      <ReviewContextProvider environment={environment}>
        <Review />
      </ReviewContextProvider>,
      { signal }
    )
    attempts.push({
      number: 1,
      provider: REVIEW_PROVIDER,
      model: options.model,
      status: "completed",
      startedAt,
      endedAt: new Date().toISOString(),
      error: null
    })
    selected = environment.outcome.result()
    // A posted review or no-review verdict settles this head, so the next review
    // starts fresh. Dry runs, answers to questions and failed posts keep lanes.
    const settled = selected.review.status === "reviewed" || selected.review.status === "no-review"
    if (options.actionMode === "live" && !selected.publicationError && settled) {
      environment.checkpoints?.clear()
    }
  } catch (error) {
    // Lanes are kept for a deadline or a lane failure. When every lane finished
    // and a later phase failed on its own, their output may be the cause, so
    // the fallback model reviews from scratch.
    if (!signal.aborted && environment.checkpoints?.allFinished()) {
      environment.checkpoints.clear()
    }
    attempts.push({
      number: 1,
      provider: REVIEW_PROVIDER,
      model: options.model,
      status: "failed",
      startedAt,
      endedAt: new Date().toISOString(),
      error: errorMessage(error)
    })
  } finally {
    restoreProjectPiConfig()
  }

  const usage = withPiUsage(telemetry.usage(), readPiUsage(sessionDirectory))
  rmSync(sessionDirectory, { recursive: true, force: true })

  if (!selected && signal.aborted && environment.actions.mutationStarted()) {
    // Something may already be on the pull request, so a fallback attempt could duplicate it.
    throw new Error(`review aborted after publication started: ${String(signal.reason ?? "aborted")}`)
  }
  if (!selected) {
    const failures = attempts.map(attempt => `attempt ${attempt.number}: ${attempt.error}`).join("; ")
    const error = new ReviewUnavailableError(`review unsuccessful: ${failures}`)
    error.usage = usage
    throw error
  }

  return {
    ...selected.review,
    generatedAt: new Date().toISOString(),
    repository: options.request.repository,
    prNumber: options.request.prNumber,
    provider: REVIEW_PROVIDER,
    model: options.model,
    attempts,
    durationMs: Date.now() - started,
    usage,
    traceSummaries: telemetry.summaries(),
    providerCompletions: telemetry.providerCompletions(),
    publication: environment.actions.receipts(),
    publicationStatus: selected.publicationError ? "failed" : "completed",
    publicationError: selected.publicationError
  }
}
