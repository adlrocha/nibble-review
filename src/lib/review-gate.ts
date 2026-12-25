import { spawnSync } from "node:child_process"

import { compactContextText } from "../services/github/context-model.js"
import type { ReviewSnapshot } from "../types/review.js"
import { reviewAuthorship } from "./review-authorship.js"
import { bringsCode, PLAIN_DIFF_FLAGS, type BaseUpdate } from "./base-update.js"
import { ReviewDiff } from "./review-diff.js"

export type GateDecision =
  | { decision: "review"; reason: string }
  | { decision: "no-review"; answer: string }
  | { decision: "answer"; answer: string }

export type GateDeltaMode =
  | "no_previous_review"
  | "same_head"
  | "ancestor_diff"
  | "rebase_compare"
  | "current_pr_diff"
  | "unavailable"

/** Whether a delta can support an author-facing comparison with the previous review. */
export function isComparableReviewDelta(mode: GateDeltaMode): mode is "ancestor_diff" | "rebase_compare" {
  return mode === "ancestor_diff" || mode === "rebase_compare"
}

/** Git evidence comparing the latest reviewed head with the current PR head. */
export type ReviewDelta = {
  mode: GateDeltaMode
  summary: string
  lastReviewedCommit: string | null
  currentHead: string | null
  changedFiles: string[]
  oldPatchId: string | null
  currentPatchId: string | null
  patchIdsMatch: boolean | null
  /** What the base branch brought in since the last review; `text` leaves it out where git can. */
  baseUpdate: BaseUpdate | null
  text: string
}

/** A comparison without its diff text or its base update, which Agents get separately. */
export function describeComparison(delta: ReviewDelta): Omit<ReviewDelta, "text" | "baseUpdate"> {
  const { mode, summary, lastReviewedCommit, currentHead, changedFiles, oldPatchId, currentPatchId, patchIdsMatch } =
    delta
  return { mode, summary, lastReviewedCommit, currentHead, changedFiles, oldPatchId, currentPatchId, patchIdsMatch }
}

/** Latest completed bot review that can anchor a historical comparison. */
export type PreviousBotReview = {
  id: number | null
  state: string | null
  body: string
  submittedAt: string | null
  commitId: string
}

export type GateContext = {
  trigger: ReviewSnapshot["trigger"]
  pullRequest: {
    number: number
    title: string | null
    author: string | null
    baseRef: string | null
    headRef: string | null
  }
  participants: string[]
  actionItems: ReviewSnapshot["actionItems"]
  previousBotFindings: Array<{
    id: number
    url: string | null
    path: string | null
    line: number | null
    body: string
  }>
  unresolvedBotThreads: Array<{
    id: string | null
    path: string | null
    line: number | null
    latestAuthor: string | null
    latestBody: string
  }>
  lastBotReview: PreviousBotReview | null
  delta: Omit<ReviewDelta, "text">
}

/** Previous review metadata and its Git comparison with the current head. */
export type ReviewHistoryComparison = {
  previousReview: PreviousBotReview | null
  delta: ReviewDelta
}

export type GatePreparation =
  | { action: "review"; reason: string }
  | {
      action: "post"
      decision: Extract<GateDecision, { decision: "answer" | "no-review" }>
      comparisonMode: GateDeltaMode | null
    }
  | { action: "agent"; context: GateContext; deltaText: string }

// The gate is a fast classifier, not a second reviewer. Oversized evidence is
// escalated to the full lane tree instead of spending a long turn here.
/** Maximum historical diff accepted by routing or synthesis prompts. */
export const MAX_REVIEW_DELTA_EVIDENCE_CHARS = 80_000

/** Reconstructs a safe comparison with the last completed bot review. */
class ReviewDeltaBuilder {
  readonly #workspace: string

  constructor(workspace: string) {
    this.#workspace = workspace
  }

