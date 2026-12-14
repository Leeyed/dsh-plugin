import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activity, toolDiffs, toolErrorText, toolLocations, toolRead, toolSearch } from '../server/tool-preview.mjs'

function splitPairAt(limit: number) {
  return 'x'.repeat(limit - 1) + '\u{1F331}'
}

test('normalizes locations and omits empty locations from activities', () => {
  const raw = [null, { path: '  ' }, { path: 'a\0b' }, { uri: 'a', line: 2 },
    { path: 'a', line: 2 }, { path: 'a', line: 0 }, { path: 'a', line: '2' }]
  const locations = [{ path: 'a', line: 2 }, { path: 'a' }]
  assert.deepEqual(toolLocations(raw), locations)
  assert.deepEqual(toolLocations({ path: 'a' }), [])
  assert.deepEqual(activity('read'), { kind: 'read' })
  assert.deepEqual(activity('read', raw, { error: 'fixture' }), { kind: 'read', locations, error: 'fixture' })
  assert.deepEqual(activity('read', raw, { locations: [] }), { kind: 'read', locations: [] })
})

test('keeps 12 valid diff hunks and bounds both text sides', () => {
  const valid = Array.from({ length: 13 }, (_, i) => ({
    path: `file-${i}`, oldText: i === 0 ? undefined : splitPairAt(8192), newText: splitPairAt(8192),
  }))
  const result = toolDiffs([null, { path: '', newText: '' }, { path: 'invalid', oldText: 0, newText: '' }, ...valid])
  assert.deepEqual(result, valid.slice(0, 12).map(({ path }, i) => ({
    path, oldText: i === 0 ? null : 'x'.repeat(8191), newText: 'x'.repeat(8191),
  })))
  assert.equal(toolDiffs([{ path: 'a' }]), undefined)
})

test('bounds reads, skips invalid rows, and backfills the line total', () => {
  const lines = Array.from({ length: 201 }, (_, i) => ({ number: i + 10, text: splitPairAt(500) }))
  assert.deepEqual(toolRead({
    label: ` ${splitPairAt(512)} `, lang: ` ${splitPairAt(48)} `,
    lines: [null, { number: 0, text: '' }, ...lines], totalLines: 1,
  }), {
    label: 'x'.repeat(511), lang: 'x'.repeat(47), totalLines: 209,
    lines: lines.slice(0, 200).map(({ number }) => ({ number, text: 'x'.repeat(499) })),
  })
  assert.equal(toolRead({ lines: [], totalLines: -1 }), undefined)
})

test('caps search paths and accounts for dropped entries in the fallback total', () => {
  const paths = [splitPairAt(512), ...Array.from({ length: 100 }, (_, i) => `file-${i}`)]
  assert.deepEqual(toolSearch({ kind: 'paths', paths: ['', 'a\0b', ...paths], total: 1 }), {
    kind: 'paths', paths: ['x'.repeat(511), ...paths.slice(1, 100)], total: 103, truncated: true,
  })
  assert.deepEqual(toolSearch({ kind: 'paths', paths: ['a'], total: 10, truncated: true }), {
    kind: 'paths', paths: ['a'], total: 10, truncated: true,
  })
})

test('caps search matches across files and distinguishes an exact cap from overflow', () => {
  const matches = Array.from({ length: 100 }, (_, i) => ({ lineNumber: i + 1, line: splitPairAt(500) }))
  const files = [
    { path: splitPairAt(512), matches: [null, { lineNumber: 0, line: '' }, ...matches.slice(0, 50)] },
    { path: 'second', matches: matches.slice(50) },
  ]
  const expected = [
    { path: 'x'.repeat(511), matches: matches.slice(0, 50).map(({ lineNumber }) => ({ lineNumber, line: 'x'.repeat(499) })) },
    { path: 'second', matches: matches.slice(50).map(({ lineNumber }) => ({ lineNumber, line: 'x'.repeat(499) })) },
  ]
  assert.deepEqual(toolSearch({ kind: 'matches', files }), {
    kind: 'matches', files: expected, total: 102, truncated: false,
  })
  assert.deepEqual(toolSearch({ kind: 'matches', files: [...files, { path: 'third', matches: matches.slice(0, 1) }] }), {
    kind: 'matches', files: expected, total: 103, truncated: true,
  })
})

test('strips error wrappers, trims whitespace, and bounds the resulting preview', () => {
  assert.equal(toolErrorText(` <TOOL_USE_ERROR>${splitPairAt(2048)}</tool_use_error> `), 'x'.repeat(2047))
  assert.equal(toolErrorText('<tool_use_error> </tool_use_error>'), undefined)
  assert.equal(toolErrorText({ error: 'fixture' }), undefined)
})
