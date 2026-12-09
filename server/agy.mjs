import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { spawnCli } from '../engines/cli-admin.mjs';
import { metricCount, totalInput } from './persisted-metrics.mjs';
import { agyCommandExecution, agyCommandResult, agyToolActivity, appendExecutionText, completeExecution } from './tool-activity.mjs';

const cancelledPermission = { outcome: { outcome: 'cancelled' } };
const replayUpdates = new Set(['available_commands_update', 'config_option_update', 'session_info_update', 'usage_update']);
const dshEffort = 'reasoning_effort';
const preferredDshGeminiModel = 'gemini-3.1-pro';
const forkUnavailable = () => Object.assign(new Error('Antigravity ACP does not support session forking'), {
  status: 409, code: 'AGY_FORK_UNAVAILABLE',
});

// ACP runs as a local process, but every handshake needs Google's services. When
// the network or proxy is down the CLI either stalls or exits during startup, so
// surface an actionable error instead of a raw transport failure.
const connectivityCodes = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EPIPE',
]);
const connectivityMessage = /\b(?:enotfound|eai_again|econnrefused|econnreset|etimedout|enetunreach|ehostunreach|enetdown|fetch failed|network|proxy|socket hang up|connect(?:ion)? (?:timed out|refused|reset)|dns|getaddrinfo|tls handshake|certificate)\b/i;

const unreachable = cause => Object.assign(
  new Error('Cannot reach Antigravity. Check your network or proxy settings, then reconnect.'),
  { status: 503, code: 'agy_unreachable', cause },
);
const cliMissing = cause => Object.assign(
  new Error('The Antigravity CLI (agy) was not found. Install it or add it to PATH.'),
  { status: 503, code: 'agy_cli_missing', cause },
);

function isConnectivityFailure(error) {
  if (!error) return false;
  if (connectivityCodes.has(error.code)) return true;
  return connectivityMessage.test(typeof error.message === 'string' ? error.message : '');
}

function startupFailure(error) {
  if (error?.code === 'agy_unreachable' || error?.code === 'agy_cli_missing') return error;
  if (error?.code === 'ENOENT') return cliMissing(error);
  if (error?.agyTimeout || isConnectivityFailure(error)) return unreachable(error);
  // The ACP process exiting during startup is usually a failed network/auth
  // preflight; keep genuine protocol errors untouched.
  if (/^AGY ACP exited\b/.test(error?.message ?? '')) return unreachable(error);
  return error;
}

function unwrapUserPrompt(text) {
  if (typeof text !== 'string') return '';
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  if (match) return match[1].trim();
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim() || text;
}

function chunkText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('');
  }
  if (content?.type === 'text' && typeof content.text === 'string') return content.text;
  return '';
}

function trackPromptEcho(prompt) {
  return { prompt, text: chunkText(prompt).trim(), received: '' };
}

function mayContinuePromptEcho(candidate, expected) {
  const text = candidate.trimStart();
  if (expected.startsWith(text)) return true;
  const opening = '<USER_REQUEST>';
  const prefix = text.slice(0, opening.length).toUpperCase();
  if (!opening.startsWith(prefix)) return false;
  const body = text.slice(opening.length).trimStart();
  return expected.startsWith(body) ||
    (body.startsWith(expected) && '</USER_REQUEST>'.startsWith(body.slice(expected.length).trimStart().toUpperCase()));
}

function matchesPromptEcho(echo, content) {
  if (!echo.text) {
    return echo.prompt.some(block => block.type === content?.type && block.mimeType === content.mimeType && block.data === content.data);
  }
  const chunk = chunkText(content);
  if (!chunk) return false;
  const combined = echo.received + chunk;
  for (const candidate of [combined, chunk]) {
    if (candidate.trim() === echo.text || unwrapUserPrompt(candidate) === echo.text) return true;
  }
  echo.received = [combined, chunk].find(candidate => mayContinuePromptEcho(candidate, echo.text)) ?? '';
  return false;
}

