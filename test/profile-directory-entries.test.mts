import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { migrateClaudeSharedHistory } from '../server/profile-migration.mjs'

for (const kind of ['directory link', 'dangling link', 'FIFO'] as const) {
  test(`directory migration reports a nested ${kind} without losing other entries`, { skip: kind !== 'directory link' && process.platform === 'win32' }, t => {
    const root = mkdtempSync(join(tmpdir(), 'dc-migrate-entry-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const native = join(root, 'native'), old = join(root, 'old'), projects = join(old, 'projects')
    const parent = join(projects, 'nested'), entry = join(parent, 'entry'), target = join(root, 'target')
    mkdirSync(parent, { recursive: true })
    mkdirSync(join(native, 'projects'), { recursive: true })
    writeFileSync(join(projects, 'ordinary'), 'preserve')
    if (kind === 'FIFO') execFileSync('mkfifo', [entry])
    else if (kind === 'directory link') {
      mkdirSync(target)
      writeFileSync(join(target, 'marker'), 'outside')
      symlinkSync(target, entry, 'junction')
    } else symlinkSync(target, entry)

    const { dirs } = migrateClaudeSharedHistory(native, old)
    const type = kind === 'FIFO' ? 'special file' : 'symbolic link'
    assert.partialDeepStrictEqual(dirs, {
      projects: { status: 'failed', error: `Cannot migrate ${type} at ${join('nested', 'entry')}; original directory retained` },
      plans: { status: 'created' },
    })
    assert.ok(lstatSync(projects).isDirectory())
    assert.equal(readFileSync(join(projects, 'ordinary'), 'utf8'), 'preserve')
    assert.equal(existsSync(join(native, 'projects', 'ordinary')), false)
    if (kind === 'FIFO') assert.ok(lstatSync(entry).isFIFO())
    else assert.ok(lstatSync(entry).isSymbolicLink())
    if (kind === 'directory link') assert.equal(readFileSync(join(entry, 'marker'), 'utf8'), 'outside')
  })
}
