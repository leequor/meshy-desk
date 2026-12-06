import { createHash, randomBytes, randomUUID } from "node:crypto"
import { Entry } from "@napi-rs/keyring"
import type { OAuthClientInformationFull, OAuthTokens, StoredOAuthClientInformation } from "@modelcontextprotocol/client"
import type { Cookie } from "playwright-core"

export interface AccountCredentials {
  tokens?: OAuthTokens
  client?: OAuthClientInformationFull
  verifier?: string
  state?: string
  stateExpiresAt?: number
  redirectUrl?: string
  issuer?: string
  resource?: string
  subject?: string
  identityToken?: string
  discovery?: unknown
  webCookies?: Cookie[]
}

export function identityBinding(credentials: AccountCredentials): Pick<AccountCredentials, "subject" | "identityToken"> {
  if (credentials.subject) return { subject: credentials.subject }
  const token = credentials.identityToken ?? credentials.tokens?.access_token
  return token ? { identityToken: token } : {}
}

export interface Vault {
  get(accountId: string): AccountCredentials
  set(accountId: string, credentials: AccountCredentials): void
  remove(accountId: string): void
  requestStateKey(): Uint8Array
  getClient(issuer: string): StoredOAuthClientInformation | undefined
  setClient(issuer: string, client: StoredOAuthClientInformation): void
  removeClient(issuer: string): void
}

export class WindowsVault implements Vault {
  private static readonly chunkLength = 900
  private static readonly format = "mesh-vault-v1"

  constructor(private readonly entryFor = (name: string) => new Entry(process.env.MESHY_DESK_VAULT_SERVICE || "Meshy Account Dashboard", name)) {}

  get(accountId: string): AccountCredentials {
    const value = this.readRecord(`account-${accountId}`)
    return value ? JSON.parse(value) as AccountCredentials : {}
  }

  set(accountId: string, credentials: AccountCredentials): void {
    this.writeRecord(`account-${accountId}`, JSON.stringify(credentials))
  }

  remove(accountId: string): void {
    this.deleteRecord(`account-${accountId}`)
  }

  requestStateKey(): Uint8Array {
    const entry = this.entryFor("request-state-signing-key")
    const existing = entry.getSecret()
    if (existing) {
      if (existing.length !== 32) throw new Error("Stored OAuth state-signing key is invalid")
      return Uint8Array.from(existing)
    }
    const key = randomBytes(32)
    entry.setSecret(key)
    return key
  }

  getClient(issuer: string): StoredOAuthClientInformation | undefined {
    const value = this.readRecord(`oauth-client-${Buffer.from(issuer).toString("base64url")}`)
    return value ? JSON.parse(value) as StoredOAuthClientInformation : undefined
  }

  setClient(issuer: string, client: StoredOAuthClientInformation): void {
    this.writeRecord(`oauth-client-${Buffer.from(issuer).toString("base64url")}`, JSON.stringify(client))
  }

  removeClient(issuer: string): void {
    this.deleteRecord(`oauth-client-${Buffer.from(issuer).toString("base64url")}`)
  }

  private readRecord(key: string): string | undefined {
    const root = this.entryFor(key)
    const value = root.getPassword()
    if (!value) return undefined
    let manifest: Record<string, unknown>
    try { manifest = JSON.parse(value) as Record<string, unknown> } catch { return value }
    if (manifest.format !== WindowsVault.format) return value
    if (typeof manifest.generation !== "string" || !/^[a-f0-9]{32}$/.test(manifest.generation) ||
      !Number.isSafeInteger(manifest.parts) || (manifest.parts as number) < 1 || (manifest.parts as number) > 2048 ||
      typeof manifest.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
      throw new Error("Stored credential record is invalid")
    }
    const generation = manifest.generation
    let encoded = ""
    for (let index = 0; index < (manifest.parts as number); index++) {
      const part = this.entryFor(`${key}-${generation}-${index}`).getPassword()
      if (typeof part !== "string") throw new Error("Stored credential record is incomplete")
      encoded += part
    }
    const bytes = Buffer.from(encoded, "base64url")
    if (createHash("sha256").update(bytes).digest("hex") !== manifest.sha256) throw new Error("Stored credential record is corrupt")
    return bytes.toString("utf8")
  }

  private writeRecord(key: string, value: string): void {
    const old = this.readManifest(key)
    const generation = randomUUID().replaceAll("-", "")
    const encoded = Buffer.from(value, "utf8").toString("base64url")
    const parts = Array.from({ length: Math.ceil(encoded.length / WindowsVault.chunkLength) }, (_, index) =>
      encoded.slice(index * WindowsVault.chunkLength, (index + 1) * WindowsVault.chunkLength),
    )
    if (parts.length < 1 || parts.length > 2048) throw new Error("Credential record exceeds the supported size")
    const written: string[] = []
    try {
      parts.forEach((part, index) => {
        const partKey = `${key}-${generation}-${index}`
        this.entryFor(partKey).setPassword(part)
        written.push(partKey)
      })
      this.entryFor(key).setPassword(JSON.stringify({
        format: WindowsVault.format,
        generation,
        parts: parts.length,
        sha256: createHash("sha256").update(value, "utf8").digest("hex"),
      }))
    } catch (error) {
      try { this.deleteChunks(written) } catch (cleanupError) { throw new AggregateError([error, cleanupError], "Credential record could not be saved or cleaned up") }
      throw error
    }
    if (old) this.deleteManifestChunks(key, old)
  }

  private deleteRecord(key: string): void {
    const manifest = this.readManifest(key)
    const root = this.entryFor(key)
    if (root.getPassword() !== undefined) root.deleteCredential()
    if (manifest) this.deleteManifestChunks(key, manifest)
  }

  private readManifest(key: string): { generation: string; parts: number } | undefined {
    const value = this.entryFor(key).getPassword()
    if (!value) return undefined
    let candidate: Record<string, unknown>
    try { candidate = JSON.parse(value) as Record<string, unknown> } catch { return undefined }
    if (candidate.format !== WindowsVault.format) return undefined
    if (typeof candidate.generation !== "string" || !/^[a-f0-9]{32}$/.test(candidate.generation) ||
      !Number.isSafeInteger(candidate.parts) || (candidate.parts as number) < 1 || (candidate.parts as number) > 2048) {
      throw new Error("Stored credential record is invalid")
    }
    return { generation: candidate.generation, parts: candidate.parts as number }
  }

  private deleteManifestChunks(key: string, manifest: { generation: string; parts: number }): void {
    this.deleteChunks(Array.from({ length: manifest.parts }, (_, index) => `${key}-${manifest.generation}-${index}`))
  }

  private deleteChunks(keys: string[]): void {
    for (const key of keys) {
      const entry = this.entryFor(key)
      if (entry.getPassword() !== undefined) entry.deleteCredential()
    }
  }
}
