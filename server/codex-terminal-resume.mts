import type { TerminalResumeArgs } from '../engines/types.d.mts'
import { nativeUuid } from './native-history.mjs'

export function codexTerminalResume(noDaemon: boolean): TerminalResumeArgs {
  return ({remoteId, profileId, modelProvider, hasLaunchOverrides}) => {
    if (!nativeUuid.test(remoteId)) return
    const provider = modelProvider ?? (profileId.startsWith('provider:') ? profileId.slice(9) : undefined)
    if (provider !== undefined && (typeof provider !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(provider) || provider === 'dsh-direct-chat' || hasLaunchOverrides(`provider:${provider}`))) return
    if (profileId !== 'default' && profileId !== `provider:${provider}`) return
    return ['codex', 'resume', ...(noDaemon ? ['--no-daemon'] : []), ...(provider ? ['-c', `model_provider='${provider}'`] : []), remoteId]
  }
}

export function prepareCodexTerminalResume(help: () => Promise<string>) {
  let cached: Promise<{terminalResumeArgs?: TerminalResumeArgs}> | undefined, expires = 0
  return () => {
    if (!cached || Date.now() >= expires) {
      expires = Date.now() + 60_000
      cached = Promise.resolve().then(help).then(output => {
        if (!output.trim()) throw Error('Empty help')
        return {terminalResumeArgs: codexTerminalResume(/^\s*--no-daemon(?:\s|$)/m.test(output))}
      }).catch(() => {
        expires = Date.now() + 5_000
        return {}
      })
    }
    return cached
  }
}
