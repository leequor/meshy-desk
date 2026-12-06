import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { Script } from 'node:vm'

const root = new URL('../', import.meta.url)
const converter = await readFile(new URL('dist/src/meshy/roblox-glb.js', root), 'utf8')
const capture = await readFile(new URL('src/meshy/roblox-capture.js', root), 'utf8')
const license = (await readFile(new URL('LICENSE', root), 'utf8')).split('\n').map(line => '// ' + line).join('\n')
const metadata = `// ==UserScript==
// @name         Meshy Desk Roblox Export
// @namespace    meshy-desk.local
// @version      0.1.0
// @description  Save supported Meshy viewer models and a separate PNG-textured GLB for Roblox preparation.
// @author       Meshy Desk contributors
// @license      MIT
// @match        https://meshy.ai/*
// @match        https://*.meshy.ai/*
// @run-at       document-start
// @grant        none
// @sandbox      raw
// @inject-into  page
// ==/UserScript==
`
const payload = ['(() => {', converter.replace(/^export /gm, ''), 'window.MeshyRoblox = { parseGLB, validateCapturedModel, cleanGLBForRoblox };', capture, '})();'].join('\n')
// An isolated userscript world must attach the observers to the viewer's page world.
const output = metadata + license + `
((code) => {
  const mount = () => {
    if (!document.documentElement) return false;
    const element = Object.assign(document.createElement('script'), { textContent: code });
    document.documentElement.appendChild(element);
    element.remove();
    return true;
  };
  if (mount()) return;
  const pending = new MutationObserver(() => { if (mount()) pending.disconnect(); });
  pending.observe(document, { subtree: true, childList: true });
})(${JSON.stringify(payload)});
`
new Script(output, { filename: 'meshy-desk-roblox.user.js' })
await mkdir(new URL('artifacts/', root), { recursive: true })
await writeFile(new URL('artifacts/meshy-desk-roblox.user.js', root), output)
console.log('Built artifacts/meshy-desk-roblox.user.js')
