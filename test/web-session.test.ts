import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import test from "node:test"
import { verifiedWebSubject, readWebAuth, WEB_ISSUER, MeshyWebSessions } from "../src/meshy/web-session.js"
import type { Vault, AccountCredentials } from "../src/accounts/vault.js"

test("web identity requires the pinned issuer, audience, signature, expiry and cookie chunks", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const key = { ...pair.publicKey.export({ format: "jwk" }), kid: "test", alg: "ES256", use: "sig" }
  const now = 1_796_480_000_000
  const token = (claims = {}) => {
    const body = [Buffer.from(JSON.stringify({ alg: "ES256", kid: "test" })).toString("base64url"), Buffer.from(JSON.stringify({ sub: "subject", iss: WEB_ISSUER, aud: "authenticated", exp: now / 1000 + 300, ...claims })).toString("base64url")].join(".")
    return `${body}.${sign("sha256", Buffer.from(body), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`
  }
  const fetchFn: typeof fetch = async (url) => { assert.equal(String(url), `${WEB_ISSUER}/.well-known/jwks.json`); return Response.json({ keys: [key] }) }
  assert.equal(await verifiedWebSubject(token(), fetchFn, now), "subject")
  for (const claims of [{ iss: "https://foreign.example" }, { aud: "foreign" }, { exp: now / 1000 - 1 }]) await assert.rejects(verifiedWebSubject(token(claims), fetchFn, now), /verified/)
  await assert.rejects(verifiedWebSubject(`${token().slice(0, -10)}AAAAAAAAAA`, fetchFn, now), /verified/)
  const auth = { access_token: token(), refresh_token: "test-refresh", expires_at: now / 1000 + 300 }
  const encoded = `base64-${Buffer.from(JSON.stringify(auth)).toString("base64url")}`
  const cookie = (name: string, value: string) => ({ name, value, domain: ".meshy.ai", path: "/", expires: -1, secure: true, httpOnly: false, sameSite: "Lax" as const })
  assert.deepEqual(readWebAuth([cookie("sb-auth-auth-token.1", encoded.slice(100)), cookie("sb-auth-auth-token.0", encoded.slice(0, 100))]), auth)
  assert.throws(() => readWebAuth([cookie("sb-auth-auth-token.1", encoded)]), /session/)
})

test("session import rejects a signed foreign account and preserves matched auth/device cookies through refresh", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const body = [Buffer.from(JSON.stringify({ alg: "ES256", kid: "key" })).toString("base64url"), Buffer.from(JSON.stringify({ iss: WEB_ISSUER, aud: "authenticated", sub: "right-owner", exp: Date.now() / 1000 + 300 })).toString("base64url")].join(".")
  const access_token = `${body}.${sign("sha256", Buffer.from(body), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`
  const cookies = [{ name: "sb-auth-auth-token", value: `base64-${Buffer.from(JSON.stringify({ access_token, refresh_token: "test-refresh", expires_at: Date.now() / 1000 + 300 })).toString("base64url")}`, domain: ".meshy.ai", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" as const }]
  let credentials: AccountCredentials = { subject: "wrong-owner", tokens: { access_token: "unchanged-oauth", token_type: "Bearer" } }
  const vault = { get: () => credentials, set: (_id: string, value: AccountCredentials) => { credentials = structuredClone(value) } } as unknown as Vault
  const fetchFn: typeof fetch = async () => Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "key" }] })
  const sessions = new MeshyWebSessions(vault, fetchFn)
  await assert.rejects(sessions.import("account", cookies), /different account/)
  assert.equal(credentials.webCookies, undefined)
  credentials.subject = "right-owner"
  await sessions.import("account", cookies)
  assert.equal(credentials.tokens?.access_token, "unchanged-oauth")
  assert.equal(new MeshyWebSessions(vault, fetchFn).has("account"), true)
  assert.equal(await sessions.token("account"), access_token)
  for (const change of [{ domain: ".foreign.example" }, { name: "tracking" }, { secure: false }]) await assert.rejects(sessions.import("account", [{ ...cookies[0], ...change }]))

  const device = { ...cookies[0]!, name: "meshy_device_id", value: "browser-device-fixture", secure: false }
  await sessions.import("account", [device, ...cookies])
  assert.deepEqual(vault.get("account").webCookies?.find(cookie => cookie.name === device.name), { ...device, secure: true })
  assert.equal(await new MeshyWebSessions(vault, fetchFn).token("account"), access_token)
  for (const change of [{ domain: ".foreign.example" }, { value: "invalid\r\ndevice" }]) await assert.rejects(sessions.import("account", [{ ...device, ...change }, ...cookies]))
  await assert.rejects(sessions.import("account", [device, device, ...cookies]), /device/)
  await sessions.import("account", cookies)
  await assert.rejects(sessions.withViewer("account", async () => { throw new Error("A legacy cookie-only session must not open a browser") }), /Connect Agent.*device/)

  let release!: () => void
  let started!: () => void
  const arrived = new Promise<void>((resolve) => { started = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const delayed: typeof fetch = async (...params) => { started(); await gate; return fetchFn(...params) }
  const pending = new MeshyWebSessions(vault, delayed).import("account", cookies)
  await arrived
  credentials = { subject: "right-owner" }
  release()
  await assert.rejects(pending, /sign-in changed/)
  assert.equal(credentials.webCookies, undefined, "a delayed import must not restore signed-out credentials")

  credentials = { subject: "right-owner", tokens: { access_token: "oauth", token_type: "Bearer" }, webCookies: cookies }
  let queued: Promise<unknown> = Promise.resolve()
  let insideLock = false
  let refreshes = 0
  const locked = new MeshyWebSessions(vault, async (url, init) => {
    assert.equal(insideLock, true)
    if (String(url).includes("grant_type=refresh_token")) {
      assert.equal(String(url), "https://auth.meshy.ai/auth/v1/token?grant_type=refresh_token")
      assert.deepEqual(JSON.parse(String(init?.body)), { refresh_token: "test-refresh" })
      refreshes++
      return Response.json({ access_token, refresh_token: "rotated-refresh" })
    }
    return fetchFn(url, init)
  }, { withAccountLock: <T>(_id: string, operation: () => Promise<T>): Promise<T> => {
    const current = queued.then(async () => { insideLock = true; try { return await operation() } finally { insideLock = false } })
    queued = current.catch(() => undefined)
    return current
  } })
  credentials.webCookies = [{ ...device, secure: true }, { ...cookies[0]!, value: `base64-${Buffer.from(JSON.stringify({ access_token, refresh_token: "test-refresh", expires_at: Date.now() / 1000 - 1 })).toString("base64url")}` }]
  assert.deepEqual(await Promise.all([locked.token("account"), locked.token("account")]), [access_token, access_token])
  assert.equal(refreshes, 1, "concurrent capability requests must share the saved refresh result")
  assert.equal(readWebAuth(credentials.webCookies!).refresh_token, "rotated-refresh")
  assert.deepEqual(credentials.webCookies?.find(cookie => cookie.name === device.name), { ...device, secure: true }, "refresh must keep the original browser device")
  assert.equal(await new MeshyWebSessions(vault, fetchFn).token("account"), access_token, "rotated credentials survive a new service instance")
})
