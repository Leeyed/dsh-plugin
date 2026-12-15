import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { codexCliAdmin } from '../engines/codex-cli-admin.mjs'
import { list, persistedOptions } from '../server/codex-index.mjs'
import { nativeCatalog, nativeId } from '../server/native-history.mjs'
import { historyDirectory, historyLocation } from '../server/session-history-source.mjs'
import { sourceHistoryAccess } from '../server/session-resume-policy.mjs'
import { prepareCodexLaunch } from '../server/cli-launch.mjs'
import { deleteCodexSession } from '../engines/codex-delete.mjs'
import { writeCli } from './fixtures/node-cli.mts'

const remoteId = '12345678-1234-1234-1234-111111111111'
const transcriptPath = (directory: string) => join(directory, 'sessions', `rollout-${remoteId}.jsonl`)

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'codex-home-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const host = join(root, 'host-codex')
  const hostHome = join(root, 'host-home')
  const account = join(root, 'account-home')
  const override = join(root, 'override')
  for (const [key, value] of Object.entries({ CODEX_HOME: host, HOME: hostHome, CODEX_SQLITE_HOME: undefined })) {
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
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

test('Codex uses the launch database for restored options and history, keeping transcripts under CODEX_HOME', async t => {
  const { host, override } = await fixture(t)
  const env = { CODEX_HOME: host, CODEX_SQLITE_HOME: override }
  assert.equal(prepareCodexLaunch({ customEnv: env }).env.CODEX_SQLITE_HOME, override)
  assert.equal(persistedOptions(remoteId, env).model, 'override')
  process.env.CODEX_SQLITE_HOME = override
  assert.equal(persistedOptions(remoteId).model, 'override')
  const [entry] = await list({ directory: host, remoteId })
  assert.equal(entry.model, 'override')
  assert.equal(entry.file, transcriptPath(host))
  for (const unset of [undefined, '']) {
    const customEnv = { CODEX_SQLITE_HOME: unset }
    assert.equal(persistedOptions(remoteId, customEnv).model, 'host')
    assert.ok(!prepareCodexLaunch({ customEnv }).env.CODEX_SQLITE_HOME)
  }
})

test('Windows Codex deletion and its probe use the same WAL path as launch', { skip: process.platform !== 'win32' }, async t => {
  const { host, override } = await fixture(t)
  const state = join(override, 'state_5.sqlite')
  await rm(state)
  await link(join(host, 'state_5.sqlite'), state)
  await writeCli(override, 'codex', `
    require('node:fs').appendFileSync(require('node:path').join(__dirname, 'calls'), JSON.stringify([
      process.env.CODEX_HOME, process.env.CODEX_SQLITE_HOME]) + '\\n')
    if (process.argv.includes('--help')) console.log('delete --force')
  `)
  const env = { CODEX_HOME: override, PATH: override }
  const launch = prepareCodexLaunch({ customEnv: env }).env
  assert.equal(launch.CODEX_SQLITE_HOME, host)
  await deleteCodexSession({ remoteId, env })
  assert.deepEqual((await readFile(join(override, 'calls'), 'utf8')).trim().split('\n').map(s => JSON.parse(s)),
    [[override, host], [override, host]])
})

test('a different Codex transcript or database directory bypasses the catalog cache', async t => {
  const { host, account, override } = await fixture(t)
  const calls: (string | undefined)[] = []
  const engine = { id: 'codex', label: 'Codex', history: {
    async list(query: Parameters<typeof list>[0]) {
      calls.push(query.remoteId)
      return (await list(query)).map(({ remoteId, cwd, file, model }) => ({ remoteId, cwd, file, title: model }))
    },
    messages: () => [],
  } }
  const catalog = nativeCatalog({ registry: { ready: Promise.resolve(), list: () => [engine], get: () => engine } })
  async function read(env: NodeJS.ProcessEnv) {
    const { directory, metadataDirectory } = historyLocation('codex', env)
    return directory ? catalog.findInDirectory('codex', remoteId, directory, metadataDirectory) : (await catalog.list()).get(nativeId('codex', remoteId))
  }
  assert.equal((await read({}))?.file, transcriptPath(host))
  assert.equal((await read({ HOME: account }))?.file, transcriptPath(host))
  assert.equal((await read({ CODEX_HOME: override }))?.file, transcriptPath(override))
  assert.equal((await read({ CODEX_HOME: undefined, HOME: account }))?.file, transcriptPath(join(account, '.codex')))
  assert.deepEqual(calls, [undefined, remoteId, remoteId])
  const scoped = await read({ CODEX_SQLITE_HOME: override })
  assert.equal(scoped?.file, transcriptPath(host))
  assert.equal(scoped?.title, 'override')
  assert.equal((await read({}))?.title, 'host')
  assert.equal(sourceHistoryAccess('codex', { kind: 'env', customProvider: false, envKeys: ['CODEX_SQLITE_HOME'] }), false)
})