function selectableValues(option) {
  if (!Array.isArray(option?.options)) return [];
  return option.options.flatMap(choice => Array.isArray(choice?.options) ? choice.options : [choice])
    .map(choice => choice?.value).filter(value => typeof value === 'string' && value);
}

function toolUpdate(update, executions) {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return update;
  const { sessionUpdate, toolCallId, title, status, kind, locations, rawInput, rawOutput, content, outputDelta } = update;
  const name = update.toolName ?? rawInput?.toolName ?? rawInput?.tool_name ?? rawInput?.name ?? title;
  const args = rawInput?.arguments ?? rawInput;
  const metadata = agyToolActivity(name, args, kind, locations);
  const isCommand = metadata.kind === 'execute' || executions.has(toolCallId);
  const previous = executions.get(toolCallId);
  let execution;
  if (isCommand) {
    const invocation = agyCommandExecution(name, args) ?? agyCommandExecution('run_command', args);
    execution = completeExecution(previous, invocation);
    execution = appendExecutionText(execution, 'output', outputDelta ?? rawOutput?.delta);
    execution = completeExecution(execution, agyCommandResult(rawOutput, content));
    if (toolCallId) {
      executions.set(toolCallId, execution);
      if (executions.size > 128) executions.delete(executions.keys().next().value);
    }
  }
  return {
    sessionUpdate, toolCallId,
    ...(title !== undefined ? { title } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(sessionUpdate === 'tool_call' || typeof kind === 'string' || metadata.kind !== 'other'
      ? { kind: isCommand ? 'execute' : metadata.kind } : {}),
    ...(metadata.locations ? { locations: metadata.locations } : {}),
    ...(execution ? { execution } : {}),
  };
}

export async function startAgy({ cwd, env, resumeId, forkFrom, replayHistory, appDataDirectory, agyDsh, emit, signal }) {
  signal?.throwIfAborted();
  if (forkFrom !== undefined && (typeof forkFrom !== 'string' || !forkFrom || resumeId !== undefined)) {
    throw new Error('Invalid Antigravity fork request');
  }
  const directory = resolve(cwd);
  const args = ['acp'];
  if (appDataDirectory) {
    // AGY interprets --app-data-dir relative to the selected home’s .gemini directory.
    const gemini = join(env?.HOME || homedir(), '.gemini');
    args.push('--app-data-dir', relative(gemini, appDataDirectory));
  }
  if (agyDsh) {
    if (!appDataDirectory || !env?.GEMINI_API_KEY || !env.GOOGLE_GEMINI_BASE_URL) {
      throw new Error('The Antigravity DSH gateway is unavailable');
    }
    args.push('--disable-telemetry');
    env = {
      ...env,
      ANTIGRAVITY_APP_DATA_DIR: undefined,
      ANTIGRAVITY_GEMINI_DIR: undefined,
      AGY_ACCOUNT: undefined,
      AGY_ADC_AUTH: undefined,
      GOOGLE_API_KEY: undefined,
      GOOGLE_GENAI_USE_VERTEXAI: undefined,
    };
  }
  const child = spawnCli('agy', args, {
    cwd: directory,
    ...(env ? { env: { ...process.env, ...env } } : {}),
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pending = new Map();
  const permissions = new Map();
  const elicitations = new Map();
  const executions = new Map();
  const forkUpdates = [];
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let requestId = 0;
  let elicitationSeq = 0;
  let sessionId;
  let options = [];
  let capabilities;
  let history;
  let historyActivity;
  let historyAfterActivity = false;
  let turn;
  let steering;

  function markHistoryActivity() {
    const last = history.at(-1);
    if (last?.role === 'assistant' && last.text) {
      last.phase = 'commentary';
      historyAfterActivity = true;
    }
  }

  function flushHistoryActivity(target) {
    if (!historyActivity) return;
    const thought = historyActivity.thought.trim();
    const tools = [...historyActivity.tools.values()];
    const steps = historyActivity.steps
      .map(step => step.kind === 'thought' ? { kind: 'thought', text: step.text.trim() } : step)
      .filter(step => step.kind !== 'thought' || step.text);
    historyActivity = { thought: '', tools: new Map(), steps: [], toolStepById: new Map() };
    historyAfterActivity = false;
    if (!target && (thought || tools.length || steps.length)) {
      target = { role: 'assistant', text: '' };
      history.push(target);
    }
    if (!target) return;
    if (thought) target.thought = target.thought ? `${target.thought}\n\n${thought}` : thought;
    if (tools.length) target.tools = [...(target.tools || []), ...tools];
    if (steps.length) target.steps = [...(target.steps || []), ...steps];
  }
  let configuration = Promise.resolve();
  let transportError;
  let closing;

  const exited = new Promise(done => child.once('close', (code, exitSignal) => {
    failTransport(new Error(`AGY ACP exited (${exitSignal ?? code})`));
    done(true);
  }));
  child.on('error', failTransport);
  child.stdin.on('error', failTransport);
  lines.on('error', failTransport);
  lines.on('line', line => {
    if (!line.trim() || transportError) return;
    let message;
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

  function send(message) {
    if (transportError) throw transportError;
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    } catch (error) {
      failTransport(error);
      throw error;
    }
  }

  function request(method, params, timeout = 30_000) {
    if (transportError) return Promise.reject(transportError);
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      const timer = timeout && setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error(`AGY ACP timed out during ${method}`), { agyTimeout: true, method }));
      }, timeout).unref();
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }

  function receive(message) {
    const { id, method, params, result, error } = message;
    if (method === 'session/update') {
      if (forkFrom && !sessionId) {
        if (replayUpdates.has(params.update?.sessionUpdate)) forkUpdates.push(message);
        return;
      }
      const expectedSession = sessionId ?? resumeId;
      if (expectedSession && params.sessionId !== expectedSession) return;
      let update = toolUpdate(params.update, executions);
      if (history && !replayUpdates.has(update.sessionUpdate)) {
        historyActivity ??= { thought: '', tools: new Map(), steps: [], toolStepById: new Map() };
        if (update.sessionUpdate === 'agent_thought_chunk') {
          const text = chunkText(update.content);
          if (text) {
            markHistoryActivity();
            historyActivity.thought += text;
            const last = historyActivity.steps.at(-1);
            if (last?.kind === 'thought') last.text += text;
            else historyActivity.steps.push({ kind: 'thought', text });
          }
          return;
        }
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          const { toolCallId } = update;
          if (toolCallId) {
            const current = historyActivity.tools.get(toolCallId);
            if (!current && update.sessionUpdate === 'tool_call_update') {
              const stored = history.findLast(message => message.tools?.some(tool => tool.toolCallId === toolCallId))
                ?.tools.find(tool => tool.toolCallId === toolCallId);
              if (stored) {
                Object.assign(stored, update);
                return;
              }
            }
            markHistoryActivity();
            const nextTool = { ...current, ...update };
            historyActivity.tools.set(toolCallId, nextTool);
            const existingStep = historyActivity.toolStepById.get(toolCallId);
            if (existingStep) existingStep.tool = nextTool;
            else {
              const step = { kind: 'tool', tool: nextTool };
              historyActivity.toolStepById.set(toolCallId, step);
              historyActivity.steps.push(step);
            }
          }
          return;
        }
        const role = update.sessionUpdate === 'user_message_chunk' ? 'user'
          : update.sessionUpdate === 'agent_message_chunk' ? 'assistant'
          : undefined;
        const text = role ? chunkText(update.content) : '';
        if (role === 'user') {
          flushHistoryActivity();
        }
        if (role && text) {
          const last = history.at(-1);
          if (last?.role === role && !(role === 'assistant' && historyAfterActivity)) {
            last.text += text;
          } else {
            const message = { role, text };
            if (role === 'assistant') flushHistoryActivity(message);
            history.push(message);
          }
        }
        return;
      }
      if (!turn && !replayUpdates.has(update.sessionUpdate) && (!sessionId || closing)) return;
      if (update.sessionUpdate === 'user_message_chunk') {
        // ACP user input updates omit the prompt request ID.
        if (turn?.echo && matchesPromptEcho(turn.echo, update.content)) {
          turn.echo = undefined;
        } else if (steering && matchesPromptEcho(steering.echo, update.content)) {
          const { accepted, resolve, reject } = steering;
          steering = undefined;
          try {
            accepted?.();
            resolve();
          } catch (error) {
            reject(error);
          }
        }
      } else if (turn && ['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update.sessionUpdate)) {
        turn.echo = undefined;
      }
      if (update.sessionUpdate === 'config_option_update') {
        if (!Array.isArray(update.configOptions)) return;
        options = update.configOptions;
        if (agyDsh) update = { ...update, configOptions: visibleOptions() };
      }
      emit('update', { ...params, update });
      return;
    }
    if (method === 'session/request_permission' && id != null) {
      const key = params.toolCall.toolCallId;
      if (!turn?.sent || turn.cancelled || closing || params.sessionId !== sessionId || permissions.has(key)) {
        send({ id, result: cancelledPermission });
      } else {
        permissions.set(key, { id, options: params.options });
        emit('permission', params);
      }
      return;
    }
    if (method === 'elicitation/create' && id != null) {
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
      elicitations.set(key, { id, requestedSchema });
      emit('elicitation', payload);
      return;
    }
    if (method && id != null) {
      send({ id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (method || !pending.has(id)) return;
    const entry = pending.get(id);
    pending.delete(id);
    clearTimeout(entry.timer);
    if (error) entry.reject(Object.assign(new Error(error.message ?? 'AGY ACP request failed'), { rpcCode: error.code }));
    else entry.resolve(result);
  }

  function requireOpen() {
    if (transportError) throw transportError;
    if (closing) throw new Error('AGY ACP session is closing');
  }

  function visibleOptions() {
    if (!agyDsh) return options;
    const effort = agyDsh.effort;
    return [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: agyDsh.model,
        options: agyDsh.models.map(({ id, name, routeMode }) => ({ value: id, name, ...(routeMode ? {routeMode} : {}) })) },
      ...(agyDsh.setTitleModel ? [{ id: 'dsh_title_model', name: 'Title model', type: 'select',
        currentValue: agyDsh.titleModel ? 'model:' + agyDsh.titleModel : 'session',
        options: [{ value: 'session', name: 'Use conversation model' },
          ...agyDsh.models.map(({ id, name, routeMode }) => ({ value: 'model:' + id, name, ...(routeMode ? {routeMode} : {}) }))] }] : []),
      ...(effort ? [{ id: dshEffort, name: 'Reasoning effort', category: 'thought_level', type: 'select', ...effort }] : []),
      ...options.filter(option => !['model', 'thought_level'].includes(option.category ?? option.id)),
    ];
  }

  function visibleCapabilities() {
    if (!agyDsh) return capabilities;
    const imageMimeTypes = agyDsh.imageMimeTypes;
    return { ...capabilities, image: capabilities.image && imageMimeTypes.length > 0, audio: false,
      imageMimeTypes: capabilities.image ? imageMimeTypes : [] };
  }

  async function selectAvailable(configId, preferred) {
    const option = options.find(option => option.id === configId);
    const choices = selectableValues(option);
    const value = [preferred, option?.currentValue].find(value => choices.includes(value)) ?? choices[0];
    if (configId === 'model' && !value) throw new Error('AGY did not report any available models for this account');
    if (value && value !== option.currentValue) await configure(configId, value);
  }

  async function selectDshGeminiModel() {
    // Keep the ACP session on a native Gemini model even after resuming a custom model.
    const option = options.find(option => option.id === 'model');
    const choices = selectableValues(option);
    const value = choices.includes(preferredDshGeminiModel) ? preferredDshGeminiModel
      : choices.find(choice => /^gemini-[a-z0-9][a-z0-9.-]*$/.test(choice));
    if (!value) throw Object.assign(new Error('Antigravity did not report an available Gemini Developer API model'), { status: 409 });
    if (option.currentValue !== value) await configure('model', value, true);
    return value;
  }

  async function configure(configId, value, internal = false) {
    requireOpen();
    if (turn && (!internal || turn.sent)) throw new Error('Wait for the AGY turn to finish before changing options');
    const updated = configuration.then(async () => {
      requireOpen();
      if (agyDsh && !internal) {
        if (configId === 'model') {
          await agyDsh.setModel(value);
          return visibleOptions();
        }
        if (configId === 'dsh_title_model') {
          if (value !== 'session' && !value.startsWith('model:')) throw new Error('Invalid title model')
          await agyDsh.setTitleModel(value === 'session' ? '' : value.slice(6))
          return visibleOptions()
        }
        if (configId === dshEffort) {
          agyDsh.setEffort(value);
          return visibleOptions();
        }
        if (configId === 'thought_level') throw new Error('Use the DSH reasoning effort setting');
      }
      if (configId === 'model' || configId === 'thought_level') {
        const option = options.find(option => option.id === configId);
        if (!selectableValues(option).includes(value)) {
          throw Object.assign(new Error(configId === 'model'
            ? 'This AGY model is unavailable for the selected account'
            : 'This AGY thinking level is unavailable for the current model'), { status: 409 });
        }
      }
      const reply = await request('session/set_config_option', { sessionId, configId, value });
      if (!Array.isArray(reply?.configOptions)) throw new Error('AGY ACP did not return session options');
      options = reply.configOptions;
      if (!options.some(option => option.id === configId && option.currentValue === value)) {
        throw new Error(`AGY did not confirm the ${configId} setting`);
      }
      return visibleOptions();
    });
    configuration = updated.catch(() => {});
    return updated;
  }

  function promptContent(text, attachments) {
    const content = text ? [{ type: 'text', text }] : [];
    const media = visibleCapabilities();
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

  async function steer(text, attachments = [], accepted) {
    requireOpen();
    if (!turn?.sent || turn.cancelled) {
      throw Object.assign(new Error('The AGY turn is no longer accepting messages'), { status: 409 });
    }
    if (steering) throw Object.assign(new Error('AGY steering is in progress'), { status: 409 });
    const prompt = promptContent(text, attachments);
    const receipt = Promise.withResolvers();
    const attempt = { ...receipt, echo: trackPromptEcho(prompt), accepted };
    steering = attempt;
    // AGY ACP steers an active turn with a second prompt on the same session.
    // Its response can wait for the entire turn after a user input update confirms delivery.
    const response = request('session/prompt', { sessionId, prompt }, 0).then(result => {
      if (result?.stopReason === 'cancelled') throw Object.assign(new Error('AGY cancelled the follow-up'), { status: 409 });
    });
    response.catch(() => {});
    try {
      await Promise.race([receipt.promise, response]);
    } finally {
      if (steering === attempt) steering = undefined;
    }
  }

  async function prompt(text, attachments = []) {
    requireOpen();
    if (turn) throw new Error('An AGY turn is already running');
    const content = promptContent(text, attachments);
    turn = { sent: false, cancelled: false, echo: trackPromptEcho(content) };
    try {
      await configuration;
      if (turn.cancelled) return { stopReason: 'cancelled' };
      requireOpen();
      let dshModel;
      if (agyDsh) {
        dshModel = await selectDshGeminiModel();
        if (turn.cancelled) return { stopReason: 'cancelled' };
        requireOpen();
      }
      const model = options.find(option => option.id === 'model');
      if (!selectableValues(model).includes(model?.currentValue) || (agyDsh && model?.currentValue !== dshModel)) {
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
      return result;
    } finally {
      clearTimeout(turn.timer);
      turn = undefined;
      cancelSteering(Object.assign(new Error('The AGY turn ended before confirming the follow-up'), { status: 409 }));
      cancelPermissions();
      cancelElicitations();
    }
  }

  function approve(id, optionId) {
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

  function elicit(id, response = {}) {
    requireOpen();
    const entry = elicitations.get(id);
    if (!entry) throw new Error('AGY elicitation request has expired');
    const action = response?.action;
    if (!['accept', 'decline', 'cancel'].includes(action)) {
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

  function cancelSteering(error) {
    if (!steering) return;
    const current = steering;
    steering = undefined;
    current.reject(error);
  }

  function cancel() {
    if (!turn || turn.cancelled || transportError) return;
    turn.cancelled = true;
    cancelSteering(Object.assign(new Error('AGY cancelled the follow-up'), { status: 409 }));
    if (!turn.sent) return;
    send({ method: 'session/cancel', params: { sessionId } });
    cancelPermissions();
    cancelElicitations();
    turn.timer = setTimeout(() => {
      failTransport(new Error('AGY ACP did not finish the cancelled turn'));
    }, 15_000).unref();
  }

  function failTransport(error) {
    if (transportError) return;
    transportError = error;
    cancelSteering(error);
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
    if (!sessionId) failTransport(signal.reason);
    else void close().catch(() => {});
  }

  function waitForExit(timeout) {
    let timer;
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
      clientInfo: { name: 'dsh-direct-chat', version: '0.1.0' },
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
    const params = { cwd: directory, mcpServers: [] };
    let session;
    let replayed;
    if (forkFrom) {
      if (!supportsFork) throw forkUnavailable();
      try {
        session = await request('session/fork', { ...params, sessionId: forkFrom }, 90_000);
      } catch (error) {
        if (error.rpcCode === -32601) throw forkUnavailable();
        throw error;
      }
      if (session?.sessionId === forkFrom) throw new Error('Antigravity did not return an independent session');
    } else if (resumeId) {
      if (replayHistory && (agent?.loadSession === true || agent?.sessionCapabilities?.load != null)) {
        history = [];
        historyActivity = { thought: '', tools: new Map(), steps: [], toolStepById: new Map() };
        try {
          session = await request('session/load', { ...params, sessionId: resumeId }, 90_000);
          flushHistoryActivity();
          replayed = history.map(msg =>
            msg.role === 'user' ? { ...msg, text: unwrapUserPrompt(msg.text) } : msg
          ).filter(msg => msg.text.trim() || msg.thought || msg.tools?.length);
        } catch {
          signal?.throwIfAborted();
          requireOpen();
        } finally {
          history = undefined;
          historyActivity = undefined;
        }
      }
      if (!replayed) session = await request('session/resume', { ...params, sessionId: resumeId });
    } else {
      session = await request('session/new', params);
    }
    sessionId = session?.sessionId ?? resumeId;
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('AGY ACP did not return a session ID');
    if (resumeId && sessionId !== resumeId) throw new Error('AGY did not reopen the requested conversation');
    if (Array.isArray(session?.configOptions)) options = session.configOptions;
    for (const update of forkUpdates) receive(update);
    forkUpdates.length = 0;
    if (agyDsh) {
      await selectDshGeminiModel();
    } else {
      await selectAvailable('model', resumeId || forkFrom ? undefined : 'gemini-3.8-flash');
      await selectAvailable('thought_level', resumeId || forkFrom ? undefined : 'low');
    }
    signal?.throwIfAborted();
    requireOpen();
    if (replayed) emit('history', { messages: replayed });
    return { id: sessionId, get options() { return visibleOptions(); }, get capabilities() { return visibleCapabilities(); },
      prompt, steer, configure, approve, elicit, cancel, close };
  } catch (error) {
    await close().catch(() => {});
    throw startupFailure(error);
  }
}
