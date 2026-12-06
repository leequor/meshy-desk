import { createPublicKey, verify, type JsonWebKey } from "node:crypto"
import type { Cookie, Page } from "playwright-core"
import { z } from "zod"
import type { Vault } from "../accounts/vault.js"
import type { OAuthManager } from "../oauth/manager.js"
import { MeshyRemoteError } from "./remote.js"
import { openMeshyBrowser, openMeshySignIn, type MeshyBrowserWindow } from "./browser.js"

export const WEB_ISSUER = "https://ynfreclsxfgqnvgfpxcc.supabase.co/auth/v1"
const WEBSITE = "https://www.meshy.ai"
// Meshy's public browser client configuration, observed in its production bundle on 2026-12-05.
const WEB_AUTH_URL = "https://auth.meshy.ai/auth/v1/token?grant_type=refresh_token"
const WEB_PUBLIC_KEY = "sb_publishable_gfUUxuyyMMJx5iftx019bA_isFf64px"
const authName = /^sb-auth-auth-token(?:\.\d+)?$/
const deviceName = "meshy_device_id"
const authSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_at: z.number().finite() }).passthrough()
const cookieSchema = z.object({ name: z.string().regex(authName), value: z.string().min(1).max(12_000), domain: z.enum([".meshy.ai", "www.meshy.ai", ".www.meshy.ai"]), path: z.literal("/"), expires: z.number().finite(), httpOnly: z.boolean(), secure: z.literal(true), sameSite: z.enum(["Strict", "Lax", "None"]) })
// Meshy's viewer sends this browser identity as X-Device-Id; auth cookies alone get signed out.
const deviceCookieSchema = cookieSchema.extend({ name: z.literal(deviceName), value: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), secure: z.boolean() })

export function readWebAuth(cookies: Cookie[]): z.infer<typeof authSchema> {
  try {
    const parts = cookies.filter((c) => authName.test(c.name)).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))
    if (!parts.length || parts.length > 8 || parts.some((c, i) => c.name !== (parts.length === 1 && !c.name.endsWith(".0") ? "sb-auth-auth-token" : `sb-auth-auth-token.${i}`))) throw new Error()
    let text = decodeURIComponent(parts.map((c) => c.value).join(""))
    if (text.startsWith("base64-")) text = Buffer.from(text.slice(7), "base64url").toString("utf8")
    return authSchema.parse(JSON.parse(text))
  } catch { throw new Error("A complete Meshy web session is required") }
}

export async function verifiedWebSubject(token: string, fetchFn: typeof fetch = fetch, now = Date.now()): Promise<string> {
  try {
    const parts = token.split(".")
    if (parts.length !== 3) throw new Error()
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString()) as Record<string, unknown>
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString()) as Record<string, unknown>
    if (header.alg !== "ES256" || typeof header.kid !== "string" || claims.iss !== WEB_ISSUER || claims.aud !== "authenticated" || typeof claims.sub !== "string" || !claims.sub || typeof claims.exp !== "number" || claims.exp * 1000 <= now) throw new Error()
    const response = await fetchFn(`${WEB_ISSUER}/.well-known/jwks.json`, { redirect: "error", signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error()
    const jwks = await response.json() as { keys?: JsonWebKey[] }
    const key = jwks.keys?.find((k) => k.kid === header.kid && k.kty === "EC" && k.crv === "P-256" && (!k.alg || k.alg === "ES256") && (!k.use || k.use === "sig"))
    if (!key || !verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key: createPublicKey({ key, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2]!, "base64url"))) throw new Error()
    return claims.sub
  } catch { throw new Error("Meshy web account identity could not be verified") }
}

export class MeshyWebSessions {
  private readonly browsers = new Map<string, MeshyBrowserWindow>()
  private readonly viewers = new Map<string, MeshyBrowserWindow>()

  constructor(private readonly vault: Vault, private readonly fetchFn: typeof fetch = fetch, private readonly oauth?: Pick<OAuthManager, "withAccountLock">) {}

  has(accountId: string): boolean { return !!this.vault.get(accountId).webCookies?.some(cookie => authName.test(cookie.name)) }

  async import(accountId: string, input: unknown): Promise<void> {
    return this.lock(accountId, () => this.save(accountId, input))
  }

  private async save(accountId: string, input: unknown): Promise<void> {
    const original = this.vault.get(accountId)
    if (!original.tokens) throw new MeshyRemoteError("unavailable", "Connect the Meshy OAuth account before linking its Agent session")
    const cookies = z.array(z.union([cookieSchema, deviceCookieSchema])).min(1).max(9).parse(input).map(cookie => ({ ...cookie, secure: true }))
    if (cookies.filter(cookie => cookie.name === deviceName).length > 1) throw new Error("A single Meshy browser device cookie is required")
    const subject = await verifiedWebSubject(readWebAuth(cookies).access_token, this.fetchFn)
    const credentials = this.vault.get(accountId)
    if (!credentials.tokens || credentials.tokens.access_token !== original.tokens.access_token) throw new MeshyRemoteError("unavailable", "Meshy sign-in changed while linking the Agent session; connect it again")
    if (!credentials.subject || credentials.subject !== subject) throw new MeshyRemoteError("rejected", "The web session belongs to a different account. Sign in with this account's original identity.")
    this.vault.set(accountId, { ...credentials, webCookies: cookies })
  }

