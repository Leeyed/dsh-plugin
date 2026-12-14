import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { listAgyReviewArtifacts } from '../server/agy-artifacts.mjs'
import { createAgyReviewArtifacts } from '../server/agy-review-artifacts.mts'
import { agyDataDirectory, agyIdeDataDirectory } from '../server/agy-session-history.mjs'
import { previewFile } from '../server/workspace-file.mjs'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-agy-review-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'history')
  const store = join(root, 'store')
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const record = { engine: 'agy', remoteId: randomUUID(), agyHistoryProfileId: 'history' }
  const brain = join(agyDataDirectory(home), 'brain', record.remoteId)
  const provider = { reviewArtifacts: listAgyReviewArtifacts }
  const dependencies = { store, getProvider: (engine: string) => engine === 'agy' ? provider : undefined, historyHome: () => home }
  return { home, store, cwd, record, brain, dependencies, ...createAgyReviewArtifacts(dependencies) }
}

async function document(directory: string, name: string) {
  await mkdir(directory, { recursive: true })
  const path = join(directory, name)
  await writeFile(path, '# Plan')
  await writeFile(path + '.metadata.json', JSON.stringify({ userFacing: true, requestFeedback: true, summary: 'Details' }))
  return realpath(path)
}

test('reviews use the first nonempty history directory and retain native metadata', async t => {
  const { home, record, brain, reviewArtifacts } = await fixture(t)
  assert.deepEqual(reviewArtifacts(record), [])
  const ide = await document(join(agyIdeDataDirectory(home), 'brain', record.remoteId), 'ide.md')
  const [review] = reviewArtifacts(record)
  assert.deepEqual(review, { path: ide, name: 'ide.md', title: 'Plan', summary: 'Details', updatedAt: review.updatedAt, pending: true })
  const cli = await document(brain, 'cli.md')
  assert.deepEqual(reviewArtifacts(record).map(item => item.path), [cli])
})

test('an exact listed IDE review resolves identically by path and file URL, with or without a bound history', async t => {
  const { home, cwd, record, brain, agyArtifact } = await fixture(t)
  const ide = join(agyIdeDataDirectory(home), 'brain', record.remoteId)
  const path = await document(ide, 'Plan #1 %.md')
  const url = pathToFileURL(path).href
  const unbound = { engine: record.engine, remoteId: record.remoteId }
  for (const session of [record, unbound]) {
    for (const request of [path, url, url.replace('Plan', '%50lan')]) {
      const scope = agyArtifact(session, request)
      assert.deepEqual(scope, { requestedPath: path, allowedRoots: [await realpath(ide)] })
      assert.equal((await previewFile(cwd, scope.requestedPath, scope)).text, '# Plan')
    }
  }
  await document(brain, 'cli.md')
  assert.equal(agyArtifact(unbound, url), undefined)
  assert.deepEqual(agyArtifact(record, url), { requestedPath: url, allowedRoots: [await realpath(brain)] })
})

test('IDE review authorization rejects aliases, URL normalization and documents not in the current list', async t => {
  const { home, record, agyArtifact } = await fixture(t)
  const ide = join(agyIdeDataDirectory(home), 'brain', record.remoteId)
  const plan = await document(ide, 'plan.md')
  const other = await document(join(agyIdeDataDirectory(home), 'brain', randomUUID()), 'plan.md')
  const alias = join(ide, 'alias.md')
  await symlink(plan, alias)
  const url = pathToFileURL(plan).href
  const unbound = { engine: record.engine, remoteId: record.remoteId }
  for (const path of [
    alias, pathToFileURL(alias).href, other, pathToFileURL(other).href, 'plan.md', null,
    'file:///%ZZ', 'file:///%2F', 'file://remote.invalid/plan.md', url + '?v=1', url + '#section',
    url.replace('/plan.md', '/other/%2e%2e/plan.md'), url.replace('plan.md', 'pl\nan.md'),
  ]) assert.equal(agyArtifact(unbound, path), undefined, String(path))
  await rm(plan + '.metadata.json')
  assert.equal(agyArtifact(unbound, url), undefined)
})

