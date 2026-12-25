import { spawnSync } from "node:child_process"

import type { ReviewDiff } from "./review-diff.js"

/** The base branch commits a merge or rebase brought into the change since its last review. */
export type BaseUpdate = { from: string; to: string; files: string[] }

/** What an Agent needs to check whether a base update affects the change. */
export type BaseUpdateEvidence = {
  diff: string
  /** Files both the base branch and the change edited. */
  sharedFiles: string[]
  /** Names whose definition or body the base branch changed and the change mentions. */
  sharedNames: string[]
}

/** Keep a personal git configuration from changing the diff text that is parsed. */
export const PLAIN_DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv"] as const

/** Enough names to steer the Agent without flooding its prompt; it can search for the rest. */
const MAX_SHARED_NAMES = 100

/** Only these are never read at run time. Other Markdown may be an Agent's instructions, and MDX runs code. */
const DOCUMENTATION = /(?:^|\/)docs\/.*\.(?:md|txt)$|(?:^|\/)(?:README|CHANGELOG|LICENSE)(?:\.(?:md|txt))?$/iu
const DEFINITION =
  /\b(?:function|const|let|var|class|interface|type|enum|def|fn|func|struct|trait|table|view|procedure)\s+[`"']?([A-Za-z_$][\w$]{2,})/giu
const NAME = /[A-Za-z_$][\w$]{2,}/gu

/** Whether a base update can change how the program behaves. Lockfiles count; documentation doesn't. */
export function bringsCode(update: BaseUpdate | null): update is BaseUpdate {
  return update !== null && update.files.some(file => !DOCUMENTATION.test(file))
}

/** Names defined on a changed line, or named by a hunk header as the function around the change. */
function changedDefinitions(diff: string): Set<string> {
  const names = new Set<string>()
  for (const line of diff.split("\n")) {
    const header = /^@@ [^@]* @@ (.*)$/u.exec(line)?.[1]
    const changed = /^[+-](?!\+\+ |-- )(.*)$/u.exec(line)?.[1]
    const text = header ?? changed
    if (text !== undefined) {
      for (const [, name] of text.matchAll(DEFINITION)) {
        if (name) {
          names.add(name)
        }
      }
    }
  }
  return names
}

/** Names on the lines a diff changes or shows around them. */
function mentionedNames(diff: string): Set<string> {
  const code = diff.split("\n").filter(line => /^[+ -](?!\+\+ |-- )/u.test(line))
  return new Set(code.join("\n").match(NAME) ?? [])
}

/** Reads what the base branch changed and where it meets the change, or throws when git can't. */
export function readBaseUpdate(workspace: string, update: BaseUpdate, change: ReviewDiff): BaseUpdateEvidence {
  const result = spawnSync("git", ["diff", ...PLAIN_DIFF_FLAGS, "--find-renames", update.from, update.to], {
    cwd: workspace,
    encoding: "utf8",
    maxBuffer: 200 * 1024 * 1024
  })
  if (result.status !== 0) {
    throw new Error(`cannot read what the base branch brought in: ${result.error?.message ?? result.stderr.trim()}`)
  }
  // Unfiltered: a lockfile or binary change can break the change too.
  const diff = result.stdout
  const changedFiles = new Set([...change.files.map(file => file.path), ...change.ignoredFiles])
  const mentioned = mentionedNames(change.text)
  return {
    diff,
    sharedFiles: update.files.filter(file => changedFiles.has(file)),
    sharedNames: [...changedDefinitions(diff)].filter(name => mentioned.has(name)).slice(0, MAX_SHARED_NAMES)
  }
}
