import assert from 'node:assert/strict'
import { test } from 'node:test'
import { atMentionAt, commandEntries, composerMenuEntries, filterCommandEntries, replaceAtMention, replaceSlashCommand, slashCommandAt } from './composer-commands.mts'
import { codexPromptCommand, reviewDraft } from './review-command.mts'

const t = (key: 'plus.add' | 'plus.commands') => ({ 'plus.add': '添加', 'plus.commands': '指令' })[key]

test('the first slash token opens the command chooser without claiming links or paths', () => {
  assert.deepEqual(slashCommandAt('  /mo  keep this', 5, 5), { start: 2, end: 5, query: 'mo' })
  assert.deepEqual(slashCommandAt('/', 1, 1), { start: 0, end: 1, query: '' })
  assert.equal(slashCommandAt('/tmp/project', 4, 4), null)
  assert.equal(slashCommandAt('show /model', 11, 11), null)
  assert.equal(slashCommandAt('/mo arguments', 9, 9), null)
  assert.equal(slashCommandAt('/mo', 1, 3), null)
})

test('selecting a slash command replaces the typed token and preserves trailing text', () => {
  const original = '  /mo  keep this'
  const range = slashCommandAt(original, 5, 5)
  assert(range)
  assert.deepEqual(replaceSlashCommand(original, range, 'model'), { text: '  /model  keep this', caret: 9 })
  const compact = slashCommandAt('/c', 2, 2)
  assert(compact)
  assert.deepEqual(replaceSlashCommand('/c', compact, 'compact'), { text: '/compact ', caret: 9 })
})

test('the picker uses only advertised commands and still accepts real commands such as /model', () => {
  const entries = commandEntries([
    { name: 'model', description: 'CLI model setting' },
    { name: 'plugin:plan', description: '编写计划', input: { hint: 'goal' } },
    { name: 'plugin:plan', description: 'duplicate' },
    { name: '/bad/path' },
    { name: 'two words' },
  ])
  assert.deepEqual(entries.map(item => item.id), ['cli:model', 'cli:plugin:plan'])
  assert.deepEqual(filterCommandEntries(entries, '计划').map(item => item.name), ['plugin:plan'])
  assert.deepEqual(filterCommandEntries(entries, 'goal').map(item => item.name), ['plugin:plan'])
  assert.deepEqual(filterCommandEntries(entries, '/resume'), [])
  assert.deepEqual(filterCommandEntries([{ id: 'ui:model', name: 'model', title: '模型' }], '模型').map(item => item.name), ['model'])
  assert.deepEqual(commandEntries([]), [])
})

test('the native menu keeps attachment and engine actions wired to their original entries', () => {
  const attachment = { id: 'ui:attachment', name: 'file', title: '文件', icon: () => null, onSelect: () => {} }
  const parallel = { id: 'ui:parallel', name: 'parallel', title: '并行', onSelect: () => {} }
  const entries = commandEntries([{ name: 'review' }, { name: 'compact' }, { name: 'plan' }, { name: 'model' }])
  const uiModel = { id: 'ui:model', name: 'model', title: '模型', onSelect: () => {} }
  const openMenu = composerMenuEntries([uiModel, ...entries], [attachment, parallel], '', t)
  assert.deepEqual(openMenu.map(({ candidate }) => [candidate.name, candidate.section]), [
    ['file', '添加'], ['plan', '添加'], ['parallel', '添加'], ['compact', '指令'],
    ['model', '指令'], ['model', '指令'], ['review', '指令'],
  ])
  assert.equal(openMenu[0].entry, attachment)
  assert.equal(openMenu[0].candidate.label, '文件')
  assert.equal(openMenu[0].candidate.icon, attachment.icon)
  assert.equal(openMenu[4].entry, uiModel)
  assert.equal(openMenu[5].entry.id, 'cli:model')

  const filtered = composerMenuEntries([uiModel, ...entries], [], '模型', t)
  assert.deepEqual(filtered.map(({ entry, candidate }) => [entry.id, candidate.name, candidate.section]), [
    ['ui:model', 'model', undefined],
  ])
})

test('a draft typed during a running turn queues or steers from the plus menu', () => {
  const queue = { id: 'ui:send-queue', name: 'send-queue', title: '排队发送', onSelect: () => {} }
  const steer = { id: 'ui:send-steer', name: 'send-steer', title: '发给当前轮', onSelect: () => {} }
  const parallel = { id: 'ui:parallel', name: 'parallel', title: '并行', onSelect: () => {} }
  const file = { id: 'ui:attachment', name: 'file', title: '文件', onSelect: () => {} }
  assert.deepEqual(composerMenuEntries([], [queue, steer, parallel, file], '', t).map(({ candidate }) => [candidate.name, candidate.section]), [
    ['file', '添加'], ['parallel', '添加'], ['send-queue', '添加'], ['send-steer', '添加'],
  ])
})

test('a review draft requires an explicit valid target and preserves custom instructions', () => {
  assert.equal(reviewDraft(null, ''), undefined)
  assert.equal(reviewDraft('uncommitted', ''), '/review uncommitted')
  assert.equal(reviewDraft('base', ' feature/work '), '/review base feature/work')
  assert.equal(reviewDraft('base', 'ambiguous target'), undefined)
  assert.equal(reviewDraft('base', '-not-a-branch'), undefined)
  assert.equal(reviewDraft('commit', 'd34db33f'), '/review commit d34db33f')
  assert.equal(reviewDraft('commit', 'main'), undefined)
  assert.equal(reviewDraft('custom', ' Check tests.\nLook for regressions. '), '/review custom Check tests.\nLook for regressions.')
  assert.equal(reviewDraft('custom', '   '), undefined)
  assert.equal(codexPromptCommand('  /review base main '), 'review')
  assert.equal(codexPromptCommand('/compact'), 'compact')
  assert.equal(codexPromptCommand('/review/file'), undefined)
})


test('drilling into a directory containing spaces keeps the file picker active and quotes the final path', () => {
  const start = 'read @doc'
  const range = atMentionAt(start, start.length)
  assert.ok(range)
  const next = replaceAtMention(start, range, 'docs folder', { drill: true })
  const drilled = atMentionAt(next.text, next.caret)
  assert.equal(drilled?.query, 'docs folder/')
  assert.ok(drilled)
  const picked = replaceAtMention(next.text, drilled, 'docs folder/readme.md')
  assert.equal(picked.text, 'read @"docs folder/readme.md" ')
  assert.equal(atMentionAt(picked.text, picked.caret), null)
})
