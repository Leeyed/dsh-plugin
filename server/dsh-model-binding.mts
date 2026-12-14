import { selectedEffort, type ModelProfile, type ProviderDetails } from './dsh-model-metadata.mjs'
import type { DshClient } from './dsh-native-protocols.mjs'

export type ModelBinding = {
  client: DshClient; provider: string; sessionId: string; model: string; titleModel?: string
  profile?: ModelProfile; details?: ProviderDetails; reasoningEffort?: string; pendingEffort?: string
  epoch: AbortController; lifetime: AbortController; selection: AbortController
}

export function reconcileEffort(binding: ModelBinding) {
  const entry = binding.details?.entries.get(binding.model)
  binding.reasoningEffort = selectedEffort(entry?.effort, binding.pendingEffort ?? binding.reasoningEffort)
  if (!entry?.failed) binding.pendingEffort = undefined
}

type RefreshPorts = {
  prefetch(profile: ModelProfile, priority: ReadonlySet<string>): ProviderDetails
  current(binding: ModelBinding): boolean
  changed(binding: ModelBinding): void
  warm(client: DshClient, profile: ModelProfile, model: string, signal: AbortSignal): void
}

export async function refreshModelBindings(epoch: AbortController, profiles: readonly ModelProfile[],
  sessions: Iterable<ModelBinding>, { prefetch, current, changed, warm }: RefreshPorts) {
  const groups = Map.groupBy(sessions, binding => binding.provider)
  await Promise.all([...groups].flatMap(([provider, bindings]) => {
    const profile = profiles.find(row => row.provider === provider)
    const details = profile && prefetch(profile, new Set(bindings.map(binding => binding.model)))
    return bindings.map(async binding => {
      let model: string
      do {
        model = binding.model
        details?.prioritize(new Set([model]))
        await details?.entries.get(model)?.promise
        if (epoch.signal.aborted || !current(binding)) return
      } while (model !== binding.model)
      binding.profile = profile
      binding.details = details
      binding.epoch = epoch
      if (binding.titleModel && !profile?.models.some(row => row.id === binding.titleModel)) binding.titleModel = undefined
      reconcileEffort(binding)
      changed(binding)
      if (profile && binding.model === model && details?.entries.has(model) && !epoch.signal.aborted && current(binding)) {
        warm(binding.client, profile, model, AbortSignal.any([binding.lifetime.signal, binding.selection.signal]))
      }
    })
  }))
}
