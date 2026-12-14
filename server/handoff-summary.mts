import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateOptions, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm/types'
import { spawnCli } from '../engines/cli-process.mjs'
import { waitForDsh } from './dsh-metadata-read.mjs'
import { engineDisplayName, formatTranscriptMarkdown, type Transcript, type ModelSpec } from './handoff.mjs'

const SUMMARY_TIMEOUT_MS = 90_000
const MAX_SUMMARY_INPUT_CHARS = 32_000
const MAX_SUMMARY_OUTPUT_CHARS = 8_000

type SummaryLlm = {
  listProviders?(): readonly {id: string}[]
  listModels?(provider: string): Promise<readonly {id: string}[]>
  stream?(options: GenerateOptions): AsyncIterable<StreamChunk>
}
type PromptInput = Transcript & { targetEngine: string }
type CliLaunch = {env?: NodeJS.ProcessEnv; extraArgs?: readonly string[]; modelProvider?: string}
type CliInput = {cwd?: string; env?: NodeJS.ProcessEnv; signal: AbortSignal}
type CliSummary = CliInput & {model?: string; prompt: string}
type SummaryInput = PromptInput & {
  llm?: SummaryLlm; dshBinding?: ModelSpec; cliLaunch?: CliLaunch; cliModel?: string; signal?: AbortSignal; timeoutMs?: number
}

const SYSTEM_INSTRUCTION = [
  'You are preparing a high-signal handoff brief so another coding agent can seamlessly continue this conversation in the same workspace.',
  'Do NOT invoke any tools, do NOT edit files, and do NOT invent facts not present in the transcript.',
  'Output ONLY concise, factual Markdown using these exact sections:',
  '## Goal & Scope',
  '## Completed Work & Modified Files',
  '## Key Technical Decisions & Constraints',
  '## Current State & Verification',
  '## Pending / Next Steps',
  'Preserve exact file paths, symbol names, CLI commands, config keys, and error messages. Keep the total response under 1200 words.',
].join('\n')

function clipTranscriptForSummary(markdown: string) {
  const text = String(markdown || '').trim()
  if (text.length <= MAX_SUMMARY_INPUT_CHARS) return text
  const headLen = Math.floor(MAX_SUMMARY_INPUT_CHARS * 0.35)
  const tailLen = MAX_SUMMARY_INPUT_CHARS - headLen - 120
  return [
    text.slice(0, headLen).trimEnd(),
    `\n\n... [${text.length - headLen - tailLen} middle characters omitted for summarization] ...\n\n`,
    text.slice(text.length - tailLen).trimStart(),
  ].join('')
}

function buildSummaryPrompt({ source, turns, workspace, targetEngine }: PromptInput) {
  const transcript = clipTranscriptForSummary(formatTranscriptMarkdown({ source, turns, workspace }))
  return [
    `Source agent: ${engineDisplayName(source.engine)}`,
    `Target agent: ${engineDisplayName(targetEngine)}`,
    ...(source.cwd ? [`Workspace: ${source.cwd}`] : []),
    '',
    'Summarize the following conversation for handoff:',
    '',
    transcript,
  ].join('\n')
}

function cleanSummaryOutput(text: string) {
  const cleaned = String(text || '').trim()
  if (!cleaned) return ''
  return cleaned.length > MAX_SUMMARY_OUTPUT_CHARS
    ? `${cleaned.slice(0, MAX_SUMMARY_OUTPUT_CHARS).trimEnd()}\n...`
    : cleaned
}

function withTimeoutSignal(parentSignal?: AbortSignal, timeoutMs = SUMMARY_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Summary generation timed out')), timeoutMs)
  timer.unref?.()
  const onAbort = () => controller.abort(parentSignal?.reason || new Error('Cancelled'))
  if (parentSignal) {
    if (parentSignal.aborted) onAbort()
    else parentSignal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onAbort)
    },
  }
}

async function resolveDshModel(llm: SummaryLlm, preferred: ModelSpec, signal: AbortSignal) {
  if (preferred?.provider && preferred?.model) {
    return { provider: preferred.provider, model: preferred.model }
  }
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  for (const route of providers) {
    if (preferred?.provider && route.id !== preferred.provider) continue
    try {
      const models = await llm.listModels?.(route.id)
      signal.throwIfAborted()
      if (models?.[0]?.id) {
        return { provider: route.id, model: models[0].id }
      }
    } catch {
      signal.throwIfAborted()
    }
  }
  throw new Error('No configured DSH model is available for summarization')
}

type DshSummary = ModelSpec & {llm?: SummaryLlm; prompt: string; signal?: AbortSignal}

export async function summarizeViaDshLlm({ llm, provider, model, prompt, signal = new AbortController().signal }: DshSummary) {
  if (typeof llm?.stream !== 'function') throw new Error('DSH LLM service is unavailable')
  const stream = llm.stream.bind(llm)
  const resolved = await waitForDsh(active => resolveDshModel(llm, {provider, model}, active), signal)
  const options: GenerateOptions = {
    provider: resolved.provider,
    model: resolved.model,
    system: SYSTEM_INSTRUCTION,
    messages: [{
      id: `handoff_${randomUUID().replaceAll('-', '')}` as UserMessage['id'],
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    }],
    maxTokens: 2048,
    signal,
  }
  const summary = await waitForDsh(active => collectSummary(stream(options), active), signal)
  if (!summary) throw new Error('The source model returned an empty summary')
  return { summary, model: `${resolved.provider}/${resolved.model}` }
}

