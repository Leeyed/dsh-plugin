import { sessionHistoryEntries } from './history-layout.mjs'

export const knownNativeLayout = (engine: string): boolean => !!sessionHistoryEntries(engine)
export const historyEnv = /^(HOME|USERPROFILE|CODEX_HOME|CODEX_SQLITE_HOME|CLAUDE_CONFIG_DIR|XDG_(CONFIG|DATA|STATE)_HOME)$/i

// A layout result needs a filesystem identity check on the CLI host before use.
export function sourceHistoryAccess(engine: string, profile: {
  kind: string; customProvider: boolean; envKeys: readonly string[]
}, sharedHistoryEnv?: readonly string[]): boolean | readonly string[] {
  if (profile.envKeys.some(key => historyEnv.test(key))) return false
  const layout = sessionHistoryEntries(engine)
  if (layout) return profile.kind !== 'isolated' || layout
  return sharedHistoryEnv !== undefined && (profile.kind === 'default' || profile.kind === 'env') &&
    !profile.customProvider && profile.envKeys.every(key => sharedHistoryEnv.includes(key) &&
      !/^(APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|XDG_.*_HOME)$/i.test(key))
}

export function planSessionResume({
  engine, switchingAccount, retainedHistory, remoteId, resumeEmpty, replayHistory, imported, hasMessages,
}: {
  engine: string
  switchingAccount: boolean
  retainedHistory: boolean
  remoteId?: string
  resumeEmpty?: boolean
  replayHistory?: boolean
  imported?: boolean
  hasMessages: boolean
}): { resumeId: string | undefined; replayHistory: boolean; missingResumeId: boolean } {
  const startFresh = engine === 'agy' && switchingAccount && !retainedHistory
  const resumeId = !startFresh && (retainedHistory || resumeEmpty || replayHistory) ? remoteId : undefined
  return {
    resumeId,
    replayHistory: Boolean(imported && replayHistory && !hasMessages),
    missingResumeId: retainedHistory && !resumeId,
  }
}

export function shouldForkAfterProviderLock({
  engine, switchingAccount, resumeId, canFork, errorCode, isDshTarget, targetModelProvider, currentModelProvider,
}: {
  engine: string
  switchingAccount: boolean
  resumeId?: string
  canFork: boolean
  errorCode?: unknown
  isDshTarget: boolean
  targetModelProvider?: string
  currentModelProvider?: string
}): boolean {
  if (engine !== 'codex' || !switchingAccount || !resumeId || !canFork) return false
  if (errorCode === 'codex_provider_locked') return true
  const target = isDshTarget ? 'dsh-direct-chat' : targetModelProvider
  return errorCode === 'codex_provider_missing' && Boolean(target && currentModelProvider && target !== currentModelProvider)
}

export function isResumeAdapterIdValid({ switchingAccount, resumeId, forkedForProvider, adapterId }: {
  switchingAccount: boolean
  resumeId?: string
  forkedForProvider: boolean
  adapterId?: string
}): boolean {
  if (switchingAccount && !adapterId) return false
  if (!resumeId) return true
  return forkedForProvider ? adapterId !== resumeId : adapterId === resumeId
}

// An undefined AGY owner means the caller removes the field. Other omitted fields stay unchanged.
export function switchedHistoryMetadata({
  engine, retainedHistory, remoteId, adapterId, previousRemoteIds, separateAgyHistory, agyHistoryProfileId,
}: {
  engine: string
  retainedHistory: boolean
  remoteId?: string
  adapterId: string
  previousRemoteIds?: readonly string[]
  separateAgyHistory?: boolean
  agyHistoryProfileId?: string
}): { agyHistoryProfileId: string | undefined; previousRemoteIds?: string[]; hasWebTurns?: true } {
  return {
    agyHistoryProfileId: engine === 'agy' && retainedHistory && separateAgyHistory ? agyHistoryProfileId : undefined,
    ...(engine === 'codex' && retainedHistory && remoteId && remoteId !== adapterId
      ? { previousRemoteIds: [...new Set([...(previousRemoteIds ?? []), remoteId])], hasWebTurns: true }
      : {}),
  }
}

export function agyAccountPrecheck({ engine, isDshTarget, profileId, hasAuthStatus }: {
  engine: string
  isDshTarget: boolean
  profileId: string
  hasAuthStatus: boolean
}): { checkLoginTransition: boolean; checkAuthStatus: boolean } {
  const checkLoginTransition = engine === 'agy' && !isDshTarget
  return { checkLoginTransition, checkAuthStatus: checkLoginTransition && profileId !== 'default' && hasAuthStatus }
}
