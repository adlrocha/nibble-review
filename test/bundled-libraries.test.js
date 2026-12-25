import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

test("a pi update makes someone recheck the libraries inside its bundle", () => {
  const { dependencies } = JSON.parse(
    readFileSync(new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url), "utf8")
  )
  // npm overrides and npm audit don't see the copies pi's bundle carries. semver
  // 7.8.5 has a known advisory; FUTURE.md says why it is accepted for now.
  assert.deepEqual(
    { minimatch: dependencies.minimatch, semver: dependencies.semver },
    { minimatch: "11.0.13", semver: "7.8.5" },
    "pi's bundled libraries changed: check them for advisories, then update this test and FUTURE.md"
  )
})
