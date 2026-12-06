import { constants } from 'node:fs'
import { access, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, modify, applyEdits } from 'jsonc-parser'

const checkout = fileURLToPath(new URL('../', import.meta.url))
const readOptional = path => readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return undefined; throw error })

// Edit JSONC in place: comments and unrelated settings, including provider secrets, stay local.
export async function installOpenCode({ root = checkout, configDirectory = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode'), dryRun = false, replace = false } = {}) {
  root = resolve(root)
  await access(join(root, 'dist', 'src', 'index.js')).catch(() => { throw new Error('Run npm run build before setup.') })
  const json = join(configDirectory, 'opencode.json'), jsonc = join(configDirectory, 'opencode.jsonc')
  const [plain, commented] = await Promise.all([readOptional(json), readOptional(jsonc)])
  if (plain !== undefined && commented !== undefined) throw new Error('Both opencode.json and opencode.jsonc exist. Keep one active global config before setup.')
  const target = commented !== undefined ? jsonc : json
  const savedConfig = commented ?? plain
  const original = savedConfig ?? '{}\n'
  const errors = []
  const config = parse(original, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length || !config || typeof config !== 'object' || Array.isArray(config)) throw new Error('The existing OpenCode config is invalid; no files were changed.')
  for (const value of [config.mcp, config.mcp?.servers]) if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error('MCP settings must be objects; no files were changed.')
  if (config.instructions !== undefined && (!Array.isArray(config.instructions) || config.instructions.some(value => typeof value !== 'string'))) throw new Error('Expected the V2 instructions array; merge the documented configuration manually.')
  const server = { type: 'local', command: [process.execPath, join(root, 'dist', 'src', 'index.js')], cwd: root, protocol: '2026-07-28', pool: true, timeout: { startup: 30000, catalog: 30000, execution: 600000 } }
  const previous = config.mcp?.servers?.['meshy-account-manager']
  if (previous !== undefined && !isDeepStrictEqual(previous, server) && !replace) throw new Error('meshy-account-manager already has a different configuration. Inspect it first; --replace explicitly migrates this entry.')
  const skillPath = join(configDirectory, 'skills', 'meshy-assets', 'SKILL.md')
  const rulePath = join(configDirectory, 'meshy-assets.md')
  const rootPath = root.replaceAll('\\', '/')
  const skill = (await readFile(join(root, 'skills', 'meshy-assets', 'SKILL.md'), 'utf8')).replaceAll('{{MESHY_DESK_ROOT}}', rootPath)
  const rule = await readFile(join(root, 'skills', 'meshy-assets', 'routing.md'), 'utf8')
  const support = await Promise.all([[skillPath, skill], [rulePath, rule]].map(async ([path, text]) => ({ path, text, before: await readOptional(path) })))
  if (support.some(file => file.before !== undefined && file.before !== file.text) && !replace) throw new Error('An existing Meshy skill or routing file differs. Inspect it before using --replace.')
  const instruction = rulePath.replaceAll('\\', '/')
  const patches = [[['mcp', 'servers', 'meshy-account-manager'], server], [['instructions'], [...new Set([...(config.instructions || []), instruction])]]]
  if (!config.$schema) patches.unshift([['$schema'], 'https://opencode.ai/config.json'])
  let updated = original
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: original.includes('\r\n') ? '\r\n' : '\n' }
  for (const [path, value] of patches) updated = applyEdits(updated, modify(updated, path, value, { formattingOptions }))
  const files = [...support, { path: target, text: updated, before: savedConfig }].filter(file => file.text !== file.before)
  const summary = { config: target, skill: skillPath, routing: rulePath, checkout: root, changed: files.length > 0, dryRun, backups: [] }
  if (dryRun) return summary
  const committed = []
  try {
    // Prepare every file and backup before publishing any watched configuration.
    for (const file of files) {
      await mkdir(dirname(file.path), { recursive: true })
      if (file.before !== undefined) {
        let backup = `${file.path}.meshy-desk-backup`
        try { await copyFile(file.path, backup, constants.COPYFILE_EXCL) }
        catch (error) {
          if (error.code !== 'EEXIST') throw error
          backup += `.${randomUUID()}`
          await copyFile(file.path, backup, constants.COPYFILE_EXCL)
        }
        summary.backups.push(backup)
      }
      file.temporary = `${file.path}.${randomUUID()}.tmp`
      await writeFile(file.temporary, file.text, { mode: 0o600, flag: 'wx' })
    }
    // Supporting files go first, then the config that refers to them.
    for (const file of files) {
      await rename(file.temporary, file.path)
      committed.push(file)
    }
  } catch (error) {
    const failures = [error]
    for (const file of committed.reverse()) {
      try {
        if (file.before === undefined) await rm(file.path)
        else { await writeFile(file.temporary, file.before, { mode: 0o600 }); await rename(file.temporary, file.path) }
      } catch (restoreError) { failures.push(restoreError) }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Setup failed; restoring some files also failed. Use the saved backups.')
    throw error
  } finally {
    await Promise.all(files.filter(file => file.temporary).map(file => rm(file.temporary, { force: true })))
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.platform !== 'win32') throw new Error('Meshy Desk currently supports Windows only.')
    const args = process.argv.slice(2)
    let configDirectory
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--config-dir' && args[i + 1] && !args[i + 1].startsWith('--')) configDirectory = resolve(args[++i])
      else if (!['--dry-run', '--replace'].includes(args[i])) throw new Error('Usage: npm run setup:opencode -- [--dry-run] [--replace] [--config-dir <directory>]')
    }
    console.log(JSON.stringify(await installOpenCode({ configDirectory, dryRun: args.includes('--dry-run'), replace: args.includes('--replace') }), null, 2))
    console.log('OpenCode loads saved configuration automatically. Keep this checkout in place; connect accounts in the dashboard.')
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
