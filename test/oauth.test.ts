import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { UnauthorizedError } from "@modelcontextprotocol/client"
import { MeshyOAuthProvider, MESHY_MCP_URL, verifiedMeshySubject } from "../src/oauth/provider.js"
import type { AccountCredentials, Vault } from "../src/accounts/vault.js"
import { AccountStore } from "../src/accounts/store.js"
import { MeshyDuplicateAccountError, OAuthManager, type OAuthManagerOptions } from "../src/oauth/manager.js"
import type { AuthOptions, AuthResult, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client"

const issuer = "https://api.meshy.ai"
const otherIssuer = "https://api.meshy.cn"
const signingKeys = generateKeyPairSync("rsa", { modulusLength: 2048 })
const publicJwk = { ...signingKeys.publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" }
const fetchJwks: typeof fetch = async () => new Response(JSON.stringify({ keys: [publicJwk] }))
function tokenFor(subject: string, extraClaims: Record<string, unknown> = {}, extraHeader: Record<string, unknown> = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: publicJwk.kid, ...extraHeader })).toString("base64url")
  const claims = Buffer.from(JSON.stringify({ iss: issuer, aud: MESHY_MCP_URL, sub: subject, ...extraClaims })).toString("base64url")
  const payload = `${header}.${claims}`
  return `${payload}.${sign("RSA-SHA256", Buffer.from(payload), signingKeys.privateKey).toString("base64url")}`
}
const testToken = tokenFor("test-user")

class MemoryVault implements Vault {
  credentials = new Map<string, AccountCredentials>()
  clients = new Map<string, StoredOAuthClientInformation>()
  get(id: string): AccountCredentials { return this.credentials.get(id) ?? {} }
  set(id: string, credentials: AccountCredentials): void { this.credentials.set(id, credentials) }
  remove(id: string): void { this.credentials.delete(id) }
  requestStateKey(): Uint8Array { return new Uint8Array(32).fill(7) }
  getClient(key: string): StoredOAuthClientInformation | undefined { return this.clients.get(key) }
  setClient(key: string, value: StoredOAuthClientInformation): void { this.clients.set(key, value) }
  removeClient(key: string): void { this.clients.delete(key) }
}

const makeManager = (directory: string, vault: MemoryVault, options: OAuthManagerOptions) =>
  new OAuthManager(new AccountStore(join(directory, "accounts.json")), vault, { fetchFn: fetchJwks, ...options })

