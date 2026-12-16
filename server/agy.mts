import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { spawnSessionCli } from '../engines/cli-process.mjs';
import { pluginVersion } from './plugin-version.mjs';
import { metricCount, totalInput } from './persisted-metrics.mjs';
import { turnUsage } from '../engines/turn-usage.mjs';
import type { EngineEvents, EngineMedia } from '../engines/types.mjs';
import type { AgyStdioServer } from './agy-default-mcp.mjs';
import { chatToolServerName, chatToolTokenKey, chatToolUrl, type ChatTool } from './cli-launch.mjs';
import { createAgyOptions, visibleCapabilities, type RawAgyOption, type AgyDsh } from './agy-acp-options.mjs';
import { createAgyReplay, matchesPromptEcho, newAgyToolUpdates, trackPromptEcho, type AgyUpdate } from './agy-acp-replay.mjs';

type PromptEcho = ReturnType<typeof trackPromptEcho>;
type PromptBlock = Pick<EngineMedia, 'type' | 'mimeType' | 'data'> | { type: 'text'; text: string };
type RequestId = number | string;
type Permission = EngineEvents['permission'] & { sessionId?: string };
type Elicitation = { sessionId?: string; mode?: string; elicitationId?: string; requestedSchema?: unknown; message?: string; url?: string; toolCallId?: string };
type Frame = { id?: RequestId; method?: string; params?: unknown; result?: unknown; error?: { message?: string; code?: number } };
type SessionReply = { sessionId?: string; configOptions?: RawAgyOption[] };
type TurnReply = { stopReason: string; usage?: Partial<Record<'inputTokens' | 'outputTokens' | 'cachedReadTokens' | 'cachedWriteTokens' | 'thoughtTokens', number>> };
type Replies = {
  initialize: { protocolVersion: number; authMethods?: { id: string }[]; agentCapabilities?: {
    promptCapabilities?: { image?: boolean; audio?: boolean }; loadSession?: boolean;
    sessionCapabilities?: { fork?: unknown; load?: unknown }; session_capabilities?: { fork?: unknown }
  } };
  'session/new': SessionReply; 'session/resume': SessionReply; 'session/fork': SessionReply; 'session/load': SessionReply;
  'session/set_config_option': SessionReply; 'session/close': unknown; 'session/prompt': TurnReply;
};
type Events = Pick<EngineEvents, 'permission' | 'elicitation' | 'turn_usage' | 'usage' | 'history' | 'agentIndexChanged'> & { update: { sessionId?: string; update: AgyUpdate } };
type Launch = { cwd: string; env?: NodeJS.ProcessEnv; resumeId?: string; forkFrom?: string; replayHistory?: boolean; appDataDirectory?: string;
  geminiDirectory?: string; agyMcpServers?: AgyStdioServer[]; agyDsh?: AgyDsh; chatTool?: ChatTool; signal?: AbortSignal; emit(...event: { [K in keyof Events]: [K, Events[K]] }[keyof Events]): void };
const cancelledPermission = { outcome: { outcome: 'cancelled' } };
const replayUpdates = new Set(['available_commands_update', 'config_option_update', 'session_info_update', 'usage_update']);
const forkUnavailable = () => Object.assign(new Error('Antigravity ACP does not support session forking'), {
  status: 409, code: 'AGY_FORK_UNAVAILABLE',
});

// A closed local pipe and an ACP request deadline do not diagnose network failure.
const connectivityCodes = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN',
]);
const connectivityMessage = /\b(?:enotfound|eai_again|econnrefused|econnreset|etimedout|enetunreach|ehostunreach|enetdown|fetch failed|network (?:error|unreachable)|proxy (?:error|connection failed)|socket hang up|connect(?:ion)? (?:timed out|refused|reset)|getaddrinfo|tls handshake (?:error|failed)|certificate verification failed)\b/i;

const unreachable = (cause: unknown) => Object.assign(
  new Error('Cannot reach Antigravity. Check your network or proxy settings, then reconnect.'),
  { status: 503, code: 'agy_unreachable', cause },
);
const cliMissing = (cause: unknown) => Object.assign(
  new Error('The Antigravity CLI (agy) was not found. Install it or add it to PATH.'),
  { status: 503, code: 'agy_cli_missing', cause },
);

