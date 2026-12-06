# Using Meshy Desk

Follow the [installation steps](../README.md#install) first. The [architecture diagram](architecture.svg) shows which parts run locally and which contact Meshy.

## Open the dashboard

Ask OpenCode for `mesh_dashboard_url`, or run `npm run dashboard` from the checkout after OpenCode has connected `meshy-account-manager`. The command opens the running dashboard; it does not launch a broker. Use `/mcps` to connect the server and `/reload` if OpenCode has not picked up configuration changes.

The dashboard uses a new `127.0.0.1` port each time the broker starts. OAuth callbacks use port 43173, so only one broker can run at a time. Keep `pool: true`, a fixed absolute `cwd` and protocol `2026-07-28` in the integration's OpenCode configuration. Setup accepts `--config-dir` followed by a directory path for an alternate configuration location.

## Sign in and choose account order

Use **Connect account** for each existing account. Complete Meshy's sign-in yourself; account labels and email aliases only identify entries, not new registrations. Put preferred accounts first and pause entries you do not want used for new jobs. A new job selects the first connected, enabled account with enough credits. Balances never combine.

For Sunburst, choose **Connect Agent**, then sign into the same Meshy identity in its separate Chrome window. Set the website Agent to **Always Ask**, with no automatically approved tools. The window closes when the session is linked. A different identity is rejected; an expired session needs reconnecting. Website features are experimental.

## Make a request

```text
Make one image of a cozy treehouse workshop in warm afternoon light.
Use Sunburst for a square robot reference image.
Make one low-poly wooden treasure chest for Roblox.
```

The installed skill defaults ordinary image requests to Sunburst when available. For advanced work, inspect `mesh_capabilities` and then the named tool's full schema. Use `mesh_execute` with the exact advertised name and arguments; omit `request_id`, which Meshy Desk manages. Unsupported models must be reported, not silently replaced.

Review the host's native confirmation for the selected account and estimated credits. Each generation, refinement or additional action needs its own approval. Cancelling leaves that proposed operation unsubmitted. If prices change, request a fresh quote. Meshy may impose plan or download limits beyond the credit estimate.

## Reuse an image or model

Tasks, uploads and artifacts are owned by one account. Keep their returned `accountId` with their identifiers. When passing an image URL into a new operation, explicitly retain that `accountId`; the router cannot infer ownership from a URL alone. Do not mix inputs from different accounts.

Use `mesh_upload_file` for local files, with `minimumCredits` set to the full next generation estimate. The upload requires host approval for the exact bytes and account but costs no credits itself. Images support PNG/JPEG/WebP up to 20 MB; models support GLB/glTF/OBJ/FBX/STL up to 100 MiB. A successful upload does not guarantee the next tool supports every format or option.

For website Agent follow-ups, obtain owned artifact IDs with `agent_artifacts`, then use `agent_action` with explicit source task IDs and options. Creative Lab's `creative_keychain_images` makes candidate images from a PNG/JPEG/WebP up to 10 MiB; it does not finish a 3D keychain.

## Save and open outputs

**Save new outputs automatically** starts enabled. New jobs are saved under your user's `Downloads\Meshy Desk\<accountId>\<taskId>`. Completed older tasks can be queued from their cards. The destination shown in the dashboard is authoritative.

Images save directly. Official model exports can use monthly download allowance without another confirmation; supported viewer capture requires the originating account's linked website session. Pause automatic saving before generating if you do not want exports. Pausing does not undo an export already started.

`mesh_downloads({})` reads the queue **and schedules a worker pass**. For an existing-file handoff without scheduling exports, get `mesh_dashboard_url`, read `GET /api/downloads`, and combine the current dashboard URL with the saved file's `href`. The GET is status-only; a worker already running can still make progress. `mesh_downloads` returns equivalent full `files[].url` links when worker activity is intended.

When `file_links.create` is available in OpenCode, pass the verified absolute file path and return its persistent `openUrl` for opening in the Windows app; `previewUrl` provides an optional browser preview. Otherwise use the loopback links above: images open in the browser and GLBs download. Refresh dashboard links after a broker restart. Do not open files automatically. `mesh_save_file` saves a fresh official URL to an absolute destination without another export and refuses overwrites.

## Roblox cleanup and browser capture

An original `model.glb` is preserved beside a separate `model-roblox.glb`. Defaults are embedded PNG textures up to 1024 pixels, scene centering and a longest side of 10 units. Geometry stays intact: the converter warns above 20,000 triangles per primitive rather than reducing them. It does not create an R15 rig or guarantee Studio import. Check size, materials, rigging and animation in your target workflow.

For supported browser capture, install the dashboard-linked **Meshy Desk Roblox Export** companion in Tampermonkey and disable older capture scripts. On a completed model choose **Capture in Meshy**, sign into its owning account in that browser, and save the companion's task-tagged GLB to the dashboard's **Browser capture folder**. Match your browser's actual download location, including redirected folders. Meshy Desk verifies the task-tagged filename and file hash before importing it. Capture depends on the website viewer and is experimental.

Convert a local supported GLB separately if needed:

```powershell
node scripts/convert-roblox.mjs original.glb model-roblox.glb
```

## Recover without duplicating a job

If a call says submission is uncertain, keep its operation ID, exact tool and arguments. Use `mesh_reconcile_tool`, or `mesh_reconcile_operation` for the dedicated text-to-3D route. Do not ask for a replacement or switch accounts. Reconciliation preserves the original account and request ID where upstream duplicate protection exists.

Website recovery reads a saved chat or returned task ID; it never replays generation or approval. Creative Lab cannot recover a lost creation response without a saved task ID. Exports without upstream duplicate protection remain blocked for inspection after an uncertain result. Keep recovery records until the outcome is known.

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| Dashboard command says it is not running | Check `meshy-account-manager` in OpenCode `/mcps`; build first if `dist/` is missing. |
| Setup refuses a conflict | Run `npm run setup:opencode -- --dry-run`; use `--replace` only after reviewing the intended replacement. |
| Callback port 43173 is occupied | Disconnect the other Meshy Desk broker in its host. Do not run a second `npm start` alongside OpenCode. |
| No native confirmation or connection fails | Use OpenCode V2 with `2026-07-28` and `inputRequired` support; other clients are unverified. |
| No eligible account | Refresh balances, check order/pause state, and reconnect the originating account for dependent work. |
| Sunburst or Agent is absent | Link **Connect Agent** with the same identity, verify **Always Ask**, then rediscover capabilities. |
| Export says blocked or review | Read the saved reason and inspect the owning account/operation before requesting another export. |
| Original saved but Roblox conversion failed | Keep the original; check Chrome and supported GLB data. Conversion failure does not require another Meshy generation. |
| Browser file is not imported | Check the capture folder, task-tagged filename, owning account and companion version. |

State is stored in `%LOCALAPPDATA%\Meshy Account Dashboard`; credentials and website cookies are in Windows Credential Manager. Do not delete recovery state as a retry strategy. For support, share versions and a redacted error, not credentials, account/task records, signed URLs or private screenshots. See [SECURITY.md](../SECURITY.md).
