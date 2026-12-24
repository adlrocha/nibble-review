import type { ReviewRunResult } from "../../types/review.js"
import type { LandVerdict } from "../land.js"
import { ReviewQueue, type ReviewFinding } from "../review-queue.js"
import { redactSecrets } from "../secret-redaction.js"

/** Raised when the printed shape changes in a way callers must notice. */
export const LOCAL_REVIEW_VERSION = 1

/** What a local run prints, for the tool that started it. */
export type LocalReview = {
  version: typeof LOCAL_REVIEW_VERSION
  headSha: string
  /** Whether the whole branch was reviewed, or only what changed since an earlier review. */
  scope: "full" | "follow-up"
  verdict: LandVerdict
  model: string
  findings: number
  /** What the author still has to deal with. `--previous` reads it back in the next run. */
  open: ReviewFinding[]
  durationMs: number
  /** The review as Markdown, with every inline comment under its location. */
  report: string
}

function location(comment: { path: string; line: number; start_line?: number; side: string }): string {
  const lines = comment.start_line === undefined ? `${comment.line}` : `${comment.start_line}-${comment.line}`
  // LEFT anchors count lines in the old file, which the checkout no longer has.
  return `${comment.path}:${lines}${comment.side === "LEFT" ? " (removed)" : ""}`
}

/** A finding as a report section; one without a line is about the whole change. */
function section(finding: ReviewFinding, reviewEmojis: boolean): string {
  if (finding.kind !== "inline") {
    return `### Whole change\n\n${finding.body.trim()}`
  }
  const comment = ReviewQueue.comment(finding, reviewEmojis)
  return `### ${location(comment)}\n\n${comment.body}`
}

/** Hides secrets in everything a finding carries, its private evidence included. */
function redactFinding(finding: ReviewFinding, secrets: readonly string[]): ReviewFinding {
  return {
    ...finding,
    body: redactSecrets(finding.body, secrets),
    evidence: redactSecrets(finding.evidence, secrets)
  }
}

/** Turns a finished dry run of `headSha` into the report an agent works through. */
export function renderLocalReview(
  result: ReviewRunResult,
  headSha: string,
  secrets: readonly string[],
  reviewEmojis = true
): LocalReview {
  if (result.publicationStatus === "failed") {
    // For one, an issue it was judged against was edited while it ran.
    throw new Error(`the local review is out of date: ${result.publicationError}`)
  }
  if (result.status !== "reviewed" && result.status !== "followed-up") {
    throw new Error(`the local review ended without a verdict (${result.status})`)
  }
  const isFull = result.status === "reviewed"
  const open = isFull ? result.audit.findings : result.findings
  const findings = isFull
    ? result.payload.comments.map(comment => `### ${location(comment)}\n\n${comment.body.trim()}`)
    : open.map(finding => section(finding, reviewEmojis))
  const sections = [result.body.trim(), ...(findings.length > 0 ? ["## Findings"] : []), ...findings]
  return {
    version: LOCAL_REVIEW_VERSION,
    headSha,
    scope: isFull ? "full" : "follow-up",
    verdict: result.verdict,
    model: result.model,
    findings: findings.length,
    open: open.map(finding => redactFinding(finding, secrets)),
    durationMs: result.durationMs,
    report: `${redactSecrets(sections.join("\n\n"), secrets)}\n`
  }
}
