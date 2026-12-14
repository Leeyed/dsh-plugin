import assert from 'node:assert/strict'
import { test } from 'node:test'
import { manualHandoffTargets } from './manual-handoff.mts'
import { isManualTargetGroupExpanded, manualTargetGroups, searchManualTargetGroups } from './manual-target-picker.mts'

test('groups only eligible sessions by exact sidebar directory identity and keeps original rows', () => {
  const winOlder = { id: 'older', engine: 'codex', cwd: 'C:\\DEV\\repo\\', updatedAt: 1 }
  const winNewer = { id: 'newer', engine: 'claude', cwd: 'c:/dev/repo', updatedAt: 4 }
  const otherRepo = { id: 'other', engine: 'agy', cwd: '/dev/repo', updatedAt: 3 }
  const childDir = { id: 'child-dir', engine: 'codex', cwd: '/dev/repo/tools', updatedAt: 2 }
  const noCwd = { id: 'default', engine: 'codex', cwd: '' }
  const excluded = [
    { ...winOlder, id: 'source' },
    { ...winOlder, id: 'archived', archived: true },
    { ...winOlder, id: 'native', native: true },
    { ...winOlder, id: 'draft', blank: true },
    { ...winOlder, id: 'child', parentId: 'older' },
    { ...winOlder, id: 'readonly', readOnly: true },
  ]
  const groups = manualTargetGroups(manualHandoffTargets([winOlder, winNewer, otherRepo, childDir, noCwd, ...excluded], 'source'), [
    { workspaceId: 'registered', path: 'C:/Dev/Repo/', title: 'Registered workspace' },
    { workspaceId: 'duplicate', path: 'c:/dev/repo', title: 'Duplicate path' },
    { workspaceId: 'unused', path: '/unused', title: 'Empty workspace' },
  ], 'Default directory')

  assert.deepEqual(groups.map(({ key, title, targets }) => [key, title, targets.map(row => row.id)]), [
    ['c:\\dev\\repo', 'Registered workspace', ['newer', 'older']],
    ['/dev/repo', 'repo', ['other']],
    ['/dev/repo/tools', 'tools', ['child-dir']],
    ['', 'Default directory', ['default']],
  ])
  assert.equal(groups[0].targets[1], winOlder)
  assert.equal(groups[0].cwd, 'C:/Dev/Repo/')
})

const selected = { id: 'selected', title: 'Cleanup', engine: 'codex', cwd: '/ops' }
const match = { id: 'real-session-id', title: 'Schema review', engine: 'claude', cwd: 'C:\\src\\api' }
const groups = manualTargetGroups([selected, match], [
  { workspaceId: 'api', title: 'Backend', path: 'c:/src/api' },
], 'Default directory')
const engines = [{ id: 'claude', label: 'Claude Code' }]

test('searches title, engine label/ID, workspace name, path and real session ID across terms', () => {
  for (const query of [' backend REVIEW code ', 'C:\\SRC\\API claude', 'c:/SRC/api schema', 'real-session-id']) {
    const result = searchManualTargetGroups(groups, query, engines, '')
    assert.deepEqual(result.groups.flatMap(group => group.targets), [match], query)
    assert.equal(result.hasMatches, true)
  }
  assert.equal(searchManualTargetGroups(groups, '   ', engines, '').groups, groups)
})

test('keeps a hidden selection visible in its original group without counting it as a match', () => {
  const some = searchManualTargetGroups(groups, 'schema', engines, selected.id)
  assert.deepEqual(some.groups.flatMap(group => group.targets), [match, selected])
  assert.equal(some.hasMatches, true)
  assert.equal(some.outsideSearchId, selected.id)

  const none = searchManualTargetGroups(groups, 'unknown', engines, selected.id)
  assert.deepEqual(none.groups, [groups[1]])
  assert.equal(none.hasMatches, false)
  assert.equal(none.outsideSearchId, selected.id)
  assert.deepEqual(searchManualTargetGroups(groups, 'unknown', engines, 'stale'), {
    groups: [], hasMatches: false, outsideSearchId: '',
  })
})

