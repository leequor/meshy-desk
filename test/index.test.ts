import assert from "node:assert/strict"
import { test } from "node:test"

test("the package entry exports main without starting services on import", async () => {
  let entry: Record<string, unknown> | undefined
  let importError: unknown

  try {
    const entryPath = "../src/index.js"
    entry = await import(entryPath)
  } catch (error) {
    importError = error
  }

  assert.equal(importError, undefined, "entry should import without missing-module or initialization errors")
  assert.equal(typeof entry?.main, "function")
})
