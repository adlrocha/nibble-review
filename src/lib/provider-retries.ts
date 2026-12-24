/** What pi-acp prints when it stops retrying, whether or not a retry worked. */
const RETRIES_ENDED = "Retry finished, resuming."

/**
 * Fails when an Agent's answer ends where its retries did.
 *
 * pi-acp reports a provider that never came back as a normal end of turn, so
 * without this an Agent that did no work looks like one that found nothing.
 */
export function assertProviderAnswered(text: string): void {
  if (text.trimEnd().endsWith(RETRIES_ENDED)) {
    throw new Error("the model provider failed and its retries ran out")
  }
}
