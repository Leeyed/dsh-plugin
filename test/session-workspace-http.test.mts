import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { reject } from '../server/http.mjs'
import { createSessionAttachments } from '../server/session-attachments.mjs'
import { createSessionWorkspaceHttp } from '../server/session-workspace-http.mts'
import { workspaceDiff } from '../server/workspace-diff.mjs'

const run = promisify(execFile)
type OfficeKit = Parameters<typeof createSessionWorkspaceHttp>[0]['officeKit']

async function fixture(t: TestContext, officeKit: OfficeKit = () => undefined) {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-workspace-http-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  const extra = join(root, 'extra')
  await mkdir(cwd)
  await mkdir(extra)
  const attachments = createSessionAttachments(cwd)
  const staged = attachments.stageAttachments('cached', [
    { type: 'file', name: 'memo.txt', mimeType: 'text/plain', data: Buffer.from('note').toString('base64') },
    { type: 'file', name: 'report.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-fixture').toString('base64') },
    { type: 'image', name: 'pic.gif', mimeType: 'image/gif', data: Buffer.from('GIF89a').toString('base64') },
  ])
  const cached = { id: 'cached', cwd, messages: [{ attachments: staged.attachments }] }
  const calls: string[] = []
  const shutdown = new AbortController()
  const { handleWorkspaceGit, handleSessionWorkspace } = createSessionWorkspaceHttp({
    signal: shutdown.signal, officeKit,
    mediaRoot: attachments.mediaRoot, mediaDirectory: attachments.mediaDirectory, storedAttachment: attachments.storedAttachment,
    cachedRecord: id => id === cached.id ? cached : undefined,
    async indexedRecord(id) {
      calls.push('index:' + id)
      if (id === 'indexed' || id === 'removed') return { id, cwd, messages: [] }
    },
    requirePresent(id) {
      calls.push('present:' + id)
      if (id === 'removed') throw reject(404, 'Session removed')
    },
    workspaceScope(record, path) {
      calls.push('scope:' + record.id)
      return { requestedPath: path === 'alias' ? join(extra, 'plan.md') : path, allowedRoots: [extra] }
    },
  })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const [, , , kind, id, action] = url.pathname.split('/')
    try {
      const request = handleWorkspaceGit(req, res, url) ??
        (kind === 'sessions' && handleSessionWorkspace(req, res, url, id, action))
      if (request) await request
      else res.writeHead(405).end()
    } catch (error) {
      if (error instanceof Error && 'status' in error && typeof error.status === 'number') {
        res.writeHead(error.status).end(error.message)
      } else throw error
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, fail) => server.close(error => error ? fail(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const request = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${address.port}/api/direct-chat/${path}`, init)
  const session = (action: string, init?: RequestInit) => request('sessions/cached/' + action, init)
  return { cwd, extra, request, session, calls, shutdown, staged }
}

test('only supported methods dispatch, and indexed sessions are checked again before reading', async t => {
  const { request, session, calls, extra } = await fixture(t)
  await writeFile(join(extra, 'plan.md'), 'external')
  assert.equal((await session('file', { method: 'HEAD' })).status, 405)
  assert.equal((await session('download', { method: 'POST' })).status, 405)
  assert.equal((await session('queue-image')).status, 405)
  assert.equal((await request('workspaces/worktree')).status, 405)
  assert.deepEqual(calls, [])
  assert.equal((await request('sessions/missing/files')).status, 404)
  assert.equal(await (await request('sessions/removed/files')).text(), 'Session removed')
  const response = await request('sessions/indexed/file?path=alias')
  assert.partialDeepStrictEqual(await response.json(), { text: 'external' })
  assert.deepEqual(calls, ['index:missing', 'index:removed', 'present:removed', 'index:indexed', 'present:indexed', 'scope:indexed'])
})

test('workspace listing, entry checks and downloads preserve distinct access scopes and range handling', async t => {
  const { cwd, extra, session } = await fixture(t)
  await writeFile(join(cwd, 'public.txt'), 'abcdef')
  await writeFile(join(extra, 'plan.md'), 'external')
  const listing = await session('files')
  assert.deepEqual(await listing.json(), {
    path: '', entries: [{ name: 'public.txt', path: 'public.txt', directory: false }], truncated: false,
  })
  assert.deepEqual(await (await session('entry-kind?path=alias')).json(), { kind: 'file', path: await realpath(join(extra, 'plan.md')) })
  assert.equal((await session('files?path=../extra')).status, 403)
  assert.equal((await session('file?path=media/other/private.txt')).status, 403)
  assert.equal((await session('download?path=../extra/plan.md')).status, 403)
  assert.equal((await session('download-dir?path=media', { method: 'HEAD' })).status, 403)
  assert.equal((await session('download-dir?path=' + encodeURIComponent(cwd), { method: 'HEAD' })).status, 400)
  const zip = await session('download-dir', { method: 'HEAD' })
  assert.equal(zip.status, 200)
  assert.equal(zip.headers.get('content-type'), 'application/zip')
  const archive = await session('download-dir')
  assert.equal(archive.status, 200)
  const bytes = Buffer.from(await archive.arrayBuffer())
  assert.ok(bytes.includes('public.txt'))
  assert.ok(!bytes.includes('media/cached/'))
  const range = { range: 'bytes=1-3' }
  const head = await session('download?path=public.txt', { method: 'HEAD', headers: range })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), '6')
  assert.equal(await head.text(), '')
  const file = await session('download?path=public.txt', { headers: range })
  assert.equal(file.status, 206)
  assert.equal(file.headers.get('content-range'), 'bytes 1-3/6')
  assert.equal(await file.text(), 'bcd')
})

test('stored attachments override paths only for media and documents, and previews keep the original filename', async t => {
  const { session, request, calls, staged, cwd } = await fixture(t)
  const [note, pdf, image] = staged.attachments.map(item => {
    assert.ok('previewId' in item && typeof item.previewId === 'string')
    return item.previewId
  })
  const preview = await session('attachment?key=' + note)
  assert.partialDeepStrictEqual(await preview.json(), { path: 'memo.txt', text: 'note' })
  assert.equal((await request('sessions/indexed/attachment?key=' + note)).status, 404)
  const media = await session(`media?attachment=${image}&path=../other`, { headers: { range: 'bytes=0-2' } })
  assert.equal(media.status, 206)
  assert.equal(await media.text(), 'GIF')
  const document = await session(`document?attachment=${pdf}&path=../other`)
  assert.equal(document.headers.get('content-type'), 'application/pdf')
  assert.equal(await document.text(), '%PDF-fixture')
  assert.equal((await session('document?attachment=&path=public.pdf')).status, 404)
  assert.ok(calls.every(call => call.startsWith('present:')))
  await writeFile(join(cwd, 'public.txt'), 'workspace')
  assert.partialDeepStrictEqual(await (await session(`file?attachment=${note}&path=public.txt`)).json(), { text: 'workspace' })
  const privatePath = encodeURIComponent(staged.references[0].path)
  assert.partialDeepStrictEqual(await (await session('file?path=' + privatePath)).json(), { text: 'note' })
  assert.equal((await request('sessions/indexed/file?path=' + privatePath)).status, 403)
  assert.equal((await session('download?path=media/cached/' + note + '.txt')).status, 403)
})

test('document conversions receive the session identity and stop on shutdown or client disconnect', { timeout: 5000 }, async t => {
  for (const cancel of ['shutdown', 'disconnect']) {
    const started = Promise.withResolvers<AbortSignal>()
    const { cwd, session, shutdown } = await fixture(t, () => ({
      async convert({ source }, signal) {
        assert.equal(source.key, JSON.stringify(['cached', await realpath(join(cwd, 'report.docx'))]))
        started.resolve(signal)
        await once(signal, 'abort')
        signal.throwIfAborted()
        throw new Error('Expected cancellation')
      },
    }))
    await writeFile(join(cwd, 'report.docx'), 'fixture')
    const client = new AbortController()
    const pending = session('document?path=report.docx', { signal: client.signal })
    const signal = await started.promise
    const stopped = once(signal, 'abort')
    if (cancel === 'shutdown') {
      shutdown.abort(reject(503, 'Stopping'))
      assert.equal((await pending).status, 503)
    } else {
      client.abort()
      await assert.rejects(pending, { name: 'AbortError' })
    }
    await stopped
    assert.equal(signal.aborted, true)
  }
})

test('session diffs exclude all private attachments without a Git ignore rule', async t => {
  const { cwd, session, request } = await fixture(t)
  await run('git', ['init', '-q'], { cwd })
  await writeFile(join(cwd, 'media-notes.txt'), 'public')
  await run('git', ['add', '--', 'media', 'media-notes.txt'], { cwd })
  await writeFile(join(cwd, 'media', 'cached', 'untracked.txt'), 'private')
  for (const route of ['diff', 'diff?scope=staged']) {
    const response = await session(route)
    assert.equal(response.status, 200)
    const data = await response.text()
    assert.ok(data.includes('media-notes.txt'))
    assert.ok(!data.includes('media/cached/'))
  }
  const response = await request('sessions/indexed/diff?scope=unstaged')
  assert.deepEqual(await response.json(), { base: null, files: [], omitted: 0 })
})

test('session diff-text rejects a valid digest for a private file even for its owning session', async t => {
  const { cwd, session, request } = await fixture(t)
  await run('git', ['init', '-q'], { cwd })
  const path = 'media/cached/untracked.txt'
  await writeFile(join(cwd, path), 'private')
  const file = (await workspaceDiff(cwd)).files.find(item => item.path === path)
  assert.ok(file)
  const ref = 'diff-text?' + new URLSearchParams({ path, digest: file.digest })
  assert.equal((await session(ref)).status, 403)
  assert.equal((await request('sessions/indexed/' + ref)).status, 403)
})

test('Git branches, diff scopes and digest checks, and worktree creation use their original routes', async t => {
  const { cwd, request, session } = await fixture(t)
  const git = (...args: string[]) => run('git', args, { cwd })
  await git('init', '-q', '-b', 'main')
  await writeFile(join(cwd, '.gitignore'), 'media/\n')
  await git('add', '.gitignore')
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial')
  await writeFile(join(cwd, 'change.txt'), 'new text')
  const branches = await request('workspaces/git-branches?cwd=' + encodeURIComponent(cwd))
  assert.partialDeepStrictEqual(await branches.json(), { isGit: true, current: 'main', branches: ['main'] })
  const changes = await workspaceDiff(cwd)
  assert.deepEqual(await (await session('diff')).json(), changes)
  assert.partialDeepStrictEqual(await (await session('diff?scope=staged')).json(), { files: [] })
  assert.equal((await session('diff?scope=unknown')).status, 400)
  const ref = 'diff-text?path=change.txt&digest=' + changes.files[0].digest
  assert.deepEqual(await (await session(ref)).json(), { text: 'new text' })
  assert.equal((await session(ref + '&scope=staged')).status, 409)
  const create = (data: object) => request('workspaces/worktree', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  })
  assert.equal((await create({})).status, 400)
  assert.equal((await create({ cwd, from: ' ' })).status, 400)
  assert.equal((await create({ cwd, from: 'missing' })).status, 409)
  const created = await create({ cwd, from: 'main' })
  assert.equal(created.status, 201)
  assert.partialDeepStrictEqual(await created.json(), { repositoryRoot: await realpath(cwd) })
})
