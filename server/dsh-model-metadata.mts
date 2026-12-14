import type { LlmModelInfo } from '@deepseek-ai/dsh-llm/types'
import { readMetadata } from './dsh-metadata-read.mjs'

type Model = Pick<LlmModelInfo, 'id' | 'name'>
export type ModelProfile = Model & { kind: 'dsh'; provider: string; models: Model[] }
type ModelInfo = {
  reasoning?: { defaultEffort?: string; efforts: readonly (Model & { description?: string })[] }
  context?: { contextWindow: number }
  contextWindow?: number
  maxInputTokens?: number
  defaultMaxTokens?: number
  inputModalities?: readonly string[]
  systemPromptUpdate?: string
}
export type ModelDirectory = {
  listProviders(): readonly Model[]
  listModels(provider: string): Promise<readonly Model[]>
  resolveModelInfo?(provider: string, model: string, signal: AbortSignal): Promise<ModelInfo | undefined> | ModelInfo | undefined
}

export async function loadModelProfiles(llm: ModelDirectory | undefined, previous: readonly ModelProfile[], signal: AbortSignal) {
  if (!llm) return []
  const groups = await Promise.all(llm.listProviders().map(async (route): Promise<ModelProfile | undefined> => {
    try {
      const models = await readMetadata(() => llm.listModels(route.id), signal)
      if (!models.length) return
      return {
        id: 'dsh:' + encodeURIComponent(route.id), name: `dsh · ${route.name}`,
        kind: 'dsh', provider: route.id, models: models.map(({ id, name }) => ({ id, name })),
      }
    } catch {
      return previous.find(row => row.provider === route.id)
    }
  }))
  return groups.filter(row => row !== undefined)
}

function modelEffort(reasoning: ModelInfo['reasoning']) {
  if (!reasoning) return
  const options = reasoning.efforts.map(({ id, name, description }) => ({
    value: id, name, ...(description === undefined ? {} : { description }),
  }))
  let defaultValue = reasoning.defaultEffort
  if (defaultValue === undefined) {
    defaultValue = 'default'
    while (options.some(choice => choice.value === defaultValue)) defaultValue += '-'
    options.unshift({ value: defaultValue, name: 'Default' })
  }
  return { options, defaultValue }
}

type Effort = ReturnType<typeof modelEffort>
export function selectedEffort(effort: Effort, value?: string) {
  if (value !== effort?.defaultValue && effort?.options.some(choice => choice.value === value)) return value
}

type ModelEntry = {
  id: string; promise: Promise<void>; failed?: boolean
  effort?: Effort; defaultEffort?: string; maxTokens?: number; contextWindow?: number; image?: boolean
}
type Lookup = ModelEntry & { resolve(): void }
const parallelModelLookups = 4

export function providerModelDetails(llm: Pick<ModelDirectory, 'resolveModelInfo'> | undefined, provider: string,
  signal: AbortSignal, onReady: (model: string) => void) {
  const entries = new Map<string, ModelEntry>()
  const queue: Lookup[] = []
  let running = 0

  async function load(entry: Lookup) {
    running++
    try {
      const info = await readMetadata(bounded => llm?.resolveModelInfo?.(provider, entry.id, bounded), signal)
      entry.effort = modelEffort(info?.reasoning)
      entry.defaultEffort = info?.reasoning?.defaultEffort
      const maxTokens = info?.defaultMaxTokens
      if (maxTokens !== undefined && Number.isSafeInteger(maxTokens) && maxTokens > 0) entry.maxTokens = maxTokens
      const contextWindow = info?.context?.contextWindow ?? info?.contextWindow ?? info?.maxInputTokens
      if (contextWindow !== undefined && Number.isSafeInteger(contextWindow) && contextWindow > 0) entry.contextWindow = contextWindow
      entry.image = info?.inputModalities?.includes('image') === true
    } catch {
      entry.failed = true
    } finally {
      entry.resolve()
      running--
      fill()
    }
    if (entry.effort || entry.image) onReady(entry.id)
  }

  function fill() {
    while (running < parallelModelLookups) {
      const entry = queue.shift()
      if (!entry) return
      if (signal.aborted) entry.resolve()
      else void load(entry)
    }
  }

  function prioritize(priority: ReadonlySet<string>) {
    queue.sort((left, right) => Number(priority.has(right.id)) - Number(priority.has(left.id)))
    fill()
  }

  function prefetch(models: readonly Model[], priority: ReadonlySet<string>, retryModel?: string) {
    for (const { id } of models) {
      const previous = entries.get(id)
      if (previous && (id !== retryModel || !previous.failed)) continue
      const { promise, resolve } = Promise.withResolvers<void>()
      const entry = { id, promise, resolve }
      entries.set(id, entry)
      queue.push(entry)
    }
    prioritize(priority)
  }
  return { entries, prefetch, prioritize }
}

export type ProviderDetails = ReturnType<typeof providerModelDetails>
