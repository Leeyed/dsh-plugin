import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs, { appendFileSync, closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { writeAgyArchive, writeAgyTitle } from '../engines/agy-archive.mjs'
import { ensureSharedDirLink, ensureSharedPlainFileLink } from '../server/profile-files.mjs'
import { ensureSharedJsonlLink } from '../server/profile-jsonl.mjs'
import { ensureSharedSqliteLink } from '../server/profile-sqlite.mjs'
import { migrateProfileHistories } from '../server/shared-assets.mjs'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dc-history-race-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function profileHome(t: TestContext) {
  const home = fixture(t)
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
    const previous = process.env[key]
    delete process.env[key]
    if (previous !== undefined) t.after(() => { process.env[key] = previous })
  }
  return home
}

// Inject one competing filesystem operation at the actual synchronous commit boundary.
function race(method: 'renameSync' | 'copyFileSync' | 'linkSync' | 'symlinkSync' | 'writeFileSync', inject: (from: string, to: string) => void, run: () => void) {
  const original = fs[method]
  Reflect.set(fs, method, new Proxy(original, {
    apply(target, self, args) {
      inject(String(args[0]), String(args[1]))
      return Reflect.apply(target, self, args)
    },
  }))
  syncBuiltinESMExports()
  try { run() } finally {
    Reflect.set(fs, method, original)
    syncBuiltinESMExports()
  }
}

test('AGY does not remove a temporary path it could not create', t => {
  const root = fixture(t)
  const write = writeFileSync
  let occupied = ''
  assert.throws(() => race('writeFileSync', path => {
    if (path.endsWith('.tmp')) {
      occupied = path
      write(path, 'not ours')
    }
  }, () => writeAgyArchive(root, 'id', true)), { code: 'EEXIST' })
  assert.equal(readFileSync(occupied, 'utf8'), 'not ours')
})

test('filesystems without hard links refuse replacement before moving the live annotations', t => {
  const root = fixture(t), folder = join(root, 'annotations'), file = join(folder, 'id.pbtxt')
  mkdirSync(folder)
  writeFileSync(file, 'title:"keep"')
  assert.throws(() => race('linkSync', () => { throw new Error('unsupported') }, () => writeAgyArchive(root, 'id', true)))
  assert.equal(readFileSync(file, 'utf8'), 'title:"keep"')
  assert.deepEqual(readdirSync(folder), ['id.pbtxt'])
})

for (const [kind, ensure] of [
  ['directory', ensureSharedDirLink], ['JSONL', ensureSharedJsonlLink],
  ['SQLite', ensureSharedSqliteLink], ['instructions', ensureSharedPlainFileLink],
] as const) {
  test(`failed ${kind} relinking preserves the stale link for a retry`, { skip: process.platform === 'win32' }, t => {
    const root = fixture(t), native = join(root, 'native'), old = join(root, 'old')
    if (kind === 'directory') mkdirSync(native)
    else writeFileSync(native, '')
    fs.symlinkSync('missing', old)
    const deny = () => { throw new Error('denied') }
    assert.throws(() => race('symlinkSync', deny, () => ensure(native, old)), /denied/)
    assert.equal(fs.readlinkSync(old), 'missing')
    assert.equal(ensure(native, old).status, 'relinked')
    assert.equal(fs.readlinkSync(old), native)
    assert.equal(ensure(native, old).status, 'linked')
    assert.deepEqual(readdirSync(root).sort(), ['native', 'old'])
  })
}

for (const state of ['missing', 'same', 'different']) {
  test(`failed instruction linking retains the original when native data is ${state}`, t => {
    const root = fixture(t), native = join(root, 'native'), old = join(root, 'old')
    if (state !== 'missing') writeFileSync(native, state)
    writeFileSync(old, 'same')
    const deny = (from: string, to: string) => { if (from === native && to === old) throw new Error('denied') }
    assert.throws(() => race('symlinkSync', deny, () => race('linkSync', deny, () => ensureSharedPlainFileLink(native, old))), /denied/)
    assert.equal(readFileSync(old, 'utf8'), 'same')
    assert.equal(readFileSync(native, 'utf8'), state === 'different' ? 'different' : 'same')
  })
}

test('a failed SQLite relink does not abort other account migrations', { skip: process.platform === 'win32' }, t => {
  const home = profileHome(t), store = join(home, 'store'), profiles = join(store, 'profiles', 'codex')
  const list = ['broken', 'ready'].map(id => ({ id, kind: 'isolated' }))
  for (const { id } of list) mkdirSync(join(profiles, id, 'sessions'), { recursive: true })
  const old = join(profiles, 'broken', 'state_5.sqlite')
  mkdirSync(join(home, '.codex'))
  writeFileSync(join(home, '.codex', 'state_5.sqlite'), '')
  fs.symlinkSync('missing', old)
  const merge = () => migrateProfileHistories({ home, store, profilesByEngine: { codex: list } })
  race('symlinkSync', (_, to) => { if (to === old) throw new Error('denied') }, () => {
    const result = merge()
    assert.equal(result.ok, false)
    assert.equal(result.migratedCount, 1)
    assert.ok(result.warnings.some(message => message.includes('denied')))
    assert.ok(lstatSync(join(profiles, 'ready', 'sessions')).isSymbolicLink())
    assert.equal(fs.readlinkSync(old), 'missing')
  })
  assert.equal(merge().migratedCount, 1)
})

