import type { ReviewRunResult } from "../../types/review.js"
import type { LandVerdict } from "../land.js"
import { redactSecrets } from "../secret-redaction.js"

/** Raised when the printed shape changes in a way callers must notice. */
export const LOCAL_REVIEW_VERSION = 1

/** What a local run prints, for the tool that started it. */
export type LocalReview = {
  version: typeof LOCAL_REVIEW_VERSION
  headSha: string
  verdict: LandVerdict
  model: string
  findings: number
  durationMs: number
  /** The review as Markdown, with every inline comment under its location. */
  report: string
}

function location(comment: { path: string; line: number; start_line?: number; side: string }): string {
  const lines = comment.start_line === undefined ? `${comment.line}` : `${comment.start_line}-${comment.line}`
  // LEFT anchors count lines in the old file, which the checkout no longer has.
  return `${comment.path}:${lines}${comment.side === "LEFT" ? " (removed)" : ""}`
}

/** Turns a finished dry run of `headSha` into the report an agent works through. */
export function renderLocalReview(result: ReviewRunResult, headSha: string, secrets: readonly string[]): LocalReview {
  if (result.publicationStatus === "failed") {
    // For one, an issue it was judged against was edited while it ran.
    throw new Error(`the local review is out of date: ${result.publicationError}`)
  }
  if (result.status !== "reviewed") {
    throw new Error(`the local review ended without a verdict (${result.status})`)
  }
  const { comments } = result.payload
  const sections = [
    result.body.trim(),
    ...(comments.length > 0 ? ["## Findings"] : []),
    ...comments.map(comment => `### ${location(comment)}\n\n${comment.body.trim()}`)
  ]
  return {
    version: LOCAL_REVIEW_VERSION,
    headSha,
    verdict: result.verdict,
    model: result.model,
    findings: comments.length,
    durationMs: result.durationMs,
    report: `${redactSecrets(sections.join("\n\n"), secrets)}\n`
  }
}