  build(snapshot: ReviewSnapshot, lastReview: PreviousBotReview | null): ReviewDelta {
    const currentHead = this.#commit(snapshot.pullRequest.headRefOid || "HEAD")
    const lastReviewedCommit = this.#commit(lastReview?.commitId || null)

    if (!lastReview) {
      return this.#result(
        "no_previous_review",
        "No previous completed bot review with a commit anchor was found.",
        null,
        currentHead
      )
    }
    if (!lastReviewedCommit) {
      return this.#result(
        "unavailable",
        "The previous reviewed commit is not available in the checkout.",
        null,
        currentHead
      )
    }
    if (!currentHead) {
      return this.#result("unavailable", "Could not resolve the current head commit.", lastReviewedCommit, null)
    }
    if (lastReviewedCommit === currentHead) {
      return {
        ...this.#result("same_head", "Current head matches the last reviewed commit.", lastReviewedCommit, currentHead),
        patchIdsMatch: true
      }
    }

    const ancestor = this.#run(["merge-base", "--is-ancestor", lastReviewedCommit, currentHead]).status === 0
    return ancestor
      ? this.#ancestor(snapshot.pullRequest.baseRefOid || null, lastReviewedCommit, currentHead)
      : this.#rebase(snapshot.pullRequest.baseRefOid || null, lastReviewedCommit, currentHead)
  }

  /** Compares with the reviewed commit while it remains in history, leaving out what a base merge brought in. */
  #ancestor(base: string | null, lastReviewedCommit: string, currentHead: string): ReviewDelta {
    const bases = this.#mergeBases(base, lastReviewedCommit, currentHead)
    const baseMerged = bases !== null && bases.old !== bases.current
    const updated = baseMerged ? this.#withBaseUpdate(lastReviewedCommit, bases.current) : null
    const from = updated ?? lastReviewedCommit
    const baseNote = updated
      ? " The base branch was merged in between; its own changes are left out, and conflicts it caused show as removed conflict markers."
      : " The base branch was merged in between, and its changes are included because git could not separate them (that needs git 2.38 or newer)."
    const raw = this.#text(["diff", ...PLAIN_DIFF_FLAGS, "--find-renames", from, currentHead])
    if (raw === null) {
      return this.#result(
        "unavailable",
        "Could not reconstruct the commit delta from the last review.",
        lastReviewedCommit,
        currentHead
      )
    }
    const diff = ReviewDiff.from(raw)
    return {
      mode: "ancestor_diff",
      summary: `Delta from last reviewed commit ${lastReviewedCommit} to current head ${currentHead}.${baseMerged ? baseNote : ""}`,
      lastReviewedCommit,
      currentHead,
      changedFiles: this.#changedFiles(from, currentHead),
      oldPatchId: null,
      currentPatchId: this.#patchId(diff.text),
      patchIdsMatch: null,
      baseUpdate: bases && baseMerged ? this.#baseUpdate(bases) : null,
      text: diff.text
    }
  }

  /** Names the base commits that came in, so nothing left out of the delta goes unmentioned. */
  #baseUpdate({ old, current }: { old: string; current: string }): BaseUpdate | null {
    return old === current ? null : { from: old, to: current, files: this.#changedFiles(old, current) }
  }

  /** The base commits the reviewed and the current head contain, or null when git can't find either. */
  #mergeBases(
    base: string | null,
    lastReviewedCommit: string,
    currentHead: string
  ): { old: string; current: string } | null {
    const verifiedBase = this.#commit(base)
    const old = verifiedBase ? this.#text(["merge-base", lastReviewedCommit, verifiedBase]) : null
    const current = verifiedBase ? this.#text(["merge-base", currentHead, verifiedBase]) : null
    return old && current ? { old, current } : null
  }

  /**
   * The tree the reviewed commit would have after merging `currentBase`, or null
   * when git can't build it. Anything the author changed since still differs from it.
   */
  #withBaseUpdate(lastReviewedCommit: string, currentBase: string): string | null {
    const merged = this.#run(["merge-tree", "--write-tree", "--no-messages", lastReviewedCommit, currentBase])
    // Exit code 1 is a merge with conflicts, whose tree holds the conflict markers.
    return merged.status === 0 || merged.status === 1 ? merged.stdout.split("\n")[0] || null : null
  }

  /** Compares patch ranges after a force-push or rebase changed commit ancestry. */
  #rebase(base: string | null, lastReviewedCommit: string, currentHead: string): ReviewDelta {
    const bases = this.#mergeBases(base, lastReviewedCommit, currentHead)
    if (!bases) {
      return this.#result(
        "unavailable",
        "Could not reconstruct patch ranges after the pull request history changed.",
        lastReviewedCommit,
        currentHead
      )
    }

    const { old: oldBase, current: currentBase } = bases
    const oldRange = `${oldBase}..${lastReviewedCommit}`
    const currentRange = `${currentBase}..${currentHead}`
    const oldPatch = this.#text(["diff", ...PLAIN_DIFF_FLAGS, "--find-renames", oldRange])
    const currentPatch = this.#text(["diff", ...PLAIN_DIFF_FLAGS, "--find-renames", currentRange])
    if (oldPatch === null || currentPatch === null) {
      return this.#result(
        "unavailable",
        "Could not compare the old and current pull request patches.",
        lastReviewedCommit,
        currentHead
      )
    }

    const oldPatchId = this.#patchId(ReviewDiff.from(oldPatch).text)
    const currentPatchId = this.#patchId(ReviewDiff.from(currentPatch).text)
    const patchIdsMatch = Boolean(oldPatchId && currentPatchId && oldPatchId === currentPatchId)
    const rangeDiff =
      this.#text(["range-diff", "--no-color", oldRange, currentRange]) || "(range-diff unavailable or empty)"
    return {
      mode: "rebase_compare",
      summary: "Commit ancestry changed; comparing the previous and current pull request patch ranges.",
      lastReviewedCommit,
      currentHead,
      changedFiles: this.#changedFiles(currentBase, currentHead),
      oldPatchId,
      currentPatchId,
      patchIdsMatch: oldPatchId && currentPatchId ? oldPatchId === currentPatchId : null,
      baseUpdate: this.#baseUpdate(bases),
      text: [
        "Delta mode: rebase_compare",
        `Last reviewed range: ${oldRange}`,
        `Current range: ${currentRange}`,
        `Patch ids match: ${patchIdsMatch ? "yes" : "no"}`,
        "",
        "range-diff:",
        rangeDiff,
        ""
      ].join("\n")
    }
  }

  #result(
    mode: GateDeltaMode,
    summary: string,
    lastReviewedCommit: string | null,
    currentHead: string | null
  ): ReviewDelta {
    return {
      mode,
      summary,
      lastReviewedCommit,
      currentHead,
      changedFiles: [],
      oldPatchId: null,
      currentPatchId: null,
      patchIdsMatch: null,
      baseUpdate: null,
      text: `${summary}\n`
    }
  }

  #changedFiles(from: string, to: string): string[] {
    return (this.#text(["diff", "--name-only", from, to]) || "").split(/\r?\n/u).filter(Boolean)
  }

  #patchId(patch: string): string | null {
    if (!patch.trim()) {
      return null
    }
    return this.#text(["patch-id", "--stable"], patch)?.split(/\s+/u)[0] || null
  }

  #commit(commit: string | null): string | null {
    return commit ? this.#text(["rev-parse", "--verify", `${commit}^{commit}`]) : null
  }

  #text(args: string[], input?: string): string | null {
    const result = this.#run(args, input)
    return result.status === 0 ? result.stdout.trimEnd() : null
  }

  #run(args: string[], input?: string) {
    return spawnSync("git", args, {
      cwd: this.#workspace,
      encoding: "utf8",
      input,
      maxBuffer: 20 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"]
    })
  }
}

