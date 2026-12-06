# Changelog

## [0.1.0] - 2026-12-06

Initial Windows source preview.

### Added

- Local account dashboard with manual Meshy OAuth, separate balances, ordering, pausing and Windows Credential Manager storage.
- One shared OpenCode V2 MCP connection, protocol `2026-07-28`, 13 local tools and native generation confirmations.
- Comment-preserving OpenCode setup with fixed paths, protocol pinning, a discoverable asset skill, dry-run mode and explicit conflict replacement.
- Discovery and routing for 19 known hosted Meshy functions, with exact-option validation, dependent input ownership and uncertain-submission recovery.
- Experimental website Agent bridge for Sunburst images, owned artifacts and 11 supported action types, plus Creative Lab keychain candidate images.
- Automatic image/model saving, official export and supported viewer/browser capture routes, current loopback file links, and separate Roblox GLB copies.
- Default Roblox cleanup with PNG textures up to 1024 pixels, centered 10-unit longest-side scaling, and warnings above 20,000 triangles per primitive.
- Fixture tests, isolated browser/stdio checks, release privacy checks and contributor documentation.
- Independent GLB conversion and browser capture implementation, with deterministic PNG preservation and capture-specific conversion results.
- Shared download recovery journaling across shortcut, generic and automatic export routes; unknown upstream errors preserve uncertain operations.
- Installer backups and staged-content validation before source publication; bounded test concurrency for smaller Windows machines.

### Preview limits

- Windows 10/11, Node.js 24+, installed Chrome stable and a compatible OpenCode V2 host are required. Other clients are unverified.
- Automatic model exports may consume account download allowance without a separate confirmation. `mesh_downloads({})` can schedule work.
- The website bridge may change upstream. Creative Lab finished 3D build/export, geometry decimation, R15 conversion and automatic Studio import are not implemented.
- Source distribution only; no packaged executable or automatic Windows startup installation.
