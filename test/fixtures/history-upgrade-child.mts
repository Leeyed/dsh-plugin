import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { scheduleHistoryUpgrade } from '../../server/history-upgrade.mjs'
import { createProfileStore } from '../../server/profile-store.mjs'

const [store, entry, phase] = process.argv.slice(2)
assert.ok(store && entry && (phase === 'before' || phase === 'after'))
fs.readdirSync = new Proxy(fs.readdirSync, {
  apply: (fn, self, args) => args[0] === '/proc' ? [String(process.pid)] : Reflect.apply(fn, self, args),
})
const rename = fs.renameSync
fs.renameSync = (from, to) => {
  if (from !== entry) return rename(from, to)
  if (phase === 'after') rename(from, to)
  fs.writeSync(1, String(to))
  process.kill(process.pid, 'SIGKILL')
}
syncBuiltinESMExports()
const { readProfiles } = createProfileStore(store, () => {})
scheduleHistoryUpgrade({ store, readProfiles, signal: new AbortController().signal,
  requireIdle() {}, changed() {}, warn(message) { throw Error(message) } })
// The production scheduler unrefs its timer.
setTimeout(() => { throw Error('Did not reach history rename') }, 3000)
