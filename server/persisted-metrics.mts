import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { createZstdDecompress } from 'node:zlib'

const tailLimit = 2 * 1024 * 1024
type Row = Record<string, unknown>
type SessionTokens = Partial<Record<'input' | 'output' | 'cacheRead' | 'reasoning' | 'total', number>>

async function recentBytes(file: string) {
  if (!file.endsWith('.zst')) {
    const handle = await open(file, 'r')
    try {
      const { size } = await handle.stat()
      const bytes = Buffer.alloc(Math.min(size, tailLimit))
      const start = size - bytes.length
      const result = await handle.read(bytes, 0, bytes.length, start)
      return { bytes: bytes.subarray(0, result.bytesRead), truncated: start > 0 }
    } finally { await handle.close() }
  }

  const source = createReadStream(file)
  const stream = source.pipe(createZstdDecompress())
  source.on('error', error => stream.destroy(error))
  const chunks: Buffer[] = []
  let size = 0
  let truncated = false
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk)
      size += chunk.length
      while (size - chunks[0].length >= tailLimit) {
        size -= chunks.shift()!.length
        truncated = true
      }
    }
    return { bytes: Buffer.concat(chunks, size).subarray(Math.max(0, size - tailLimit)), truncated: truncated || size > tailLimit }
  } finally { source.destroy(); stream.destroy() }
}

export async function recentTranscriptLines(file: string) {
  const { bytes, truncated } = await recentBytes(file)
  const lines = bytes.toString('utf8').split('\n')
  if (truncated) lines.shift()
  return lines
}

export async function recentTranscript(file: string): Promise<Row[]> {
  const lines = await recentTranscriptLines(file)
  return lines.flatMap(line => {
    try {
      const row: unknown = JSON.parse(line)
      return row && typeof row === 'object' ? [row as Row] : []
    } catch { return [] }
  })
}

export function metricCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function codexSessionTokens(raw: unknown): SessionTokens | undefined {
  if (!raw) return
  const usage = raw as Row
  const { input, output, cacheRead, reasoning, total }: SessionTokens = Object.fromEntries(Object.entries({
    input: usage.inputTokens ?? usage.input_tokens,
    output: usage.outputTokens ?? usage.output_tokens,
    cacheRead: usage.cachedInputTokens ?? usage.cached_input_tokens,
    reasoning: usage.reasoningOutputTokens ?? usage.reasoning_output_tokens,
    total: usage.totalTokens ?? usage.total_tokens,
  }).filter((entry): entry is [string, number] => metricCount(entry[1])))
  // Codex can replace its counters with a synthetic full-window total after a context overflow.
  if (input !== undefined && output !== undefined && total !== undefined && total !== input + output) return
  const tokens = Object.fromEntries(Object.entries({
    input, output, total,
    cacheRead: input !== undefined && cacheRead !== undefined && cacheRead > input ? undefined : cacheRead,
    reasoning: output !== undefined && reasoning !== undefined && reasoning > output ? undefined : reasoning,
  }).filter((entry): entry is [string, number] => entry[1] !== undefined))
  if (Object.keys(tokens).length) return tokens
}

export function summedUsage<Request, Field extends string>(requests: readonly Request[],
  fields: Readonly<Record<Field, PropertyKey | ((request: NoInfer<Request>) => unknown)>>): Partial<Record<Field, number>> {
  const counts: Partial<Record<Field, number>> = {}
  if (!requests.length) return counts
  const entries = Object.entries<PropertyKey | ((request: Request) => unknown)>(fields)
  for (const [field, source] of entries) {
    const values = requests.map(request => typeof source === 'function' ? source(request) : (request as Record<PropertyKey, unknown> | null | undefined)?.[source])
    if (!values.every(metricCount)) continue
    const sum = values.reduce((total, value) => total + value, 0)
    if (metricCount(sum)) counts[field as Field] = sum
  }
  return counts
}

export function totalInput(...counts: unknown[]): number | undefined {
  if (counts.every(metricCount)) return counts.reduce((sum, count) => sum + count, 0)
}

type Timings = { turnMs?: number; tps?: number }
type TurnMetrics<Counts> = Partial<Omit<Counts, keyof Timings>> & Timings

export function turnMetrics<Counts extends object>(counts?: (Counts & Timings) | null, turnMs?: unknown): TurnMetrics<Counts> | undefined {
  const metrics = { ...counts } as TurnMetrics<Counts> & { outputTokens?: unknown }
  if (metricCount(turnMs)) metrics.turnMs = turnMs
  if (metrics.turnMs !== undefined && metrics.turnMs > 0 && metricCount(metrics.outputTokens)) {
    metrics.tps = Math.round(metrics.outputTokens * 10_000 / metrics.turnMs) / 10
  }
  return Object.keys(metrics).length ? metrics : undefined
}