/** An explicit re-review request bypasses the cheap classifier. */
function requestsFullReview(snapshot: ReviewSnapshot): boolean {
  if (snapshot.trigger.reason !== "mention" || !snapshot.trigger.comment) {
    return false
  }
  const text = snapshot.trigger.comment.body.toLowerCase().replace(/\s+/gu, " ").trim()
  return (
    /\bre-?review\b/u.test(text) ||
    /\breview\s+(?:it\s+|this\s+|the\s+pr\s+)?again\b/u.test(text) ||
    /\b(?:please|pls|can you|could you|would you)\b.{0,80}\b(?:full\s+review|(?:try|run)\s+(?:it\s+|this\s+)?again)\b/u.test(
      text
    )
  )
}

function latestBotReview(snapshot: ReviewSnapshot): PreviousBotReview | null {
  const review = snapshot.reviews
    .filter(
      candidate =>
        reviewAuthorship(snapshot.botLogin).isOwn(candidate) && Boolean(candidate.commit_id || candidate.commitId)
    )
    .at(-1)
  const commitId = review?.commit_id || review?.commitId
  return review && commitId
    ? {
        id: review.id || null,
        state: review.state || null,
        body: compactContextText(review.body || ""),
        submittedAt: review.submitted_at || review.submittedAt || null,
        commitId
      }
    : null
}

/** Compares the current pull-request head with the latest completed bot review. */
export function compareReviewHistory(snapshot: ReviewSnapshot, workspace: string): ReviewHistoryComparison {
  const previousReview = latestBotReview(snapshot)
  return {
    previousReview,
    delta: new ReviewDeltaBuilder(workspace).build(snapshot, previousReview)
  }
}

/** Compares the current head with a commit reviewed earlier, for callers that keep their own history. */
export function compareWithCommit(snapshot: ReviewSnapshot, workspace: string, commitId: string): ReviewDelta {
  const previous = { id: null, state: null, body: "", submittedAt: null, commitId }
  return new ReviewDeltaBuilder(workspace).build(snapshot, previous)
}

