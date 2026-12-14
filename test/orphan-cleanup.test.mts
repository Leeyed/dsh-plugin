import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { cleanCacheOnlyOrphans, scanSharedAssets } from '../server/shared-assets.mjs'

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-orphan-cleanup-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dshHome = join(home, '.dsh')
  const store = join(dshHome, 'direct-chat')
  const claude = join(store, 'profiles', 'claude')
  const env = { HOME: home, DSH_HOME: dshHome, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude') }
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    process.env[name] = value
  }
  return { home, dshHome, store, claude }
}

function writeFixture(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

async function checkOrphans(
  t: TestContext,
  env: ReturnType<typeof fixture>,
  unverifiedIds: string[],
  assertPreserved: () => void,
  cacheId?: string,
) {
  await t.test('scan distinguishes unverified from cache-only orphans', () => {
    const scan = scanSharedAssets(env)
    const expected = unverifiedIds.map(id => [id, 'unverified'])
    if (cacheId) expected.push([cacheId, 'cache_only'])
    assert.deepEqual(scan.orphans.map(({ profileId, classification }) => [profileId, classification]).sort(), expected.sort())
    assert.partialDeepStrictEqual(scan.summary, {
      orphansUnverified: unverifiedIds.length,
      orphansCacheOnly: cacheId ? 1 : 0,
      orphansWithHistory: 0,
    })
  })

  await t.test('cleanup preserves unverified entries and removes only verified cache', () => {
    const result = cleanCacheOnlyOrphans(env)
    assertPreserved()
    assert.deepEqual(result.cleaned.map(({ profileId }) => profileId), cacheId ? [cacheId] : [])
    assert.deepEqual(result.skipped.map(({ engineId, profileId }) => `${engineId}:${profileId}`).sort(),
      unverifiedIds.map(id => `claude:${id}`).sort())
    for (const { reason } of result.skipped) {
      assert.ok(reason === 'unverified_contents' || reason === 'inspection_failed', `unexpected skip reason: ${reason}`)
    }
    if (cacheId) assert.equal(existsSync(join(env.claude, cacheId)), false)
  })
}

test('orphan cleanup preserves a nested Claude projects symlink and its external target', async t => {
  const env = fixture(t)
  const target = join(env.home, 'outside-profile')
  const marker = join(target, 'session.jsonl')
  const link = join(env.claude, 'linked-project', 'projects', 'nested', 'linked')
  writeFixture(marker, 'synthetic session')
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link, 'junction')

  await checkOrphans(t, env, ['linked-project'], () => {
    assert.equal(readFileSync(marker, 'utf8'), 'synthetic session')
    assert.ok(lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(), 'orphan symlink was removed')
    assert.equal(readlinkSync(link), target)
  })
})

test('orphan cleanup removes shader cache but preserves unknown files and synthetic credentials', async t => {
  const env = fixture(t)
  const unknown = join(env.claude, 'unknown-file', 'notes.bin')
  const credentials = join(env.claude, 'credentials', '.credentials.json')
  const synthetic = JSON.stringify({ accessToken: 'synthetic-test-token-not-a-secret' })
  writeFixture(unknown, 'ordinary non-cache data')
  writeFixture(credentials, synthetic)
  writeFixture(join(env.claude, 'shader-cache', '.cache', 'shader.bin'), 'cache bytes')

  await checkOrphans(t, env, ['unknown-file', 'credentials'], () => {
    assert.deepEqual([existsSync(unknown), existsSync(credentials)], [true, true], 'non-cache files were removed')
    assert.equal(readFileSync(unknown, 'utf8'), 'ordinary non-cache data')
    assert.equal(readFileSync(credentials, 'utf8'), synthetic)
  }, 'shader-cache')
})

test('orphan cleanup cannot assume cache-only below the old scan depth limit', async t => {
  const env = fixture(t)
  const file = join(env.claude, 'deep-project', 'projects', ...Array<string>(8).fill('nested'), 'notes.bin')
  writeFixture(file, 'deep non-cache data')

  await checkOrphans(t, env, ['deep-project'], () => {
    assert.ok(existsSync(file), 'deep non-cache file was removed')
    assert.equal(readFileSync(file, 'utf8'), 'deep non-cache data')
  })
})

test('an unreadable cache directory is retained without blocking the rest of the scan', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, t => {
  const env = fixture(t)
  const cache = join(env.claude, 'unreadable', '.cache')
  writeFixture(join(cache, 'shader.bin'), 'preserved')
  chmodSync(cache, 0)
  try {
    const result = cleanCacheOnlyOrphans(env)
    assert.deepEqual(result.cleaned, [])
    assert.deepEqual(result.skipped, [{ engineId: 'claude', profileId: 'unreadable', reason: 'inspection_failed' }])
  } finally { chmodSync(cache, 0o700) }
  assert.equal(readFileSync(join(cache, 'shader.bin'), 'utf8'), 'preserved')
})

test('orphan cleanup preserves a FIFO even inside a cache directory', { skip: process.platform === 'win32' }, async t => {
  const env = fixture(t)
  const fifo = join(env.claude, 'special-file', '.cache', 'pipe')
  mkdirSync(dirname(fifo), { recursive: true })
  try {
    execFileSync('mkfifo', [fifo])
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    return t.skip('mkfifo is unavailable')
  }
  await checkOrphans(t, env, ['special-file'], () => {
    assert.ok(lstatSync(fifo, { throwIfNoEntry: false })?.isFIFO(), 'orphan FIFO was removed')
  })
})
