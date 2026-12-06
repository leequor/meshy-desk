import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanText, publicPath, assertIndexMatches } from '../scripts/check-release.mjs'

test('release privacy gate detects credential material and private mailboxes without rejecting public config or synthetic fixtures', () => {
  assert.ok(scanText('-----BEGIN ' + 'PRIVATE KEY-----').length)
  assert.ok(scanText('ghp_' + 'a'.repeat(36)).length)
  assert.ok(scanText('someone@' + 'gmail.com').length)
  assert.deepEqual(scanText('artist+one@example.com sb_publishable_public_app_config access_token: "fake-token"'), [])
})

test('release manifest excludes user state, generated files and unexpected root configuration', () => {
  for (const file of ['src/index.ts', 'test/fixtures/hosted-capabilities.json', 'docs/dashboard.png', 'artifacts/meshy/khronos-fox-original.glb']) assert.equal(publicPath(file), true, file)
  for (const file of ['accounts.json', 'opencode.json', 'src/accounts.json', 'reports/private.png', 'artifacts/user.glb', '.env', 'test/cookies.json']) assert.equal(publicPath(file), false, file)
})

test('release gate refuses sanitized working files when different bytes remain staged', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'meshy-index-check-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: directory })
  const file = join(directory, 'README.md')
  await writeFile(file, 'sensitive staged fixture')
  execFileSync('git', ['add', '--', 'README.md'], { cwd: directory })
  await writeFile(file, 'sanitized working fixture')
  assert.throws(() => assertIndexMatches(directory), /index|staged/i)
  execFileSync('git', ['add', '--', 'README.md'], { cwd: directory })
  assert.doesNotThrow(() => assertIndexMatches(directory))
})
