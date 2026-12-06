import assert from "node:assert/strict"
import { test } from "node:test"
import type { Entry } from "@napi-rs/keyring"
import { WindowsVault } from "../src/accounts/vault.js"

class MemoryEntry {
  static values = new Map<string, string | Uint8Array>()
  constructor(private readonly name: string) {}
  getPassword(): string | undefined { return MemoryEntry.values.get(this.name) as string | undefined }
  setPassword(value: string): void {
    if (Buffer.byteLength(value, "utf8") > 2560) throw new Error("credential blob exceeds 2560 bytes")
    MemoryEntry.values.set(this.name, value)
  }
  getSecret(): Uint8Array | undefined { return MemoryEntry.values.get(this.name) as Uint8Array | undefined }
  setSecret(value: Uint8Array): void { MemoryEntry.values.set(this.name, Uint8Array.from(value)) }
  deleteCredential(): void { MemoryEntry.values.delete(this.name) }
}

const vault = () => new WindowsVault((name) => new MemoryEntry(name) as unknown as Entry)

test("Windows vault chunks large credential records and reads them back intact", () => {
  MemoryEntry.values.clear()
  const store = vault()
  const credentials = {
    tokens: { access_token: "a".repeat(3000), token_type: "Bearer", refresh_token: "r".repeat(3000) },
    discovery: { authorizationServerUrl: "https://api.meshy.ai", detail: "d".repeat(5000) },
  }

  store.set("account-1", credentials)

  assert.deepEqual(store.get("account-1"), credentials)
  assert.ok([...MemoryEntry.values.values()].filter((value): value is string => typeof value === "string").every((value) => Buffer.byteLength(value) <= 2560))
})

test("a failed chunk write leaves the previously committed credential record readable", () => {
  MemoryEntry.values.clear()
  const store = vault()
  store.set("account-1", { tokens: { access_token: "original", token_type: "Bearer" } })
  const original = MemoryEntry.values
  let failWrites = false
  class FailEntry extends MemoryEntry {
    override setPassword(value: string): void {
      if (failWrites && this.nameForTest()) throw new Error("keyring write failed")
      super.setPassword(value)
    }
    private nameForTest(): boolean { return true }
  }
  const failingVault = new WindowsVault((name) => new FailEntry(name) as unknown as Entry)
  failWrites = true

  assert.throws(() => failingVault.set("account-1", { tokens: { access_token: "replacement".repeat(1200), token_type: "Bearer" } }), /keyring write failed/)
  assert.equal(vault().get("account-1").tokens?.access_token, "original")
  assert.equal(original, MemoryEntry.values)
})

test("the OAuth state-signing key must retain its full secret length", () => {
  MemoryEntry.values.clear()
  MemoryEntry.values.set("request-state-signing-key", Uint8Array.from([1, 2, 3]))
  assert.throws(() => vault().requestStateKey(), /signing key/i)
})
