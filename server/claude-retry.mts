import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

interface RetryTurn {
  cancelled?: boolean
  finished?: boolean
  seenRetries?: Set<string>
  claudeError?: string
}

interface RetryMessage {
  error?: unknown
  retryAttempt?: unknown
  maxRetries?: unknown
  uuid?: unknown
}

interface TranscriptRow extends RetryMessage {
  type?: unknown
  subtype?: unknown
  isSidechain?: unknown
  sessionId?: unknown
}

interface RetryWatchOptions {
  id: string
  locateTranscript(): string | undefined
  update(type: 'agent_thought_chunk', text: string): void
  emit(type: 'retry', payload: { detail: string; attempt?: number; maxAttempts?: number }): void
}

interface RetryWatch {
  file: string | undefined
  offset: number
  partial: string
  skipPartial?: boolean
  decoder: StringDecoder
  timer: NodeJS.Timeout
}

export function redactClaudeError(value: string): string {
  return value
    .replace(/(Bearer\s+)[^\s"',]+/gi, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/((?:x-api-key|api[_-]?key|access[_-]?token|authorization)["']?\s*[:=]\s*["']?)(?!Bearer\s|\[redacted\])[^\s"',;}\]]+/gi, '$1[redacted]')
    .slice(0, 1500)
}

export function claudeRetryWatch({ id, locateTranscript, update, emit }: RetryWatchOptions) {
  let retryWatch: RetryWatch | undefined

  function stop() {
    if (!retryWatch) return
    clearInterval(retryWatch.timer)
    retryWatch = undefined
  }

  function record(message: RetryMessage, turn: RetryTurn | null | undefined) {
    if (!turn || turn.cancelled || turn.finished) return
    const error = message.error as { formatted?: unknown; message?: unknown } | null | undefined
    const raw = [error?.formatted, error?.message, message.error].find(value => typeof value === 'string' && value.trim())
    const detail = typeof raw === 'string' && redactClaudeError(raw.trim())
    if (!detail) return
    const attempt = typeof message.retryAttempt === 'number' && Number.isInteger(message.retryAttempt) ? message.retryAttempt : undefined
    const maxAttempts = typeof message.maxRetries === 'number' && Number.isInteger(message.maxRetries) ? message.maxRetries : undefined
    const retryKey = typeof message.uuid === 'string' && message.uuid ? message.uuid : `${attempt ?? ''}:${detail}`
    if (turn.seenRetries?.has(retryKey)) return
    (turn.seenRetries ??= new Set()).add(retryKey)
    const label = attempt !== undefined && maxAttempts !== undefined ? `[API retry ${attempt}/${maxAttempts}]` : '[API retry]'
    turn.claudeError = detail
    update('agent_thought_chunk', `\n${label} ${detail}\n`)
    emit('retry', {
      detail,
      ...(attempt !== undefined ? { attempt } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    })
  }

  function poll(turn: RetryTurn) {
    const watch = retryWatch
    if (!watch || turn.cancelled || turn.finished) return
    let combined: string
    try {
      watch.file ||= locateTranscript()
      if (!watch.file) return
      const fd = openSync(watch.file, constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile()) return
        if (stat.size < watch.offset) {
          watch.offset = 0
          watch.partial = ''
          watch.skipPartial = false
          watch.decoder = new StringDecoder('utf8')
        }
        if (stat.size === watch.offset) return
        const buf = Buffer.allocUnsafe(Math.min(65536, stat.size - watch.offset))
        const bytesRead = readSync(fd, buf, 0, buf.length, watch.offset)
        watch.offset += bytesRead
        combined = watch.partial + watch.decoder.write(buf.subarray(0, bytesRead))
      } finally { closeSync(fd) }
    } catch { return }
    const lines = combined.split('\n')
    if (watch.skipPartial && lines.length === 1) return
    watch.partial = lines.pop()!
    if (watch.skipPartial) lines.shift()
    watch.skipPartial = watch.partial.length > 256 * 1024
    if (watch.skipPartial) watch.partial = ''
    for (const line of lines) {
      let row: TranscriptRow | null
      try { row = JSON.parse(line) } catch { continue }
      if (row?.type === 'system' && row.subtype === 'api_error' && !row.isSidechain && (!row.sessionId || row.sessionId === id)) {
        record(row, turn)
      }
    }
  }

  function start(turn: RetryTurn) {
    stop()
    let file: string | undefined
    let offset = 0
    try {
      file = locateTranscript()
      if (file) offset = statSync(file, { throwIfNoEntry: false })?.size ?? 0
    } catch { return }
    const watch = { file, offset, partial: '', decoder: new StringDecoder('utf8'), timer: setInterval(() => poll(turn), 1000) }
    watch.timer.unref?.()
    retryWatch = watch
  }

  return { start, stop, poll, record }
}
