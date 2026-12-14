import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { compileFunction } from 'node:vm'
import { transformSync } from 'esbuild'
import ts from 'typescript'
import type { ForgeLocalDiff } from '@deepseek-ai/dsh-experimental-client-ui-forge/types'
import { changesStatus, readForgeDiff, readForgeDiffText } from './forge-changes-data.mts'
import { createForgeReviewDrafts } from './forge-review-drafts.mts'

const diff: ForgeLocalDiff = { base: null, omitted: 1, files: [{
  path: 'folder/a & b', previousPath: 'folder/a', status: 'renamed', binary: false, oversized: false, untracked: false,
  additions: 1, deletions: 1, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' unchanged', '-before', '+after'] }],
  layer: 'interface', digest: 'fixture-digest',
}] }

test('reads the local diff and context with their existing wire parameters', async t => {
  const signal = new AbortController().signal
  const request = t.mock.method(globalThis, 'fetch', async (url: string) =>
    Response.json(url.includes('/diff-text?') ? { text: 'unchanged\nafter\n' } : diff))
  assert.deepEqual(await readForgeDiff('cli/fixture', 'staged', signal), diff)
  assert.equal(await readForgeDiffText('cli/fixture', 'staged', diff.files[0], signal), 'unchanged\nafter\n')
  assert.deepEqual(request.mock.calls.map(call => call.arguments), [
    ['/api/direct-chat/sessions/cli%2Ffixture/diff?scope=staged', { signal, credentials: 'same-origin' }],
    ['/api/direct-chat/sessions/cli%2Ffixture/diff-text?scope=staged&path=folder%2Fa+%26+b&digest=fixture-digest', { signal, credentials: 'same-origin' }],
  ])
})

test('invalid nested diff rows cannot reach the native file component', async t => {
  const bad = { ...diff, files: [{ ...diff.files[0], hunks: [{ ...diff.files[0].hunks[0], lines: [42] }] }] }
  t.mock.method(globalThis, 'fetch', async () => Response.json(bad))
  await assert.rejects(readForgeDiff('fixture', 'unstaged', new AbortController().signal), /Invalid workspace changes/)
})

test('context keeps HTTP error status and treats a non-text field as stale input', async t => {
  const signal = new AbortController().signal
  const responses = [Response.json({}, { status: 409 }), Response.json({ text: 42 })]
  t.mock.method(globalThis, 'fetch', async () => {
    const response = responses.shift()
    assert.ok(response)
    return response
  })
  await assert.rejects(readForgeDiffText('fixture', 'uncommitted', diff.files[0], signal), error => changesStatus(error) === 409)
  assert.equal(await readForgeDiffText('fixture', 'uncommitted', diff.files[0], signal), undefined)
})

test('context completion keeps every gap opened while the same file was loading', async () => {
  const source = ts.createSourceFile('ForgeChanges.tsx', readFileSync(new URL('./ForgeChanges.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const body = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'ChangesBody')
  assert.ok(body && ts.isFunctionDeclaration(body) && body.body)
  const declarations = body.body.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
  const expand = declarations.find(node => node.name.getText(source) === 'expandGap')?.initializer
  assert.ok(expand)

  type Gap = { text: readonly string[] | 'loading'; open: ReadonlySet<number> }
  const context = new Map<string, Gap>()
  const read = Promise.withResolvers<string>()
  let reads = 0
  const bindings = {
    id: 'fixture', scope: 'staged', context, contextRequests: { current: new Map<string, AbortController>() },
    setGap(path: string, entry: Gap | null | ((latest: Gap | undefined) => Gap | null | undefined)) {
      const next = typeof entry === 'function' ? entry(context.get(path)) : entry
      if (next) context.set(path, next)
      else context.delete(path)
    },
    setNotice() {},
    readForgeDiffText: () => { reads++; return read.promise },
    textLines: (text: string) => text.trimEnd().split('\n'),
    matchesHunks: () => true,
  }
  const { code } = transformSync(`const expandGap = ${expand.getText(source)};`, { loader: 'ts' })
  const expandGap: unknown = compileFunction(`${code}\nreturn expandGap`, Object.keys(bindings))(...Object.values(bindings))
  assert.ok(typeof expandGap === 'function')
  const file = diff.files[0]
  expandGap(file, 0)
  expandGap(file, 1)
  assert.deepEqual([...context.get(file.path)?.open ?? []], [0, 1])
  read.resolve('unchanged\nafter\n')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(reads, 1)
  assert.deepEqual(context.get(file.path)?.text, ['unchanged', 'after'])
  assert.deepEqual([...context.get(file.path)?.open ?? []], [0, 1])
})

test('native review keys edit and remove the original persisted local draft', async t => {
  const specifier = '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/review-queue.ts'
  const queueUrl = pathToFileURL(createRequire(import.meta.url).resolve(specifier)).href
  // Node does not strip TypeScript from dependencies; load only this CSS-free host module.
  const hooks = registerHooks({ load(url, context, nextLoad) {
    if (url !== queueUrl) return nextLoad(url, context)
    const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'ts', format: 'esm' })
    return { format: 'module', shortCircuit: true, source: code }
  } })
  t.after(() => hooks.deregister())
  const { ReviewQueue } = await import('@deepseek-ai/dsh-experimental-client-ui-forge/src/client/review-queue.ts')
  const { ForgeChangesReview } = await import('./forge-changes-review.mts')
  const stored = new Map<string, string>()
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value) },
    removeItem: (key: string) => { stored.delete(key) },
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const drafts = createForgeReviewDrafts('fixture', '/repo', { storage: () => storage, events: null, newId: () => 'existing-draft-key' })
  const source = { kind: 'local', scope: 'staged', base: null, baseRef: null, commits: null } as const
  const comment = { path: 'src/a', side: 'R', startLine: 1, endLine: 1, hunk: '+after', body: 'Before' } as const
  assert.equal(drafts.save({ source, comment }), true)
  const records: InstanceType<typeof ReviewQueue> = new ForgeChangesReview(drafts)
  let notifications = 0
  const unsubscribe = records.subscribe(() => { notifications++ })
  const first = records.fileComments(comment.path, source)
  assert.equal(records.fileComments(comment.path, source), first)
  const { key } = first.threads[0]
  assert.equal(typeof key, 'number')
  assert.equal(records.fileComments(comment.path, { ...source, scope: 'unstaged' }).threads.length, 0)
  assert.equal(records.editThread(key, 'After'), true)
  assert.equal(records.fileComments(comment.path, source).threads[0].key, key)
  const reloaded = createForgeReviewDrafts('fixture', '/repo', { storage: () => storage, events: null })
  assert.equal(reloaded.getSnapshot().threads[0].key, 'existing-draft-key')
  assert.equal(reloaded.getSnapshot().threads[0].selection.comment.body, 'After')
  assert.equal(records.editThread(key, null), true)
  assert.equal(records.editThread(key, 'Gone'), false)
  assert.equal(notifications, 2)
  assert.equal(stored.size, 0)
  unsubscribe()
})
