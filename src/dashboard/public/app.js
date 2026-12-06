const accountList = document.querySelector("#account-list")
const taskList = document.querySelector("#task-list")
const toast = document.querySelector("#toast")
const downloadsEnabled = document.querySelector("#downloads-enabled")
const downloadDirectory = document.querySelector("#download-directory")
const captureDirectory = document.querySelector("#capture-directory")
const downloadSummary = document.querySelector("#download-summary")
let toastTimer
let busy = false
let accountSnapshot
let taskSnapshot
let downloadSnapshot
let signingInAccount
let actionFocus

async function api(path, options = {}) {
  const mutation = options.method && options.method !== "GET"
  let response
  try {
    response = await fetch(path, {
      ...options,
      ...(mutation ? { body: options.body ?? "{}" } : {}),
      headers: { ...(mutation ? { "Content-Type": "application/json" } : {}), ...options.headers },
      credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(45_000),
    })
  } catch (error) {
    throw new Error(error.name === "TimeoutError" ? "The request took too long. Check the account before retrying." : "The local dashboard is unavailable. Keep OpenCode open, then try again.")
  }
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}). Try again.`)
  return result
}

function notify(message, isError = false) {
  toast.textContent = message
  toast.classList.toggle("error", isError)
  toast.classList.add("show")
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => toast.classList.remove("show"), isError ? 8_000 : 4_500)
}

function setBusy(value) {
  if (value) actionFocus = { id: document.activeElement?.id, key: document.activeElement?.dataset.focus }
  busy = value
  document.querySelector("#activity").textContent = value ? "WORKING…" : "RUNNING LOCALLY"
  document.querySelectorAll("button, input").forEach((element) => {
    element.disabled = value || element.dataset.unavailable === "true"
  })
  document.querySelector("#connect-form").setAttribute("aria-busy", String(value))
  if (!value && actionFocus && document.activeElement === document.body) {
    const target = actionFocus.key ? [...document.querySelectorAll("[data-focus]")].find((element) => element.dataset.focus === actionFocus.key) : actionFocus.id ? document.getElementById(actionFocus.id) : undefined
    const focusTarget = target || document.querySelector("#account-label")
    focusTarget.focus({ preventScroll: true })
  }
}

function button(label, title, action, className = "", unavailable = false) {
  const element = document.createElement("button")
  element.type = "button"
  element.className = `icon-button ${className}`
  element.textContent = label
  element.title = title
  element.setAttribute("aria-label", title)
  element.dataset.focus = title
  element.dataset.unavailable = String(unavailable)
  element.disabled = busy || unavailable
  element.addEventListener("click", () => action(element))
  return element
}

function replaceCards(list, cards) {
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.focus : undefined
  list.replaceChildren(...cards)
  if (focused) [...list.querySelectorAll("[data-focus]")].find((element) => element.dataset.focus === focused)?.focus({ preventScroll: true })
}

function empty(message) {
  const element = document.createElement("p")
  element.className = "empty-tasks"
  element.textContent = message
  return element
}

function sectionError(id, message) {
  const element = document.querySelector(id)
  element.hidden = !message
  element.querySelector("span").textContent = message || ""
}

function renderAccount(account, index, count) {
  const card = document.createElement("article")
  card.className = `account-card${account.enabled ? "" : " disabled"}`
  const order = document.createElement("div")
  order.className = "order-badge"
  order.setAttribute("aria-label", `Priority ${index + 1}`)
  order.textContent = String(index + 1).padStart(2, "0")
  const identity = document.createElement("div")
  identity.className = "account-identity"
  const name = document.createElement("div")
  name.className = "account-name"
  name.textContent = account.label
  const state = document.createElement("div")
  const status = ["connected", "connecting", "reauth_required"].includes(account.status) ? account.status : "reauth_required"
  state.className = `account-state state-${status}`
  const dot = document.createElement("span")
  dot.className = "state-dot"
  dot.setAttribute("aria-hidden", "true")
  const stateText = document.createElement("span")
  stateText.textContent = status === "connected" ? (account.enabled ? "CONNECTED · ACTIVE" : "CONNECTED · PAUSED") : status === "connecting" ? "SIGN-IN IN PROGRESS" : "SIGN-IN REQUIRED"
  state.append(dot, stateText)
  identity.append(name, state)

  const balance = document.createElement("div")
  balance.className = "balance"
  const amount = document.createElement("strong")
  amount.textContent = Number.isFinite(account.balance) ? `${account.balance.toLocaleString()} cr` : "Not checked"
  const updated = document.createElement("small")
  updated.textContent = account.balanceUpdatedAt ? `updated ${new Date(account.balanceUpdatedAt).toLocaleString()}` : "Refresh after sign-in"
  balance.append(amount, updated)

  const actions = document.createElement("div")
  actions.className = "account-actions"
  const path = `/api/accounts/${encodeURIComponent(account.id)}`
  actions.append(button("Reconnect", `Reconnect ${account.label}`, () => startSignIn(`${path}/reconnect`, {}), status === "connected" ? "" : "reconnect-button"))
  if (account.webConnected !== undefined) actions.append(button(account.webConnected ? "Agent linked" : "Connect Agent", `Connect ${account.label} Agent session`, () => runAction(() => api(`${path}/web-connect`, { method: "POST" }), `Sign into ${account.label} in the separate Chrome window. Its Agent session is saved automatically.`), "", status !== "connected"))
  actions.append(button("Rename", `Rename ${account.label}`, async () => {
    const label = prompt("New account name (1–80 characters)", account.label)
    if (label === null) return
    if (!label.trim() || label.trim().length > 80) return notify("Enter an account name of 1–80 characters.", true)
    await runAction(() => api(path, { method: "PATCH", body: JSON.stringify({ label: label.trim() }) }), "Account renamed")
  }))
  actions.append(button("Earlier", `Move ${account.label} earlier`, () => runAction(() => api(path, { method: "PATCH", body: JSON.stringify({ order: index - 1 }) }), "Account order updated"), "", index === 0))
  actions.append(button("Later", `Move ${account.label} later`, () => runAction(() => api(path, { method: "PATCH", body: JSON.stringify({ order: index + 1 }) }), "Account order updated"), "", index === count - 1))
  actions.append(button("Refresh", `Refresh ${account.label} balance`, () => runAction(() => api(`${path}/refresh`, { method: "POST" }), "Balance refreshed"), "", status !== "connected"))
  actions.append(button(account.enabled ? "Pause" : "Enable", account.enabled ? `Pause ${account.label}` : `Enable ${account.label}`, () => runAction(() => api(`${path}/${account.enabled ? "disable" : "enable"}`, { method: "POST" }), account.enabled ? "Account paused" : "Account enabled")))
  actions.append(button("Remove", `Remove ${account.label}`, () => {
    if (!confirm(`Remove “${account.label}” from Meshy Desk? Existing Meshy models are not deleted. Accounts with unfinished tasks cannot be removed.`)) return
    return runAction(() => api(path, { method: "DELETE" }), "Account removed")
  }, "button-danger"))
  for (const control of actions.children) {
    control.dataset.focus = `${account.id}:${["Pause", "Enable"].includes(control.textContent) ? "toggle" : control.textContent}`
  }
  card.append(order, identity, balance, actions)
  return card
}

async function refreshAccounts() {
  accountList.setAttribute("aria-busy", "true")
  try {
    const { accounts } = await api("/api/accounts")
    const sorted = accounts.toSorted((a, b) => a.order - b.order)
    const snapshot = JSON.stringify(sorted)
    document.querySelector("#account-count").textContent = String(sorted.length)
    if (snapshot !== accountSnapshot) {
      accountSnapshot = snapshot
      replaceCards(accountList, sorted.length ? sorted.map((account, index) => renderAccount(account, index, sorted.length)) : [empty("No accounts yet. Name and connect your first account below.")])
    }
    if (signingInAccount && sorted.some((account) => account.id === signingInAccount && account.status === "connected")) {
      document.querySelector("#sign-in-panel").hidden = true
      document.querySelector("#sign-in-link").removeAttribute("href")
      signingInAccount = undefined
      notify("Account connected. Refresh its balance when you are ready.")
    }
    sectionError("#account-error", "")
  } catch (error) {
    sectionError("#account-error", `Accounts could not load. ${error.message}`)
    if (accountSnapshot === undefined) replaceCards(accountList, [empty("Your accounts will appear here when the dashboard reconnects.")])
    throw error
  } finally {
    accountList.setAttribute("aria-busy", "false")
  }
}

async function refreshTasks(refreshRemote = false) {
  taskList.setAttribute("aria-busy", "true")
  try {
    const { tasks } = await api(refreshRemote ? "/api/tasks/refresh" : "/api/tasks", refreshRemote ? { method: "POST" } : {})
    const snapshot = JSON.stringify(tasks)
    if (snapshot !== taskSnapshot) {
      taskSnapshot = snapshot
      const cards = tasks.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).filter((task, index) => index < 20 || task.download).map((task) => {
        const card = document.createElement("article")
        card.className = "task-card"
        const copy = document.createElement("div")
        copy.className = "task-copy"
        const title = document.createElement("strong")
        title.textContent = `${task.tool ? task.tool.replaceAll("_", " ") : task.taskType || (task.stage === "refine" ? "Refinement" : "Model task")} · ${task.id.slice(0, 12)}`
        title.title = task.id
        const sub = document.createElement("span")
        sub.textContent = `${task.accountLabel} · ${new Date(task.createdAt).toLocaleString()}`
        copy.append(title, sub)
        const status = document.createElement("span")
        status.className = "task-status"
        status.textContent = task.status
        const copyButton = button("Copy ID", `Copy task ${task.id}`, async () => {
          try {
            await navigator.clipboard.writeText(task.id)
            notify("Task ID copied. Use it to follow up in OpenCode.")
          } catch {
            prompt("Copy this task ID", task.id)
          }
        })
        card.append(copy, status, copyButton)
        if (task.download) {
          const details = document.createElement("div")
          details.className = "download-details"
          const state = document.createElement("strong")
          state.textContent = ({ waiting: "Download waiting", requesting: "Preparing local files", saved: "Saved locally", blocked: "Download unavailable", review: "Review before retrying" })[task.download.status] || "Download status"
          details.append(state)
          if (task.download.message) {
            const message = document.createElement("span")
            message.textContent = task.download.message
            details.append(message)
          }
          for (const file of task.download.files || []) {
            const row = document.createElement("div")
            row.className = "download-file"
            const link = document.createElement("a")
            link.href = file.href
            link.download = file.path.split(/[\\/]/).at(-1)
            link.dataset.focus = `${task.id}:${file.sha256}`
            link.textContent = `Download ${file.path.split(/[\\/]/).at(-1)}`
            const path = document.createElement("code")
            path.textContent = file.path
            row.append(link, path)
            details.append(row)
          }
          card.append(details)
          if (task.download.status === "blocked") {
            card.append(button("Retry save", `Retry saving task ${task.id}`, () => runAction(() => api(`/api/tasks/${encodeURIComponent(task.id)}/download`, { method: "POST" }), "Retry added to the queue. Official model exports may use the originating account’s download allowance.")))
          }
        } else if (task.status.toUpperCase() === "SUCCEEDED") {
          card.append(button("Save locally", `Save task ${task.id} locally`, () => runAction(() => api(`/api/tasks/${encodeURIComponent(task.id)}/download`, { method: "POST" }), "Added to the queue. Official model exports may use the originating account’s download allowance.")))
        }
        if (browserCaptureType(task) && !task.download?.files?.length && !["review", "requesting", "saved"].includes(task.download?.status)) {
          card.append(button("Capture in Meshy", `Capture task ${task.id} in Meshy`, () => startBrowserCapture(task)))
        }
        return card
      })
      replaceCards(taskList, cards.length ? cards : [empty("Your Meshy images, models and other tasks will appear here. Describe what you want in OpenCode.")])
    }
    sectionError("#task-error", "")
  } catch (error) {
    sectionError("#task-error", `Task status could not load. ${error.message}`)
    if (taskSnapshot === undefined) replaceCards(taskList, [empty("Recent tasks will appear here when the dashboard reconnects.")])
    throw error
  } finally {
    taskList.setAttribute("aria-busy", "false")
  }
}

async function runAction(action, successMessage) {
  if (busy) return
  setBusy(true)
  try {
    await action()
    notify(successMessage)
  } catch (error) {
    notify(error.message || "The action could not finish. Try again.", true)
  } finally {
    await Promise.allSettled([refreshAccounts(), refreshTasks(), refreshDownloads()])
    setBusy(false)
  }
}

async function refreshDownloads() {
  try {
    const state = await api("/api/downloads")
    const snapshot = JSON.stringify(state)
    downloadsEnabled.checked = state.enabled
    downloadDirectory.textContent = state.directory
    if (document.activeElement !== captureDirectory) captureDirectory.value = state.captureDirectory || ""
    if (snapshot !== downloadSnapshot) {
      downloadSnapshot = snapshot
      const jobs = state.jobs || []
      const waiting = jobs.filter((job) => ["waiting", "requesting"].includes(job.status)).length
      const saved = jobs.filter((job) => job.status === "saved").length
      const attention = jobs.filter((job) => ["blocked", "review"].includes(job.status)).length
      const parts = [`${waiting} in progress`, `${saved} saved`, `${attention} need attention`]
      downloadSummary.textContent = `${state.enabled ? "Background saving is active" : "Background saving is paused"}. ${parts.join(" · ")}.`
    }
  } catch (error) {
    downloadSummary.textContent = `Download status could not load. ${error.message}`
  }
}

async function startSignIn(path, body) {
  if (busy) return
  document.querySelector("#sign-in-panel").hidden = true
  document.querySelector("#sign-in-link").removeAttribute("href")
  // Open during the click itself; browsers block windows opened after an awaited request.
  let popup
  try {
    popup = window.open("about:blank", "_blank", "popup,width=560,height=720")
    if (popup) {
      popup.opener = null
      popup.document.title = "Preparing Meshy sign-in"
      popup.document.body.textContent = "Preparing secure Meshy sign-in…"
    }
  } catch { popup = null }
  setBusy(true)
  try {
    const { accountId, authorizationUrl } = await api(path, { method: "POST", body: JSON.stringify(body) })
    const url = new URL(authorizationUrl)
    if (url.protocol !== "https:" || url.username || url.password || url.hash || [...url.searchParams.keys()].some((key) => /^(access_token|refresh_token|id_token|client_secret|token)$/i.test(key))) throw new Error("Meshy returned an unsafe sign-in address. Try reconnecting.")
    signingInAccount = accountId
    const panel = document.querySelector("#sign-in-panel")
    document.querySelector("#sign-in-link").href = url.href
    let opened = false
    if (popup && !popup.closed) {
      try { popup.location.replace(url.href); opened = true } catch { /* The link below remains usable. */ }
    }
    document.querySelector("#sign-in-message").textContent = opened ? "Complete sign-in in the Meshy window. If it closed, use this link to continue." : "Your browser blocked the sign-in window. Use this link to continue securely."
    if (body.label) document.querySelector("#sign-in-message").textContent += ` Choose the Meshy account “${body.label}”.`
    panel.hidden = false
    document.querySelector("#account-label").value = ""
    if (!opened) document.querySelector("#sign-in-link").focus()
    notify("Complete Meshy sign-in, then return here. Use Refresh balances to check credits.")
  } catch (error) {
    if (popup && !popup.closed) popup.close()
    notify(error.message || "Could not start Meshy sign-in. Try reconnecting.", true)
  } finally {
    await refreshAccounts().catch(() => undefined)
    setBusy(false)
  }
}

function browserCaptureType(task) {
  if (task.status.toUpperCase() !== "SUCCEEDED" || ["text_to_image", "image_to_image", "check_rigging", "text_to_motion"].includes(task.tool) || ["image", "rig-check", "rigcheck", "motion"].includes(task.taskType)) return
  if (task.tool === "rig_model" || task.taskType === "rigging") return "rigging"
  if (task.tool === "animate_model" || task.taskType === "animation") return "animation"
  if (task.taskType === "model" || task.stage || ["text_to_3d_preview", "text_to_3d_refine", "image_to_3d", "multi_image_to_3d", "texture_model", "remesh_model", "image_to_relief"].includes(task.tool)) return "model"
}

async function startBrowserCapture(task) {
  if (busy) return
  const panel = document.querySelector("#capture-panel")
  const link = document.querySelector("#capture-link")
  panel.hidden = true
  link.removeAttribute("href")
  // Keep the normal browser window tied to the user's click, before the queue request.
  let popup
  try {
    popup = window.open("about:blank", "_blank")
    if (popup) {
      popup.opener = null
      popup.document.title = "Preparing Meshy capture"
      popup.document.body.textContent = `Preparing capture. Choose the Meshy account “${task.accountLabel}”.`
    }
  } catch { popup = null }
  setBusy(true)
  try {
    const { captureUrl } = await api(`/api/tasks/${encodeURIComponent(task.id)}/download`, { method: "POST", body: JSON.stringify({ method: "browser" }) })
    const url = new URL(captureUrl)
    const kind = browserCaptureType(task)
    if (url.origin !== "https://www.meshy.ai" || url.username || url.password || url.hash || url.pathname !== "/workspace" || url.searchParams.size !== 3 || url.searchParams.get("select_task") !== task.id || url.searchParams.get("meshy_desk_capture") !== kind || url.searchParams.get("sidebar") !== (kind === "model" ? "model" : "animate")) throw new Error("Meshy returned an unsafe capture address. Refresh the task before trying again.")
    link.href = url.href
    let opened = false
    if (popup && !popup.closed) {
      try { popup.location.replace(url.href); opened = true } catch { /* The link below remains usable. */ }
    }
    document.querySelector("#capture-message").textContent = `${opened ? "Capture opened in your browser." : "Your browser blocked the capture window. Use the link below."} Choose the signed-in Meshy account “${task.accountLabel}”, let the model load, then use the companion script to save into ${captureDirectory.value || "Downloads"}. Meshy Desk imports the files automatically.`
    panel.hidden = false
    if (!opened) link.focus()
    notify(`Capture queued. Use the Meshy account “${task.accountLabel}” and the browser capture folder shown here.`)
  } catch (error) {
    if (popup && !popup.closed) popup.close()
    notify(error.message || "Could not start Meshy capture. Try again.", true)
  } finally {
    await Promise.allSettled([refreshTasks(), refreshDownloads()])
    setBusy(false)
  }
}

document.querySelector("#connect-form").addEventListener("submit", (event) => {
  event.preventDefault()
  const input = document.querySelector("#account-label")
  const label = input.value.trim()
  if (!label) { input.focus(); return notify("Give this account a name before connecting.", true) }
  void startSignIn("/api/connect", { label })
})

document.querySelector("#alias-connect-form").addEventListener("submit", event => {
  event.preventDefault()
  const input = document.querySelector("#alias-email"), email = input.value.trim()
  if (email.length > 80 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) { input.focus(); return notify("Enter the full email address of your existing Meshy account.", true) }
  void startSignIn("/api/connect", { label: email })
})

document.querySelector("#refresh-all").addEventListener("click", () => runAction(async () => {
  const { accounts } = await api("/api/accounts")
  const connected = accounts.filter((account) => account.status === "connected")
  if (!connected.length) throw new Error("Connect an account before refreshing its balance.")
  const results = await Promise.allSettled(connected.map((account) => api(`/api/accounts/${encodeURIComponent(account.id)}/refresh`, { method: "POST" })))
  const failed = results.flatMap((result, index) => result.status === "rejected" ? [`${connected[index].label}: ${result.reason.message}`] : [])
  if (failed.length) throw new Error(`${failed.length} of ${connected.length} balances could not refresh. ${failed[0]}`)
}, "Connected account balances refreshed"))

document.querySelector("#refresh-tasks").addEventListener("click", () => runAction(() => refreshTasks(true), "Task status refreshed"))
document.querySelector("#retry-accounts").addEventListener("click", () => runAction(refreshAccounts, "Account list updated"))
document.querySelector("#retry-tasks").addEventListener("click", () => runAction(() => refreshTasks(), "Task list updated"))
downloadsEnabled.addEventListener("change", () => runAction(() => api("/api/downloads", { method: "PATCH", body: JSON.stringify({ enabled: downloadsEnabled.checked }) }), downloadsEnabled.checked ? "Automatic downloads enabled" : "Automatic downloads paused"))
document.querySelector("#capture-folder-form").addEventListener("submit", event => {
  event.preventDefault()
  void runAction(() => api("/api/downloads", { method: "PATCH", body: JSON.stringify({ captureDirectory: captureDirectory.value.trim() }) }), "Browser capture folder saved")
})
document.querySelector("#copy-download-directory").addEventListener("click", async () => {
  if (!downloadDirectory.textContent || downloadDirectory.textContent === "Loading…") return
  try { await navigator.clipboard.writeText(downloadDirectory.textContent); notify("Download folder path copied.") }
  catch { prompt("Download folder", downloadDirectory.textContent) }
})

void Promise.allSettled([refreshAccounts(), refreshTasks(), refreshDownloads()])
setInterval(() => { if (!busy && !document.hidden) void Promise.allSettled([refreshAccounts(), refreshTasks(), refreshDownloads()]) }, 15_000)
window.addEventListener("focus", () => { if (!busy) void Promise.allSettled([refreshAccounts(), refreshTasks(), refreshDownloads()]) })