async function collectSummary(stream: AsyncIterable<StreamChunk>, signal: AbortSignal) {
  let text = ''
  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
      if (chunk.block.text.length > text.length) text = chunk.block.text
    } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
      throw new Error(chunk.reason.failure?.message || 'DSH model failed while summarizing')
    }
  }
  return cleanSummaryOutput(text)
}

function runCliCapture(bin: string, args: string[], { cwd, env, stdinText, signal }: CliInput & {stdinText?: string}) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted()
    const safeCwd = cwd && existsSync(cwd) ? cwd : homedir()
    const child = spawnCli(bin, args, {
      cwd: safeCwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(stdout)
    }
    const onAbort = () => {
      try { child.kill() } catch {}
      finish(signal?.reason instanceof Error ? signal.reason : new Error('Summary generation cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      if (stdout.length < 256_000) stdout += chunk
    })
    child.stderr?.on('data', chunk => {
      if (stderr.length < 32_000) stderr += chunk
    })
    child.once('error', err => finish(err))
    child.once('close', code => {
      if (code === 0) finish()
      else finish(new Error((stderr || stdout || `${bin} exited with code ${code}`).trim().slice(0, 400)))
    })
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(stdinText)
    } else {
      child.stdin?.end()
    }
  })
}

async function summarizeViaClaudeCli({ cwd, env, model, prompt, signal }: CliSummary) {
  const fullPrompt = `${SYSTEM_INSTRUCTION}\n\n${prompt}`
  const args = [
    '-p',
    '--output-format', 'text',
    '--no-session-persistence',
    '--tools', '',
    ...(model ? ['--model', model] : []),
  ]
  const stdout = await runCliCapture('claude', args, { cwd, env, stdinText: fullPrompt, signal })
  const summary = cleanSummaryOutput(stdout)
  if (!summary) throw new Error('Claude returned an empty summary')
  return { summary, model: model || 'claude' }
}

async function summarizeViaCodexCli({ cwd, env, model, prompt, signal, extraArgs = [], modelProvider }: CliSummary & CliLaunch) {
  const fullPrompt = `${SYSTEM_INSTRUCTION}\n\n${prompt}`
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-handoff-codex-'))
  const outFile = join(tempDir, 'summary.md')
  try {
    const args = [
      ...extraArgs,
      ...(modelProvider && !extraArgs.some(arg => arg.startsWith('model_provider='))
        ? ['-c', `model_provider=${JSON.stringify(modelProvider)}`] : []),
      'exec',
      '--ephemeral',
      '--sandbox', 'read-only',
      '--skip-git-repo-check',
      '-o', outFile,
      ...(model ? ['-m', model] : []),
      '-',
    ]
    const stdout = await runCliCapture('codex', args, { cwd, env, stdinText: fullPrompt, signal })
    let raw = ''
    try { raw = readFileSync(outFile, 'utf8') } catch {}
    const summary = cleanSummaryOutput(raw || stdout)
    if (!summary) throw new Error('Codex returned an empty summary')
    return { summary, model: model || 'codex' }
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
}

async function summarizeViaAgyCli({ cwd, env, model, prompt, signal }: CliSummary) {
  const fullPrompt = `${SYSTEM_INSTRUCTION}\n\n${prompt}`
  const args = [
    '-p', fullPrompt,
    '--output-format', 'text',
    '--disable-slash-commands',
    '--print-timeout', '85s',
    ...(model ? ['--model', model] : []),
  ]
  const stdout = await runCliCapture('agy', args, { cwd, env, signal })
  const summary = cleanSummaryOutput(stdout)
  if (!summary) throw new Error('Antigravity returned an empty summary')
  return { summary, model: model || 'agy' }
}

export function cliSummarizer(engine: string) {
  if (engine === 'claude') return summarizeViaClaudeCli
  if (engine === 'codex') return summarizeViaCodexCli
  if (engine === 'agy') return summarizeViaAgyCli
}

/**
 * Summarize a conversation using the SOURCE session's own model without modifying the source session.
 */
export async function generateSourceModelSummary({
  source,
  turns,
  workspace,
  targetEngine,
  llm,
  dshBinding,
  cliLaunch,
  cliModel,
  signal,
  timeoutMs = SUMMARY_TIMEOUT_MS,
}: SummaryInput) {
  const prompt = buildSummaryPrompt({ source, turns, workspace, targetEngine })
  const timeout = withTimeoutSignal(signal, timeoutMs)
  try {
    // 1. Native DSH or DSH-routed CLI session -> call ctx.llm directly using the bound provider & model.
    if (source.engine === 'native' || dshBinding?.provider) {
      return await summarizeViaDshLlm({
        llm,
        provider: dshBinding?.provider ?? source.modelSpec?.provider,
        model: dshBinding?.model ?? source.modelSpec?.model,
        prompt,
        signal: timeout.signal,
      })
    }
    // 2. Native CLI source session -> ephemeral / non-persistent one-shot via source CLI & account env.
    const options = { ...cliLaunch, cwd: source.cwd, model: cliModel, prompt, signal: timeout.signal }
    const summarize = cliSummarizer(source.engine)
    if (!summarize) throw new Error(`Unsupported source engine for summarization: ${source.engine}`)
    return await summarize(options)
  } finally {
    timeout.cleanup()
  }
}
