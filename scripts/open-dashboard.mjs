import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"

try {
  const directory = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Meshy Account Dashboard")
  const service = JSON.parse(await readFile(join(directory, "service.json"), "utf8"))
  const url = new URL(service.url)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid local address")
  if (!Number.isSafeInteger(service.pid) || service.pid <= 0) throw new Error("Invalid service process")
  process.kill(service.pid, 0)
  const response = await fetch(url, { signal: AbortSignal.timeout(3000) })
  if (!response.ok || !(await response.text()).includes("Meshy Desk")) throw new Error("Dashboard is unavailable")
  console.log(`Meshy Desk: ${url.href}`)
  const browser = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url.href], { detached: true, windowsHide: true, stdio: "ignore" })
  browser.on("error", () => { console.error(`Open ${url.href} in your browser.`) })
  browser.unref()
} catch {
  console.error("Meshy Desk is not running. Open OpenCode, enable meshy-account-manager in /mcps, then try again.")
  process.exitCode = 1
}
