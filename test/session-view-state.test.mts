import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSessionViewState } from '../server/session-view-state.mjs'

test('failed persistence does not publish preferences or delivery receipts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'session-view-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = createSessionViewState(dir)
  state.storePreferences('session', { title: 'Before' })
  mkdirSync(join(dir, 'preferences.json.tmp'))
  mkdirSync(join(dir, 'native-message-sends.json.tmp'))
  assert.throws(() => state.forgetTitles(['session']))
  assert.throws(() => state.rememberNativeSend('send', { sourceId: 'a', targetId: 'b', digest: 'request' }))
  for (const view of [state, createSessionViewState(dir)]) {
    assert.equal(view.preferences.get('session')?.title, 'Before')
    assert.equal(view.nativeSends.size, 0)
  }
  writeFileSync(join(dir, 'native-message-sends.json'), '[["send",{}]]')
  assert.throws(() => createSessionViewState(dir), /Invalid native-message-sends/)
})
