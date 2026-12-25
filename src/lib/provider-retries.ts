import { randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { AgentProvider } from "@aml-jsx/sdk"

/**
 * How long an Agent waits out a busy provider. pi gives up after 14 seconds by
 * default, but two reviews at once can use up an account's parallel requests
 * for minutes. These waits double from 2 seconds to a minute, about 6 minutes
 * in total, before the fallback model gets its turn.
 */
const PI_RETRY_SETTINGS = { enabled: true, maxRetries: 10, baseDelayMs: 2000, maxAgentDelayMs: 60_000 } as const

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
 * Wraps a provider so an Agent that had to retry fails unless pi recorded its
 * answer as finished.
 *
 * pi-acp reports a provider that never came back as a normal end of turn, and
 * prints the same words after a retry that worked and one that didn't. So the
 * text alone can't tell a complete answer from half of one, or from none.
 * `finished` asks pi's own log, where a random reference added to the prompt
 * identifies the Agent. A structured answer that fits its schema is complete.
 */
export function rejectUnfinishedAnswers(
  provider: AgentProvider,
  finished: (reference: string) => boolean
): AgentProvider {
  const supportsSandbox = provider.supportsSandbox?.bind(provider)
  return {
    name: provider.name,
    ...(provider.skillDiscovery ? { skillDiscovery: provider.skillDiscovery } : {}),
    ...(supportsSandbox ? { supportsSandbox } : {}),
    async run(request, context) {
      const reference = randomUUID()
      const prompt = `${request.prompt}\n\nLog reference, not part of the task: ${reference}`
      const response = await provider.run({ ...request, prompt }, context)
      if (response.structured === undefined && response.text.includes(RETRIES_ENDED) && !finished(reference)) {
        throw new Error("the model provider failed and its retries ran out")
      }
      return response
    }
  }
}
