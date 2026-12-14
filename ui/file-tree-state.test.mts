import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearFileTreeState, fileTreeKey, readFileTreeLevel, readFileTreeState,
  saveFileTreeExpanded, saveFileTreeLevel, saveFileTreeScroll,
} from './file-tree-state.mts'

test('fileTreeKey is scoped to the session and workspace', () => {
  assert.equal(fileTreeKey({ id: 's1', cwd: '/one' }), 's1\u0000/one')
  assert.equal(fileTreeKey({ id: 's1', cwd: '/two' }), 's1\u0000/two')
  assert.equal(fileTreeKey({ id: 's2', cwd: '/one' }), 's2\u0000/one')
  assert.equal(fileTreeKey(undefined), '')
})

test('expanded folders and scroll position survive remounts per key', () => {
  const key = fileTreeKey({ id: 'session', cwd: '/workspace' })
  assert.deepEqual(readFileTreeState(key), { expanded: [], scrollTop: 0 })

  saveFileTreeExpanded(key, new Set(['src', 'src/components']))
  saveFileTreeScroll(key, 120)
  assert.deepEqual(readFileTreeState(key), { expanded: ['src', 'src/components'], scrollTop: 120 })

  saveFileTreeExpanded(key, new Set(['src']))
  assert.deepEqual(readFileTreeState(key), { expanded: ['src'], scrollTop: 120 })

  saveFileTreeScroll(key, Number.NaN)
  assert.equal(readFileTreeState(key).scrollTop, 0)
})

test('state is isolated between workspaces and can be cleared', () => {
  const one = fileTreeKey({ id: 'session', cwd: '/one' })
  const two = fileTreeKey({ id: 'session', cwd: '/two' })
  saveFileTreeExpanded(one, new Set(['a']))
  saveFileTreeExpanded(two, new Set(['b']))
  assert.deepEqual(readFileTreeState(one).expanded, ['a'])
  assert.deepEqual(readFileTreeState(two).expanded, ['b'])

  clearFileTreeState(one)
  assert.deepEqual(readFileTreeState(one), { expanded: [], scrollTop: 0 })
  assert.deepEqual(readFileTreeState(two).expanded, ['b'])
})

test('listed directory levels are cached and failed reads do not overwrite them', () => {
  const key = fileTreeKey({ id: 'session', cwd: '/workspace' })
  const root = { entries: [{ name: 'src', path: 'src', directory: true }], truncated: false }
  assert.equal(readFileTreeLevel(key, ''), undefined)
  saveFileTreeLevel(key, '', root)
  assert.deepEqual(readFileTreeLevel(key, ''), root)
  saveFileTreeLevel(key, '', { error: 'files.failed' })
  assert.deepEqual(readFileTreeLevel(key, ''), root)
  saveFileTreeLevel(key, 'src', { entries: [], truncated: false })
  assert.deepEqual(readFileTreeLevel(key, 'src'), { entries: [], truncated: false })

  clearFileTreeState(key)
  assert.equal(readFileTreeLevel(key, ''), undefined)
  assert.equal(readFileTreeLevel(key, 'src'), undefined)
})
