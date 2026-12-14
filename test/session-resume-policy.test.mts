import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sameHistoryInode } from '../server/session-history-layout.mjs'
import {
  agyAccountPrecheck, isResumeAdapterIdValid, planSessionResume, shouldForkAfterProviderLock, sourceHistoryAccess, switchedHistoryMetadata,
} from '../server/session-resume-policy.mjs'

test('inode identity is only meaningful on the same device', () => {
  const root = { dev: 1n, ino: 7n, isSymbolicLink: () => false }
  assert.equal(sameHistoryInode(root, { ...root }), true)
  assert.equal(sameHistoryInode(root, { ...root, dev: 2n }), false)
  assert.equal(sameHistoryInode(root, { ...root, isSymbolicLink: () => true }), false)
})

test('an external history declaration cannot opt into redirection or an unknown kind of source', () => {
  const env = { kind: 'env', customProvider: false, envKeys: ['ACCOUNT'] }
  assert.equal(sourceHistoryAccess('external', env), false)
  assert.equal(sourceHistoryAccess('external', env, ['ACCOUNT']), true)
  for (const override of [{ kind: 'config' }, { kind: 'isolated' }, { customProvider: true }]) {
    assert.equal(sourceHistoryAccess('external', { ...env, ...override }, ['ACCOUNT']), false)
  }
  for (const key of ['Home', 'XDG_CONFIG_HOME', 'LOCALAPPDATA', 'HOMEPATH']) {
    assert.equal(sourceHistoryAccess('external', { ...env, envKeys: [key] }, [key]), false)
  }
})

test('resumes retained history by default and rejects a missing ID only when history is retained', () => {
  const empty = { engine: 'external', switchingAccount: false, retainedHistory: false, remoteId: 'old', hasMessages: false }
  assert.deepEqual(planSessionResume(empty), { resumeId: undefined, replayHistory: false, missingResumeId: false })
  assert.equal(planSessionResume({ ...empty, retainedHistory: true }).resumeId, 'old')
  assert.equal(planSessionResume({ ...empty, retainedHistory: true, remoteId: undefined }).missingResumeId, true)
  assert.equal(planSessionResume({ ...empty, resumeEmpty: true, remoteId: undefined }).missingResumeId, false)
})

test('honors optional empty-resume and replay flags except on a blank AGY account switch', () => {
  for (const flags of [{ resumeEmpty: true }, { replayHistory: true }]) {
    const empty = { retainedHistory: false, remoteId: 'old', hasMessages: false, ...flags }
    assert.equal(planSessionResume({ ...empty, engine: 'external', switchingAccount: true }).resumeId, 'old')
    assert.equal(planSessionResume({ ...empty, engine: 'agy', switchingAccount: false }).resumeId, 'old')
    assert.equal(planSessionResume({ ...empty, engine: 'agy', switchingAccount: true }).resumeId, undefined)
    assert.equal(planSessionResume({ ...empty, engine: 'agy', switchingAccount: true, retainedHistory: true }).resumeId, 'old')
  }

  const imported = { engine: 'external', switchingAccount: false, retainedHistory: true, remoteId: 'old', hasMessages: false, imported: true, replayHistory: true }
  assert.equal(planSessionResume(imported).replayHistory, true)
  assert.equal(planSessionResume({ ...imported, hasMessages: true }).replayHistory, false)
  assert.equal(planSessionResume({ ...imported, imported: false }).replayHistory, false)
  assert.equal(planSessionResume({ ...imported, replayHistory: undefined }).replayHistory, false)
})

test('forks only a resumable Codex account switch with a provider lock and fork support', () => {
  const locked = { engine: 'codex', switchingAccount: true, resumeId: 'old', canFork: true, errorCode: 'codex_provider_locked', isDshTarget: false }
  assert.equal(shouldForkAfterProviderLock(locked), true)
  for (const change of [{ engine: 'external' }, { switchingAccount: false }, { resumeId: undefined }, { canFork: false }, { errorCode: 'other' }]) {
    assert.equal(shouldForkAfterProviderLock({ ...locked, ...change }), false)
  }

  const missing = { ...locked, errorCode: 'codex_provider_missing', currentModelProvider: 'openai', targetModelProvider: 'custom' }
  assert.equal(shouldForkAfterProviderLock(missing), true)
  assert.equal(shouldForkAfterProviderLock({ ...missing, currentModelProvider: undefined }), false)
  assert.equal(shouldForkAfterProviderLock({ ...missing, targetModelProvider: undefined }), false)
  assert.equal(shouldForkAfterProviderLock({ ...missing, targetModelProvider: 'openai' }), false)
  assert.equal(shouldForkAfterProviderLock({ ...missing, isDshTarget: true, targetModelProvider: undefined }), true)
  assert.equal(shouldForkAfterProviderLock({ ...missing, isDshTarget: true, currentModelProvider: 'dsh-direct-chat' }), false)
})

