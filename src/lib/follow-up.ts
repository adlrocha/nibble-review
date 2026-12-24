import { z } from "zod"

import type { ReviewSnapshot } from "../types/review.js"
import { compareWithCommit, MAX_REVIEW_DELTA_EVIDENCE_CHARS, type ReviewDelta } from "./review-gate.js"
import { ReviewFindingSchema, type ReviewFinding } from "./review-queue.js"

/** The parts of an earlier local report a follow-up builds on; the rest of the report is ignored. */
const PreviousReviewSchema = z.object({
  headSha: z.string().regex(/^[0-9a-f]{40}$/u),
  open: z.array(ReviewFindingSchema)
})

/** An earlier local review: the commit it covered and what it left open. */
export type PreviousReview = z.infer<typeof PreviousReviewSchema>

/** A finding from the earlier review, with an ID the reviewer can answer to. */
export type PreviousFinding = { id: string; finding: ReviewFinding }

/** Everything a follow-up reviews: the change since the last review, and what that review left open. */
export type FollowUpPlan = { delta: ReviewDelta; previous: PreviousFinding[] }

/** One answer per earlier finding, and what the new change amounts to. */
export const FollowUpAnswerSchema = z
  .object({
    previous: z.array(
      z
        .object({
          id: z.string().trim().min(1).describe("ID of an earlier finding"),
          status: z
            .enum(["fixed", "settled", "open"])
            .describe("settled only when the author gives a concrete reason not to change it"),
          reason: z.string().trim().min(1).max(600).describe("The evidence for this status, in one sentence")
        })
        .strict()
    ),
    summary: z
      .string()
      .trim()
      .min(1)
      .max(600)
      .describe("What changed since the last review and what remains, in at most three sentences")
  })
  .strict()

export type FollowUpAnswer = z.infer<typeof FollowUpAnswerSchema>

/** Reads an earlier local report, or returns null when it isn't one a follow-up can use. */
export function parsePreviousReview(text: string): PreviousReview | null {
  try {
    return PreviousReviewSchema.parse(JSON.parse(text))
  } catch {
    return null
  }
}

/**
 * Decides whether the change since `previous` can be reviewed on its own.
 *
 * Returns the reason for a full review when git can't compare the two commits,
 * or when the change is too large for one reviewer.
 */
export function planFollowUp(
  snapshot: ReviewSnapshot,
  workspace: string,
  previous: PreviousReview
): FollowUpPlan | { full: string } {
  const delta = compareWithCommit(snapshot, workspace, previous.headSha)
  if (delta.mode === "unavailable") {
    return { full: delta.summary }
  }
  if (delta.text.length > MAX_REVIEW_DELTA_EVIDENCE_CHARS) {
    return { full: "The change since the last review is too large for a follow-up." }
  }
  return {
    delta,
    previous: previous.open.map((finding, index) => ({ id: `PREV-${index + 1}`, finding }))
  }
}

/**
 * Keeps every earlier finding the reviewer didn't explicitly close.
 *
 * An unanswered finding, or one with contradicting answers, stays open: only
 * one clear answer closes it.
 */
export function stillOpen(previous: readonly PreviousFinding[], answer: FollowUpAnswer): ReviewFinding[] {
  return previous
    .filter(({ id }) => {
      const statuses = new Set(answer.previous.filter(item => item.id === id).map(item => item.status))
      return statuses.size !== 1 || statuses.has("open")
    })
    .map(({ finding }) => finding)
}
