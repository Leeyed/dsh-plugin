import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, observePet, petEnabled } from 'dsh-direct-chat/session-pet'

test('native component activation and disposal notify existing observers', () => {
  const seen: boolean[] = [], disposers: (() => void)[] = []
  const stop = observePet(() => seen.push(petEnabled()))
  const ctx: Parameters<typeof apply>[0] = {effect: fn => disposers.push(fn())}
  assert.equal(petEnabled(), false)
  apply(ctx); apply(ctx)
  assert.equal(disposers.length, 2)
  disposers[1](); assert.equal(petEnabled(), true)
  disposers[0](); stop()
  assert.deepEqual(seen, [true, false])
})
