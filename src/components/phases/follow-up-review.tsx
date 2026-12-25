import { Agent, Block, evaluate, File, Include, Tool, type AML } from "@aml-jsx/sdk"
import { z } from "zod"

import { bringsCode, readBaseUpdate, type BaseUpdateEvidence } from "../../lib/base-update.js"
import { LAND_VERDICTS } from "../../lib/land.js"
import { FollowUpAnswerSchema, stillOpen, type FollowUpAnswer, type FollowUpPlan } from "../../lib/follow-up.js"
import { ReviewDiff } from "../../lib/review-diff.js"
import { reviewVerdict } from "../../lib/review-queue.js"
import { REVIEW_CONTEXT_INLINE_LIMIT_BYTES, REVIEW_POLICY_INCLUDE_LIMIT_BYTES } from "../../prompt-limits.js"
import { createLaneReviewTools } from "../../tools/review.js"
import { REVIEW_CONTEXT_PATHS } from "../context/files.js"
import { ReviewContextPrompt } from "../context/prompt.js"
import { useReviewContext } from "../context/review-context.js"

type FollowUpProps = Readonly<{ plan: FollowUpPlan }>

const FollowUpAgent: AML.Component<FollowUpProps> = ({ plan }) => {
  const { queue } = useReviewContext()
  const tools = createLaneReviewTools(queue, "follow-up")
  const { text, baseUpdate: _baseUpdate, ...comparison } = plan.delta
  return (
    <Agent
      name="follow-up-review"
      permissions={{ filesystem: "read-only", network: false, shell: false }}
      system="You review what changed since the last review of a change. You check each earlier finding against the current code and look for problems in the new change only."
    >
      <Tool use={tools.addReviewComment} />
      <Tool use={tools.addReviewBlocker} />
      <Block tag="follow-up-policy">
        <Include src="./instructions/follow-up.md" maxBytes={REVIEW_POLICY_INCLUDE_LIMIT_BYTES} title={false} />
      </Block>
      <Block tag="earlier-findings">{JSON.stringify(plan.previous, null, 2)}</Block>
      <Block tag="comparison">{JSON.stringify(comparison, null, 2)}</Block>
      <Block tag="change-since-last-review">{text}</Block>
      <Block>
        The whole change is in {REVIEW_CONTEXT_PATHS.diff}. Open it only for line numbers or a definition you need.
        <ReviewContextPrompt issues />
      </Block>
    </Agent>
  )
}

const BaseUpdateAnswerSchema = z
  .object({
    summary: z
      .string()
      .trim()
      .min(1)
      .max(600)
      .describe("What the base update brought that this change relies on, and whether it still holds")
  })
  .strict()

/** Checks only whether the change still works with the code the base branch brought in. */
const BaseUpdateAgent: AML.Component<Readonly<{ evidence: BaseUpdateEvidence }>> = ({ evidence }) => {
  const { queue } = useReviewContext()
  const tools = createLaneReviewTools(queue, "base-update")
  const { sharedFiles, sharedNames } = evidence
  return (
    <Agent
      name="base-update-review"
      permissions={{ filesystem: "read-only", network: false, shell: false }}
      system="You check whether a change still works with the code its base branch just brought in. You look only at where the two meet."
    >
      <Tool use={tools.addReviewComment} />
      <Tool use={tools.addReviewBlocker} />
      <Block tag="base-update-policy">
        <Include src="./instructions/base-update.md" maxBytes={REVIEW_POLICY_INCLUDE_LIMIT_BYTES} title={false} />
      </Block>
      <Block tag="where-they-meet">{JSON.stringify({ sharedFiles, sharedNames }, null, 2)}</Block>
      <Block tag="base-update">
        The base branch's new commits, also in {REVIEW_CONTEXT_PATHS.baseUpdate}. The checkout already contains them.
        <Include path={REVIEW_CONTEXT_PATHS.baseUpdate} maxBytes={REVIEW_CONTEXT_INLINE_LIMIT_BYTES} title={false} />
      </Block>
      <ReviewContextPrompt diff />
    </Agent>
  )
}

/** Has one Agent review the base update, when there is one that can change behavior. */
async function reviewBaseUpdate({ delta }: FollowUpPlan): Promise<string | null> {
  const { github, snapshot } = useReviewContext()
  if (!bringsCode(delta.baseUpdate)) {
    return null
  }
  const evidence = readBaseUpdate(github.request.workspace, delta.baseUpdate, ReviewDiff.from(snapshot.diff.text))
  const { summary } = await evaluate(
    <>
      <File path={REVIEW_CONTEXT_PATHS.baseUpdate}>
        {evidence.diff.trim()
          ? evidence.diff.trimEnd()
          : "Only lockfiles or binary files changed; compare them in the checkout."}
      </File>
      <BaseUpdateAgent evidence={evidence} />
    </>,
    BaseUpdateAnswerSchema
  )
  return summary
}

/** The author changed nothing and nothing was open, so there is nothing to ask a model. */
function isUnchanged({ delta, previous }: FollowUpPlan): boolean {
  const authorChangedNothing =
    delta.mode === "same_head" || (delta.mode === "ancestor_diff" && delta.changedFiles.length === 0)
  return authorChangedNothing && previous.length === 0
}

/**
 * Reviews the change since the last local review with one Agent, and a second
 * one for the code a base update brought in.
 *
 * The verdict comes from the findings left open and the new ones, never from
 * the Agent's own words. It only serves local runs, so nothing is published.
 */
export const FollowUpReview: AML.Component<FollowUpProps> = async ({ plan }) => {
  const { github, outcome, queue } = useReviewContext()
  const reviewChange = async (): Promise<FollowUpAnswer> =>
    isUnchanged(plan)
      ? { previous: [], summary: "The change is the same as in the last review, which left nothing open." }
      : evaluate(<FollowUpAgent plan={plan} />, FollowUpAnswerSchema)
  const [answer, baseSummary] = await Promise.all([reviewChange(), reviewBaseUpdate(plan)])

  queue.beginAudit()
  const findings = [...stillOpen(plan.previous, answer), ...queue.finalize().findings]
  const verdict = reviewVerdict(findings)
  let publicationError: string | null = null
  try {
    // An issue it was judged against may have been edited while it ran.
    await github.assertReviewContextUnchanged()
  } catch (error) {
    publicationError = error instanceof Error ? error.message : String(error)
  }
  outcome.publish(
    {
      status: "followed-up",
      since: plan.delta.lastReviewedCommit,
      findings,
      verdict: LAND_VERDICTS[verdict],
      body: `## Since last review\n\n${answer.summary}\n\n${baseSummary ? `## Base branch update\n\n${baseSummary}\n\n` : ""}## Verdict\n\n${verdict}`
    },
    publicationError
  )
  return ""
}
