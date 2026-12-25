import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * How long an Agent waits out a busy provider. pi gives up after 14 seconds by
 * default, but two reviews at once can use up an account's parallel requests
 * for minutes. These waits double from 2 seconds to a minute, about 4 minutes
 * in total, before the fallback model gets its turn.
 */
const PI_RETRY_SETTINGS = { enabled: true, maxRetries: 8, baseDelayMs: 2000, maxAgentDelayMs: 60_000 } as const

/**
 * Adds the retry policy to the settings AML wrote for one pi process. AML has
 * no option for it and creates the file itself, so only pi's launcher can.
 */
export function writeRetrySettings(agentDirectory: string): void {
  const path = join(agentDirectory, "settings.json")
  const settings: unknown = JSON.parse(readFileSync(path, "utf8"))
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new Error(`${path} is not a settings object`)
  }
  writeFileSync(path, `${JSON.stringify({ ...settings, retry: PI_RETRY_SETTINGS }, null, 2)}\n`)
}

/** What pi-acp prints when it stops retrying, whether or not a retry worked. */
const RETRIES_ENDED = "Retry finished, resuming."

/**
 * Fails when an Agent had to retry and pi never recorded a finished answer.
 *
 * pi-acp reports a provider that never came back as a normal end of turn, and
 * prints the same words after a retry that worked and one that didn't. So the
 * text alone can't tell a complete answer from half of one, or from none.
 * `finishedAnswers` are the ones pi's own session logs say were completed.
 */
export function assertProviderAnswered(text: string, finishedAnswers: () => readonly string[]): void {
  if (!text.includes(RETRIES_ENDED)) {
    return
  }
  const trimmed = text.trimEnd()
  const answer = trimmed.endsWith(RETRIES_ENDED) ? trimmed.slice(0, -RETRIES_ENDED.length).trimEnd() : trimmed
  if (!finishedAnswers().some(finished => answer.endsWith(finished))) {
    throw new Error("the model provider failed and its retries ran out")
  }
}
