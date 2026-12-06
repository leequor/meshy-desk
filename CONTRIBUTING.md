# Contributing to Meshy Desk

Meshy Desk is a Windows source preview. Contributions should make account routing, approval and local asset delivery easier to trust. Keep changes focused and include a reproducible check for behavior you change.

## Local setup

Use Windows 10/11, Node.js 24+ and installed Google Chrome stable:

```powershell
npm ci
npm run build
npm test
npm run check:browser
npm run check:stdio
npm run check:release
```

`npm test` builds the project and runs Node's test runner. The browser check exercises the dashboard with local fixtures; the stdio check uses isolated temporary app data and a separate credential namespace. Neither requires a Meshy account. The release check inspects distributable contents for accidental private data. Chrome is required for browser checks; passing them does not validate Meshy's live website.

Test files run serially to limit memory use from SDK and Chrome processes on smaller Windows machines.

Use `npm run setup:opencode -- --dry-run` to review integration changes before writing your OpenCode configuration. Installing the integration is unnecessary for unit and fixture checks. Do not connect real accounts, run paid jobs or depend on a maintainer's local state in automated tests.

## Find the relevant code

| Location | Responsibility |
| --- | --- |
| `src/accounts/` | Account metadata, task ownership and Windows credential storage. |
| `src/oauth/` | Meshy OAuth, identity checks and account locks. |
| `src/mcp/tools.ts` | Local MCP tools and native host confirmations. |
| `src/generation/` | Credit estimates, routing, dependent inputs and recovery. |
| `src/meshy/` | Hosted MCP, experimental website bridge, file transfers and GLB cleanup. |
| `src/dashboard/` | Loopback HTTP endpoints and browser UI. |
| `scripts/`, `test/` | Setup, reproducible checks and fixtures. |

The [architecture diagram](docs/architecture.svg) shows the process and storage boundaries.

## Preserve these behaviors

- Generation requires a native host confirmation bound to the exact account, options and estimate. Do not replace it with a chat-only approval.
- Accounts retain separate balances. Task, upload, artifact and image-URL follow-ups must preserve the owning account.
- An uncertain submission stays recorded. Reconcile it with the original identifiers; never replay an unsupported operation or create a replacement automatically.
- Status-only HTTP reads must not schedule downloads. `mesh_downloads` can schedule them and must remain documented as a mutation.
- Keep the original asset when preparing a Roblox copy. Report unsupported data or conversion failure instead of implying import compatibility.
- Keep credentials out of JSON files, logs, tool results, fixtures and screenshots. Keep the HTTP service loopback-only and retain origin and path checks.

Use TypeScript ES modules and existing helpers. Prefer Node's built-in APIs and test runner. Add dependencies only when the existing stack cannot reasonably handle the change. Cover failure and recovery paths when changing credits, ownership, files or credentials.

## Pull requests

Explain the user-visible problem, resulting behavior and checks you ran. Include any live behavior that remains unverified. Use synthetic fixtures and an authored diagram or sanitized example when a visual explains the change.

Keep `dist/`, local profiles, account state, downloaded assets and private QA captures out of commits. Preserve third-party notices and identify the source and license of any code or assets you introduce. Update usage documentation and `CHANGELOG.md` when behavior changes.

Report ordinary bugs with the Windows, Node, Chrome and OpenCode versions, a minimal reproduction, and a redacted error. Omit account labels, email addresses, task/operation IDs, signed asset URLs and private prompts. Follow [SECURITY.md](SECURITY.md) for vulnerabilities.
