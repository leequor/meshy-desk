import { AsyncLocalStorage } from "node:async_hooks"
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { auth, UnauthorizedError } from "@modelcontextprotocol/client"
import type { AuthOptions, AuthResult, OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/client"
import type { Account, TaskRecord } from "../accounts/types.js"
import type { AccountStore } from "../accounts/store.js"
import { identityBinding, type Vault } from "../accounts/vault.js"
import { CALLBACK_PORT, MESHY_ISSUER, MESHY_MCP_URL, MeshyOAuthProvider, verifiedMeshySubject } from "./provider.js"

const STATE_LIFETIME_MS = 10 * 60_000
const TERMINAL_TASKS = new Set(["SUCCEEDED", "FAILED", "CANCELED"])

export interface OAuthManagerOptions {
  authenticate?: (provider: OAuthClientProvider, options: AuthOptions) => Promise<AuthResult>
  fetchFn?: typeof fetch
  now?: () => number
  onDisconnect?: (accountId: string) => Promise<void>
}

interface OAuthState {
  accountId: string
  nonce: string
  expiresAt: number
  resource: string
}

export class MeshyAccountMismatchError extends Error {
  constructor() { super("Meshy sign-in used a different account. Reconnect with the original account, or use Connect account to add another.") }
}

export class MeshyDuplicateAccountError extends Error {
  constructor(readonly existingAccountId: string) { super("This Meshy account is already connected. Reconnect its existing entry, or select a different Meshy account.") }
}

export class OAuthManager {
  private readonly providers = new Map<string, MeshyOAuthProvider>()
  private readonly locked = new Map<string, Promise<unknown>>()
  private readonly issuerLocked = new Map<string, Promise<unknown>>()
  private readonly heldLocks = new AsyncLocalStorage<Map<string, { active: boolean }>>()
  private readonly authenticate: (provider: OAuthClientProvider, options: AuthOptions) => Promise<AuthResult>
  private readonly now: () => number
  private readonly fetchFn: typeof fetch
  private readonly onDisconnect?: OAuthManagerOptions["onDisconnect"]

  constructor(private readonly accounts: AccountStore, private readonly vault: Vault, options: OAuthManagerOptions = {}) {
    this.authenticate = options.authenticate ?? auth
    this.now = options.now ?? Date.now
    this.fetchFn = options.fetchFn ?? fetch
    this.onDisconnect = options.onDisconnect
  }

  async beginConnect(label: string): Promise<{ accountId: string; authorizationUrl: string }> {
    const account = await this.accounts.add(label)
    return this.withAccountLock(account.id, () => this.beginAuthorization(account, false))
  }

  async reconnect(accountId: string): Promise<{ accountId: string; authorizationUrl: string }> {
    const account = (await this.accounts.list()).find((item) => item.id === accountId)
    if (!account) throw new Error("Account not found")
    return this.withAccountLock(accountId, () => this.beginAuthorization(account, true))
  }

  private async beginAuthorization(account: Account, reconnect: boolean): Promise<{ accountId: string; authorizationUrl: string }> {
    const provider = new MeshyOAuthProvider(account.id, this.vault)
    const credentials = this.vault.get(account.id)
    const identityToken = credentials.identityToken ?? credentials.tokens?.access_token
    const subject = credentials.subject ?? (reconnect && identityToken ? await verifiedMeshySubject(identityToken, this.fetchFn) : undefined)
    const { identityToken: _identityToken, ...currentCredentials } = credentials
    const expiresAt = this.now() + STATE_LIFETIME_MS
    const state = this.createState(account.id, expiresAt)
    this.vault.set(account.id, {
      ...currentCredentials,
      ...(subject ? { subject } : {}),
      state,
      stateExpiresAt: expiresAt,
      resource: MESHY_MCP_URL,
      redirectUrl: provider.redirectUrl,
    })
    this.providers.set(account.id, provider)
    await this.accounts.update(account.id, { status: "connecting" })

    try {
      const result = await this.withIssuerLock(MESHY_ISSUER, () => this.authenticate(provider, {
        serverUrl: MESHY_MCP_URL,
        ...(reconnect ? { forceReauthorization: true } : {}),
      }))
      const authorizationUrl = provider.pendingAuthorizationUrl
      if (result !== "REDIRECT" || !authorizationUrl || authorizationUrl.searchParams.get("prompt") !== "select_account") {
        throw new Error("Meshy did not start account selection")
      }
      this.vault.set(account.id, { ...this.vault.get(account.id), redirectUrl: provider.redirectUrl })
      return { accountId: account.id, authorizationUrl: authorizationUrl.href }
    } catch {
      const current = this.vault.get(account.id)
      const { state: _state, stateExpiresAt: _expiresAt, verifier: _verifier, ...withoutPendingFlow } = current
      this.vault.set(account.id, withoutPendingFlow)
      await this.accounts.update(account.id, { status: reconnect && current.tokens ? "connected" : "reauth_required" })
      throw new Error("Meshy sign-in could not be started. Check your connection and try again.")
    }
  }

  async finishConnect(callback: URL): Promise<string> {
    if (callback.protocol !== "http:" || callback.hostname !== "127.0.0.1" || callback.port !== String(CALLBACK_PORT) ||
      callback.pathname !== "/oauth/callback" || callback.username || callback.password || callback.hash) {
      throw new Error("Invalid OAuth callback address")
    }
    if (callback.searchParams.getAll("state").length !== 1 || callback.searchParams.getAll("code").length > 1 ||
      callback.searchParams.getAll("iss").length > 1 || callback.searchParams.getAll("error").length > 1) {
      throw new Error("OAuth callback is missing required parameters")
    }
    const state = callback.searchParams.get("state")
    const code = callback.searchParams.get("code")
    const receivedIssuer = callback.searchParams.get("iss")
    if (!state) throw new Error("OAuth callback is missing its signed state")
    const payload = this.verifyState(state)
    if (!payload) throw new Error("OAuth state was invalid")
    if (payload.expiresAt <= this.now()) {
      await this.expirePendingState(payload, state)
      throw new Error("OAuth state expired; reconnect this account")
    }
    if (payload.resource !== MESHY_MCP_URL) throw new Error("OAuth state was not issued for the Meshy resource")

    const account = (await this.accounts.list()).find((item) => item.id === payload.accountId)
    if (!account) throw new Error("OAuth state did not match a pending account connection")
    return this.withAccountLock(account.id, async () => {
      const credentials = this.vault.get(account.id)
      if (credentials.state !== state || credentials.stateExpiresAt !== payload.expiresAt || credentials.resource !== payload.resource) {
        throw new Error("OAuth state expired, was already used, or did not match this account")
      }
      if (callback.searchParams.has("error")) {
        const { state: _state, stateExpiresAt: _expiresAt, verifier: _verifier, ...withoutPendingFlow } = credentials
        this.vault.set(account.id, withoutPendingFlow)
        await this.accounts.update(account.id, { status: credentials.tokens ? "connected" : "reauth_required" })
        throw new Error("Meshy sign-in was canceled or could not be completed")
      }
      if (!code || !receivedIssuer) throw new Error("OAuth callback is missing required parameters")
      if (!credentials.issuer || credentials.issuer !== receivedIssuer) throw new Error("OAuth callback issuer did not match the discovered issuer")
      if (credentials.issuer !== MESHY_ISSUER) throw new Error("OAuth issuer is not the configured Meshy authorization server")
      if (credentials.redirectUrl !== `http://127.0.0.1:${CALLBACK_PORT}/oauth/callback`) throw new Error("OAuth callback URI did not match")

      const { state: _state, stateExpiresAt: _expiresAt, ...withoutState } = credentials
      this.vault.set(account.id, withoutState)
      const { state: _oldState, stateExpiresAt: _oldExpiresAt, verifier: _oldVerifier, ...previous } = credentials
      let staged = withoutState
      const pendingVault: Vault = {
        get: (id) => id === account.id ? staged : this.vault.get(id),
        set: (id, value) => { if (id === account.id) staged = value; else this.vault.set(id, value) },
        remove: (id) => { if (id === account.id) staged = {}; else this.vault.remove(id) },
        requestStateKey: () => this.vault.requestStateKey(),
        getClient: (issuer) => this.vault.getClient(issuer),
        setClient: (issuer, client) => this.vault.setClient(issuer, client),
        removeClient: (issuer) => this.vault.removeClient(issuer),
      }
      const provider = new MeshyOAuthProvider(account.id, pendingVault)
      try {
        return await this.withIssuerLock(credentials.issuer, async () => {
          const result = await this.authenticate(provider, {
            serverUrl: MESHY_MCP_URL,
            authorizationCode: code,
            iss: receivedIssuer,
          })
          if (result !== "AUTHORIZED" || !provider.tokens({ issuer: receivedIssuer })) throw new Error("Meshy did not return credentials for this resource")
          const connected = staged
          const subject = await verifiedMeshySubject(connected.tokens!.access_token, this.fetchFn)
          if (credentials.subject && credentials.subject !== subject) {
            throw new MeshyAccountMismatchError()
          }
          for (const other of await this.accounts.list()) {
            if (other.id === account.id) continue
            const identity = identityBinding(this.vault.get(other.id))
            const otherSubject = identity.subject ?? (identity.identityToken ? await verifiedMeshySubject(identity.identityToken, this.fetchFn) : undefined)
            if (otherSubject === subject) throw new MeshyDuplicateAccountError(other.id)
          }
          const { verifier: _verifier, ...stored } = connected
          this.vault.set(account.id, { ...stored, subject })
          this.providers.delete(account.id)
          await this.accounts.update(account.id, { status: "connected" })
          return account.id
        })
      } catch (cause) {
        this.vault.set(account.id, previous)
        await this.accounts.update(account.id, { status: previous.tokens ? "connected" : "reauth_required" })
        if (cause instanceof MeshyAccountMismatchError || cause instanceof MeshyDuplicateAccountError) throw cause
        throw new Error("Meshy sign-in could not be verified. Reconnect this account and try again.")
      }
    })
  }

  provider(accountId: string): MeshyOAuthProvider {
    const credentials = this.vault.get(accountId)
    if (!credentials.tokens || !credentials.issuer || credentials.resource !== MESHY_MCP_URL || credentials.tokens.issuer !== credentials.issuer) {
      throw new UnauthorizedError("Meshy sign-in is required for this account")
    }
    let provider = this.providers.get(accountId)
    if (!provider) {
      provider = new MeshyOAuthProvider(accountId, this.vault)
      this.providers.set(accountId, provider)
    }
    return provider
  }

  async markReauthRequired(accountId: string): Promise<void> {
    const credentials = this.vault.get(accountId)
    if (credentials.tokens) {
      const { tokens: _tokens, ...withoutTokens } = credentials
      this.vault.set(accountId, { ...withoutTokens, ...identityBinding(credentials) })
    }
    await this.accounts.update(accountId, { status: "reauth_required", balance: undefined, balanceUpdatedAt: undefined })
  }

  /** Local-only sign-out. Revoke this client remotely in Meshy Settings → Profile → Authorized apps. */
  async revoke(accountId: string): Promise<void> {
    await this.withAccountLock(accountId, async () => {
      await this.onDisconnect?.(accountId)
      const identity = identityBinding(this.vault.get(accountId))
      if (Object.keys(identity).length) this.vault.set(accountId, identity)
      else this.vault.remove(accountId)
      this.providers.delete(accountId)
      await this.accounts.update(accountId, { status: "reauth_required", balance: undefined, balanceUpdatedAt: undefined })
    })
  }

  /** Removes local credentials only; remote authorization remains in Meshy Authorized apps until revoked there. */
  async remove(accountId: string): Promise<void> {
    await this.withAccountLock(accountId, async () => {
      const tasks = await this.accounts.tasks()
      if (tasks.some((task: TaskRecord) => task.accountId === accountId && !TERMINAL_TASKS.has(task.status.toUpperCase()))) {
        throw new Error("Account has an unfinished task")
      }
      const operations = await this.accounts.operations()
      if (operations.some((operation) => operation.accountId === accountId)) throw new Error("Account has an unresolved operation")
      await this.onDisconnect?.(accountId)
      await this.accounts.remove(accountId)
      this.vault.remove(accountId)
      this.providers.delete(accountId)
    })
  }

  async withAccountLock<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    const inherited = this.heldLocks.getStore()
    if (inherited?.get(accountId)?.active) return operation()
    const held = new Map(inherited ?? [])
    const lease = { active: false }
    held.set(accountId, lease)
    const previous = this.locked.get(accountId) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(() => this.heldLocks.run(held, async () => {
      lease.active = true
      try { return await operation() } finally { lease.active = false }
    }))
    this.locked.set(accountId, current)
    try {
      return await current
    } finally {
      if (this.locked.get(accountId) === current) this.locked.delete(accountId)
    }
  }

  private async withIssuerLock<T>(issuer: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.issuerLocked.get(issuer) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)
    this.issuerLocked.set(issuer, current)
    try {
      return await current
    } finally {
      if (this.issuerLocked.get(issuer) === current) this.issuerLocked.delete(issuer)
    }
  }

  private async expirePendingState(payload: OAuthState, state: string): Promise<void> {
    const account = (await this.accounts.list()).find((item) => item.id === payload.accountId)
    if (!account) return
    await this.withAccountLock(account.id, async () => {
      const credentials = this.vault.get(account.id)
      if (credentials.state !== state || credentials.stateExpiresAt !== payload.expiresAt) return
      const { state: _state, stateExpiresAt: _expiresAt, verifier: _verifier, ...withoutPendingFlow } = credentials
      this.vault.set(account.id, withoutPendingFlow)
      await this.accounts.update(account.id, { status: credentials.tokens ? "connected" : "reauth_required" })
    })
  }

  private createState(accountId: string, expiresAt: number): string {
    const payload: OAuthState = { accountId, nonce: randomBytes(32).toString("base64url"), expiresAt, resource: MESHY_MCP_URL }
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url")
    const signature = createHmac("sha256", this.vault.requestStateKey()).update(encoded).digest("base64url")
    return `${encoded}.${signature}`
  }

  private verifyState(value: string): OAuthState | undefined {
    const [encoded, signature, ...extra] = value.split(".")
    if (!encoded || !signature || extra.length) return undefined
    let received: Buffer
    try { received = Buffer.from(signature, "base64url") } catch { return undefined }
    const expected = createHmac("sha256", this.vault.requestStateKey()).update(encoded).digest()
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return undefined
    let payload: OAuthState
    try { payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as OAuthState } catch { return undefined }
    if (typeof payload.accountId !== "string" || typeof payload.nonce !== "string" || !Number.isSafeInteger(payload.expiresAt) || typeof payload.resource !== "string") return undefined
    return payload
  }
}

export function newRequestId(): string {
  return randomUUID()
}

export { CALLBACK_PORT }
