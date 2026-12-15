import { connect } from './cli-wire.mjs'
import { claudeEnvironment, codexArgs } from './cli-launch.mjs'
import { codexEnvironment } from '../engines/codex-environment.mjs'
import { pluginVersion } from './plugin-version.mjs'

type Wire = ReturnType<typeof connect>
type Control = { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; waitForExit?: boolean }

// Short-lived control probes can return before process exit. The wire still owns cleanup.
async function withControl<T>(wire: Wire, {signal,waitForExit = true}: Control, abort: () => void, use: () => Promise<T>) {
  signal?.addEventListener('abort', abort, { once: true })
  try { return await use() }
  finally {
    signal?.removeEventListener('abort', abort)
    const closed = wire.close()
    if (waitForExit) await closed
  }
}

export async function initializeCodex(wire: Wire, experimentalApi = false) {
  await wire.request('initialize', {
    clientInfo: { name: 'dsh-direct-chat', title: 'Direct Chat', version: pluginVersion },
    capabilities: { experimentalApi, requestAttestation: false },
  })
  wire.send({ method: 'initialized' })
}

export async function withCodexServer<T>(options: Control & {extraArgs?: string[]}, use: (wire: Wire)=>Promise<T>) {
  const {cwd,env,signal,extraArgs=[]} = options
  signal?.throwIfAborted()
  const wire = connect('codex', [...extraArgs,...codexArgs], {cwd,env:codexEnvironment(env)}, () => {}, () => {})
  return withControl(wire, options, () => { void wire.close() }, async () => {
    await initializeCodex(wire)
    signal?.throwIfAborted()
    return use(wire)
  })
}

export async function requestClaudeControl(options: Control & {remoteId?: string; method: string; params: Record<string,unknown>}) {
  const {cwd,remoteId,signal,method,params} = options
  signal?.throwIfAborted()
  const args = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--strict-mcp-config', '--setting-sources', '',
    ...(remoteId ? [`--resume=${remoteId}`] : ['--no-session-persistence'])]
  const env = claudeEnvironment(options.env)
  const wire = connect('claude', args, { cwd, env }, () => {}, () => {})
  return withControl(wire, options, () => { void wire.close(signal?.reason) }, async () => {
    await wire.request('initialize', {}, 8_000)
    signal?.throwIfAborted()
    return wire.request(method, params, 12_000)
  })
}