test('requires the original ID to resume, a different ID to fork, and a nonempty ID to switch', () => {
  const resuming = { switchingAccount: false, resumeId: 'old', forkedForProvider: false }
  assert.equal(isResumeAdapterIdValid({ ...resuming, adapterId: 'old' }), true)
  assert.equal(isResumeAdapterIdValid({ ...resuming, adapterId: 'other' }), false)
  assert.equal(isResumeAdapterIdValid(resuming), false)
  assert.equal(isResumeAdapterIdValid({ ...resuming, resumeId: undefined }), true)

  const switching = { ...resuming, switchingAccount: true, resumeId: undefined }
  assert.equal(isResumeAdapterIdValid({ ...switching, adapterId: 'new' }), true)
  assert.equal(isResumeAdapterIdValid({ ...switching, adapterId: '' }), false)
  assert.equal(isResumeAdapterIdValid({ ...switching, resumeId: 'old', adapterId: 'old' }), true)
  assert.equal(isResumeAdapterIdValid({ ...switching, resumeId: 'old', adapterId: 'new' }), false)

  const forking = { ...resuming, switchingAccount: true, forkedForProvider: true }
  assert.equal(isResumeAdapterIdValid({ ...forking, adapterId: 'new' }), true)
  assert.equal(isResumeAdapterIdValid({ ...forking, adapterId: 'old' }), false)
  assert.equal(isResumeAdapterIdValid(forking), false)
})

test('preserves AGY history ownership only for retained history stored separately', () => {
  const history = { engine: 'agy', retainedHistory: true, adapterId: 'old', separateAgyHistory: true, agyHistoryProfileId: 'owner' }
  assert.deepEqual(switchedHistoryMetadata(history), { agyHistoryProfileId: 'owner' })
  for (const change of [{ retainedHistory: false }, { separateAgyHistory: false }, { engine: 'external' }]) {
    assert.deepEqual(switchedHistoryMetadata({ ...history, ...change }), { agyHistoryProfileId: undefined })
  }
})

test('tracks a changed Codex history ID without mutating or duplicating aliases', () => {
  const previousRemoteIds = Object.freeze(['older', 'old', 'older'])
  const history = { engine: 'codex', retainedHistory: true, remoteId: 'old', adapterId: 'new', previousRemoteIds }
  assert.deepEqual(switchedHistoryMetadata(history), {
    agyHistoryProfileId: undefined, previousRemoteIds: ['older', 'old'], hasWebTurns: true,
  })
  assert.deepEqual(switchedHistoryMetadata({ ...history, previousRemoteIds: undefined }).previousRemoteIds, ['old'])
  for (const change of [{ retainedHistory: false }, { remoteId: undefined }, { adapterId: 'old' }, { engine: 'external' }]) {
    assert.deepEqual(switchedHistoryMetadata({ ...history, ...change }), { agyHistoryProfileId: undefined })
  }
})

test('limits login-transition and auth-status prechecks to the applicable native AGY accounts', () => {
  const account = { engine: 'agy', isDshTarget: false, profileId: 'named', hasAuthStatus: true }
  assert.deepEqual(agyAccountPrecheck(account), { checkLoginTransition: true, checkAuthStatus: true })
  for (const change of [{ profileId: 'default' }, { hasAuthStatus: false }]) {
    assert.deepEqual(agyAccountPrecheck({ ...account, ...change }), { checkLoginTransition: true, checkAuthStatus: false })
  }
  for (const change of [{ engine: 'external' }, { isDshTarget: true }]) {
    assert.deepEqual(agyAccountPrecheck({ ...account, ...change }), { checkLoginTransition: false, checkAuthStatus: false })
  }
})
