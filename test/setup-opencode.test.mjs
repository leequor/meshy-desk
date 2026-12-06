import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { parse } from 'jsonc-parser'
import { installOpenCode } from '../scripts/setup-opencode.mjs'

test('setup preserves JSONC, unrelated credentials and existing instructions, and persists portable paths idempotently', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'meshy-setup-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const target = join(directory, 'opencode.jsonc')
  const original = '{\n  // keep this comment\n  "model":"provider/model",\n  "providers":{"example":{"settings":{"apiKey":"local-fixture-secret"}}},\n  "instructions":["team.md"],\n  "mcp":{"servers":{"other":{"type":"remote","url":"https://example.com/mcp"}}},\n}\n'
  await writeFile(target, original)
  const dry = await installOpenCode({ configDirectory: directory, dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.deepEqual(await readdir(directory), ['opencode.jsonc'])
  await installOpenCode({ configDirectory: directory })
  const saved = await readFile(target, 'utf8'), config = parse(saved)
  assert.match(saved, /keep this comment/)
  assert.equal(config.providers.example.settings.apiKey, 'local-fixture-secret')
  assert.deepEqual(config.mcp.servers.other, { type: 'remote', url: 'https://example.com/mcp' })
  assert.equal(config.mcp.servers['meshy-account-manager'].pool, true)
  assert.equal(config.mcp.servers['meshy-account-manager'].cwd, dry.checkout)
  assert.equal(config.instructions[0], 'team.md')
  assert.equal(await readFile(`${target}.meshy-desk-backup`, 'utf8'), original)
  const skill = await readFile(dry.skill, 'utf8')
  assert.ok(skill.includes(dry.checkout.replaceAll('\\', '/')))
  assert.ok(!skill.includes('{{MESHY_DESK_ROOT}}'))
  await installOpenCode({ configDirectory: directory })
  assert.equal(await readFile(target, 'utf8'), saved)
  assert.equal(parse(saved).instructions.length, 2)
  const different = saved.replace('2026-07-28', 'legacy')
  await writeFile(target, different)
  await assert.rejects(installOpenCode({ configDirectory: directory }), /different configuration/)
  assert.equal(await readFile(target, 'utf8'), different)
  await installOpenCode({ configDirectory: directory, replace: true })
  assert.equal(parse(await readFile(target, 'utf8')).mcp.servers['meshy-account-manager'].protocol, '2026-07-28')
  assert.equal(await readFile(`${target}.meshy-desk-backup`, 'utf8'), original, 'reinstall must not overwrite the first backup containing unrelated credentials')
})

test('setup refuses invalid configs and conflicting skills before writing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'meshy-setup-invalid-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const target = join(directory, 'opencode.json')
  await writeFile(target, '{"model":')
  await assert.rejects(installOpenCode({ configDirectory: directory }), /invalid/)
  assert.deepEqual(await readdir(directory), ['opencode.json'])
  await writeFile(target, '{}')
  await mkdir(join(directory, 'skills', 'meshy-assets'), { recursive: true })
  const skill = join(directory, 'skills', 'meshy-assets', 'SKILL.md')
  await writeFile(skill, 'user-maintained skill')
  await assert.rejects(installOpenCode({ configDirectory: directory }), /differs/)
  assert.equal(await readFile(skill, 'utf8'), 'user-maintained skill')
  assert.equal(await readFile(target, 'utf8'), '{}')
})

test('setup backs up custom supporting files before explicit replacement and ignores object key order', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'meshy-setup-replace-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const first = await installOpenCode({ configDirectory: directory })
  const config = parse(await readFile(first.config, 'utf8'))
  const server = config.mcp.servers['meshy-account-manager']
  config.mcp.servers['meshy-account-manager'] = Object.fromEntries(Object.entries(server).reverse())
  await writeFile(first.config, JSON.stringify(config))
  await installOpenCode({ configDirectory: directory })
  await writeFile(first.skill, 'custom skill')
  await writeFile(first.routing, 'custom routing')
  await installOpenCode({ configDirectory: directory, replace: true })
  assert.equal(await readFile(`${first.skill}.meshy-desk-backup`, 'utf8'), 'custom skill')
  assert.equal(await readFile(`${first.routing}.meshy-desk-backup`, 'utf8'), 'custom routing')
  assert.match(await readFile(first.skill, 'utf8'), /accountId/)
})

test('setup CLI refuses a missing config directory argument instead of writing to a flag-named directory', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'meshy-setup-cli-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const script = fileURLToPath(new URL('../scripts/setup-opencode.mjs', import.meta.url))
  const invalid = spawnSync(process.execPath, [script, '--config-dir', '--replace'], { cwd: directory, encoding: 'utf8' })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /Usage:/)
  assert.deepEqual(await readdir(directory), [])
  const dry = spawnSync(process.execPath, [script, '--config-dir', join(directory, 'config with spaces'), '--dry-run'], { cwd: directory, encoding: 'utf8' })
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /"dryRun": true/)
  assert.deepEqual(await readdir(directory), [])
})
