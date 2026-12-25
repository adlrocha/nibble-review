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
/** What pi-acp prints before each retry. */
const RETRY = /Retrying \(attempt (\d+)\/(\d+), waiting [\d.]+s\)\.\.\./gu

/**
 * Fails when an Agent's answer ends where its retries did, without an answer in between.
 *
 * pi-acp reports a provider that never came back as a normal end of turn, so
 * without this an Agent that did no work looks like one that found nothing.
 * It prints the same words after a retry that worked, but then the answer sits
 * between the last retry and them. Text after the very last allowed retry may
 * be the start of an answer that broke off, so that still counts as a failure.
 */
export function assertProviderAnswered(text: string): void {
  const ended = text.trimEnd()
  if (!ended.endsWith(RETRIES_ENDED)) {
    return
  }
  const last = [...ended.matchAll(RETRY)].at(-1)
  const answer = last ? ended.slice(last.index + last[0].length, -RETRIES_ENDED.length).trim() : ""
  if (!last || !answer || last[1] === last[2]) {
    throw new Error("the model provider failed and its retries ran out")
  }
}
