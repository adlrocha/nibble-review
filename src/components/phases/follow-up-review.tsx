import { Agent, Block, evaluate, Include, Tool, type AML } from "@aml-jsx/sdk"

import { LAND_VERDICTS } from "../../lib/land.js"
import { FollowUpAnswerSchema, stillOpen, type FollowUpAnswer, type FollowUpPlan } from "../../lib/follow-up.js"
import { reviewVerdict } from "../../lib/review-queue.js"
import { REVIEW_POLICY_INCLUDE_LIMIT_BYTES } from "../../prompt-limits.js"
import { createLaneReviewTools } from "../../tools/review.js"
import { REVIEW_CONTEXT_PATHS } from "../context/files.js"
import { ReviewContextPrompt } from "../context/prompt.js"
import { useReviewContext } from "../context/review-context.js"

type FollowUpProps = Readonly<{ plan: FollowUpPlan }>

const FollowUpAgent: AML.Component<FollowUpProps> = ({ plan }) => {
  const { queue } = useReviewContext()
  const tools = createLaneReviewTools(queue, "follow-up")
  const { text, ...comparison } = plan.delta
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

/** Nothing changed and nothing was open, so there is nothing to ask a model. */
function isUnchanged({ delta, previous }: FollowUpPlan): boolean {
  return delta.mode === "same_head" && previous.length === 0
}

/**
 * Reviews the change since the last local review with one Agent.
 *
 * The verdict comes from the findings left open and the new ones, never from
 * the Agent's own words. It only serves local runs, so nothing is published.
 */
export const FollowUpReview: AML.Component<FollowUpProps> = async ({ plan }) => {
  const { github, outcome, queue } = useReviewContext()
  const answer: FollowUpAnswer = isUnchanged(plan)
    ? { previous: [], summary: "Nothing changed since the last review, which left nothing open." }
    : await evaluate(<FollowUpAgent plan={plan} />, FollowUpAnswerSchema)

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
      body: `## Since last review\n\n${answer.summary}\n\n## Verdict\n\n${verdict}`
    },
    publicationError
  )
  return ""
}
