import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { link, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { buildHandoffDisplayContext, buildHandoffPackage, formatTranscriptMarkdown } from '../server/handoff.mjs'
import { createHandoffStore } from '../server/handoff-store.mjs'
import { collectWorkspaceSnapshot } from '../server/handoff-workspace.mjs'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dc-handoff-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

const source = { engine: 'claude', sessionId: 'original' }
const pending = { id: 'first', source, prompt: 'fixture', createdAt: 1 }

test('legacy contexts stay readable but only matching full Markdown bodies can be handed on', async t => {
  const store = createHandoffStore(await fixture(t))
  const original = { user: { text: 'first\n---\n\n### Turn 2\n**Assistant:**' }, assistant: { text: 'last' } }
  const cases = {
    intact: [original],
    omitted: Array.from({ length: 61 }, () => original),
    clipped: [{ user: { text: 'x'.repeat(5000) } }],
    attachments: [{ user: { text: '', attachments: Array.from({ length: 9 }, (_, i) => String(i)) } }],
    actions: [{ assistant: { actions: Array.from({ length: 13 }, (_, i) => ({ kind: 'read', label: String(i) })) } }],
  }
  for (const [id, turns] of Object.entries(cases)) {
    const context = buildHandoffDisplayContext({ id, source, turns, targetEngine: 'codex' })
    store.writeTranscript(id, formatTranscriptMarkdown({ source, turns }))
    await writeFile(join(store.root, `${id}.context.json`), JSON.stringify(context))
    assert.deepEqual(store.readDisplayContext(id), JSON.parse(JSON.stringify(context)))
    assert.equal(!!store.readTranscript(id), id === 'intact', id)
  }
  assert.equal(store.readTranscript('in.tact'), null)
  assert.equal(store.readDisplayContext('in.tact'), null)
})

test('Windows transcript replacement keeps both the previous and the new export read-only', {skip: process.platform !== 'win32'}, async t => {
  const store = createHandoffStore(await fixture(t))
  const file = store.writeTranscript('replace', 'original')
  const reader = await open(file, 'r')
  try {
    assert.throws(() => store.writeTranscript('replace', 'busy'))
    assert.equal(await readFile(file, 'utf8'), 'original')
    assert.equal((await stat(file)).mode & 0o222, 0)
  } finally { await reader.close() }
  store.writeTranscript('replace', 'updated')
  assert.equal(await readFile(file, 'utf8'), 'updated')
  assert.equal((await stat(file)).mode & 0o222, 0)
  assert.deepEqual(await readdir(store.root), ['replace.md'])
  await link(file, join(store.root, 'alias.md'))
  assert.throws(() => store.writeTranscript('replace', 'unexpected'))
  assert.equal((await stat(file)).mode & 0o222, 0)
})

test('legacy counts must follow twelve known labels and the entire export must match', async t => {
  const store = createHandoffStore(await fixture(t))
  const id = 'legacy-actions'
  const origin = { ...source, title: 'Plan', cwd: '/project' }
  const workspace = { cwd: '/project', isGit: true, branch: 'main', head: 'abc', dirtyCount: 1 }
  const actions = Array.from({ length: 12 }, (_, i) => ({ kind: 'read', label: `read ${i}; file`, paths: ['not-in-export'] }))
  const turns = [
    { user: { text: 'question (+45 more)\n**Actions:** example' }, assistant: { text: 'answer', actions } },
    { user: { text: 'next' }, assistant: { actions: actions.slice(0, 11) } },
    { assistant: { actions } },
  ]
  const input = { source: origin, workspace, turns }
  const preview = buildHandoffDisplayContext({ ...input, id, targetEngine: 'codex' })
  await mkdir(store.root)
  await writeFile(join(store.root, `${id}.context.json`), JSON.stringify(preview))
  const original = formatTranscriptMarkdown(input).replace('read 11; file', 'read 11; file (+2 more)')
    .replace(/read 11; file\n$/, 'read 11; file (+137 more)\n')
  const read = () => store.readTranscript(id)
  assert.equal(read(), null, 'missing Markdown')
  for (const markdown of [
    original.replace('`original`', '`different`'), original.replace('`claude`', '`other`'),
    original.replace('answer', 'answeR'), original.replace('main @ abc', 'main @ def'),
    original.replace(/Exported At: \S+/, 'Exported At: 2026-13-01T00:00:00.000Z'), original + 'extra',
    original.replace('(+2 more)', '(+0 more)'), original.replace('(+2 more)', '(+2 more) extra'),
    original.replace('read 10; file\n', 'read 10; file (+2 more)\n'),
    original.replace('answer\n\n', 'answer\n'), original.replace('read 11', 'read 12'),
  ]) {
    assert.notEqual(markdown, original)
    store.writeTranscript(id, markdown)
    assert.equal(read(), null)
  }
  store.writeTranscript(id, original)
  const restored = read()
  assert.ok(restored)
  assert.deepEqual(restored.turns.map(turn => turn.assistant?.omittedActions), [2, undefined, 137])
  assert.doesNotMatch(JSON.stringify(restored), /not-in-export/)
  assert.deepEqual(store.readDisplayContext(id), JSON.parse(JSON.stringify(preview)))
})

test('structured handoff storage retains action paths privately beyond pending expiry', async t => {
  const store = createHandoffStore(await fixture(t))
  const action = { kind: 'edit', label: 'edit', paths: ['src/private.ts'], failed: true, extra: 'not stored' }
  const display = store.writeContext({ id: 'first', source, targetEngine: 'native', turns: [{ assistant: { actions: [action] } }] })
  store.setPendingNative('target', pending)
  store.cleanupOldEntries()
  assert.equal(store.getPendingNative('target'), null)
  const path = join(store.root, 'first.context.json')
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert.deepEqual(store.readTranscript('first')?.turns[0].assistant?.actions,
    [{ kind: 'edit', label: 'edit', paths: ['src/private.ts'], failed: true }])
  assert.deepEqual(store.readDisplayContext('first'), JSON.parse(JSON.stringify(display)))
  assert.doesNotMatch(JSON.stringify(display), /private\.ts/)
})

test('the on-disk transcript retains large messages and all actions while the inline prompt stays compact', () => {
  const text = 'a'.repeat(20_000) + 'MIDDLE' + 'b'.repeat(20_000)
  const actions = Array.from({length: 14}, (_, i) => ({kind: 'read', label: `read file ${i}`}))
  const input = {source, turns: [{assistant: {text, actions}}]}
  const markdown = formatTranscriptMarkdown(input)
  assert.ok(markdown.includes(text))
  assert.ok(markdown.includes('read file 13'))
  const {prompt} = buildHandoffPackage(input)
  assert.ok(!prompt.includes('MIDDLE') && !prompt.includes('read file 13'))
})

test('failed native handoff writes leave memory and staging files unchanged', async t => {
  const store = createHandoffStore(await fixture(t))
  await mkdir(join(store.root, 'pending-native.json'), {recursive: true})
  await mkdir(join(store.root, 'native-links.json'))
  assert.throws(() => store.setPendingNative('target', pending))
  assert.throws(() => store.setNativeLink('target', source))
  assert.equal(store.getPendingNative('target'), null)
  assert.equal(store.getNativeLink('target'), null)
  assert.deepEqual((await readdir(store.root)).sort(), ['native-links.json', 'pending-native.json'])
})

test('failed clear and expiry retain the previous pending handoff', async t => {
  const store = createHandoffStore(await fixture(t))
  store.setPendingNative('target', pending)
  const path = join(store.root, 'pending-native.json')
  await rm(path)
  await mkdir(path)
  assert.throws(() => store.clearPendingNative('target'))
  assert.equal(store.getPendingNative('target')?.id, 'first')
  assert.throws(() => store.cleanupOldEntries())
  assert.equal(store.getPendingNative('target')?.id, 'first')
})

test('a late receipt cannot clear another pending handoff for the same session', async t => {
  const root = await fixture(t)
  const store = createHandoffStore(root)
  store.setPendingNative('target', pending)
  store.setPendingNative('target', {...pending, id: 'second'})
  assert.equal(store.clearPendingNative('target', pending.id), false)
  assert.equal(createHandoffStore(root).getPendingNative('target')?.id, 'second')
  assert.equal(store.clearPendingNative('target', 'second'), true)
})

test('workspace snapshot ignores inherited Git selectors and preserves porcelain columns', async t => {
  const root = await fixture(t)
  for (const name of ['target', 'other']) {
    const cwd = join(root, name)
    await mkdir(cwd)
    const git = (...args: string[]) => execFileSync('git', args, {cwd})
    git('init', '-q', '-b', name)
    await writeFile(join(cwd, 'tracked'), 'old')
    git('add', 'tracked')
    git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'first')
    await writeFile(join(cwd, 'tracked'), 'new')
  }
  const previous = process.env.GIT_DIR
  t.after(() => { if (previous === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = previous })
  process.env.GIT_DIR = join(root, 'other', '.git')
  const snapshot = await collectWorkspaceSnapshot(join(root, 'target'), new AbortController().signal)
  assert.equal(snapshot.branch, 'target')
  assert.deepEqual(snapshot.statusLines, [' M tracked'])
})
