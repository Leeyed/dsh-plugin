import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { codexCliAdmin } from '../engines/codex-cli-admin.mjs'
import { list, persistedOptions } from '../server/codex-index.mjs'
import { nativeCatalog, nativeId } from '../server/native-history.mjs'
import { historyDirectory } from '../server/session-history-source.mjs'

const remoteId = '12345678-1234-1234-1234-111111111111'
const transcriptPath = (directory: string) => join(directory, 'sessions', `rollout-${remoteId}.jsonl`)

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'codex-home-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const host = join(root, 'host-codex')
  const hostHome = join(root, 'host-home')
  const account = join(root, 'account-home')
  const override = join(root, 'override')
  for (const [key, value] of Object.entries({ CODEX_HOME: host, HOME: hostHome })) {
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    process.env[key] = value
  }
  for (const [directory, model] of [[host, 'host'], [join(hostHome, '.codex'), 'host-default'],
    [join(account, '.codex'), 'account'], [override, 'override']]) {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'config.toml'), `model_provider = "${model}"\n`)
    const db = new DatabaseSync(join(directory, 'state_5.sqlite'))
    try {
      db.exec('CREATE TABLE threads(id TEXT, model TEXT, reasoning_effort TEXT, cwd TEXT, source TEXT)')
      db.prepare('INSERT INTO threads VALUES(?,?,?,?,?)').run(remoteId, model, 'high', root, 'cli')
    } finally { db.close() }
    await mkdir(join(directory, 'sessions'))
    await writeFile(transcriptPath(directory), '')
  }
  return { host, hostHome, account, override }
}

test('persisted Codex options inherit host CODEX_HOME ahead of account HOME', async t => {
  const { account } = await fixture(t)
  assert.equal(codexCliAdmin.defaultModelProvider({ HOME: account }), 'host')
  assert.equal(persistedOptions(remoteId, { HOME: account }).model, 'host')
})

test('history, persisted options and CLI admin agree on explicit overrides and unsets', async t => {
  const { hostHome, account, override } = await fixture(t)
  for (const [codexHome, directory, model] of [
    [override, override, 'override'],
    [undefined, join(account, '.codex'), 'account'],
    ['', join(account, '.codex'), 'account'],
  ] as const) {
    const env = { HOME: account, CODEX_HOME: codexHome }
    assert.equal(historyDirectory('codex', env), directory)
    assert.equal(persistedOptions(remoteId, env).model, model)
    assert.equal(codexCliAdmin.defaultModelProvider(env), model)
  }
  assert.equal(historyDirectory('codex', { CODEX_HOME: undefined }), join(hostHome, '.codex'))
  assert.equal(persistedOptions(remoteId, { CODEX_HOME: undefined }).model, 'host-default')
  assert.equal(codexCliAdmin.defaultModelProvider({ CODEX_HOME: undefined }), 'host-default')
  assert.equal(historyDirectory('codex', { HOME: account, CODEX_HOME: join(account, '.codex') }, override), override)
  delete process.env.CODEX_HOME
  assert.equal(historyDirectory('codex', { HOME: account }), join(account, '.codex'))
  assert.equal(persistedOptions(remoteId, { HOME: account }).model, 'account')
})

test('only a different Codex directory bypasses the catalog cache', async t => {
  const { host, account, override } = await fixture(t)
  const calls: (string | undefined)[] = []
  const engine = { id: 'codex', label: 'Codex', history: {
    async list(query: Parameters<typeof list>[0]) {
      calls.push(query.remoteId)
      return (await list(query)).map(({ remoteId, cwd, file }) => ({ remoteId, cwd, file }))
    },
    messages: () => [],
  } }
  const catalog = nativeCatalog({ registry: { ready: Promise.resolve(), list: () => [engine], get: () => engine } })
  async function read(env: NodeJS.ProcessEnv) {
    const directory = historyDirectory('codex', env)
    return directory ? catalog.findInDirectory('codex', remoteId, directory) : (await catalog.list()).get(nativeId('codex', remoteId))
  }
  assert.equal((await read({}))?.file, transcriptPath(host))
  assert.equal((await read({ HOME: account }))?.file, transcriptPath(host))
  assert.equal((await read({ CODEX_HOME: override }))?.file, transcriptPath(override))
  assert.equal((await read({ CODEX_HOME: undefined, HOME: account }))?.file, transcriptPath(join(account, '.codex')))
  assert.deepEqual(calls, [undefined, remoteId, remoteId])
})
