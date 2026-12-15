import type { EngineOption } from '../engines/types.mjs'
import type { LiveSession } from './live-session.mjs'
import { reject } from './http.mjs'

type Options = LiveSession['record']['options']
type Entry = {
  checkedAt: number; preview?: Options
  pending?: Promise<void>; controller?: AbortController
}

// Cold catalogs belong to the viewer, not the saved conversation or a future writer.
const owner = (s: LiveSession) => s.adapter ?? s.view ?? s.record.options ?? s.record
const options = (s: LiveSession) => s.adapter ? s.record.options : s.view?.options ?? s.record.options

function withModels(previous: Options, models: EngineOption['options']) {
  if (!models.length) throw new Error('Empty model list')
  return previous?.map(option => {
    if (option.category !== 'model') return option
    const selected = option.currentValue
    const matches = (item: EngineOption['options'][number]) => 'value' in item ? item.value === selected :
      item.options.some(choice => choice.value === selected)
    const current = option.options?.find(matches)
    const keep = current && ('value' in current ? current : current.options.find(matches))
    return { ...option, options: keep && !models.some(matches) ? [...models, keep] : models }
  })
}

export function createModelRefresh(signal: AbortSignal, now = Date.now) {
  const entries = new WeakMap<object, Entry>()
  function forget(s: LiveSession) {
    const key = owner(s)
    entries.get(key)?.controller?.abort()
    entries.delete(key)
  }
  function prime(s: LiveSession) {
    entries.set(owner(s), { checkedAt: now() })
  }
  function visible(s: LiveSession) {
    return entries.get(owner(s))?.preview ?? options(s)
  }
  async function refresh(s: LiveSession, force: boolean,
    load: (signal: AbortSignal) => Promise<EngineOption['options'] | void>, publish: (options: Options) => void) {
    const key = owner(s)
    const entry: Entry = entries.get(key) ?? { checkedAt: -Infinity }
    if (entry.pending) return entry.pending
    if (!force && now() - entry.checkedAt < 60_000) return
    entries.set(key, entry)
    entry.controller = new AbortController()
    const request = AbortSignal.any([signal, entry.controller.signal, AbortSignal.timeout(10_000)])
    entry.pending = load(request).then(models => {
      request.throwIfAborted()
      if (key !== owner(s) || entries.get(key) !== entry) throw new Error('Session changed')
      const preview = models ? withModels(options(s), models) : undefined
      publish(preview ?? s.adapter?.options)
      entry.preview = preview
    }).catch(() => { throw reject(502, 'Model refresh unavailable') }).finally(() => {
      entry.checkedAt = now()
      entry.pending = undefined
      entry.controller = undefined
    })
    return entry.pending
  }
  return { prime, visible, refresh, forget }
}
