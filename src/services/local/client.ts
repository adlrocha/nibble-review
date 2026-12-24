import { NotAnIssueError, type GitHubClient, type IssueSummary } from "../github/client.js"
import { readLocalCommit, type LocalChange } from "./change.js"

/** GitHub numbers start at 1, so this can never name a real pull request. */
export const LOCAL_CHANGE_NUMBER = 0

/** GitHub's own closing keywords, before `#1`, `owner/repo#1` or a link to an issue. */
const CLOSING_REFERENCE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#)([1-9]\d*)\b/giu

/** Lists the issues a description says it closes, each once. */
export function closingReferences(
  description: string,
  repository: string
): Array<{ repository: string; number: number }> {
  const references = [...description.matchAll(CLOSING_REFERENCE)].map(match => ({
    repository: match[1] || match[2] || repository,
    number: Number(match[3])
  }))
  return [...new Map(references.map(item => [`${item.repository}#${item.number}`, item])).values()]
}

/** Refuses a write, so a local run can't reach GitHub even by mistake. */
function refuseWrite(): Promise<never> {
  return Promise.reject(new Error("a local review never writes to GitHub"))
}

/**
 * Serves an unpushed change as if it were a pull request.
 *
 * Only the change itself is local. Issues and pull requests it refers to still
 * come from `github`, so a local review judges the same contract as a live one.
 */
export function createLocalClient(options: {
  github: GitHubClient
  repository: string
  change: LocalChange
}): GitHubClient {
  const { github, change } = options
  const isLocal = (number: number, repository = options.repository) =>
    number === LOCAL_CHANGE_NUMBER && repository === options.repository

  return {
    ...github,
    getPullRequest: (number, repository) =>
      isLocal(number, repository)
        ? Promise.resolve({
            number: LOCAL_CHANGE_NUMBER,
            title: change.title,
            body: change.description,
            // Git knows a name, not a GitHub login; the commits carry it.
            author: null,
            state: "open",
            isDraft: false,
            baseRefName: change.baseRef,
            baseRefOid: change.mergeBase,
            headRefName: change.headRef,
            headRefOid: change.headSha
          })
        : github.getPullRequest(number, repository),
    getPullRequestDiff: (number, repository) =>
      isLocal(number, repository) ? Promise.resolve(change.diff) : github.getPullRequestDiff(number, repository),
    listPullRequestCommits: (number, repository) =>
      isLocal(number, repository) ? Promise.resolve(change.commits) : github.listPullRequestCommits(number, repository),
    // The branch's own commits exist only in the checkout.
    getCommit: async (ref, repository = options.repository) =>
      (repository === options.repository ? await readLocalCommit(change.workspace, ref) : null) ??
      github.getCommit(ref, repository),
    listPullRequestClosingIssues: async (number, repository) => {
      if (!isLocal(number, repository)) {
        return github.listPullRequestClosingIssues(number, repository)
      }
      const issues = await Promise.all(
        closingReferences(change.description, options.repository).map(async (reference): Promise<IssueSummary[]> => {
          try {
            return [await github.getIssue(reference.number, reference.repository)]
          } catch (error) {
            // "Fixes #12" may name a pull request, which GitHub doesn't close either.
            if (error instanceof NotAnIssueError) {
              return []
            }
            throw error
          }
        })
      )
      return issues.flat()
    },
    // A change that was never pushed has no discussion.
    listPullRequestComments: (number, repository) =>
      isLocal(number, repository) ? Promise.resolve([]) : github.listPullRequestComments(number, repository),
    listReviewComments: (number, repository) =>
      isLocal(number, repository) ? Promise.resolve([]) : github.listReviewComments(number, repository),
    listReviews: (number, repository) =>
      isLocal(number, repository) ? Promise.resolve([]) : github.listReviews(number, repository),
    listPullRequestTimeline: (number, repository) =>
      isLocal(number, repository) ? Promise.resolve([]) : github.listPullRequestTimeline(number, repository),
    listReviewThreads: (number, repository) =>
      isLocal(number, repository)
        ? Promise.resolve({ available: true, threads: [] })
        : github.listReviewThreads(number, repository),
    createIssueCommentReaction: refuseWrite,
    createPullRequestComment: refuseWrite,
    submitReview: refuseWrite,
    submitReply: refuseWrite,
    updateIssueComment: refuseWrite,
    createCommitStatus: refuseWrite
  }
}