test('a failed JSONL link preserves both versions of a conflicting record', t => {
  const root = fixture(t), native = join(root, 'native'), old = join(root, 'old')
  const first = '{"id":"s","timestamp":1}\n', second = '{"id":"s","timestamp":2}\n'
  writeFileSync(native, first)
  writeFileSync(old, second)
  const deny = (from: string, to: string) => { if (from === native && to === old) throw new Error('denied') }
  assert.throws(() => race('symlinkSync', deny, () => race('linkSync', deny, () => ensureSharedJsonlLink(native, old))), /denied/)
  assert.equal(readFileSync(native, 'utf8'), first)
  assert.equal(readFileSync(old, 'utf8'), second)
})

for (const operation of ['archive', 'rename']) {
  test(`AGY ${operation} cannot overwrite a native replacement after the last stat`, t => {
    const root = fixture(t), folder = join(root, 'annotations'), file = join(folder, 'id.pbtxt')
    mkdirSync(folder)
    writeFileSync(file, 'title:"old"')
    const incoming = join(root, 'incoming')
    writeFileSync(incoming, 'title:"new"')
    const move = renameSync
    let injected = false
    assert.throws(() => race('renameSync', (from, to) => {
      if (!injected && (from === file || to === file)) {
        injected = true
        move(incoming, file)
      }
    }, () => operation === 'archive' ? writeAgyArchive(root, 'id', true) : writeAgyTitle(root, 'id', 'mine')), /changed/)
    assert.ok(injected)
    assert.equal(readFileSync(file, 'utf8'), 'title:"new"')
    assert.deepEqual(readdirSync(folder), ['id.pbtxt'])
  })
}

test('history migration cannot remove a new conversation created during the copy', t => {
  const root = fixture(t), native = join(root, 'native'), old = join(root, 'old')
  mkdirSync(old)
  writeFileSync(join(old, 'first'), 'first')
  assert.throws(() => race('copyFileSync', from => {
    if (from === join(old, 'first')) writeFileSync(join(old, 'late'), 'late')
  }, () => ensureSharedDirLink(native, old)), /changed/)
  assert.ok(lstatSync(old).isDirectory())
  assert.equal(readFileSync(join(old, 'late'), 'utf8'), 'late')
  assert.equal(ensureSharedDirLink(native, old).status, 'migrated')
  assert.equal(readFileSync(join(native, 'late'), 'utf8'), 'late')
})

for (const side of ['native', 'isolated']) {
  test(`a concurrent ${side} JSONL append aborts the merge without losing either input`, t => {
    const root = fixture(t), native = join(root, 'native'), old = join(root, 'old')
    const late = '{"id":"late"}\n'
    writeFileSync(native, '{"id":"native"}\n')
    writeFileSync(old, '{"id":"old"}\n')
    let injected = false
    assert.throws(() => ensureSharedJsonlLink(native, old, { keyFn(row) {
      if (!injected) {
        injected = true
        appendFileSync(side === 'native' ? native : old, late)
      }
      return row.id
    } }), /changed/)
    assert.equal(readFileSync(native, 'utf8'), '{"id":"native"}\n' + (side === 'native' ? late : ''))
    assert.equal(readFileSync(old, 'utf8'), '{"id":"old"}\n' + (side === 'isolated' ? late : ''))
    assert.equal(ensureSharedJsonlLink(native, old).status, 'migrated')
    assert.equal(readFileSync(native, 'utf8').match(/late/g)?.length, 1)
  })
}

test('Linux: an external open history writer blocks migration until it closes', { skip: process.platform !== 'linux' }, async t => {
  const root = fixture(t), native = join(root, 'native'), old = join(root, 'old')
  mkdirSync(old)
  const fd = openSync(join(old, 'message'), 'a')
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore', fd] })
  closeSync(fd)
  const closed = once(child, 'close')
  try {
    await once(child, 'spawn')
    assert.throws(() => ensureSharedDirLink(native, old), /in use/)
    assert.ok(lstatSync(old).isDirectory())
  } finally {
    child.stdin?.end()
    await closed
  }
  assert.equal(ensureSharedDirLink(native, old).status, 'migrated')
})

test('migration counts only completed profiles and leaves a busy profile untouched', { skip: process.platform !== 'linux' }, t => {
  const home = profileHome(t), store = join(home, 'store')
  const list = ['busy', 'ready'].map(id => ({ id, kind: 'isolated' }))
  const base = join(store, 'profiles', 'claude')
  for (const { id } of list) {
    mkdirSync(join(base, id, 'projects'), { recursive: true })
    writeFileSync(join(base, id, 'projects', `${id}.jsonl`), id)
  }
  const merge = () => migrateProfileHistories({ home, store, profilesByEngine: { claude: list } })
  const fd = openSync(join(base, 'busy', 'history.jsonl'), 'a')
  try {
    const result = merge()
    assert.equal(result.ok, false)
    assert.equal(result.migratedCount, 1)
    assert.ok(lstatSync(join(base, 'ready', 'projects')).isSymbolicLink())
    assert.ok(lstatSync(join(base, 'busy', 'projects')).isDirectory())
    assert.deepEqual(readdirSync(join(base, 'busy')).sort(), ['history.jsonl', 'projects'])
  } finally { closeSync(fd) }
  assert.equal(merge().migratedCount, 1)
  assert.equal(merge().migratedCount, 0)
})