function isConnectivityFailure(error?: {code?: string; message?: string}) {
  if (!error) return false;
  if (error.code && connectivityCodes.has(error.code)) return true;
  return connectivityMessage.test(typeof error.message === 'string' ? error.message : '');
}

function startupFailure(cause: unknown) {
  const error = cause as { code?: string; message?: string; agyTimeout?: boolean; agyExited?: boolean } | undefined;
  if (error?.code === 'agy_unreachable' || error?.code === 'agy_cli_missing') return error;
  if (error?.code === 'ENOENT') return cliMissing(error);
  if (error?.agyExited || error?.agyTimeout || error?.code === 'EPIPE') {
    return Object.assign(new Error(`Antigravity failed to start: ${error.message}`, { cause }), { status: 503, code: 'agy_startup_failed' });
  }
  return isConnectivityFailure(error) ? unreachable(error) : cause;
}

export async function startAgy({ cwd, env, resumeId, forkFrom, replayHistory, appDataDirectory, geminiDirectory, agyMcpServers, agyDsh, chatTool, emit, signal }: Launch,
  onSpawn?: (exited: Promise<true>, pid: number | undefined) => void) {
  signal?.throwIfAborted();
  if (forkFrom !== undefined && (typeof forkFrom !== 'string' || !forkFrom || resumeId !== undefined)) {
    throw new Error('Invalid Antigravity fork request');
  }
  const directory = resolve(cwd);
  const args = ['acp'];
  if (geminiDirectory && !agyDsh) {
    args.push('--gemini-dir', geminiDirectory);
  }
  if (appDataDirectory) {
    // AGY interprets --app-data-dir relative to the selected .gemini directory.
    const gemini = (geminiDirectory && !agyDsh) ? geminiDirectory : join(env?.HOME || homedir(), '.gemini');
    args.push('--app-data-dir', relative(gemini, appDataDirectory));
  }
  let spawnEnv = env ? { ...process.env, ...env } : undefined;
  if (geminiDirectory && !agyDsh && env) {
    // Keep the user's real HOME / XDG / Windows profile dirs so shell tools (git, ssh, npm, etc.)
    // work normally and never pollute the isolated profile directory, while keeping credential
    // isolation variables (DBUS_SESSION_BUS_ADDRESS / SSH_CONNECTION / ANTIGRAVITY_CREDENTIAL_SCOPE).
    spawnEnv = { ...process.env, ...env };
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
      if (process.env[key] === undefined) delete spawnEnv[key];
      else spawnEnv[key] = process.env[key];
    }
  }
  if (agyDsh) {
    if (!appDataDirectory || !env?.GEMINI_API_KEY || !env.GOOGLE_GEMINI_BASE_URL) {
      throw new Error('The Antigravity DSH gateway is unavailable');
    }
    args.push('--disable-telemetry');
    spawnEnv = {
      ...process.env,
      ...env,
      ANTIGRAVITY_APP_DATA_DIR: undefined,
      ANTIGRAVITY_GEMINI_DIR: undefined,
      AGY_ACCOUNT: undefined,
      AGY_ADC_AUTH: undefined,
      GOOGLE_API_KEY: undefined,
      GOOGLE_GENAI_USE_VERTEXAI: undefined,
    };
  }
  const existing = agyMcpServers ?? [];
  const useTool = chatTool && !existing.some(server => server.name === chatToolServerName);
  // AGY persists the entire ACP server definition, including headers and env.
  // Keep the endpoint and capability in the launch environment only.
  if (useTool) spawnEnv = { ...(spawnEnv ?? process.env), [chatToolTokenKey]:chatTool.token,
    DSH_DIRECT_CHAT_MCP_URL:chatToolUrl(chatTool) };
  const child = spawnSessionCli('Antigravity', 'agy', args, {
    cwd: directory,
    ...(spawnEnv ? { env: spawnEnv } : {}),
    stdio: ['pipe', 'pipe', 'ignore'],
  }, failTransport);
  const pending = new Map<RequestId, {resolve(reply: unknown): void; reject(cause: unknown): void; timer: NodeJS.Timeout | 0}>();
  const permissions = new Map<string, { id: RequestId; options: Permission['options'] }>();
  const elicitations = new Map<string, { id: RequestId }>();
  const toolUpdate = newAgyToolUpdates(() => emit('agentIndexChanged', {}));
  const forkUpdates: Frame[] = [];
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let requestId = 0;
  let elicitationSeq = 0;
  let sessionId: string | undefined;
  let capabilities: { image: boolean; audio: boolean; fork?: boolean; imageMimeTypes?: readonly string[] };
  let history: ReturnType<typeof createAgyReplay> | undefined;
  let turn: { sent: boolean; cancelled: boolean; echo?: PromptEcho; timer?: NodeJS.Timeout; agentCalls: Set<string> } | undefined;
  type Steering = { id: number; echo: PromptEcho; accepted?: () => void; timer?: NodeJS.Timeout };
  let steering: Steering | undefined;
  const options = createAgyOptions(agyDsh, { requireOpen, getTurn: () => turn,
    setOption: (configId, value) => request('session/set_config_option', { sessionId, configId, value }) });

  let transportError: unknown;
  let closing: Promise<void> | undefined;

  const exited = new Promise<true>(done => child.once('close', (code, exitSignal) => {
    failTransport(Object.assign(new Error(`AGY ACP exited (${exitSignal ?? code})`), { agyExited: true }));
    done(true);
  }));
  onSpawn?.(exited, child.pid);
  child.stdin.on('error', failTransport);
  lines.on('error', failTransport);
  lines.on('line', line => {
    if (!line.trim() || transportError) return;
    let message: Frame;
    try {
      message = JSON.parse(line);
    } catch {
      failTransport(new Error('Invalid AGY ACP message'));
      return;
    }
    try {
      receive(message);
    } catch (error) {
      failTransport(error);
    }
  });
  signal?.addEventListener('abort', abort, { once: true });

  function send(message: Record<string, unknown>) {
    if (transportError) throw transportError;
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    } catch (error) {
      failTransport(error);
      throw error;
    }
  }

  function request<M extends keyof Replies>(method: M, params: Record<string, unknown>, timeout = 30_000, id = ++requestId): Promise<Replies[M]> {
    if (transportError) return Promise.reject(transportError);
    return new Promise((resolve, reject) => {
      const timer = timeout && setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error(`AGY ACP timed out during ${method}`), { agyTimeout: true, method }));
      }, timeout).unref();
      pending.set(id, { resolve: value => resolve(value as Replies[M]), reject, timer });
      send({ id, method, params });
    });
  }

  function receive(message: Frame) {
    const { id, method, result, error } = message;
    if (method === 'session/update') {
      const params = message.params as { sessionId?: string; update: AgyUpdate };
      if (forkFrom && !sessionId) {
        if (replayUpdates.has(params.update?.sessionUpdate)) forkUpdates.push(message);
        return;
      }
      const expectedSession = sessionId ?? resumeId;
      if (expectedSession && params.sessionId !== expectedSession) return;
      let update = toolUpdate(params.update, closing || history ? undefined : turn?.agentCalls);
      if (history && !replayUpdates.has(update.sessionUpdate)) {
        history.receive(update);
        return;
      }
      if (!turn && !replayUpdates.has(update.sessionUpdate) && (!sessionId || closing)) return;
      if (update.sessionUpdate === 'user_message_chunk') {
        // ACP user input updates omit the prompt request ID.
        if (turn?.echo && matchesPromptEcho(turn.echo, update.content)) {
          turn.echo = undefined;
        } else if (steering && matchesPromptEcho(steering.echo, update.content)) {
          const { id, accepted } = steering;
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          try {
            accepted?.();
            entry.resolve(undefined);
          } catch (error) {
            entry.reject(error);
          }
        }
      } else if (turn && ['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update.sessionUpdate)) {
        turn.echo = undefined;
      }
      if (update.sessionUpdate === 'config_option_update') {
        if (!Array.isArray(update.configOptions)) return;
        options.replace(update.configOptions);
        update = { ...update, configOptions: options.visibleOptions() };
      }
      emit('update', { ...params, update });
      return;
    }
    if (method === 'session/request_permission' && id != null) {
      const params = message.params as Permission;
      const key = params.toolCall.toolCallId;
      if (!turn?.sent || turn.cancelled || closing || params.sessionId !== sessionId || permissions.has(key)) {
        send({ id, result: cancelledPermission });
      } else {
        const allowed = options.fullAccess && params.options?.find(option => option.kind === 'allow_once');
        if (allowed) {
          send({ id, result: { outcome: { outcome: 'selected', optionId: allowed.optionId } } });
        } else {
          permissions.set(key, { id, options: params.options });
          emit('permission', params);
        }
      }
      return;
    }
    if (method === 'elicitation/create' && id != null) {
      const params = message.params as Elicitation | undefined;
      if (!turn?.sent || turn.cancelled || closing || (params?.sessionId && params.sessionId !== sessionId)) {
        send({ id, result: { action: 'cancel' } });
        return;
      }
      if (params?.mode && !['form', 'url'].includes(params.mode)) {
        send({ id, result: { action: 'decline' } });
        return;
      }
      const key = String(params?.elicitationId || `elicitation-${++elicitationSeq}`);
      if (elicitations.has(key)) {
        send({ id, result: { action: 'cancel' } });
        return;
      }
      const requestedSchema = params?.requestedSchema && typeof params.requestedSchema === 'object' && !Array.isArray(params.requestedSchema)
        ? params.requestedSchema : {};
      const payload = {
        id: key,
        sessionId,
        mode: params?.mode || 'form',
        message: typeof params?.message === 'string' ? params.message : '',
        ...(typeof params?.url === 'string' && params.url ? { url: params.url } : {}),
        requestedSchema,
        ...(typeof params?.toolCallId === 'string' && params.toolCallId ? { toolCallId: params.toolCallId } : {}),
      };
      elicitations.set(key, { id });
      emit('elicitation', payload);
      return;
    }
    if (method && id != null) {
      send({ id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (method || id == null) return;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (error) {
      const message = typeof error.message === 'string' ? error.message : 'AGY ACP request failed';
      entry.reject(Object.assign(new Error(chatTool?.token ? message.replaceAll(chatTool.token, '[redacted]') : message), { rpcCode: error.code }));
    } else entry.resolve(result);
  }

  function requireOpen() {
    if (transportError) throw transportError;
    if (closing) throw new Error('AGY ACP session is closing');
  }

  function promptContent(text: string, attachments: readonly EngineMedia[]) {
    const content: PromptBlock[] = text ? [{ type: 'text', text }] : [];
    const media = visibleCapabilities(capabilities, agyDsh);
    for (const { type, mimeType, data } of attachments) {
      if ((type !== 'image' && type !== 'audio') || !media[type] ||
          (type === 'image' && media.imageMimeTypes && !media.imageMimeTypes.includes(mimeType))) {
        throw new Error(`AGY ACP does not support ${type} attachments`);
      }
      content.push({ type, mimeType, data });
    }
    if (!content.length) throw new Error('Enter a message or attach a file');
    return content;
  }

  async function steer(text: string, attachments: readonly EngineMedia[] = [], accepted?: () => void, wait?: AbortSignal) {
    requireOpen();
    wait?.throwIfAborted();
    if (!turn?.sent || turn.cancelled) {
      throw Object.assign(new Error('The AGY turn is no longer accepting messages'), { status: 409 });
    }
    if (steering) throw Object.assign(new Error('AGY steering is in progress'), { status: 409 });
    const prompt = promptContent(text, attachments);
    const attempt: Steering = { id: ++requestId, echo: trackPromptEcho(prompt), accepted };
    steering = attempt;
    const abortWait = () => endSteering(attempt);
    wait?.addEventListener('abort', abortWait, { once: true });
    // Either the input echo or the RPC reply settles the same request, never both.
    try {
      const result = await request('session/prompt', { sessionId, prompt }, 0, attempt.id);
      if (result?.stopReason === 'cancelled') throw Object.assign(new Error('AGY cancelled the follow-up'), { status: 409 });
    } finally {
      wait?.removeEventListener('abort', abortWait);
      clearTimeout(attempt.timer);
      pending.delete(attempt.id);
      if (steering === attempt) steering = undefined;
    }
  }

  function endSteering(attempt: Steering) {
    const entry = pending.get(attempt.id);
    pending.delete(attempt.id);
    entry?.reject(Object.assign(new Error('AGY did not confirm the follow-up. Check the conversation before retrying.'),
      { status: 409, code: 'steering_unconfirmed' }));
  }

  function finishSteeringAfterGrace() {
    // ACP may reply to the second prompt just after the original turn ends.
    if (steering) steering.timer = setTimeout(endSteering, 1500, steering).unref();
  }

  async function prompt(text: string, attachments: readonly EngineMedia[] = []) {
    requireOpen();
    if (turn || steering) throw new Error('An AGY turn is already running');
    const content = promptContent(text, attachments);
    turn = { sent: false, cancelled: false, echo: trackPromptEcho(content), agentCalls: new Set() };
    try {
      await options.wait();
      if (turn.cancelled) return { stopReason: 'cancelled' };
      requireOpen();
      let dshModel;
      if (agyDsh) {
        dshModel = await options.selectDshGeminiModel();
        if (turn.cancelled) return { stopReason: 'cancelled' };
        requireOpen();
      }
      if (!options.currentModelAvailable(dshModel)) {
        throw Object.assign(new Error('Select an AGY model available to this account before sending a message'), { status: 409 });
      }
      turn.sent = true;
      const result = await request('session/prompt', { sessionId, prompt: content }, 0);
      const { inputTokens: uncachedInput, outputTokens, cachedReadTokens: cacheReadTokens,
        cachedWriteTokens: cacheWriteTokens, thoughtTokens: reasoningTokens } = result?.usage ?? {};
      // AGY reports cached input separately and includes thoughts in outputTokens.
      const inputTokens = totalInput(uncachedInput, cacheReadTokens ?? 0, cacheWriteTokens ?? 0);
      const counts = Object.entries({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens })
        .filter(([, count]) => metricCount(count));
      if (counts.length) emit('usage', Object.fromEntries(counts));
      const footerUsage = turnUsage({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens });
      if (result?.stopReason === 'end_turn' && !turn.cancelled && footerUsage) emit('turn_usage', footerUsage);
      return result;
    } finally {
      clearTimeout(turn.timer);
      turn = undefined;
      finishSteeringAfterGrace();
      cancelPermissions();
      cancelElicitations();
    }
  }

  function approve(id: string, optionId: string) {
    requireOpen();
    const permission = permissions.get(id);
    if (!permission) throw new Error('AGY permission request has expired');
    if (!permission.options.some(option => option.optionId === optionId)) {
      throw new Error('Unknown AGY permission option');
    }
    permissions.delete(id);
    send({ id: permission.id, result: { outcome: { outcome: 'selected', optionId } } });
  }

  function cancelPermissions() {
    for (const { id } of permissions.values()) send({ id, result: cancelledPermission });
    permissions.clear();
  }

  function elicit(id: string, response: { action?: string; content?: unknown } = {}) {
    requireOpen();
    const entry = elicitations.get(id);
    if (!entry) throw new Error('AGY elicitation request has expired');
    const action = response?.action;
    if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
      throw new Error('Unknown AGY elicitation action');
    }
    elicitations.delete(id);
    if (action === 'accept') {
      const content = response?.content && typeof response.content === 'object' && !Array.isArray(response.content)
        ? response.content : {};
      send({ id: entry.id, result: { action: 'accept', content } });
    } else {
      send({ id: entry.id, result: { action } });
    }
  }

  function cancelElicitations() {
    for (const { id } of elicitations.values()) send({ id, result: { action: 'cancel' } });
    elicitations.clear();
  }

  function cancel() {
    if (steering) endSteering(steering);
    if (!turn || turn.cancelled || transportError) return;
    turn.cancelled = true;
    if (!turn.sent) return;
    send({ method: 'session/cancel', params: { sessionId } });
    cancelPermissions();
    cancelElicitations();
    turn.timer = setTimeout(() => {
      failTransport(new Error('AGY ACP did not finish the cancelled turn'));
    }, 15_000).unref();
  }

  function failTransport(error: unknown) {
    if (transportError) return;
    transportError = error;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    permissions.clear();
    elicitations.clear();
    void close().catch(() => {});
  }

  function abort() {
    if (!sessionId) failTransport(signal?.reason);
    else void close().catch(() => {});
  }

  function waitForExit(timeout: number) {
    let timer: NodeJS.Timeout | undefined;
    const elapsed = new Promise(done => { timer = setTimeout(() => done(false), timeout).unref(); });
    return Promise.race([exited, elapsed]).finally(() => clearTimeout(timer));
  }

  function close() {
    closing ??= Promise.resolve().then(async () => {
      signal?.removeEventListener('abort', abort);
      try {
        cancel();
        if (sessionId && !transportError) {
          await request('session/close', { sessionId }, 2_000);
        }
      } catch {
        // Closing the stdio transport also releases the ACP session.
      } finally {
        child.stdin.end();
      }
      if (await waitForExit(1_000)) return;
      child.kill('SIGTERM');
      if (await waitForExit(1_000)) return;
      child.kill('SIGKILL');
      if (!await waitForExit(1_000)) throw new Error('AGY ACP did not exit');
    });
    return closing;
  }

  try {
    const initialized = await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'dsh-direct-chat', version: pluginVersion },
    });
    if (initialized?.protocolVersion !== 1) throw new Error('Unsupported AGY ACP protocol version');
    if (agyDsh && !initialized.authMethods?.some(method => method.id === 'gemini-api-key')) {
      throw Object.assign(new Error('This Antigravity CLI version does not support the Gemini Developer API'), { status: 409 });
    }
    const agent = initialized.agentCapabilities;
    const promptCapabilities = agent?.promptCapabilities;
    const supportsFork = Boolean(agent?.sessionCapabilities?.fork || agent?.session_capabilities?.fork);
    capabilities = { image: promptCapabilities?.image === true, audio: promptCapabilities?.audio === true,
      ...(supportsFork ? { fork: true } : {}) };
    const mcpServers = useTool
      ? [...existing, { name: chatToolServerName, command:process.execPath,
        args:[fileURLToPath(new URL('./chat-tool-stdio.mjs',import.meta.url))], env:[] }]
      : existing;
    const params = { cwd: directory, mcpServers };
    let session: SessionReply | undefined;
    let replayed: ReturnType<ReturnType<typeof createAgyReplay>['finish']> | undefined;
    if (forkFrom) {
      if (!supportsFork) throw forkUnavailable();
      try {
        session = await request('session/fork', { ...params, sessionId: forkFrom }, 90_000);
      } catch (error) {
        if (error && typeof error === 'object' && 'rpcCode' in error && error.rpcCode === -32601) throw forkUnavailable();
        throw error;
      }
      if (session?.sessionId === forkFrom) throw new Error('Antigravity did not return an independent session');
    } else if (resumeId) {
      if (replayHistory && (agent?.loadSession === true || agent?.sessionCapabilities?.load != null)) {
        history = createAgyReplay();
        try {
          session = await request('session/load', { ...params, sessionId: resumeId }, 90_000);
          replayed = history.finish();
        } catch {
          signal?.throwIfAborted();
          requireOpen();
        } finally {
          history = undefined;
        }
      }
      if (!replayed) session = await request('session/resume', { ...params, sessionId: resumeId });
    } else {
      session = await request('session/new', params);
    }
    sessionId = session?.sessionId ?? resumeId;
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('AGY ACP did not return a session ID');
    if (resumeId && sessionId !== resumeId) throw new Error('AGY did not reopen the requested conversation');
    if (Array.isArray(session?.configOptions)) options.replace(session.configOptions);
    for (const update of forkUpdates) receive(update);
    forkUpdates.length = 0;
    if (agyDsh) {
      await options.selectDshGeminiModel();
    } else {
      await options.selectAvailable('model', resumeId || forkFrom ? undefined : 'gemini-3.8-flash');
      await options.selectAvailable('thought_level', resumeId || forkFrom ? undefined : 'low');
    }
    signal?.throwIfAborted();
    requireOpen();
    if (replayed) emit('history', { messages: replayed });
    return { id: sessionId, get options() { return options.visibleOptions(); }, get capabilities() { return visibleCapabilities(capabilities, agyDsh); },
      prompt, steer, steeringConfirmation: 'deferred' as const,
      configure: options.configure, approve, elicit, cancel, close, disconnected: exited };
  } catch (error) {
    await close().catch(() => {});
    throw startupFailure(error);
  }
}
