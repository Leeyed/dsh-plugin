export async function waitForDsh<T>(read: (signal: AbortSignal) => T | Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const reject = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', reject, { once: true })
  try {
    return await Promise.race([aborted.promise, Promise.resolve().then(() => {
      signal.throwIfAborted()
      return read(signal)
    })])
  } finally {
    signal.removeEventListener('abort', reject)
  }
}

export async function readMetadata<T>(read: (signal: AbortSignal) => T | Promise<T>, signal: AbortSignal): Promise<T> {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), 3000)
  try {
    return await waitForDsh(read, AbortSignal.any([signal, timeout.signal]))
  } finally {
    clearTimeout(timer)
  }
}
