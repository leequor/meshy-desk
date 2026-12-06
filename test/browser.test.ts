import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "playwright-core"
import { openMeshySignIn } from "../src/meshy/browser.js"

test("Meshy sign-in uses the live homepage modal and leaves CAPTCHA and credential entry to the user", async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true })
  try {
    const page = await browser.newPage()
    const requests: string[] = []
    await page.route("**/*", async route => {
      requests.push(route.request().url())
      assert.equal(route.request().url(), "https://www.meshy.ai/")
      assert.equal(route.request().method(), "GET")
      await route.fulfill({ contentType: "text/html", body: '<button data-testid="header-login-btn" onclick="document.getElementById(\'login\').hidden=false">Log In</button><section id="login" hidden><input type="email"><p>Complete CAPTCHA normally</p></section>' })
    })
    await openMeshySignIn(page)
    assert.equal(await page.locator('input[type="email"]').isVisible(), true)
    assert.equal(await page.locator('input[type="email"]').inputValue(), "")
    assert.deepEqual(requests, ["https://www.meshy.ai/"])
    await page.unroute("**/*")
    await page.route("**/*", route => route.fulfill({ status: 503, contentType: "text/plain", body: "Unavailable" }))
    await assert.rejects(openMeshySignIn(page), /sign-in page could not load/)
  } finally { await browser.close() }
})
