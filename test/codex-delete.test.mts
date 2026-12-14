import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { deleteCodexSession } from '../engines/codex-delete.mjs'
import { deleteAgySession } from '../engines/agy-delete.mjs'

test('Codex native delete passes the selected profile and validated session ID to the CLI', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dc-delete-argv-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const log = join(root, 'argv.json')
  const env = { PATH: root, HOME: root, CODEX_HOME: join(root, 'profile') }
  await writeFile(join(root, 'codex'), `#!${process.execPath}
    if (process.argv.includes('--help')) console.log('delete --force')
    else require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify([process.argv.slice(2), process.env.CODEX_HOME]))
  `, { mode: 0o700 })
  await assert.rejects(deleteCodexSession({ remoteId: 'not-an-id', env }), /native Codex session ID/)
  const remoteId = '10000000-0000-4000-8000-000000000001'
  const reason = new Error('cancelled before dispatch')
  await assert.rejects(deleteCodexSession({ remoteId, env, signal: AbortSignal.abort(reason) }), reason)
  await assert.rejects(readFile(log), { code: 'ENOENT' })
  await deleteCodexSession({ remoteId, env })
  assert.deepEqual(JSON.parse(await readFile(log, 'utf8')), [['-c', 'analytics.enabled=false', 'delete', '--force', remoteId], env.CODEX_HOME])
})

for (const cli of ['codex', 'agy']) test(`${cli} rechecks native deletion in the selected environment before dispatch`,
  { skip: process.platform === 'win32' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'dc-delete-probe-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const log = join(root, 'calls.jsonl'), directory = join(root, 'history')
    const remoteId = '10000000-0000-4000-8000-000000000002'
    const run = (help: string) => {
      const env = { PATH: root, HOME: root, CODEX_HOME: directory, FIXTURE_HELP: help }
      return cli === 'agy' ? deleteAgySession({ env, remoteId, directory }) : deleteCodexSession({ env, remoteId })
    }
    await writeFile(join(root, cli), `#!${process.execPath}
      const checking = process.argv.includes('--help')
      const directory = process.env.${cli === 'agy' ? 'ANTIGRAVITY_APP_DATA_DIR' : 'CODEX_HOME'}
      require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify([checking, directory]) + '\\n')
      if (checking) console.log(process.env.FIXTURE_HELP)
      else if (process.env.FIXTURE_HELP.includes('refuse')) process.exitCode = 1
      else if (process.env.FIXTURE_HELP.includes('missing')) {
        console.error(${JSON.stringify(cli === 'agy' ? 'Conversation not found' : 'Error: thread not found')})
        process.exitCode = 1
      }
    `, {mode: 0o700})
    await assert.rejects(run('unknown command'), { status: 409 })
    await run(cli === 'agy' ? 'clean --yes' : 'delete --force')
    await assert.rejects(run('unsupported version'), { status: 409 })
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
      [[true, directory], [true, directory], [false, directory], [true, directory]])
    await assert.rejects(run(cli === 'agy' ? 'clean --yes refuse' : 'delete --force refuse'), { status: 502 })
    await assert.rejects(run(cli === 'agy' ? 'clean --yes missing' : 'delete --force missing'), { status: 404 })
  })