/** Builds only the history needed by the routing Agent; full evidence lives in files. */
function gateContext(
  snapshot: ReviewSnapshot,
  lastBotReview: PreviousBotReview | null,
  delta: ReviewDelta
): GateContext {
  const pullRequestUrl = snapshot.pullRequest.html_url || snapshot.pullRequest.url || null

  return {
    trigger: snapshot.trigger,
    pullRequest: {
      number: snapshot.pullRequest.number,
      title: snapshot.pullRequest.title || null,
      author: snapshot.pullRequest.author?.login || snapshot.pullRequest.user?.login || null,
      baseRef: snapshot.pullRequest.baseRefName || null,
      headRef: snapshot.pullRequest.headRefName || null
    },
    participants: snapshot.participants,
    actionItems: snapshot.actionItems,
    // Prior discussion shares the compact truncation vocabulary with history.md
    // so the gate links findings instead of quoting them in full.
    previousBotFindings: snapshot.previousBotFindings.map(finding => ({
      id: finding.id,
      url: finding.html_url || (pullRequestUrl ? `${pullRequestUrl}#discussion_r${finding.id}` : null),
      path: finding.path || null,
      line: finding.line || null,
      body: compactContextText(finding.body || "")
    })),
    unresolvedBotThreads: snapshot.unresolvedBotThreads.map(thread => ({
      id: thread.id,
      path: thread.path,
      line: thread.line,
      latestAuthor: thread.latest_author,
      latestBody: compactContextText(thread.comments.at(-1)?.body || "")
    })),
    lastBotReview,
    delta: {
      mode: delta.mode,
      summary: delta.summary,
      lastReviewedCommit: delta.lastReviewedCommit,
      currentHead: delta.currentHead,
      changedFiles: delta.changedFiles,
      oldPatchId: delta.oldPatchId,
      currentPatchId: delta.currentPatchId,
      patchIdsMatch: delta.patchIdsMatch,
      baseUpdate: delta.baseUpdate
    }
  }
}

/** Applies cheap invariants before asking the routing Agent about a follow-up. */
export function prepareGate(snapshot: ReviewSnapshot, workspace: string): GatePreparation {
  const reason = snapshot.trigger.reason
  if (reason !== "synchronize" && reason !== "mention") {
    return { action: "review", reason: `gate is not used for ${reason} triggers` }
  }
  if (requestsFullReview(snapshot)) {
    return { action: "review", reason: "mention explicitly requested a full review" }
  }

  const comparison = compareReviewHistory(snapshot, workspace)
  const lastReview = comparison.previousReview
  let delta = comparison.delta
  if (reason === "synchronize" && delta.mode === "no_previous_review") {
    return { action: "review", reason: "no previous bot review" }
  }
  if (reason === "synchronize" && delta.mode === "same_head") {
    return {
      action: "post",
      comparisonMode: delta.mode,
      decision: {
        decision: "no-review",
        answer: "No full re-review needed: the current head commit already has a completed Nibble Review."
      }
    }
  }
  if (reason === "synchronize" && delta.mode === "unavailable") {
    return { action: "review", reason: delta.summary }
  }
  // The gate can't read source, so it can't tell whether new base code breaks this change.
  if (reason === "synchronize" && bringsCode(delta.baseUpdate)) {
    return { action: "review", reason: "the base branch brought in code since the last review" }
  }

  if (delta.text.length > MAX_REVIEW_DELTA_EVIDENCE_CHARS) {
    if (snapshot.diff.text.length <= MAX_REVIEW_DELTA_EVIDENCE_CHARS) {
      delta = {
        mode: "current_pr_diff",
        summary: "The historical delta was too large; using the current filtered pull request diff.",
        lastReviewedCommit: delta.lastReviewedCommit,
        currentHead: delta.currentHead,
        changedFiles: snapshot.diff.files.map(file => file.path),
        oldPatchId: null,
        currentPatchId: null,
        patchIdsMatch: null,
        baseUpdate: delta.baseUpdate,
        text: snapshot.diff.text
      }
    } else if (reason === "synchronize") {
      return { action: "review", reason: "delta is too large for the gate" }
    } else {
      delta = {
        ...delta,
        mode: "unavailable",
        summary: "Delta is too large for the gate context.",
        text: "Delta is too large for a cheap routing decision. Choose review if the request depends on code changes.\n"
      }
    }
  }

  return { action: "agent", context: gateContext(snapshot, lastReview, delta), deltaText: delta.text }
}
