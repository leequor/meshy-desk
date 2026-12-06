import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const rootFiles = new Set(['.gitignore', '.gitattributes', 'package.json', 'package-lock.json', 'tsconfig.json', 'Open Meshy Desk.cmd', 'README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'])
const fixtures = new Set(['artifacts/meshy/khronos-fox-original.glb', 'artifacts/meshy/khronos-fox-roblox.glb', 'artifacts/meshy/fixtures.json'])
const privateName = /^(?:\.env(?:\..*)?|accounts\.json|downloads\.json|service\.json|credentials.*\.json|.*cookies.*\.json|.*storage-state.*\.json|.*\.(?:pem|key|part|tmp|log))$/i

export function publicPath(path) {
  return !privateName.test(basename(path)) && (rootFiles.has(path) || fixtures.has(path) || /^(?:src|test|scripts|skills|docs|\.github)\/(?!.*(?:^|\/)\.\.?\/)[^\x00]*\.(?:ts|js|mjs|json|md|html|css|svg|png|ya?ml)$/.test(path))
}

export function scanText(text) {
  const issues = []
  for (const [name, pattern] of [
    ['private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
    ['GitHub credential', /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
    ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
    ['embedded JWT', /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/],
    ['personal mailbox', /\b[A-Za-z0-9.+_-]+@(?:gmail|outlook|hotmail|yahoo|icloud)\.com\b/i],
  ]) if (pattern.test(text)) issues.push(name)
  const normalized = text.replaceAll('\\\\', '\\').replaceAll('\\', '/')
  if (normalized.toLowerCase().includes(homedir().replaceAll('\\', '/').toLowerCase() + '/')) issues.push('private home path')
  return issues
}

export function assertIndexMatches(directory = root) {
  try { execFileSync('git', ['diff', '--quiet', '--exit-code', '--'], { cwd: directory, stdio: 'ignore' }) }
  catch { throw new Error('Working files differ from the git index; stage the reviewed contents before checking the release.') }
}

async function sourceFiles(directory = '') {
  const files = []
  for (const entry of await readdir(resolve(root, directory), { withFileTypes: true })) {
    const path = (directory ? `${directory}/` : '') + entry.name
    if (!directory && ['node_modules', 'dist', 'reports', '.git', '.superpowers', '.playwright-mcp', 'release'].includes(entry.name)) continue
    if (path.startsWith('artifacts/') && path !== 'artifacts/meshy' && !fixtures.has(path)) continue
    assert.ok(!entry.isSymbolicLink(), `Do not redistribute a symlink: ${path}`)
    if (entry.isDirectory()) files.push(...await sourceFiles(path))
    else files.push(path)
  }
  return files
}

export async function checkRelease() {
  let files, indexed = false
  try {
    const tracked = execFileSync('git', ['ls-files', '--cached', '-z'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().split('\0').filter(Boolean)
    indexed = true
    files = tracked.length ? tracked : await sourceFiles()
  } catch { files = await sourceFiles() }
  if (indexed) assertIndexMatches()
  files.sort()
  for (const required of [...rootFiles, ...fixtures, 'skills/meshy-assets/SKILL.md', 'skills/meshy-assets/routing.md', 'test/fixtures/hosted-capabilities.json', '.github/workflows/ci.yml', 'docs/architecture.svg']) assert.ok(files.includes(required), `Missing public file: ${required}`)
  const manifest = [], findings = []
  let links = 0
  for (const file of files) {
    assert.ok(publicPath(file), `Unexpected release file: ${file}`)
    const path = resolve(root, file), stat = await lstat(path)
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `Not a regular public file: ${file}`)
    const bytes = await readFile(path)
    manifest.push({ file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
    if (/\.(?:glb|png)$/.test(file)) continue
    const text = bytes.toString('utf8')
    for (const issue of scanText(text)) findings.push({ file, issue })
    if (!file.endsWith('.md')) continue
    for (const match of text.matchAll(/!?\[[^\]]*\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)) {
      const href = match[1]
      if (/^(?:[a-z]+:|#)/i.test(href)) continue
      const target = resolve(root, file, '..', decodeURIComponent(href.split('#')[0]))
      const local = relative(root, target)
      assert.ok(local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local), `Link leaves repository: ${file}`)
      await lstat(target).catch(() => { throw new Error(`Broken link in ${file}: ${href}`) })
      links++
    }
  }
  assert.deepEqual(findings, [], 'Release contains potential private material; review filenames and categories without printing credentials')
  const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(await readFile(resolve(root, 'package-lock.json'), 'utf8'))
  assert.equal(pkg.name, 'meshy-desk')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.private, true, 'Source release must not accidentally publish to npm')
  assert.equal(lock.name, pkg.name)
  assert.equal(lock.packages[''].name, pkg.name)
  assert.equal(lock.version, pkg.version)
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies)
  assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies)
  for (const dependency of Object.values(lock.packages)) if (dependency.resolved) assert.ok(dependency.resolved.startsWith('https://registry.npmjs.org/'), 'Non-public package source in lockfile')
  assert.equal(pkg.dependencies['@modelcontextprotocol/client'], '2.4.0')
  assert.equal(pkg.dependencies['@modelcontextprotocol/server'], '2.4.0')
  const contracts = JSON.parse(await readFile(resolve(root, 'test/fixtures/hosted-capabilities.json'), 'utf8'))
  assert.deepEqual(Object.keys(contracts), ['tools'])
  assert.equal(contracts.tools.length, 19)
  const fixtureManifest = JSON.parse(await readFile(resolve(root, 'artifacts/meshy/fixtures.json'), 'utf8'))
  const { parseGLB, validateCapturedModel } = await import('../dist/src/meshy/roblox-glb.js')
  for (const fixture of fixtureManifest.files) {
    const file = `artifacts/meshy/${fixture.file}`
    assert.ok(fixtures.has(file), 'Unknown binary fixture')
    const entry = manifest.find(entry => entry.file === file)
    assert.equal(entry?.bytes, fixture.bytes)
    assert.equal(entry?.sha256, fixture.sha256)
    const bytes = await readFile(resolve(root, file))
    validateCapturedModel(bytes, 'animation')
    const { json } = parseGLB(bytes)
    assert.equal(json.animations.length, 3)
    if (fixture.file.includes('roblox')) assert.ok(json.images.every(image => image.mimeType === 'image/png'))
  }
  const report = { checkedAt: new Date().toISOString(), files: manifest.length, localLinks: links, privacyFindings: findings, fixturesVerified: fixtureManifest.files.length, manifest, limits: ['Pattern-based privacy checks supplement review; they cannot prove absence of every secret.', 'External links and live Meshy operations are not exercised.'] }
  await mkdir(resolve(root, 'reports'), { recursive: true })
  await writeFile(resolve(root, 'reports/release-check.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(`Release check passed: ${manifest.length} public files, ${links} local links, ${fixtureManifest.files.length} verified Fox fixtures, no privacy findings.`)
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await checkRelease()
