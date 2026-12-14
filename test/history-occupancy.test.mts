import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { historyOccupied } from '../server/history-occupancy.mjs'

const linux = { skip: process.platform !== 'linux' }

type FakeProcess = { state?: string; owner?: number; effective?: number; targets?: string[] }

function fixture(t: TestContext): string {
  const root = fs.mkdtempSync(join(tmpdir(), 'dsh-history-occupancy-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return root
}

function procFixture(t: TestContext) {
  const root = fixture(t)
  const proc = join(root, 'proc')
  const uid = process.getuid?.()
  assert.notEqual(uid, undefined)
  assert.ok(typeof uid === 'number')
  const inspected: string[] = []
  const denied = new Set<string>()
  fs.mkdirSync(proc)
  function add(pid: number, name: string, { state = 'S', owner = uid, effective = owner, targets = [] }: FakeProcess = {}) {
    const dir = join(proc, String(pid))
    fs.mkdirSync(join(dir, 'fd'), { recursive: true })
    fs.writeFileSync(join(dir, 'status'), `Name:\t${name}\nState:\t${state}\nUid:\t${owner}\t${effective}\t${effective}\t${effective}\n`)
    for (const [i, target] of targets.entries()) fs.symlinkSync(target, join(dir, 'fd', String(i)))
    return dir
  }
  add(process.pid, 'node')
  function translate(path: fs.PathLike) {
    if (typeof path !== 'string' || !/^\/proc(?:\/|$)/.test(path)) return path
    inspected.push(path)
    if (!/^\/proc(?:\/\d+(?:\/status|\/fd(?:\/\d+)?)?)?$/.test(path)) throw new Error('unexpected proc entry')
    if (denied.has(path)) throw Object.assign(new Error('synthetic permission denial'), { code: 'EACCES' })
    return join(proc, path.slice('/proc'.length))
  }
  const { readdirSync, readFileSync, readlinkSync } = fs
  t.mock.method(fs, 'readdirSync', (path: fs.PathLike) => readdirSync(translate(path)))
  t.mock.method(fs, 'readFileSync', (path: fs.PathOrFileDescriptor, encoding: 'utf8') =>
    readFileSync(typeof path === 'number' ? path : translate(path), encoding))
  t.mock.method(fs, 'readlinkSync', (path: fs.PathLike) => readlinkSync(translate(path)))
  syncBuiltinESMExports()
  return { root, proc, uid, add, denied, inspected }
}

test('matching live engine names block even without open history FDs', linux, t => {
  const { add, inspected, uid } = procFixture(t)
  const pid = process.pid + 1
  for (const engine of ['agy', 'codex', 'claude']) {
    add(pid, engine, { owner: uid + 1, effective: uid })
    assert.equal(historyOccupied(engine, []), true, engine)
    assert.equal(historyOccupied('different-engine', []), false, engine)
  }
  assert.ok(inspected.every(path => path === '/proc' || path.endsWith('/status')))
})

test('other UIDs, zombies and lookalike names do not block migration', linux, t => {
  const { add, root, uid } = procFixture(t)
  const pid = process.pid + 1
  const history = join(root, 'history')
  add(pid, 'claude', { owner: uid + 1, targets: [history] })
  add(pid + 1, 'claude', { state: 'Z' })
  add(pid + 2, 'claudex', { targets: [`${history}-other/session.jsonl`, 'pipe:[123]'] })
  assert.equal(historyOccupied('claude', [history]), false)
})

test('a same-UID process with any name can hold an exact path, descendant or SQLite sidecar', linux, t => {
  const { add, root } = procFixture(t)
  const dir = join(root, 'sessions')
  const db = join(root, 'state.sqlite')
  const targets = [dir, join(dir, 'nested', 'session.jsonl') + ' (deleted)', `${db}-wal`, `${db}-shm`, `${db}-journal`]
  add(process.pid + 1, 'other', { targets })
  assert.equal(historyOccupied('codex', [join(root, 'different'), dir]), true)
  assert.equal(historyOccupied('codex', [join(dir, 'nested')]), true)
  assert.equal(historyOccupied('codex', [db]), true)
  assert.equal(historyOccupied('codex', [join(root, 'different')]), false)
  for (const [index, suffix] of ['-wal', '-shm', '-journal'].entries()) {
    add(process.pid + 2 + index, 'other', { targets: [`${db}-${index}${suffix}`] })
    assert.equal(historyOccupied('codex', [`${db}-${index}`]), true, suffix)
  }
})

test('unavailable proc data fails closed; a process exiting during inspection does not', linux, t => {
  const { add, proc, root } = procFixture(t)
  const history = join(root, 'history')
  const exit = add(process.pid + 1, 'node')
  fs.rmSync(join(exit, 'status'))
  assert.equal(historyOccupied('codex', [history]), false)

  fs.rmSync(join(add(process.pid + 2, 'node'), 'fd'), { recursive: true })
  assert.equal(historyOccupied('codex', [history]), true)

  fs.rmSync(proc, { recursive: true })
  assert.equal(historyOccupied('codex', [history]), true)
})

test('a denied FD link is not treated as a closed FD', linux, t => {
  const { add, denied, root } = procFixture(t)
  const pid = process.pid + 1
  add(pid, 'node', { targets: [join(root, 'unrelated')] })
  denied.add(`/proc/${pid}/fd/0`)
  assert.equal(historyOccupied('codex', [join(root, 'history')]), true)
})

test('non-Linux platforms do not probe proc', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  const read = t.mock.method(fs, 'readdirSync', () => { throw new Error('unexpected proc inspection') })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  assert.equal(historyOccupied('codex', []), true)
  assert.equal(read.mock.callCount(), 0)
})

test('the real proc FD link detects a read-only open through a symlink and clears after close', linux, t => {
  const root = fixture(t)
  const dir = join(root, 'sessions')
  const alias = join(root, 'alias')
  fs.mkdirSync(dir)
  fs.symlinkSync(dir, alias)
  fs.writeFileSync(join(dir, 'session.jsonl'), 'synthetic history')
  const { readdirSync } = fs
  t.mock.method(fs, 'readdirSync', (path: fs.PathLike) => path === '/proc' ? [String(process.pid)] : readdirSync(path))
  syncBuiltinESMExports()

  const fd = fs.openSync(join(alias, 'session.jsonl'), 'r')
  try {
    assert.equal(historyOccupied('codex', [alias]), true)
    assert.equal(historyOccupied('codex', [join(root, 'unrelated')]), false)
  } finally { fs.closeSync(fd) }
  assert.equal(historyOccupied('codex', [alias]), false)
})
