import { pathToFileURL } from "node:url"
import { homedir } from "node:os"
import { join } from "node:path"
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { AccountStore } from "./accounts/store.js"
import { WindowsVault } from "./accounts/vault.js"
import { startDashboard } from "./dashboard/http.js"
import { GenerationPlanner } from "./generation/planner.js"
import { MeshyRemote } from "./meshy/remote.js"
import { createMcpServer } from "./mcp/tools.js"
import { OAuthManager } from "./oauth/manager.js"
import { MeshyRouter } from "./generation/router.js"
import { MeshyWebSessions } from "./meshy/web-session.js"
import { MeshyWebAgent } from "./meshy/web-agent.js"
import { MeshyDownloads } from "./meshy/downloads.js"
import { MeshyViewerExport, convertLocalGlb } from "./meshy/viewer-export.js"

export async function main(): Promise<void> {
  if (process.platform !== "win32") throw new Error("Meshy Desk currently requires Windows")
  const offline = process.env.MESHY_DESK_OFFLINE_CHECK === "1"
  const dataDirectory = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Meshy Account Dashboard")
  const accounts = new AccountStore(join(dataDirectory, "accounts.json"))
  const vault = new WindowsVault()
  const oauth: OAuthManager = new OAuthManager(accounts, vault, { onDisconnect: (id) => web.cancel(id) })
  const remote = new MeshyRemote(oauth)
  const planner = new GenerationPlanner(accounts, oauth, remote)
  const web = new MeshyWebSessions(vault, fetch, oauth)
  const router = new MeshyRouter(accounts, oauth, remote, Date.now, new MeshyWebAgent(accounts, web, remote))
  const viewer = new MeshyViewerExport(web)
  const downloads = new MeshyDownloads(join(dataDirectory, "downloads.json"), join(homedir(), "Downloads", "Meshy Desk"), accounts, router, fetch, Date.now, (taskId, accountId, folder, metadata) => viewer.save(taskId, accountId, folder, metadata), convertLocalGlb)
  // The fixed callback listener is also the cross-process exclusion: bind it before touching credentials.
  const dashboard = await startDashboard({ accounts, oauth, remote, web, downloads, refreshTasks: async () => {
    const tasks = (await accounts.tasks()).filter((task) => !["SUCCEEDED", "FAILED", "CANCELED"].includes(task.status))
    const results = await Promise.allSettled(tasks.map((task) => router.read("get_task", { task_id: task.id })))
    if (results.some((result) => result.status === "rejected")) throw new Error("Some task statuses could not refresh. Check the originating account's sign-in.")
  } }, offline ? { callbackPort: 0 } : {})
  const descriptor = join(dataDirectory, "service.json")
  let mcp: { close(): Promise<void> } | undefined
  let shuttingDown: Promise<void> | undefined
  const shutdown = (): Promise<void> => shuttingDown ??= (async () => {
    await downloads.close()
    await Promise.allSettled([dashboard.close(), mcp?.close(), web.close()])
    try {
      const saved = JSON.parse(await readFile(descriptor, "utf8")) as { pid?: number }
      if (saved.pid === process.pid) await unlink(descriptor)
    } catch { /* The descriptor is only a convenience for opening the browser. */ }
  })()
  try {
    const services = { accounts, oauth, remote, planner, router, downloads, dashboardUrl: dashboard.url, signingKey: vault.requestStateKey() }
    const { serveStdio } = await import("@modelcontextprotocol/server/stdio")
    mcp = serveStdio(() => createMcpServer(services), {
      onerror: () => console.error("Meshy Desk MCP connection error."),
    })
    await mkdir(dataDirectory, { recursive: true })
    const temporary = `${descriptor}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify({ pid: process.pid, url: dashboard.url, version: "0.1.0" }), { mode: 0o600 })
    await rename(temporary, descriptor)
    // The integration checker exercises local endpoints without polling accounts or exporting queued jobs.
    if (offline) await downloads.snapshot()
    else await downloads.start()
  } catch (cause) {
    await shutdown()
    throw cause
  }
  console.error(`Meshy Desk dashboard: ${dashboard.url}`)
  const close = () => { void shutdown() }
  process.stdin.once("end", close)
  process.once("SIGINT", close)
  process.once("SIGTERM", close)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Meshy Desk could not start. Check that callback port 43173 is free and Windows Credential Manager is available.")
    process.exitCode = 1
  })
}
