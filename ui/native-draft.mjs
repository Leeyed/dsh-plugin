import { sameCwd } from './sidebar-history.mjs'

export function startDirectFromNative(ctx, navigation, engine, cwd) {
  const sessionId = ctx.get('uiSession')?.adapter.current.getSnapshot()?.key
  const scope = sessionId === undefined ? undefined : ctx.get('sessions')?.scope(sessionId)
  const nativeInput = scope && ctx.get('conversation')?.input.for(scope)
  const text = nativeInput?.state.getSnapshot().draft

  if (cwd) navigation.rememberCwd(cwd)
  navigation.start(engine, cwd)
  if (!text) return

  const composer = navigation.draftFor(navigation.getSnapshot(), engine)
  const target = composer.getSnapshot()
  if (!target.sending && !target.text && !target.command && !target.attachments.length) {
    composer.setText(text)
    nativeInput?.setDraft?.('')
  }
}

export async function openNativeBlankSession(ctx, workspaceId, cwd, onBeforeOpen, prepare) {
  if (!workspaceId && cwd) {
    const existing = ctx.workspaces?.list?.getSnapshot?.()?.items?.find(item => sameCwd(item.path, cwd))
    if (existing?.workspaceId) {
      workspaceId = existing.workspaceId
    } else {
      const navigationSignal = ctx.layout.beginNavigation()
      workspaceId = (await ctx.workspaces.create({ path: cwd })).workspaceId
      if (navigationSignal.aborted) return undefined
    }
  }
  if (workspaceId && prepare) {
    const navigation = ctx.layout.beginNavigation()
    const sessionId = await ctx.uiWorkspace.connectWorkspace(workspaceId)
    if (navigation.aborted) return undefined
    await prepare(sessionId)
    if (navigation.aborted) return undefined
    ctx.uiWorkspace.openSession(sessionId)
    return sessionId
  }
  let capturedSessionId
  if (workspaceId) {
    await ctx.uiWorkspace.openWorkspace(workspaceId, sessionId => {
      capturedSessionId = sessionId
      onBeforeOpen?.(sessionId)
    })
  } else {
    ctx.uiWorkspace.startSession()
  }
  return capturedSessionId
}

export async function startNativeFromDirect(ctx, workspaceId, cwd, draft, clearPending) {
  const sessionId = await openNativeBlankSession(ctx, workspaceId, cwd, undefined, clearPending)
  if (!sessionId) return false
  if (!draft) return false
  const scope = ctx.get('sessions')?.scope(sessionId)
  const nativeInput = scope && ctx.get('conversation')?.input.for(scope)
  if (!nativeInput || nativeInput.state.getSnapshot().draft) return false
  nativeInput.setDraft(draft)
  return true
}