test('related-only filtering uses strict server flags and never pins unrelated selections', () => {
  const related = { ...match, related: true }
  const unmarked = { ...selected, related: 'true' }
  const all = manualTargetGroups([related, unmarked, { ...selected, id: 'absent' }], [], 'Default directory')

  assert.deepEqual(searchManualTargetGroups(all, '', engines, unmarked.id, true), {
    groups: [all[0]], hasMatches: true, outsideSearchId: '',
  })
  assert.deepEqual(searchManualTargetGroups(all, 'cleanup', engines, unmarked.id, true), {
    groups: [], hasMatches: false, outsideSearchId: '',
  })
  assert.equal(searchManualTargetGroups(all, 'cleanup', engines, related.id, true).outsideSearchId, related.id)
})

test('puts the source workspace first using sidebar directory identity', () => {
  const ordered = manualTargetGroups([selected, match], [], 'Default directory', 'c:/SRC/API/')
  assert.deepEqual(ordered.map(group => group.targets[0]), [match, selected])
})

test('starts every workspace collapsed, then opens filtered groups and any visible selection', () => {
  const sourceKey = groups[0].key
  const other = groups[1].key
  const options = { overrides: new Map<string, boolean>() }
  assert.equal(isManualTargetGroupExpanded(sourceKey, options), false)
  assert.equal(isManualTargetGroupExpanded(other, options), false)
  assert.equal(isManualTargetGroupExpanded(other, { ...options, selectedGroupKey: other }), true)
  assert.equal(isManualTargetGroupExpanded(other, { ...options, filtering: true }), true)

  const overrides = new Map([[sourceKey, false], [other, true]])
  assert.equal(isManualTargetGroupExpanded(sourceKey, { ...options, overrides }), false)
  assert.equal(isManualTargetGroupExpanded(other, { ...options, overrides }), true)
  assert.equal(isManualTargetGroupExpanded(sourceKey, { ...options, overrides, filtering: true }), false)
  assert.equal(isManualTargetGroupExpanded(sourceKey, { ...options, overrides, selectedGroupKey: sourceKey }), true)
})

const review = { id: 'g1', name: 'Release Review' }
const grouped = { ...match, sessionGroup: review, related: true }
const sibling = { ...match, id: 'sibling', title: 'Implementation', sessionGroup: review }
const duplicateName = { ...match, id: 'other-group', title: 'Other', sessionGroup: { ...review, id: 'g2' } }
const otherWorkspace = { ...selected, sessionGroup: { id: review.id, name: 'Operations' } }
const ungrouped = { ...match, id: 'ungrouped', sessionGroup: null }
const nested = manualTargetGroups([grouped, sibling, duplicateName, ungrouped, otherWorkspace], [], 'Default directory')

test('keeps ungrouped sessions directly under the workspace and groups by workspace and ID, not name', () => {
  const [api, ops] = nested
  assert.deepEqual(api.targets, [ungrouped])
  assert.deepEqual(api.sessionGroups, [
    { ...review, targets: [grouped, sibling] },
    { ...duplicateName.sessionGroup, targets: [duplicateName] },
  ])
  assert.equal(api.sessionGroups[0].targets[0], grouped)
  assert.deepEqual(ops.targets, [])
  assert.deepEqual(ops.sessionGroups, [{ ...otherWorkspace.sessionGroup, targets: [otherWorkspace] }])
})

test('searches group names together with session terms and prunes empty branches', () => {
  const groupMatch = searchManualTargetGroups(nested, 'release review', engines, '')
  assert.deepEqual(groupMatch.groups.map(group => group.sessionGroups), [nested[0].sessionGroups])
  assert.deepEqual(groupMatch.groups[0].targets, [])

  const result = searchManualTargetGroups(nested, 'release code schema', engines, '')
  assert.equal(result.hasMatches, true)
  assert.deepEqual(result.groups, [{ ...nested[0], targets: [], sessionGroups: [{ ...review, targets: [grouped] }] }])
})

test('related-only filtering keeps group ancestry and pins only an eligible selected leaf', () => {
  const related = searchManualTargetGroups(nested, 'release', engines, sibling.id, true)
  assert.deepEqual(related.groups, [{ ...nested[0], targets: [], sessionGroups: [{ ...review, targets: [grouped] }] }])
  assert.equal(related.outsideSearchId, '')

  const pinned = searchManualTargetGroups(nested, 'unmatched', engines, grouped.id, true)
  assert.deepEqual(pinned.groups, related.groups)
  assert.equal(pinned.hasMatches, false)
  assert.equal(pinned.outsideSearchId, grouped.id)

  const notPinned = searchManualTargetGroups(nested, 'unmatched', engines, sibling.id, true)
  assert.deepEqual(notPinned, { groups: [], hasMatches: false, outsideSearchId: '' })
})
