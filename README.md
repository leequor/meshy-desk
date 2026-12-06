# Meshy Desk

Connect your Meshy accounts once, then ask OpenCode for images and 3D assets. Meshy Desk selects an eligible account, shows the credit estimate, keeps follow-up work on its owner, and saves completed outputs locally.

**v0.1.0 preview · Windows · source distribution.** An independent integration, unaffiliated with Meshy. Meshy accounts, credits, plan limits and asset terms still apply.

![OpenCode connects through one local Meshy Desk broker to separate Meshy accounts, with local credentials, dashboard and output files.](docs/architecture.svg)

<details>
<summary>Dashboard preview (synthetic fixture data)</summary>

![Meshy Desk dashboard showing a fictional account and synthetic task downloads.](docs/dashboard.png)

</details>

## Requirements

- Windows 10 or 11, Node.js 24 or newer, npm and Git.
- Google Chrome stable, installed locally, for website sign-in and GLB texture conversion.
- OpenCode V2 with MCP protocol `2026-07-28` and native `inputRequired` confirmation support. Other clients are unverified.
- One or more existing Meshy accounts you can sign into manually. No Meshy API key is required.

## Install

Run in PowerShell:

```powershell
git clone https://github.com/leequor/meshy-desk.git
cd meshy-desk
npm ci
npm run build
npm run setup:opencode
```

The installer preserves unrelated JSONC settings and comments, adds the local `meshy-account-manager` server and its discoverable asset skill, and pins the protocol to `2026-07-28`. A fixed absolute working directory and `pool: true` let OpenCode projects share one broker. Conflicting configuration is refused; review changes with `npm run setup:opencode -- --dry-run`. Use `--replace` only when you intend to replace an existing integration. Pass `--config-dir` with a directory path to target a separate OpenCode configuration.

Open OpenCode and check `/mcps` for `meshy-account-manager`. Configuration reloads live; `/reload` forces a refresh. Keep the checkout in place after setup; moving it requires reviewing and replacing the old integration. There is no packaged `.exe` or automatic Windows startup installation.

## Connect your accounts

1. Ask OpenCode, **“Open my Meshy Desk dashboard.”** Open its loopback URL. If the broker is already running, `npm run dashboard` opens the same page; it does not start the server.
2. Choose **Connect account**, give it a recognizable label, and complete Meshy's browser sign-in. Repeat for your other existing accounts.
3. Arrange accounts in the order you want them used. Pause any account that should not receive new jobs. Each balance remains separate; the pool is a routing queue, not a combined wallet.
4. For Sunburst and website Agent features, choose **Connect Agent** on the account and sign into that same Meshy identity in the separate Chrome window. Set Meshy Agent permissions to **Always Ask**, with no automatic tool approvals.

The website bridge is experimental and can break when Meshy changes its site. Account connection does not create accounts or bypass Meshy's credit or plan limits.

## Ask for an asset

```text
Create an image of a small woodland workshop at dusk.
Use Sunburst to make a square reference image of a friendly robot.
Make one low-poly treasure chest for Roblox and save the original and Roblox copy.
Show my Meshy balances and tell me which account can handle this job.
```

The installed skill prefers Sunburst for ordinary image requests when available. Every generation requires the host's native confirmation showing the selected account and estimated credits. Confirm each preview, refinement or additional action separately. An unavailable requested model must be reported instead of silently substituted.

## What is covered

| Route | Preview scope |
| --- | --- |
| Local MCP | 13 tools for account balances, capability discovery, execution, uploads, task recovery and files. |
| Meshy hosted MCP | 19 known functions covering images, text/image to 3D, textures, remeshing, rigging, animation, motion and exports. Availability and options come from the live catalogue. |
| Website Agent | Sunburst image generation, owned artifact lookup and 11 supported action types when advertised and priced. Requires **Connect Agent**. |
| Creative Lab | Keychain candidate images from a local image. Finished 3D keychain build/export is not implemented. |

Ask for `mesh_capabilities` before using advanced options. Website feature parity, every model or plan, and successful Roblox Studio import are not guaranteed.

## Downloads and Roblox copies

Automatic saving is **enabled by default**. New outputs are saved beneath your Windows user's `Downloads\Meshy Desk` folder, separated by account and task. Images save directly; models use an official GLB export where available, or a linked viewer capture when supported. An optional Tampermonkey companion is linked in the dashboard for browser capture.

**Model exports can consume the originating account's download allowance without a separate confirmation.** Even `mesh_downloads({})` schedules a worker pass. Pause **Save new outputs automatically** before generating if you do not want automatic exports. Use the dashboard's `GET /api/downloads` for a status-only snapshot; it does not schedule work, although the existing background worker may still be running.

The original GLB is kept beside a separate `model-roblox.glb`. Default cleanup converts textures to PNG at up to 1024 pixels, centers the scene and scales its longest side to 10 units. It warns above 20,000 triangles **per primitive** and preserves geometry; it does not decimate, create an R15 rig, or import into Studio. Inspect the result before use.

When OpenCode provides `file_links.create`, use its persistent `openUrl` to open saved files in their Windows app. Meshy Desk's browser file URLs are a fallback; refresh those after a dashboard restart.

## Ownership, recovery and privacy

New jobs use the first connected, enabled account with enough credits. Tasks, uploads and dependent actions stay on their originating account. When handing an image URL into a new operation, retain its returned `accountId`; a URL alone does not carry account ownership.

If submission is uncertain, preserve the operation ID and exact inputs, then use the indicated reconciliation tool. Do not create a replacement job or rotate it to another account. Website recovery only inspects saved chats or task IDs; it never repeats generation or approval.

Credentials and website cookies are stored in **Windows Credential Manager**. Account metadata, recovery records and download settings live in `%LOCALAPPDATA%\Meshy Account Dashboard`. The dashboard binds only to `127.0.0.1`, and OAuth uses callback port **43173**, allowing one broker at a time. Generation and uploads contact Meshy; local hosting does not make that work offline.

## Development and support

```powershell
npm test
npm run check:browser
npm run check:stdio
npm run check:release
```

See [usage and troubleshooting](docs/usage.md), [contributing](CONTRIBUTING.md), [security](SECURITY.md) and the [changelog](CHANGELOG.md). Automated checks use fixtures and isolated state; they do not prove live Meshy availability or spend credits.

For a public issue, include versions, the command, expected behavior and a redacted error. Never attach credentials, account/task records, raw browser captures or screenshots containing private data.

Source is [MIT licensed](LICENSE); the Fox fixtures and dependencies have [separate notices](THIRD_PARTY_NOTICES.md).
