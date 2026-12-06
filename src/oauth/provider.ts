import { UnauthorizedError } from "@modelcontextprotocol/client"
import { createPublicKey, verify, type JsonWebKey } from "node:crypto"
import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  OAuthTokens,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client"
import { identityBinding, type Vault } from "../accounts/vault.js"

export const MESHY_MCP_URL = "https://mcp.meshy.ai/mcp"
export const MESHY_ISSUER = "https://api.meshy.ai"
export const CALLBACK_PORT = 43173

// Identity binding only: an expired original token can still identify its signed subject.
export async function verifiedMeshySubject(accessToken: string, fetchFn: typeof fetch = fetch): Promise<string> {
  try {
    const parts = accessToken.split(".")
    if (parts.length !== 3) throw new Error("Invalid token")
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<string, unknown>
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>
    if (header.alg !== "RS256" || typeof header.kid !== "string" || claims.iss !== MESHY_ISSUER ||
      claims.aud !== MESHY_MCP_URL || typeof claims.sub !== "string" || !claims.sub) throw new Error("Unexpected identity")
    const response = await fetchFn(`${MESHY_ISSUER}/.well-known/jwks.json`, { redirect: "error", signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error("Signing keys unavailable")
    const jwks = await response.json() as { keys?: JsonWebKey[] }
    const key = Array.isArray(jwks.keys) ? jwks.keys.find((item) => item && item.kid === header.kid && item.kty === "RSA" &&
      (item.alg === undefined || item.alg === "RS256") && (item.use === undefined || item.use === "sig")) : undefined
    if (!key || !verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key, format: "jwk" }), Buffer.from(parts[2]!, "base64url"))) {
      throw new Error("Invalid identity signature")
    }
    return claims.sub
  } catch {
    throw new Error("Meshy account identity could not be verified. Reconnect with the original account and try again.")
  }
}

export class MeshyOAuthProvider implements OAuthClientProvider {
  pendingAuthorizationUrl?: URL

  constructor(
    readonly accountId: string,
    private readonly vault: Vault,
    readonly redirectUrl = `http://127.0.0.1:${CALLBACK_PORT}/oauth/callback`,
  ) {}

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "OpenCode 3D Account Manager",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }
  }

  state(): string {
    const credentials = this.vault.get(this.accountId)
    if (!credentials.state) throw new UnauthorizedError("Meshy sign-in is required for this account")
    return credentials.state
  }

  clientInformation(ctx?: OAuthClientInformationContext): StoredOAuthClientInformation | undefined {
    if (!ctx?.issuer) return undefined
    const client = this.vault.getClient(ctx.issuer)
    return client?.issuer === ctx.issuer ? client : undefined
  }

  saveClientInformation(client: StoredOAuthClientInformation, ctx?: OAuthClientInformationContext): void {
    if (!ctx?.issuer) throw new Error("OAuth issuer is missing")
    this.vault.setClient(ctx.issuer, { ...client, issuer: ctx.issuer })
  }

  tokens(ctx?: OAuthClientInformationContext): StoredOAuthTokens | undefined {
    const credentials = this.vault.get(this.accountId)
    const tokens = credentials.tokens as StoredOAuthTokens | undefined
    if (!tokens || credentials.resource !== MESHY_MCP_URL || !credentials.issuer || tokens.issuer !== credentials.issuer) return undefined
    return ctx && ctx.issuer !== credentials.issuer ? undefined : tokens
  }

  saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): void {
    if (!ctx?.issuer) throw new Error("OAuth issuer is missing")
    const credentials = this.vault.get(this.accountId)
    if (credentials.issuer !== ctx.issuer || credentials.resource !== MESHY_MCP_URL) throw new Error("OAuth credentials are not bound to this Meshy resource")
    this.vault.set(this.accountId, { ...credentials, tokens: { ...tokens, issuer: ctx.issuer } as OAuthTokens })
  }

  redirectToAuthorization(url: URL): void {
    if (url.protocol !== "https:" || url.hostname !== "www.meshy.ai" || url.pathname !== "/oauth/authorize" || url.username || url.password) {
      throw new Error("Meshy returned an unsafe authorization address")
    }
    url.searchParams.set("prompt", "select_account")
    this.pendingAuthorizationUrl = url
  }

  saveCodeVerifier(verifier: string): void {
    this.vault.set(this.accountId, { ...this.vault.get(this.accountId), verifier })
  }

  codeVerifier(): string {
    const verifier = this.vault.get(this.accountId).verifier
    if (!verifier) throw new Error("OAuth verifier is missing")
    return verifier
  }

  saveDiscoveryState(discovery: OAuthDiscoveryState): void {
    const issuer = discovery.authorizationServerMetadata?.issuer ?? discovery.authorizationServerUrl
    const resource = discovery.resourceMetadata?.resource
    if (!issuer || !resource || resource !== MESHY_MCP_URL) throw new Error("OAuth discovery did not identify the expected Meshy issuer and resource")
    let issuerUrl: URL
    try { issuerUrl = new URL(issuer) } catch { throw new Error("OAuth discovery returned an invalid issuer") }
    if (issuerUrl.protocol !== "https:" || issuerUrl.username || issuerUrl.password || issuerUrl.search || issuerUrl.hash) {
      throw new Error("OAuth discovery returned an invalid issuer")
    }
    if (issuer !== MESHY_ISSUER) throw new Error("OAuth discovery returned an unexpected Meshy issuer")
    if (discovery.authorizationServerMetadata?.issuer && discovery.authorizationServerMetadata.issuer !== issuer) {
      throw new Error("OAuth discovery issuer did not match its metadata")
    }
    const credentials = this.vault.get(this.accountId)
    if (credentials.issuer && credentials.issuer !== issuer) throw new Error("OAuth issuer changed during the connection")
    this.vault.set(this.accountId, { ...credentials, issuer, resource, discovery })
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    const credentials = this.vault.get(this.accountId)
    const discovery = credentials.discovery as OAuthDiscoveryState | undefined
    if (!discovery || !credentials.issuer || credentials.resource !== MESHY_MCP_URL) return undefined
    if ((discovery.authorizationServerMetadata?.issuer ?? discovery.authorizationServerUrl) !== credentials.issuer ||
      discovery.resourceMetadata?.resource !== credentials.resource) return undefined
    return discovery
  }

  async validateResourceURL(serverUrl: string | URL, resource?: string): Promise<URL> {
    const server = new URL(serverUrl)
    const requested = new URL(resource ?? serverUrl)
    if (server.href !== MESHY_MCP_URL || requested.href !== MESHY_MCP_URL) throw new Error("Unexpected Meshy resource URL")
    return requested
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    const credentials = this.vault.get(this.accountId)
    if (scope === "all") {
      const identity = identityBinding(credentials)
      if (Object.keys(identity).length) this.vault.set(this.accountId, identity)
      else this.vault.remove(this.accountId)
      return
    }
    if (scope === "client") {
      if (credentials.issuer) this.vault.removeClient(credentials.issuer)
      return
    }
    if (scope === "discovery") {
      const { discovery: _discovery, ...rest } = credentials
      this.vault.set(this.accountId, rest)
      return
    }
    const { [scope === "tokens" ? "tokens" : "verifier"]: _removed, ...rest } = credentials
    this.vault.set(this.accountId, { ...rest, ...identityBinding(credentials) })
  }

  authorizationServerUrl(): string | undefined {
    return this.vault.get(this.accountId).issuer
  }

  resourceUrl(): string | undefined {
    return this.vault.get(this.accountId).resource
  }
}