test('pending requires a document newer than all three cutoffs and no trailing user message', async t => {
  const { dependencies, record, brain } = await fixture(t)
  const item = { name: 'plan.md', path: join(brain, 'plan.md'), updatedAt: 100 }
  let nativeAt = 99
  const provider = { reviewArtifacts: () => [item], lastUserInputAt: (path: string) => path === brain ? nativeAt : 0 }
  const { reviewArtifacts } = createAgyReviewArtifacts({ ...dependencies, getProvider: () => provider })
  const session = { ...record, lastUserPromptAt: 99, agyReviewDismissedAt: 99, messages: [{ role: 'assistant' }] }
  assert.equal(reviewArtifacts(session)[0].pending, true)
  assert.equal(reviewArtifacts({ ...session, lastUserPromptAt: 100 })[0].pending, false)
  assert.equal(reviewArtifacts({ ...session, agyReviewDismissedAt: 101 })[0].pending, false)
  assert.equal(reviewArtifacts({ ...session, messages: [{ role: 'user' }] })[0].pending, false)
  nativeAt = 100
  assert.equal(reviewArtifacts(session)[0].pending, false)
  assert.ok(!('pending' in item))
})

test('unsupported or invalid reviews skip account lookup; missing history only suppresses listing errors', async t => {
  const { dependencies, record } = await fixture(t)
  let calls = 0
  const historyHome = () => { calls++; throw new Error('removed profile') }
  const { reviewArtifacts, agyArtifact } = createAgyReviewArtifacts({ ...dependencies, historyHome })
  assert.deepEqual(reviewArtifacts({ ...record, engine: 'other' }), [])
  assert.deepEqual(reviewArtifacts({ ...record, remoteId: '../other' }), [])
  assert.deepEqual(agyArtifact({ ...record, remoteId: '../other' }, 'a'), { requestedPath: 'a', allowedRoots: [] })
  const missing = createAgyReviewArtifacts({ ...dependencies, historyHome, getProvider: () => undefined })
  assert.deepEqual(missing.reviewArtifacts(record), [])
  assert.equal(calls, 0)
  assert.deepEqual(reviewArtifacts(record), [])
  assert.equal(calls, 1)
  assert.throws(() => agyArtifact(record, 'a'), /removed profile/)
})

test('native and runtime aliases resolve under the canonical conversation, including file URLs', async t => {
  const { home, store, cwd, record, brain, agyArtifact } = await fixture(t)
  const shared = join(home, 'shared')
  await mkdir(join(shared, record.remoteId), { recursive: true })
  await mkdir(agyDataDirectory(home), { recursive: true })
  await symlink(shared, join(agyDataDirectory(home), 'brain'), 'dir')
  const canonical = await realpath(brain)
  const name = '..plan notes.md'
  const target = join(canonical, name)
  await writeFile(target, 'review')
  const runtime = join(store, 'agy-sessions', randomUUID(), 'account-test', 'brain', record.remoteId)
  for (const alias of [join(brain, name), join(runtime, name)]) {
    for (const path of [alias, pathToFileURL(alias).href]) {
      const scope = agyArtifact(record, path)
      assert.deepEqual(scope, { requestedPath: target, allowedRoots: [canonical] })
      assert.equal((await previewFile(cwd, scope.requestedPath, scope)).text, 'review')
    }
  }
})

test('other sessions, malformed aliases and escaping links grant no additional access', async t => {
  const { home, store, cwd, record, brain, agyArtifact } = await fixture(t)
  await mkdir(brain, { recursive: true })
  const canonical = await realpath(brain)
  const runtime = join(store, 'agy-sessions', randomUUID())
  const outside = join(home, 'outside.md')
  await writeFile(outside, 'private')
  await symlink(outside, join(brain, 'escape.md'))
  for (const path of [
    join(runtime, 'account-test', 'brain', randomUUID(), 'plan.md'),
    join(runtime, 'other', 'brain', record.remoteId, 'plan.md'),
    join(store, 'agy-sessions', 'bad-id', 'account-test', 'brain', record.remoteId, 'plan.md'),
    join(brain, '..', randomUUID(), 'plan.md'),
    join(canonical, 'escape.md'),
  ]) {
    const scope = agyArtifact(record, path)
    assert.deepEqual(scope, { requestedPath: path, allowedRoots: [canonical] })
    await assert.rejects(previewFile(cwd, scope.requestedPath, scope), { status: 403 })
  }
  for (const path of [null, 'file:///%ZZ']) {
    const scope = agyArtifact(record, path)
    assert.ok(scope)
    assert.equal(scope.requestedPath, path)
    await assert.rejects(previewFile(cwd, scope.requestedPath, scope), { status: 400 })
  }
})

test('missing and symlinked conversation directories do not grant a root', async t => {
  const { home, record, brain, agyArtifact } = await fixture(t)
  const path = join(brain, 'plan.md')
  assert.deepEqual(agyArtifact(record, path), { requestedPath: path, allowedRoots: [] })
  await mkdir(join(agyDataDirectory(home), 'brain'), { recursive: true })
  await symlink(home, brain, 'dir')
  assert.deepEqual(agyArtifact(record, path), { requestedPath: path, allowedRoots: [] })
})