function fakeAuth(options: { now: () => number; active?: { current: number; max: number }; subject?: (accountId: string) => string }): NonNullable<OAuthManagerOptions["authenticate"]> {
  return async (provider: OAuthClientProvider, authOptions: AuthOptions): Promise<AuthResult> => {
    if (!authOptions.authorizationCode) {
      if (options.active) {
        options.active.current++
        options.active.max = Math.max(options.active.max, options.active.current)
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      provider.saveDiscoveryState?.({
        authorizationServerUrl: issuer,
        authorizationServerMetadata: { issuer },
        resourceMetadata: { resource: MESHY_MCP_URL },
      } as OAuthDiscoveryState)
      provider.saveClientInformation?.({ client_id: "public-client", issuer }, { issuer })
      provider.saveCodeVerifier?.("pkce-verifier")
      const url = new URL("https://www.meshy.ai/oauth/authorize")
      url.searchParams.set("state", await provider.state!())
      url.searchParams.set("resource", MESHY_MCP_URL)
      url.searchParams.set("redirect_uri", String(provider.redirectUrl))
      await provider.redirectToAuthorization(url)
      if (options.active) options.active.current--
      return "REDIRECT"
    }
    const accessToken = options.subject ? tokenFor(options.subject((provider as MeshyOAuthProvider).accountId)) : testToken
    await provider.saveTokens?.({ access_token: accessToken, token_type: "Bearer", issuer } as StoredOAuthTokens, { issuer })
    return "AUTHORIZED"
  }
}

async function tempDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "meshy-oauth-"))
  try { return await operation(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

function callback(authorizationUrl: string, iss = issuer): URL {
  const state = new URL(authorizationUrl).searchParams.get("state")!
  const url = new URL("http://127.0.0.1:43173/oauth/callback")
  url.searchParams.set("code", "authorization-code")
  url.searchParams.set("state", state)
  url.searchParams.set("iss", iss)
  return url
}

test("every OAuth redirect asks Meshy to select the account", () => {
  const provider = new MeshyOAuthProvider("account-1", new MemoryVault())
  const authorization = new URL("https://www.meshy.ai/oauth/authorize?client_id=public-client")

  provider.redirectToAuthorization(authorization)

  assert.equal(provider.pendingAuthorizationUrl?.searchParams.get("prompt"), "select_account")
  assert.throws(() => provider.state(), UnauthorizedError, "interactive reauthorization after state consumption must be classified as an authentication failure")
})

test("resource validation accepts only the exact hosted MCP resource", async () => {
  const provider = new MeshyOAuthProvider("account-1", new MemoryVault())
  assert.equal((await provider.validateResourceURL(MESHY_MCP_URL)).href, MESHY_MCP_URL)
  await assert.rejects(provider.validateResourceURL("https://mcp.meshy.ai/other"), /resource/i)
  await assert.rejects(provider.validateResourceURL("https://mcp.meshy.cn/mcp"), /resource/i)
})

test("a delayed callback must reacquire a completed account lock", async () => tempDirectory(async (directory) => {
  const manager = makeManager(directory, new MemoryVault(), {})
  let trigger!: () => void
  let acquired!: () => void
  let release!: () => void
  const triggered = new Promise<void>((resolve) => { trigger = resolve })
  const ready = new Promise<void>((resolve) => { acquired = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  const events: string[] = []
  let late!: Promise<void>
  await manager.withAccountLock("account", async () => {
    late = triggered.then(() => manager.withAccountLock("account", async () => { events.push("late") }))
  })
  const busy = manager.withAccountLock("account", async () => { events.push("busy"); acquired(); await released; events.push("released") })
  await ready
  trigger()
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(events, ["busy"], "callbacks inherited from an expired lock must queue")
  } finally { release(); await Promise.all([busy, late]) }
  assert.deepEqual(events, ["busy", "released", "late"])
}))

test("stored access tokens are returned only for their recorded issuer and Meshy resource", () => {
  const vault = new MemoryVault()
  vault.set("account-1", {
    issuer,
    resource: MESHY_MCP_URL,
    tokens: { access_token: "private-token", token_type: "Bearer", issuer },
  } as AccountCredentials)
  const provider = new MeshyOAuthProvider("account-1", vault)

  assert.equal(provider.tokens({ issuer })?.access_token, "private-token")
  assert.equal(provider.tokens({ issuer: otherIssuer }), undefined)
})

test("discovery and saved client tokens stay bound to the expected issuer and resource", () => {
  const vault = new MemoryVault()
  const provider = new MeshyOAuthProvider("account-1", vault)
  assert.throws(() => provider.saveDiscoveryState({
    authorizationServerUrl: issuer,
    authorizationServerMetadata: { issuer },
    resourceMetadata: { resource: "https://mcp.meshy.ai/other" },
  } as OAuthDiscoveryState), /resource/i)
  provider.saveDiscoveryState({
    authorizationServerUrl: issuer,
    authorizationServerMetadata: { issuer },
    resourceMetadata: { resource: MESHY_MCP_URL },
  } as OAuthDiscoveryState)
  assert.throws(() => provider.saveTokens({ access_token: "wrong-server", token_type: "Bearer", issuer: otherIssuer }, { issuer: otherIssuer }), /bound/i)
  assert.equal(vault.get("account-1").tokens, undefined)
})

test("OAuth callback requires a matching issuer and consumes signed state once", async () => tempDirectory(async (directory) => {
  let now = 1_800_000_000_000
  const vault = new MemoryVault()
  const manager = makeManager(directory, vault, { authenticate: fakeAuth({ now: () => now }), now: () => now })
  const connection = await manager.beginConnect("Primary")
  const authorization = new URL(connection.authorizationUrl)
  assert.equal(authorization.searchParams.get("prompt"), "select_account")
  assert.equal(authorization.searchParams.get("resource"), MESHY_MCP_URL)
  assert.equal(authorization.searchParams.get("redirect_uri"), `http://127.0.0.1:43173/oauth/callback`)

  await assert.rejects(manager.finishConnect(callback(connection.authorizationUrl, otherIssuer)), /issuer/i)
  const tampered = callback(connection.authorizationUrl)
  tampered.searchParams.set("state", `${tampered.searchParams.get("state")}x`)
  await assert.rejects(manager.finishConnect(tampered), /state/i)
  assert.equal(await manager.finishConnect(callback(connection.authorizationUrl)), connection.accountId)
  await assert.rejects(manager.finishConnect(callback(connection.authorizationUrl)), /state|expired|pending/i)
  assert.equal(vault.get(connection.accountId).tokens?.access_token, testToken)
}))

test("expired OAuth state is rejected before token exchange", async () => tempDirectory(async (directory) => {
  let now = 1_800_000_000_000
  const vault = new MemoryVault()
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const manager = new OAuthManager(accounts, vault, { authenticate: fakeAuth({ now: () => now }), fetchFn: fetchJwks, now: () => now })
  const connection = await manager.beginConnect("Primary")
  now += 11 * 60_000
  await assert.rejects(manager.finishConnect(callback(connection.authorizationUrl)), /expired/i)
  assert.equal(vault.get(connection.accountId).state, undefined)
  assert.equal((await accounts.list()).find((account) => account.id === connection.accountId)?.status, "reauth_required")
}))

test("canceled authorization consumes state and restores reconnectable account health", async () => tempDirectory(async (directory) => {
  const vault = new MemoryVault()
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const manager = new OAuthManager(accounts, vault, { authenticate: fakeAuth({ now: Date.now }), fetchFn: fetchJwks, now: Date.now })
  const connection = await manager.beginConnect("Primary")
  const cancel = new URL(callback(connection.authorizationUrl).href)
  cancel.searchParams.delete("code")
  cancel.searchParams.delete("iss")
  cancel.searchParams.set("error", "access_denied")

  await assert.rejects(manager.finishConnect(cancel), /canceled/i)
  assert.equal(vault.get(connection.accountId).state, undefined)
  assert.equal((await accounts.list()).find((account) => account.id === connection.accountId)?.status, "reauth_required")
}))

test("different alias labels cannot connect the same signed Meshy subject twice", async () => tempDirectory(async (directory) => {
  const vault = new MemoryVault(), accounts = new AccountStore(join(directory, "accounts.json"))
  let subject = "test-user"
  const manager = new OAuthManager(accounts, vault, { authenticate: fakeAuth({ now: Date.now, subject: () => subject }), fetchFn: fetchJwks })
  const first = await manager.beginConnect("artist+one@example.com")
  await manager.finishConnect(callback(first.authorizationUrl))
  await accounts.update(first.accountId, { balance: 100, balanceUpdatedAt: new Date().toISOString() })
  await accounts.saveTask({ id: "owned-task", accountId: first.accountId, requestId: "owned-request", promptHash: "hash", status: "SUCCEEDED", createdAt: new Date().toISOString() })
  const originalCredentials = structuredClone(vault.get(first.accountId)), originalAccount = (await accounts.list())[0]
  const second = await manager.beginConnect("artist+another@example.com")
  await accounts.saveTask({ id: "pending-task", accountId: second.accountId, requestId: "pending-request", promptHash: "hash", status: "SUCCEEDED", createdAt: new Date().toISOString() })
  const tasks = await accounts.tasks()

  await assert.rejects(manager.finishConnect(callback(second.authorizationUrl)), (error: unknown) => {
    assert.ok(error instanceof MeshyDuplicateAccountError)
    assert.equal(error.existingAccountId, first.accountId)
    assert.match(error.message, /already connected/i)
    return true
  })
  assert.deepEqual(vault.get(first.accountId), originalCredentials)
  assert.deepEqual((await accounts.list()).find(account => account.id === first.accountId), originalAccount)
  assert.deepEqual(await accounts.tasks(), tasks)
  const pending = (await accounts.list()).find(account => account.id === second.accountId)
  assert.equal(pending?.status, "reauth_required")
  assert.equal(pending?.label, "artist+another@example.com")
  assert.equal(vault.get(second.accountId).tokens, undefined)
  assert.equal(vault.get(second.accountId).state, undefined)
  assert.throws(() => manager.provider(second.accountId), UnauthorizedError)
  subject = "different-user"
  const recovery = await manager.reconnect(second.accountId)
  assert.equal(await manager.finishConnect(callback(recovery.authorizationUrl)), second.accountId)
  assert.equal(vault.get(second.accountId).subject, subject)
  assert.deepEqual(vault.get(first.accountId), originalCredentials)
  assert.deepEqual(await accounts.tasks(), tasks)
}))

test("identical alias labels can connect distinct signed subjects and reconnect their own rows", async () => tempDirectory(async (directory) => {
  const vault = new MemoryVault(), accounts = new AccountStore(join(directory, "accounts.json"))
  const manager = new OAuthManager(accounts, vault, { authenticate: fakeAuth({ now: Date.now, subject: id => id }), fetchFn: fetchJwks })
  const first = await manager.beginConnect("artist+same@example.com"), second = await manager.beginConnect("artist+same@example.com")
  await manager.finishConnect(callback(first.authorizationUrl))
  await manager.finishConnect(callback(second.authorizationUrl))
  const firstCredentials = structuredClone(vault.get(first.accountId)), secondCredentials = structuredClone(vault.get(second.accountId))
  const reconnect = await manager.reconnect(first.accountId)
  assert.equal(await manager.finishConnect(callback(reconnect.authorizationUrl)), first.accountId)
  assert.deepEqual(vault.get(first.accountId), firstCredentials)
  assert.deepEqual(vault.get(second.accountId), secondCredentials)
  assert.equal((await accounts.list()).filter(account => account.status === "connected").length, 2)
}))

test("legacy token proofs and signed-out identities still prevent duplicate Meshy subjects", async () => {
  for (const binding of ["tokens", "identityToken", "subject"]) await tempDirectory(async directory => {
    const vault = new MemoryVault(), accounts = new AccountStore(join(directory, "accounts.json"))
    const options = { authenticate: fakeAuth({ now: Date.now }), fetchFn: fetchJwks }
    const manager = new OAuthManager(accounts, vault, options)
    const first = await manager.beginConnect("artist+original@example.com")
    await manager.finishConnect(callback(first.authorizationUrl))
    if (binding !== "subject") {
      const { subject: _subject, ...legacy } = vault.get(first.accountId)
      vault.set(first.accountId, legacy)
    }
    if (binding !== "tokens") await manager.revoke(first.accountId)
    const originalCredentials = structuredClone(vault.get(first.accountId))
    const restarted = new OAuthManager(accounts, vault, options), second = await restarted.beginConnect("artist+duplicate@example.com")
    await assert.rejects(restarted.finishConnect(callback(second.authorizationUrl)), MeshyDuplicateAccountError)
    assert.deepEqual(vault.get(first.accountId), originalCredentials, binding)
    assert.equal(vault.get(second.accountId).tokens, undefined)
  })
})

test("simultaneous OAuth callbacks serialize signed identity verification and publish a subject once", async () => tempDirectory(async (directory) => {
  const vault = new MemoryVault(), accounts = new AccountStore(join(directory, "accounts.json"))
  let verifying!: () => void, release!: () => void, consumed!: () => void, exchanges = 0
  const ready = new Promise<void>(resolve => { verifying = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  const secondConsumed = new Promise<void>(resolve => { consumed = resolve })
  const authenticate = fakeAuth({ now: Date.now })
  const manager = new OAuthManager(accounts, vault, {
    authenticate: async (provider, options) => { if (options.authorizationCode) exchanges++; return authenticate(provider, options) },
    fetchFn: async (...args) => { if (exchanges === 1) { verifying(); await gate } return fetchJwks(...args) },
  })
  const first = await manager.beginConnect("artist+first@example.com"), second = await manager.beginConnect("artist+second@example.com")
  const set = vault.set.bind(vault)
  vault.set = (id, credentials) => { set(id, credentials); if (id === second.accountId && !credentials.state) consumed() }
  const firstResult = manager.finishConnect(callback(first.authorizationUrl))
  await ready
  const results = Promise.allSettled([firstResult, manager.finishConnect(callback(second.authorizationUrl))])
  try {
    await secondConsumed
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(exchanges, 1, "the issuer lock must stay held while verifying and claiming the signed subject")
  } finally { release(); await results }
  const outcomes = await results
  assert.equal(outcomes[0]!.status, "fulfilled")
  assert.ok(outcomes[1]!.status === "rejected" && outcomes[1]!.reason instanceof MeshyDuplicateAccountError)
  assert.equal((await accounts.list()).filter(account => account.status === "connected").length, 1)
  assert.equal(vault.get(first.accountId).subject, "test-user")
  assert.equal(vault.get(second.accountId).tokens, undefined)
}))

test("reconnect keeps the original account and serializes OAuth registration for the issuer", async () => tempDirectory(async (directory) => {
  const active = { current: 0, max: 0 }
  const vault = new MemoryVault()
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const manager = new OAuthManager(accounts, vault, { authenticate: fakeAuth({ now: Date.now, active, subject: id => id }), fetchFn: fetchJwks, now: Date.now })
  const [first, second] = await Promise.all([manager.beginConnect("Primary"), manager.beginConnect("Backup")])
  assert.equal(active.max, 1)
  await manager.finishConnect(callback(first.authorizationUrl))
  await manager.finishConnect(callback(second.authorizationUrl))
  const before = (await accounts.list()).find((account) => account.id === first.accountId)
  await accounts.saveTask({ id: "task-1", accountId: first.accountId, requestId: "request-1", promptHash: "hash", status: "SUCCEEDED", createdAt: new Date().toISOString() })

  const reconnect = await manager.reconnect(first.accountId)
  assert.equal(reconnect.accountId, first.accountId)
  assert.equal(new URL(reconnect.authorizationUrl).searchParams.get("prompt"), "select_account")
  await manager.finishConnect(callback(reconnect.authorizationUrl))
  const after = (await accounts.list()).find((account) => account.id === first.accountId)
  assert.equal(after?.id, before?.id)
  assert.equal((await accounts.tasks()).find((task) => task.id === "task-1")?.accountId, first.accountId)
  assert.equal(await manager.withAccountLock(first.accountId, () => manager.withAccountLock(first.accountId, async () => "reentrant")), "reentrant")

  await accounts.saveTask({ id: "task-2", accountId: first.accountId, requestId: "request-2", promptHash: "hash", status: "IN_PROGRESS", createdAt: new Date().toISOString() })
  await assert.rejects(manager.remove(first.accountId), /unfinished task/i)
  assert.equal(vault.get(first.accountId).tokens?.access_token, tokenFor(first.accountId))
  await accounts.saveTask({ id: "task-2", accountId: first.accountId, requestId: "request-2", promptHash: "hash", status: "SUCCEEDED", createdAt: new Date().toISOString() })
  await accounts.saveOperation({ id: "operation-1", accountId: first.accountId, requestId: "operation-1", kind: "preview", promptHash: "hash", credits: 15, status: "uncertain", createdAt: new Date().toISOString() })
  await assert.rejects(manager.remove(first.accountId), /unresolved operation/i)
  await accounts.removeOperation("operation-1")
  await manager.remove(first.accountId)
  assert.equal((await accounts.list()).some((account) => account.id === first.accountId), false)
  assert.deepEqual(vault.get(first.accountId), {})
}))

test("concurrent calls see persisted token rotation once and locks are reentrant", async () => tempDirectory(async (directory) => {
  const vault = new MemoryVault()
  const manager = makeManager(directory, vault, {})
  let rotations = 0
  const run = () => manager.withAccountLock("account", async () => {
    if (!vault.get("account").tokens) {
      rotations++
      await new Promise<void>((resolve) => setImmediate(resolve))
      vault.set("account", { tokens: { access_token: "rotated-fake-token", token_type: "Bearer" } })
    }
    return manager.withAccountLock("account", async () => vault.get("account").tokens?.access_token)
  })
  assert.deepEqual(await Promise.all([run(), run()]), ["rotated-fake-token", "rotated-fake-token"])
  assert.equal(rotations, 1)
  await assert.rejects(manager.withAccountLock("account", async () => { throw new Error("fake failure") }), /fake failure/)
  assert.equal(await run(), "rotated-fake-token", "a failed operation must release the lock")
}))

test("reconnect rejects a different Meshy login and preserves the original credentials and tasks", async () => tempDirectory(async (directory) => {
  const vault = new MemoryVault()
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const originalToken = tokenFor("original-user")
  let accessToken = originalToken
  let keysUnavailable = false
  const authenticate = fakeAuth({ now: Date.now })
  const options: OAuthManagerOptions = { fetchFn: (...args) => keysUnavailable ? Promise.resolve(new Response("unavailable", { status: 503 })) : fetchJwks(...args), authenticate: async (provider, authOptions) => {
    const id = (provider as MeshyOAuthProvider).accountId
    const persistedToken = vault.get(id).tokens?.access_token
    const result = await authenticate(provider, authOptions)
    if (authOptions.authorizationCode) await provider.saveTokens({ access_token: accessToken, token_type: "Bearer", issuer }, { issuer })
    if (authOptions.authorizationCode) assert.equal(vault.get(id).tokens?.access_token === persistedToken, true, "replacement credentials must stay in memory until signed identity verification succeeds")
    return result
  } }
  const manager = new OAuthManager(accounts, vault, options)
  const connection = await manager.beginConnect("2")
  await manager.finishConnect(callback(connection.authorizationUrl))
  await accounts.saveTask({ id: "owned-task", accountId: connection.accountId, requestId: "original-request", promptHash: "hash", status: "SUCCEEDED", createdAt: new Date().toISOString() })
  const { subject: _subject, ...legacyCredentials } = vault.get(connection.accountId)
  vault.set(connection.accountId, legacyCredentials)
  accessToken = tokenFor("different-user")
  const restarted = new OAuthManager(accounts, vault, options)
  const reconnect = await restarted.reconnect(connection.accountId)
  assert.equal(vault.get(connection.accountId).subject, "original-user", "legacy credentials must bind before a reconnect can replace tokens")
  await assert.rejects(restarted.finishConnect(callback(reconnect.authorizationUrl)), /different account|original account/i)
  assert.equal(vault.get(connection.accountId).tokens?.access_token === originalToken, true, "wrong-account reconnect must retain the original credentials")
  assert.equal(vault.get(connection.accountId).state, undefined)
  assert.equal((await accounts.list())[0]?.status, "connected")
  assert.equal((await accounts.tasks())[0]?.accountId, connection.accountId)
  accessToken = originalToken
  const correct = await restarted.reconnect(connection.accountId)
  assert.equal(await restarted.finishConnect(callback(correct.authorizationUrl)), connection.accountId)
  const unavailable = await restarted.reconnect(connection.accountId)
  keysUnavailable = true
  await assert.rejects(restarted.finishConnect(callback(unavailable.authorizationUrl)), /could not be verified/)
  assert.equal(vault.get(connection.accountId).tokens?.access_token === originalToken, true, "a signing-key outage must preserve the original credentials")
  assert.equal(vault.get(connection.accountId).state, undefined)
  keysUnavailable = false
  for (const invalidate of [
    () => restarted.markReauthRequired(connection.accountId),
    () => restarted.revoke(connection.accountId),
    async () => restarted.provider(connection.accountId).invalidateCredentials("all"),
    async () => restarted.provider(connection.accountId).invalidateCredentials("tokens"),
  ]) {
    const { subject: _subject, ...legacyCredentials } = vault.get(connection.accountId)
    vault.set(connection.accountId, legacyCredentials)
    await invalidate()
    assert.equal(vault.get(connection.accountId).identityToken === originalToken, true, "legacy invalidation must retain proof of the original identity")
    assert.equal(vault.get(connection.accountId).tokens, undefined)
    accessToken = tokenFor("different-user")
    const wrong = await restarted.reconnect(connection.accountId)
    assert.equal(vault.get(connection.accountId).subject, "original-user")
    assert.equal(vault.get(connection.accountId).identityToken, undefined)
    await assert.rejects(restarted.finishConnect(callback(wrong.authorizationUrl)), /different account|original account/i)
    assert.equal(vault.get(connection.accountId).tokens, undefined)
    accessToken = originalToken
    const restored = await restarted.reconnect(connection.accountId)
    assert.equal(await restarted.finishConnect(callback(restored.authorizationUrl)), connection.accountId)
  }
  assert.equal((await accounts.tasks())[0]?.accountId, connection.accountId)
}))

test("Meshy identity verifies the signature, issuer and resource before binding", async () => {
  const fetchKeys: typeof fetch = async (url, options) => {
    assert.equal(String(url), "https://api.meshy.ai/.well-known/jwks.json")
    assert.equal(options?.redirect, "error")
    assert.equal(options?.headers, undefined, "public signing keys must not receive credentials")
    return fetchJwks(url, options)
  }
  assert.equal(await verifiedMeshySubject(tokenFor("original-user", { exp: 1 }), fetchKeys), "original-user", "an expired token may identify its original account but is never used here to authorize a request")
  const tampered = testToken.split(".")
  tampered[1] = Buffer.from(JSON.stringify({ iss: issuer, aud: MESHY_MCP_URL, sub: "different-user" })).toString("base64url")
  for (const token of [
    tampered.join("."), tokenFor("user", { iss: otherIssuer }), tokenFor("user", { aud: "https://foreign.example" }),
    tokenFor("user", {}, { alg: "HS256" }), tokenFor("user", {}, { kid: "unknown-key" }), "invalid-token",
  ]) {
    await assert.rejects(verifiedMeshySubject(token, fetchKeys), /identity could not be verified/)
  }
  await assert.rejects(verifiedMeshySubject(testToken, async () => new Response("unavailable", { status: 503 })), /identity could not be verified/)
})
