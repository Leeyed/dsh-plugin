import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnCli } from '../engines/cli-admin.mjs'
import { engineDisplayName, formatTranscriptMarkdown } from './handoff.mjs'

const SUMMARY_TIMEOUT_MS = 90_000
const MAX_SUMMARY_INPUT_CHARS = 32_000
const MAX_SUMMARY_OUTPUT_CHARS = 8_000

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

function clipTranscriptForSummary(markdown) {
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

export function buildSummaryPrompt({ source, turns, workspace, targetEngine }) {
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

function cleanSummaryOutput(text) {
  const cleaned = String(text || '').trim()
  if (!cleaned) return ''
  return cleaned.length > MAX_SUMMARY_OUTPUT_CHARS
    ? `${cleaned.slice(0, MAX_SUMMARY_OUTPUT_CHARS).trimEnd()}\n...`
    : cleaned
}

function withTimeoutSignal(parentSignal, timeoutMs = SUMMARY_TIMEOUT_MS) {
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

async function resolveDshModel(llm, preferred, signal) {
  if (!llm) throw new Error('DSH LLM service is unavailable')
  if (preferred?.provider && preferred?.model) {
    return { provider: preferred.provider, model: preferred.model }
  }
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  for (const route of providers) {
    if (preferred?.provider && route.id !== preferred.provider) continue
    try {
      const models = await llm.listModels(route.id)
      if (Array.isArray(models) && models.length) {
        return { provider: route.id, model: models[0].id }
      }
    } catch {
      signal?.throwIfAborted?.()
    }
  }
  throw new Error('No configured DSH model is available for summarization')
}

export async function summarizeViaDshLlm({ llm, provider, model, prompt, signal }) {
  const resolved = await resolveDshModel(llm, { provider, model }, signal)
  const options = {
    provider: resolved.provider,
    model: resolved.model,
    system: SYSTEM_INSTRUCTION,
    messages: [{
      id: `handoff_${randomUUID().replaceAll('-', '')}`,
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    }],
    maxTokens: 2048,
    signal,
  }
  let text = ''
  for await (const chunk of llm.stream(options)) {
    signal?.throwIfAborted?.()
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
      if (chunk.block.text.length > text.length) text = chunk.block.text
    } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
      throw new Error(chunk.reason.failure?.message || 'DSH model failed while summarizing')
    }
  }
  const summary = cleanSummaryOutput(text)
  if (!summary) throw new Error('The source model returned an empty summary')
  return { summary, model: `${resolved.provider}/${resolved.model}` }
}

function runCliCapture(bin, args, { cwd, env, stdinText, signal }) {
  return new Promise((resolve, reject) => {
    const safeCwd = cwd && existsSync(cwd) ? cwd : homedir()
    const child = spawnCli(bin, args, {
      cwd: safeCwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(value)
    }
    const onAbort = () => {
      try { child.kill() } catch {}
      finish(signal?.reason instanceof Error ? signal.reason : new Error('Summary generation cancelled'))
    }
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }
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
      if (code === 0) finish(null, { stdout, stderr })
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

export async function summarizeViaClaudeCli({ cwd, env, model, prompt, signal }) {
  const fullPrompt = `${SYSTEM_INSTRUCTION}\n\n${prompt}`
  const args = [
    '-p',
    '--output-format', 'text',
    '--no-session-persistence',
    '--tools', '',
    ...(model ? ['--model', model] : []),
  ]
  const { stdout } = await runCliCapture('claude', args, { cwd, env, stdinText: fullPrompt, signal })
  const summary = cleanSummaryOutput(stdout)
  if (!summary) throw new Error('Claude returned an empty summary')
  return { summary, model: model || 'claude' }
}

export async function summarizeViaCodexCli({ cwd, env, model, prompt, signal }) {
  const fullPrompt = `${SYSTEM_INSTRUCTION}\n\n${prompt}`
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-handoff-codex-'))
  const outFile = join(tempDir, 'summary.md')
  try {
    const args = [
      'exec',
      '--ephemeral',
      '--sandbox', 'read-only',
      '--skip-git-repo-check',
      '-o', outFile,
      ...(model ? ['-m', model] : []),
      '-',
    ]
    const { stdout } = await runCliCapture('codex', args, { cwd, env, stdinText: fullPrompt, signal })
    let raw = ''
    try { raw = readFileSync(outFile, 'utf8') } catch {}
    const summary = cleanSummaryOutput(raw || stdout)
    if (!summary) throw new Error('Codex returned an empty summary')
    return { summary, model: model || 'codex' }
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
}

export async function summarizeViaAgyCli({ cwd, env, model, prompt, signal }) {
  const fullPrompt = `${SYSTEM_INSTRUCTION}\n\n${prompt}`
  const args = [
    '-p', fullPrompt,
    '--output-format', 'text',
    '--disable-slash-commands',
    '--print-timeout', '85s',
    ...(model ? ['--model', model] : []),
  ]
  const { stdout } = await runCliCapture('agy', args, { cwd, env, signal })
  const summary = cleanSummaryOutput(stdout)
  if (!summary) throw new Error('Antigravity returned an empty summary')
  return { summary, model: model || 'agy' }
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
  cliEnv,
  cliModel,
  signal,
  timeoutMs = SUMMARY_TIMEOUT_MS,
}) {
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
    if (source.engine === 'claude') {
      return await summarizeViaClaudeCli({ cwd: source.cwd, env: cliEnv, model: cliModel, prompt, signal: timeout.signal })
    }
    if (source.engine === 'codex') {
      return await summarizeViaCodexCli({ cwd: source.cwd, env: cliEnv, model: cliModel, prompt, signal: timeout.signal })
    }
    if (source.engine === 'agy') {
      return await summarizeViaAgyCli({ cwd: source.cwd, env: cliEnv, model: cliModel, prompt, signal: timeout.signal })
    }
    throw new Error(`Unsupported source engine for summarization: ${source.engine}`)
  } finally {
    timeout.cleanup()
  }
}
