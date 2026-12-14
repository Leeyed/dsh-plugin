type Operation<T> = (signal: AbortSignal) => Promise<T | undefined>
type Probe<T> = {
  id: string
  fingerprint: string
  controller: AbortController
  operation: Operation<T>
  waiters: Set<(result: T | undefined) => void>
}

const parallelLimit = 4
const pendingLimit = 32

export function createRouteProbeQueue<T>() {
  const pending = new Map<string, Probe<T>>()
  const queued = new Set<Probe<T>>()
  let active = 0

  function abort(probe: Probe<T>) {
    for (const finish of probe.waiters) finish(undefined)
    probe.controller.abort()
  }

  function cancel(id: string) {
    const probe = pending.get(id)
    if (!probe) return
    pending.delete(id)
    queued.delete(probe)
    abort(probe)
  }

  function clear() {
    // Detach the old generation before synchronous abort handlers can submit new work.
    const probes = [...pending.values()]
    pending.clear()
    queued.clear()
    for (const probe of probes) abort(probe)
  }

  async function execute(probe: Probe<T>) {
    let result: T | undefined
    try { result = await probe.operation(probe.controller.signal) }
    catch { /* A failed probe leaves its route unavailable. */ }
    if (pending.get(probe.id)===probe) {
      pending.delete(probe.id)
      for (const finish of probe.waiters) finish(result)
    }
    active--
    drain()
  }

  function drain() {
    while (active<parallelLimit && queued.size) {
      const probe = queued.values().next().value
      if (!probe) break
      queued.delete(probe)
      active++
      void execute(probe)
    }
  }

  function wait(probe: Probe<T>, signal: AbortSignal) {
    const {promise,resolve} = Promise.withResolvers<T | undefined>()
    function finish(result: T | undefined) {
      signal.removeEventListener('abort', leave)
      probe.waiters.delete(finish)
      resolve(result)
    }
    function leave() {
      finish(undefined)
      if (!probe.waiters.size && pending.get(probe.id)===probe) cancel(probe.id)
    }
    probe.waiters.add(finish)
    signal.addEventListener('abort', leave, {once:true})
    return promise
  }

  function run(id: string, fingerprint: string, signal: AbortSignal, operation: Operation<T>): Promise<T | undefined> {
    if (signal.aborted) return Promise.resolve(undefined)
    const previous = pending.get(id)
    if (previous?.fingerprint===fingerprint) return wait(previous,signal)
    if (!previous && pending.size>=pendingLimit) return Promise.resolve(undefined)
    const probe: Probe<T> = {id,fingerprint,operation,controller:new AbortController(),waiters:new Set()}
    if (previous) queued.delete(previous)
    pending.set(id,probe)
    queued.add(probe)
    const result = wait(probe,signal)
    if (previous) abort(previous)
    drain()
    return result
  }

  return {run,cancel,clear}
}
