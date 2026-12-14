import { createSession, createWorktree, sessionAction } from './chat-api.mts'
import { draftSessionKey } from './engine-catalog.mts'
import type { createNavigation } from './navigation.mts'
import type { EngineOption } from '../engines/types.mjs'

type Navigation = Pick<ReturnType<typeof createNavigation>, 'getSnapshot' | 'rememberCwd' | 'open'>
type Option = Pick<EngineOption, 'id'> & Partial<Pick<EngineOption, 'currentValue'>>
type Session = { id: string; options?: readonly Option[] }
type Prompt = {
  engine: string; profileId?: string; dshModel?: string; configId?: string
  options: readonly Option[]; payload: { text: string }; navigation: Navigation; target: ReturnType<Navigation['getSnapshot']>
}
type WorktreeApi = {
  createWorktree(cwd: string, from?: string | null): Promise<{ path: string }>
  createSession(engine: string, path: string, profileId?: string, dshModel?: string, configId?: string): Promise<Session>
  configure(id: string, data: OptionChange): Promise<Session>
  prompt(id: string, data: Prompt['payload']): Promise<unknown>
}
type OptionChange = { id: string; value: string }

const worktreeApi: WorktreeApi = {
  createSession, createWorktree,
  configure: (id, data) => sessionAction(id, 'configure', data),
  prompt: (id, data) => sessionAction(id, 'prompt', data),
}

export function createWorktreePrompt(cwd: string, from?: string | null, api: WorktreeApi = worktreeApi) {
  let path: string | undefined
  let destination: { key: string; session: Session } | undefined
  return async ({ engine, profileId, dshModel, configId, options, payload, navigation, target }: Prompt) => {
    if (!path) path = (await api.createWorktree(cwd, from)).path
    const key = draftSessionKey(engine, path, profileId, dshModel, configId)
    if (destination?.key !== key) {
      const session = await api.createSession(engine, path, profileId, dshModel, configId)
      destination = { key, session }
    }
    for (const { id, currentValue } of options) {
      if (id === 'model' && dshModel !== undefined) continue
      if (typeof currentValue !== 'string') continue
      const current = destination.session.options?.find(option => option.id === id)
      if (current?.currentValue === currentValue) continue
      destination.session = await api.configure(destination.session.id, { id, value: currentValue })
    }
    await api.prompt(destination.session.id, payload)
    if (navigation.getSnapshot() === target) navigation.rememberCwd(path)
    navigation.open(destination.session.id, target)
  }
}