  async token(accountId: string): Promise<string> {
    return this.lock(accountId, () => this.readToken(accountId))
  }

  private async readToken(accountId: string): Promise<string> {
    let cookies = this.vault.get(accountId).webCookies
    if (!cookies) throw new MeshyRemoteError("unavailable", "Connect this account's Agent session in Meshy Desk first")
    const auth = readWebAuth(cookies)
    if (auth.expires_at * 1000 <= Date.now() + 60_000) {
      try {
        const response = await this.fetchFn(WEB_AUTH_URL, { method: "POST", headers: { apikey: WEB_PUBLIC_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ refresh_token: auth.refresh_token }), redirect: "error", signal: AbortSignal.timeout(15_000) })
        if (!response.ok) throw new Error()
        const value = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1) }).passthrough().parse(await response.json())
        await verifiedWebSubject(value.access_token, this.fetchFn)
        const claims = JSON.parse(Buffer.from(value.access_token.split(".")[1]!, "base64url").toString()) as { exp: number }
        const encoded = `base64-${Buffer.from(JSON.stringify({ ...auth, ...value, expires_at: claims.exp })).toString("base64url")}`
        const base = cookies.find(cookie => authName.test(cookie.name))!
        const count = Math.ceil(encoded.length / 3180)
        await this.save(accountId, [...cookies.filter(cookie => cookie.name === deviceName), ...Array.from({ length: count }, (_, index) => ({ ...base, name: count === 1 ? "sb-auth-auth-token" : `sb-auth-auth-token.${index}`, value: encoded.slice(index * 3180, (index + 1) * 3180), expires: base.expires === -1 ? -1 : Math.max(base.expires, Date.now() / 1000 + 30 * 86400) }))])
        cookies = this.vault.get(accountId).webCookies!
      } catch { throw new MeshyRemoteError("unavailable", "Meshy web sign-in needs reconnecting; no generation was submitted") }
    }
    const token = readWebAuth(cookies).access_token
    if (await verifiedWebSubject(token, this.fetchFn) !== this.vault.get(accountId).subject) throw new MeshyRemoteError("rejected", "Meshy web account identity changed; reconnect the original account")
    return token
  }

  async connect(accountId: string): Promise<void> {
    if (!this.vault.get(accountId).subject || !this.vault.get(accountId).tokens) throw new Error("Connect the Meshy OAuth account first")
    if (this.browsers.has(accountId)) return
    const browser = await openMeshyBrowser()
    this.browsers.set(accountId, browser)
    const { context, page } = browser
    let checking = false
    const timer = setInterval(() => {
      if (checking) return
      checking = true
      void (async () => {
        const cookies = (await context.cookies(WEBSITE)).filter((c) => authName.test(c.name) || c.name === deviceName)
        if (!cookies.some(cookie => authName.test(cookie.name)) || !cookies.some(cookie => cookie.name === deviceName)) return
        try { await this.import(accountId, cookies) } catch { return }
        await browser.close()
      })().catch(() => undefined).finally(() => { checking = false })
    }, 2000)
    timer.unref()
    const expiry = setTimeout(() => { void browser.close() }, 20 * 60_000)
    expiry.unref()
    browser.onClose(() => { clearInterval(timer); clearTimeout(expiry); this.browsers.delete(accountId) })
    try { await openMeshySignIn(page) }
    catch { await browser.close(); throw new Error("Meshy web sign-in could not open") }
  }

  async withViewer<T>(accountId: string, operation: (page: Page) => Promise<T>): Promise<T> {
    if (!this.vault.get(accountId).webCookies?.some(cookie => cookie.name === deviceName)) throw new Error("Reconnect this account with Connect Agent to save its browser device session before viewer capture")
    await this.token(accountId)
    const credentials = this.vault.get(accountId)
    if (!credentials.webCookies?.length || this.viewers.has(accountId)) throw new Error("This account's model viewer is unavailable or already open")
    const browser = await openMeshyBrowser()
    this.viewers.set(accountId, browser)
    try {
      const current = this.vault.get(accountId)
      if (!current.tokens || current.subject !== credentials.subject) throw new Error("Meshy sign-in changed before opening its model viewer")
      const { context, page } = browser
      await context.addCookies(credentials.webCookies)
      return await operation(page)
    } finally { this.viewers.delete(accountId); await browser.close().catch(() => undefined) }
  }

  async close(): Promise<void> { await Promise.allSettled([...this.browsers.values(), ...this.viewers.values()].map((browser) => browser.close())) }

  async cancel(accountId: string): Promise<void> { await Promise.allSettled([this.browsers.get(accountId)?.close(), this.viewers.get(accountId)?.close()]) }

  private lock<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    return this.oauth ? this.oauth.withAccountLock(accountId, operation) : operation()
  }
}
