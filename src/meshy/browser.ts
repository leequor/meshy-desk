import { spawn } from "node:child_process"
import { access, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"

export interface MeshyBrowserWindow {
  context: BrowserContext
  page: Page
  close(): Promise<void>
  onClose(listener: () => void): void
}

export async function openMeshyBrowser(): Promise<MeshyBrowserWindow> {
  const candidates = [
    join(process.env.PROGRAMFILES || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
    join(process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)", "Google/Chrome/Application/chrome.exe"),
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe")] : []),
  ]
  let executable: string | undefined
  for (const path of candidates) { try { await access(path); executable = path; break } catch {} }
  if (!executable) throw new Error("Install Google Chrome before connecting a Meshy website session")
  const profile = await mkdtemp(join(tmpdir(), "meshy-browser-"))
  // Use Chrome's normal launch settings for the user's CAPTCHA and OAuth flow.
  // A separate temporary profile keeps this account apart from personal browser sessions.
  const processHandle = spawn(executable, [
    `--user-data-dir=${profile}`, "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
    "--no-first-run", "--no-default-browser-check", "about:blank",
  ], { stdio: "ignore", windowsHide: false })
  let browser: Browser | undefined, startupError: Error | undefined, closed = false
  processHandle.once("error", error => { startupError = error })
  const exited = new Promise<void>(resolve => processHandle.once("exit", () => { closed = true; resolve() }))
  const listeners = new Set<() => void>()
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    closed = true
    try {
      const context = browser?.contexts()[0], page = context?.pages()[0]
      if (page) await context!.newCDPSession(page).then(session => session.send("Browser.close")).catch(() => undefined)
      await browser?.close().catch(() => undefined)
    } finally {
      if (processHandle.exitCode === null && !startupError) processHandle.kill()
      await Promise.race([exited, delay(1500)])
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => undefined)
      for (const listener of listeners) listener()
      listeners.clear()
    }
  })()
  try {
    let port: string | undefined
    for (let attempt = 0; attempt < 100 && !closed && !startupError; attempt++) {
      try { port = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]; break }
      catch { await delay(100) }
    }
    if (!port || !/^\d{1,5}$/.test(port) || Number(port) > 65535 || Number(port) < 1) throw new Error("Chrome did not open its local session connection")
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 })
    const context = browser.contexts()[0]
    if (!context) throw new Error("Chrome did not open a website session")
    const page = context.pages()[0] ?? await context.newPage()
    browser.once("disconnected", () => { void close() })
    processHandle.once("exit", () => { void close() })
    return { context, page, close, onClose: listener => { if (closed) listener(); else listeners.add(listener) } }
  } catch {
    await close()
    throw new Error("Meshy sign-in could not open in Chrome. Close its sign-in window and connect again.")
  }
}

export async function openMeshySignIn(page: Page): Promise<void> {
  const response = await page.goto("https://www.meshy.ai/", { waitUntil: "domcontentloaded", timeout: 30_000 })
  if (!response?.ok()) throw new Error("Meshy's sign-in page could not load; try connecting again")
  // The old /login route returns 404. Open the site's own modal to initialize hCaptcha.
  await page.getByTestId("header-login-btn").evaluate(button => {
    if (!(button instanceof HTMLButtonElement)) throw new Error("Meshy's Log In control changed; open Log In in this window")
    button.click()
  }, undefined, { timeout: 15_000 })
  await page.locator('input[type="email"]').waitFor({ state: "visible", timeout: 15_000 })
}
