# Security policy

Meshy Desk is a preview. Security fixes target the latest published preview; older snapshots may require an update. There is no promised response time or independent security certification.

## Report a vulnerability privately

Use the repository's **Security → Report a vulnerability** option if GitHub private vulnerability reporting is enabled. If it is unavailable, open an issue asking only for a private reporting channel. Do not put exploit details or sensitive evidence in a public issue.

Provide the affected version, expected and observed behavior, and a minimal reproduction using synthetic accounts or fixtures. Never send access or refresh tokens, cookies, authorization headers, credential exports, account/task databases, private prompts, signed output URLs or raw browser captures. Review screenshots and logs before sharing them.

## Security boundaries

- **Credentials:** OAuth credentials, identity bindings and linked website cookies are stored in Windows Credential Manager. `%LOCALAPPDATA%\Meshy Account Dashboard` contains account metadata, task/operation identifiers, recovery state and download settings; treat that directory as private too.
- **Network:** The dashboard and OAuth callback bind to `127.0.0.1`. Dashboard requests validate the host and origin. Keep them local; do not expose the ports through a proxy or tunnel. These controls do not protect against software already running as your Windows user.
- **Approval:** Every generation requires native MCP `inputRequired` confirmation on protocol `2026-07-28`. The selected account, exact inputs and estimate are bound to that approval. Other MCP clients are unverified.
- **Exports:** Automatic saving is enabled by default. Model exports may consume a plan's download allowance without an additional host confirmation. `mesh_downloads({})` can start worker activity. Pause automatic saving to stop future queue processing; an already-started export may complete.
- **Ownership:** Tasks, uploads and artifacts remain with the account that created them. A dependent image URL must retain its returned account ID. An uncertain operation must be reconciled on its original account rather than replaced.
- **Website bridge:** Connect Agent verifies that the website identity matches the OAuth account. Use **Always Ask**, with no automatically allowed tools. This experimental integration depends on Meshy's changing website endpoints and browser behavior.
- **Files:** Original and converted assets are separate. Saved-file delivery checks recorded paths, sizes and hashes. Conversion validates supported GLB data but does not establish that an asset is safe for every downstream tool or compatible with Roblox Studio.

Generation, uploads and account reads contact Meshy and its storage/authentication services. Review the material you send and the account's applicable terms. Local hosting is not offline generation.

If credentials may have been exposed, revoke the affected session through Meshy, then reconnect the original account in Meshy Desk. Preserve unresolved task/operation records until their status is understood; deleting local state can remove duplicate-submission protection.
