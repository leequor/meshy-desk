# Third-party notices

Meshy Desk source and documentation are distributed under [MIT](LICENSE). Dependencies and model fixtures retain the licenses below. Meshy is a separate service; its names identify compatibility. This project is unaffiliated with Meshy, and generated assets remain subject to the originating service and account's applicable terms. No Meshy service or model weights are distributed here.

## Fox test fixtures

`artifacts/meshy/khronos-fox-original.glb` is the Khronos glTF Sample Assets **Fox** model. The original file's SHA256 is `d97044e701822bac5a62696459b27d7b375aada5de8574ed4362edbba94771f7`.

- Model: PixelMannen, 2014, [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/legalcode).
- Rigging and animation: tomkranis, 2014, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/legalcode).
- glTF conversion: AsoboStudio and scurest, 2017, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/legalcode).
- [Original GLB](https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Fox/glTF-Binary/Fox.glb) · [upstream attribution](https://github.com/KhronosGroup/glTF-Sample-Assets/blob/main/Models/Fox/README.md).

`artifacts/meshy/khronos-fox-roblox.glb` is a modified copy for interoperability checks: vertex-accessor preparation and wrapper nodes that center and scale the scene. The existing embedded PNG is preserved unchanged. Geometry, skinning and animation content originate from the same Fox model and retain the attribution above. These changes do not imply endorsement or a verified Roblox Studio import. Fixture hashes are recorded in `artifacts/meshy/fixtures.json`.

## Export implementation

The capture adapter and GLB converter in this distribution were independently implemented against the repository's behavioral tests, caller interfaces, the [glTF 2.0 format](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html) and its [texture-transform extension](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_texture_transform). The previous capture/converter implementations were excluded from the replacement implementer's inputs and are not distributed. The userscript builder was rewritten with standard DOM page-context installation. These new implementation files are covered by this repository's MIT license; no redistribution grant for an earlier userscript is asserted or required for them.

## Dependencies

Dependencies install through npm; their license texts accompany their installed packages. `package-lock.json` pins versions, integrity hashes and transitive dependency license metadata.

| Package | License |
| --- | --- |
| `@modelcontextprotocol/client`, `@modelcontextprotocol/server`, `@modelcontextprotocol/core` | Apache-2.0 |
| `@napi-rs/keyring` and its platform packages | MIT |
| `playwright-core` | Apache-2.0 |
| `zod` | MIT |
| `typescript` | Apache-2.0 |
| `jsonc-parser` | MIT |
| `@types/node` | MIT |

See the lockfile and installed package notices for other transitive dependencies. Google Chrome is required locally and is not bundled.

## Interface fixture

`test/fixtures/hosted-capabilities.json` records the names, parameter/output shapes, enum values and constraints of 19 hosted Meshy interfaces for interoperability tests. Vendor descriptive prose was omitted. Its source is the [Meshy MCP service](https://mcp.meshy.ai/mcp); it is a test snapshot, not a promise that live capabilities or prices remain unchanged.
