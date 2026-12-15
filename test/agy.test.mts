import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { engine } from '../engines/agy.mjs';
import type { EngineEvents } from '../engines/types.mjs';
import type { AgyUpdate } from '../server/agy-acp-replay.mjs';
import { startAgy } from '../server/agy.mjs';
import { pluginVersion } from '../server/plugin-version.mjs';
import { createSessionLaunch } from '../server/session-launch.mjs';
import { agyFixtureEnv } from './fixtures/node-cli.mts';

type Launch = Parameters<typeof startAgy>[0];
type AgyEvent = Parameters<Launch['emit']>;
type Permission = EngineEvents['permission'];
type Selection = { id: string; currentValue: string };

const mock = String.raw`#!/usr/bin/env node
const assert = require('node:assert/strict');
const { createReadStream, existsSync, readFileSync, writeSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const dsh = process.env.DSH_TEST_AGY_DSH;
if (dsh) {
  const args = process.argv.slice(2);
  assert.deepEqual(args, ['acp', '--app-data-dir', args[2], '--disable-telemetry']);
  const directory = join(process.env.HOME, '.gemini', args[2]);
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8')), {
    agentMode: 'plan', permissions: { deny: ['run_command'] }, allowNonWorkspaceAccess: false, modelProvider: 'gemini',
  });
  assert.equal(readFileSync(join(process.env.HOME, '.gemini', 'config', 'mcp_config.json'), 'utf8'), '{}');
  assert.equal(process.env.GEMINI_API_KEY, 'local-probe-key');
  assert.equal(process.env.GOOGLE_GEMINI_BASE_URL, 'http://127.0.0.1:9');
  assert.equal(process.env.ANTIGRAVITY_APP_DATA_DIR, undefined);
  assert.equal(process.env.AGY_ADC_AUTH, undefined);
} else if (process.env.DSH_TEST_FIXED_ACCOUNT) {
  const [mode, geminiFlag, directory, appFlag, app] = process.argv.slice(2);
  assert.deepEqual([mode, geminiFlag, appFlag], ['acp', '--gemini-dir', '--app-data-dir']);
  assert.equal(join(directory, app), process.env.DSH_TEST_FIXED_ACCOUNT);
  assert.equal(readFileSync(join(directory, 'config', 'skills', 'shared', 'SKILL.md'), 'utf8'), 'fixture skill');
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'config', 'mcp_config.json'))), { mcpServers: {} });
  assert.equal(process.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/dev/null/dsh-agy-private-bus');
} else if (process.env.DSH_TEST_AGY_GEMINI_DIR) {
  assert.deepEqual(process.argv.slice(2), ['acp', '--gemini-dir', process.env.DSH_TEST_AGY_GEMINI_DIR]);
  assert.equal(process.env.HOME, process.env.DSH_TEST_EXPECTED_HOME);
  assert.equal(process.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/dev/null/dsh-agy-private-bus');
} else assert.deepEqual(process.argv.slice(2), ['acp']);
if (process.env.DSH_TEST_AGY_EXIT) process.exit(Number(process.env.DSH_TEST_AGY_EXIT) || 1);

let sessionId;
let promptId;
let cancelled;
let promptText;
let delayedSteerId;
let deferredSteer;
const values = { model: 'gemini-4-neon', thought_level: 'high', mode: existsSync('agy-plan-mode') ? 'plan' : 'default' };
const profile = process.env.DSH_TEST_AGY_PROFILE;
const forkMode = process.env.DSH_TEST_AGY_FORK;
const mcpServers = process.env.DSH_TEST_AGY_MCP ? [{name:'shared',command:process.env.DSH_TEST_AGY_MCP,args:[],env:[]}] : [];
let models = profile === 'limited' ? ['gemini-4-neon']
  : profile === 'flash-only' ? ['gemini-3.8-flash'] : ['gemini-4-neon', 'gemini-3.8-flash'];
let dshPromptModel = 'gemini-3.1-pro';
if (profile === 'dsh-fallback') {
  values.model = 'custom-native-model';
  models = ['custom-native-model', 'gemini-4-neon', 'gemini-3.8-flash'];
  dshPromptModel = 'gemini-4-neon';
} else if (profile === 'dsh-no-model') {
  values.model = 'custom-native-model';
  models = ['custom-native-model'];
} else if (dsh) models.push('gemini-3.1-pro');
const modes = ['default', 'plan'];
const choices = configId => {
  if (configId === 'model') return models;
  if (configId === 'mode') return modes;
  return values.model === 'gemini-4-neon' ? ['high', 'xhigh'] : ['low', 'medium', 'high'];
};
const configOptions = () => Object.entries(values).map(([id, currentValue]) => {
  const options = choices(id).map(value => ({ value, name: value }));
  return { id, name: id, type: 'select', currentValue,
    options: ['flash-only', 'dsh-fallback'].includes(profile) && id === 'model' ? [{ name: 'Models', options }] : options,
  };
});
// Use the file descriptors directly when the sandbox prevents socket type inspection.
const send = message => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = data => send({ method: 'session/update', params: { sessionId, update: data } });
const finish = () => {
  if (!cancelled) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } });
  const usage = promptText === '/swarm worker task'
    ? { totalTokens: 85, inputTokens: 61, outputTokens: 11, cachedReadTokens: 13, cachedWriteTokens: 0, thoughtTokens: 3 }
    : undefined;
  send({ id: promptId, result: { stopReason: cancelled ? 'cancelled' : 'end_turn', usage } });
  if (delayedSuccess !== undefined) {
    const id = delayedSuccess;
    delayedSuccess = undefined;
    setTimeout(() => send({ id, result: { stopReason: 'end_turn' } }), 25);
  }
  promptId = undefined;
};
let delayedSuccess;

createInterface({ input: createReadStream(null, { fd: 0 }) }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 'permission-rpc') {
    assert.deepEqual(result, cancelled
      ? { outcome: { outcome: 'cancelled' } }
    : { outcome: { outcome: 'selected', optionId: promptText === 'persistent permission' ? 'reject-once' : 'allow-once' } });
    if (deferredSteer) {
      update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: deferredSteer.text } });
      send({ id: deferredSteer.id, result: { stopReason: 'end_turn' } });
      deferredSteer = undefined;
    }
    finish();
    return;
  }
  if (id === 'elicitation-rpc') {
    assert.deepEqual(result, cancelled
      ? { action: 'cancel' }
      : { action: 'accept', content: { q1: 'opt1', q2: ['a', 'b'], q2_other: 'custom' } });
    finish();
    return;
  }
  switch (method) {
    case 'initialize':
      assert.equal(params.clientInfo.version, ${JSON.stringify(pluginVersion)});
      assert.equal(params.protocolVersion, 1);
      assert.deepEqual(params.clientCapabilities, { elicitation: { form: {} } });
      if (process.env.DSH_TEST_AGY_RPC_ERROR) {
        send({ id, error: { code: -32603, message: process.env.DSH_TEST_AGY_RPC_ERROR } });
        break;
      }
      send({ id, result: {
        protocolVersion: 1,
        ...(dsh === 'supported' ? { authMethods: [{ id: 'gemini-api-key' }] } : {}),
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true },
          ...(forkMode ? { sessionCapabilities: { fork: {} } } : {}),
        },
      } });
      break;
    case 'session/new':
      assert.deepEqual(params, { cwd: process.cwd(), mcpServers });
      sessionId = 'new-session';
      send({ id, result: { sessionId, configOptions: configOptions() } });
      break;
    case 'session/fork':
      assert.ok(forkMode, 'Unadvertised fork was requested');
      assert.deepEqual(params, { sessionId: forkMode === 'yes' ? '753c5154-f8d7-4799-8264-51fae8d01b68' : 'existing-session', cwd: process.cwd(), mcpServers });
      if (forkMode === 'unavailable') {
        send({ id, error: { code: -32601, message: 'Method not found' } });
        break;
      }
      sessionId = params.sessionId;
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'source-only' }] });
      if (forkMode === 'same-id') {
        send({ id, result: { sessionId, configOptions: configOptions() } });
        break;
      }
      sessionId = 'forked-session';
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Do not duplicate copied history' } });
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'fork-command' }] });
      send({ id, result: { sessionId, configOptions: configOptions() } });
      break;
    case 'session/load': {
      assert.deepEqual(params, { sessionId: params.sessionId, cwd: process.cwd(), mcpServers });
      sessionId = params.sessionId;
      update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Old question' } });
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Old thought' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Old ' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'old-read', title: 'read_file', kind: 'read', status: 'in_progress',
        locations: [{ uri: 'file:///workspace/README.md', line: 3 }] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'old-read', status: 'completed', kind: null, locations: null });
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'swarm', description: 'Start a swarm' }] });
      if (sessionId === 'existing-session') update({ sessionUpdate: 'usage_update', used: 80, size: 1024 });
      if (sessionId === 'load-fails') send({ id, error: { code: -32601, message: 'Session load unavailable' } });
      else send({ id, result: { configOptions: configOptions() } });
      break;
    }
    case 'session/resume':
      assert.ok(['existing-session', 'load-fails'].includes(params.sessionId));
      assert.deepEqual(params, { sessionId: params.sessionId, cwd: process.cwd(), mcpServers });
      sessionId = params.sessionId;
      if (profile === 'limited') values.model = 'gemini-3.8-flash';
      values.thought_level = 'xhigh';
      values.mode = 'plan';
      send({ id, result: { configOptions: configOptions() } });
      break;
    case 'session/set_config_option': {
      const { configId, value } = params;
      assert.equal(params.sessionId, sessionId);
      assert.ok(choices(configId).includes(value));
      values[configId] = value;
      if (configId === 'model') values.thought_level = value === 'gemini-4-neon' ? 'high' : 'medium';
      send({ id, result: { configOptions: configOptions() } });
      update({ sessionUpdate: 'config_option_update', configOptions: configOptions() });
      break;
    }
    case 'session/prompt':
      assert.equal(params.sessionId, sessionId);
      if (dsh) assert.equal(values.model, dshPromptModel);
      if (promptId !== undefined) {
        const text = params.prompt[0]?.text;
        if (text === 'stalled follow-up') break;
        if (text === 'late acknowledgement') {
          delayedSuccess = id;
          break;
        }
        if (text === 'queued follow-up') {
          if (delayedSteerId === undefined) {
            delayedSteerId = id;
            update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<USER_REQUEST>\nqueued ' } });
            update({ sessionUpdate: 'user_message_chunk', content: { type: 'text',
              text: 'follow-up\n</USER_REQUEST>\n<ADDITIONAL_METADATA>fixture</ADDITIONAL_METADATA>' } });
          } else {
            deferredSteer = { id, text };
            send({ id: delayedSteerId, result: { stopReason: 'cancelled' } });
            update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'waiting for permission' } });
          }
          break;
        }
        if (text === 'rejected follow-up') {
          send({ id, error: { code: -32603, message: 'could not accept follow-up' } });
          break;
        }
        if (text === 'acknowledged without echo') {
          send({ id, result: { stopReason: 'end_turn' } });
          break;
        }
        if (text === 'permission with delayed initial echo') {
          deferredSteer = { id, text };
          update({ sessionUpdate: 'user_message_chunk', content: params.prompt[0] });
          update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'initial echo received' } });
          break;
        }
        assert.deepEqual(params.prompt, [{ type: 'text', text: 'follow up' }]);
        update({ sessionUpdate: 'user_message_chunk', content: params.prompt[0] });
        send({ id, result: { stopReason: 'end_turn' } });
        break;
      }
      assert.ok(params.prompt.length > 0);
      assert.ok(models.includes(values.model));
      promptId = id;
      promptText = params.prompt[0].text;
      cancelled = false;
      if (promptText !== 'permission with delayed initial echo') {
        for (const content of params.prompt) update({ sessionUpdate: 'user_message_chunk', content });
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
      }
      if (promptText === 'remove the active model') {
        models = ['gemini-3.8-flash'];
        dshPromptModel = 'gemini-3.8-flash';
        update({ sessionUpdate: 'config_option_update', configOptions: configOptions() });
      }
      if (promptText === 'spawn worker') {
        update({ sessionUpdate:'tool_call', toolCallId:'browser', toolName:'browser_subagent', status:'completed' });
        update({ sessionUpdate:'tool_call', toolCallId:'worker', toolName:'invoke_subagent', status:'in_progress' });
        update({ sessionUpdate:'tool_call_update', toolCallId:'worker', status:'in_progress' });
        update({ sessionUpdate:'tool_call_update', toolCallId:'worker', status:'completed' });
      }
      if (promptText === 'file activity') update({ sessionUpdate: 'tool_call', toolCallId: 'new-write', title: 'Write fixture',
        kind: 'edit', status: 'completed', toolName: 'write_file', rawInput: { Path: 'notes.md', Content: 'Fixture content' } });
      if (promptText === 'start command') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'command', title: 'Run fixture', toolName: 'run_command',
          status: 'in_progress', rawInput: { CommandLine: 'echo fixture', Env: { FIXTURE: 'private runtime data' } } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'command', rawOutput: { delta: 'first\n' } });
      }
      if (promptText === 'command output') {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'command', rawOutput: { delta: 'second\n' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'command', status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.\n\nfirst\nsecond\n' } }] });
      }
      if (promptText === 'elicitation' || promptText === 'elicitation cancel') {
        send({ id: 'elicitation-rpc', method: 'elicitation/create', params: {
          sessionId,
          mode: 'form',
          message: 'The agent has 2 questions.',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: { type: 'string', title: 'Scope', oneOf: [{ const: 'opt1', title: 'Option 1' }, { const: 'opt2', title: 'Option 2' }] },
              q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Scope' },
              q2: { type: 'array', title: 'Modes', items: { anyOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] } },
              q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Modes' },
            },
            required: ['q1'],
          },
        } });
        break;
      }
      if (!['permission', 'persistent permission', 'permission with delayed initial echo'].includes(promptText)) {
        finish();
        break;
      }
      send({ id: 'permission-rpc', method: 'session/request_permission', params: {
        sessionId,
        toolCall: { toolCallId: 'tool-1', title: 'Edit temporary file', kind: 'edit' },
        options: [
          { optionId: 'remember', kind: 'allow_always', name: 'Always allow' },
          ...(promptText === 'persistent permission' ? [] : [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' }]),
          { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' },
        ],
      } });
      break;
    case 'session/cancel':
      assert.equal(params.sessionId, sessionId);
      assert.equal(id, undefined);
      cancelled = true;
      break;
    case 'session/close':
      assert.equal(params.sessionId, sessionId);
      send({ id, result: {} });
      break;
    default:
      assert.fail('Unexpected ACP message ' + method);
  }
});
`;

let cwd: string;
const originalEnv = process.env;
const originalHome = { HOME: originalEnv.HOME, USERPROFILE: originalEnv.USERPROFILE };

// os.homedir() reads the native environment even when process.env is a filtered fixture.
function setFixtureHome(home: string) {
  for (const env of [originalEnv, process.env]) {
    env.HOME = home;
    env.USERPROFILE = home;
  }
}

before(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dsh-direct-chat-agy-'));
  process.env = await agyFixtureEnv(cwd, mock);
  setFixtureHome(cwd);
});

after(async () => {
  process.env = originalEnv;
  for (const [key, value] of Object.entries(originalHome)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (cwd) await rm(cwd, { recursive: true, force: true });
});

function selected(options: readonly Selection[]) {
  return Object.fromEntries(options.map(option => [option.id, option.currentValue]));
}

function configOptions({ configOptions }: AgyUpdate) {
  if (configOptions == null) return [];
  assert(Array.isArray(configOptions));
  type Option = Selection & { options: { value?: unknown; group?: unknown }[] };
  assert(configOptions.every((option: unknown): option is Option =>
    !!option && typeof option === 'object' && 'id' in option && typeof option.id === 'string' &&
    'currentValue' in option && typeof option.currentValue === 'string' &&
    'options' in option && Array.isArray(option.options) &&
    option.options.every((choice: unknown) => !!choice && typeof choice === 'object')));
  return configOptions;
}

function contentText({ content }: AgyUpdate) {
  return content && typeof content === 'object' && 'text' in content ? content.text : undefined;
}

test('DSH sessions isolate Gemini provider settings and expose DSH models and capabilities', { timeout: 5_000 }, async t => {
  const home = await mkdtemp(join(cwd, 'dsh-home-'));
  const gemini = join(home, '.gemini');
  const native = join(gemini, 'antigravity-cli');
  await mkdir(native, { recursive: true });
  await mkdir(join(gemini, 'config'));
  await writeFile(join(gemini, 'config', 'mcp_config.json'), '{}');
  const nativeSettings = '\uFEFF' + JSON.stringify({ agentMode: 'plan', permissions: { deny: ['run_command'] }, allowNonWorkspaceAccess: false,
    modelProvider: 'antigravity', model: 'custom-native-model', apiKey: 'native-fixture-key', customModels: [] });
  await writeFile(join(native, 'settings.json'), nativeSettings);
  const binding = {
    model: 'dsh-chat',
    models: [{ id: 'dsh-chat', name: 'Chat' }, { id: 'dsh-vision', name: 'Vision' }],
    get imageMimeTypes() { return this.model === 'dsh-vision' ? ['image/png'] : []; },
    effort: { currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    setModel(value: string) { this.model = value; },
    setEffort(value: string) { this.effort.currentValue = value; },
  };
  const updates: AgyUpdate[] = [];
  const env = { HOME: home, DSH_TEST_AGY_DSH: 'supported', GEMINI_API_KEY: 'local-probe-key',
    GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9', ANTIGRAVITY_APP_DATA_DIR: 'unrelated', AGY_ADC_AUTH: 'true' };
  const options = { cwd, env, agyDsh: binding, signal: t.signal, emit(type, params) {
    if (type === 'update') updates.push(params.update);
  } } satisfies Launch;
  const session = await engine.start(options);
  t.after(() => session.close());
  assert.deepEqual(selected(session.options), { model: 'dsh-chat', reasoning_effort: 'low', mode: 'default' });
  await assert.rejects(session.configure('dsh_title_model', 'session'), { status: 409, message: /title model.*not supported/i });
  assert.equal(session.capabilities.image, false);
  assert.ok((await readdir(gemini)).some(name => name.startsWith('dsh-')));
  await session.configure('model', 'dsh-vision');
  await session.configure('reasoning_effort', 'high');
  await session.configure('mode', 'plan');
  assert.deepEqual(selected(session.options), { model: 'dsh-vision', reasoning_effort: 'high', mode: 'plan' });
  assert.deepEqual(session.capabilities.imageMimeTypes, ['image/png']);
  assert.ok(updates.filter(update => update.configOptions).every(update =>
    configOptions(update).find(option => option.id === 'model')?.options[0]?.value === 'dsh-chat'));
  assert.equal((await session.prompt('stream')).stopReason, 'end_turn');
  await session.close();
  assert.deepEqual(await readdir(gemini), ['antigravity-cli', 'config']);
  assert.equal(await readFile(join(native, 'settings.json'), 'utf8'), nativeSettings);

  await assert.rejects(engine.start({ ...options, env: { ...env, DSH_TEST_AGY_DSH: 'unsupported' } }),
    { status: 409, message: /Gemini Developer API/ });
  assert.deepEqual(await readdir(gemini), ['antigravity-cli', 'config']);

  const fallback = await engine.start({ ...options, env: { ...env, DSH_TEST_AGY_PROFILE: 'dsh-fallback' } });
  t.after(() => fallback.close());
  assert.equal((await fallback.prompt('remove the active model')).stopReason, 'end_turn');
  assert.equal((await fallback.prompt('Use the next available Gemini model')).stopReason, 'end_turn');
  await fallback.close();

  await assert.rejects(engine.start({ ...options, env: { ...env, DSH_TEST_AGY_PROFILE: 'dsh-no-model' } }),
    { status: 409, message: /did not report.*Gemini Developer API model/ });
  assert.deepEqual(await readdir(gemini), ['antigravity-cli', 'config']);
});

test('new sessions use Flash Low and publish dependent options in configuration order', { timeout: 5_000 }, async t => {
  const updates: AgyUpdate[] = [];
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'update') updates.push(params.update);
  } });
  t.after(() => session.close());
  assert.equal(session.id, 'new-session');
  assert.deepEqual(selected(session.options), { model: 'gemini-3.8-flash', thought_level: 'low', mode: 'default' });

  const model = session.configure('model', 'gemini-4-neon');
  const effort = session.configure('thought_level', 'xhigh');
  const mode = session.configure('mode', 'plan');
  const turn = session.prompt('stream');
  const [modelOptions, effortOptions, finalOptions, result] = await Promise.all([model, effort, mode, turn]);
  assert.equal(selected(modelOptions).thought_level, 'high');
  assert.equal(selected(effortOptions).thought_level, 'xhigh');
  assert.deepEqual(selected(finalOptions), { model: 'gemini-4-neon', thought_level: 'xhigh', mode: 'plan' });
  assert.deepEqual(session.options, finalOptions);
  assert.equal(result.stopReason, 'end_turn');
  assert.ok(updates.some(update => update.sessionUpdate === 'config_option_update'));
});

test('startup preserves a local exit before the handshake without network advice', { timeout: 5_000 }, async t => {
  process.env.DSH_TEST_AGY_EXIT = '1';
  t.after(() => { delete process.env.DSH_TEST_AGY_EXIT; });
  await assert.rejects(startAgy({ cwd, signal: t.signal, emit() {} }), error => {
    assert(error instanceof Error && 'code' in error);
    assert.equal(error.code, 'agy_startup_failed');
    assert.match(error.message, /exited \(1\)/);
    assert.doesNotMatch(error.message, /network|proxy/i);
    return true;
  });
});

test('startup maps a network failure reported by AGY ACP to an unreachable CLI', { timeout: 5_000 }, async t => {
  process.env.DSH_TEST_AGY_RPC_ERROR = 'fetch failed: getaddrinfo ENOTFOUND';
  t.after(() => { delete process.env.DSH_TEST_AGY_RPC_ERROR; });
  await assert.rejects(startAgy({ cwd, signal: t.signal, emit() {} }), error => {
    assert(error instanceof Error && 'code' in error);
    assert.equal(error.code, 'agy_unreachable');
    return true;
  });
});

test('new sessions preserve the permission mode returned by AGY ACP', { timeout: 5_000 }, async t => {
  const directory = join(cwd, 'effective-permissions');
  await mkdir(directory);
  await writeFile(join(directory, 'agy-plan-mode'), '');
  const updates: AgyUpdate[] = [];
  const session = await startAgy({ cwd: directory, signal: t.signal, emit(type, params) {
    if (type === 'update') updates.push(params.update);
  } });
  t.after(() => session.close());
  assert.deepEqual(selected(session.options), { model: 'gemini-3.8-flash', thought_level: 'low', mode: 'plan' });
  assert.ok(updates.every(update => !update.configOptions || selected(configOptions(update)).mode === 'plan'));
});

test('resume uses the existing session with its returned settings', { timeout: 5_000 }, async t => {
  const session = await startAgy({ cwd, resumeId: 'existing-session', signal: t.signal, emit() {} });
  t.after(() => session.close());
  assert.equal(session.id, 'existing-session');
  assert.deepEqual(selected(session.options), { model: 'gemini-4-neon', thought_level: 'xhigh', mode: 'plan' });
  assert.equal((await session.prompt('stream')).stopReason, 'end_turn');
});

test('fork uses the advertised ACP method and keeps updates scoped to the independent session', { timeout: 5_000 }, async t => {
  const events: AgyEvent[] = [];
  const session = await startAgy({ cwd, forkFrom: 'existing-session', env: { DSH_TEST_AGY_FORK: 'supported' },
    signal: t.signal, emit: (...event) => events.push(event) });
  t.after(() => session.close());
  assert.equal(session.id, 'forked-session');
  assert.equal(session.capabilities.fork, true);
  assert.deepEqual(selected(session.options), { model: 'gemini-4-neon', thought_level: 'high', mode: 'default' });
  assert.deepEqual(events, [['update', { sessionId: 'forked-session',
    update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'fork-command' }] },
  }]]);
  assert.equal((await session.prompt('stream')).stopReason, 'end_turn');
  assert.ok(events.every(([, data]) => 'sessionId' in data && data.sessionId === 'forked-session'));
});

test('fork rejects unadvertised, unimplemented, and non-independent ACP responses', { timeout: 5_000 }, async t => {
  const options = { cwd, forkFrom: 'existing-session', signal: t.signal, emit: () => assert.fail('Unexpected fork update') };
  await assert.rejects(startAgy(options), { status: 409, code: 'AGY_FORK_UNAVAILABLE' });
  await assert.rejects(startAgy({ ...options, env: { DSH_TEST_AGY_FORK: 'unavailable' } }), { status: 409, code: 'AGY_FORK_UNAVAILABLE' });
  await assert.rejects(startAgy({ ...options, env: { DSH_TEST_AGY_FORK: 'same-id' } }), /independent session/);
});

test('new sessions use the selected account catalog when Flash Low is unavailable', { timeout: 5_000 }, async t => {
  const session = await startAgy({ cwd, env: { DSH_TEST_AGY_PROFILE: 'limited' }, signal: t.signal, emit() {} });
  t.after(() => session.close());
  assert.deepEqual(selected(session.options), { model: 'gemini-4-neon', thought_level: 'high', mode: 'default' });
  assert.deepEqual(session.options.find(option => option.id === 'model')?.options.map(choice => choice.value), ['gemini-4-neon']);
});

test('resuming chooses an offered model if the native session still names an unavailable one', { timeout: 5_000 }, async t => {
  const session = await startAgy({ cwd, resumeId: 'existing-session', env: { DSH_TEST_AGY_PROFILE: 'limited' }, signal: t.signal, emit() {} });
  t.after(() => session.close());
  assert.equal(session.id, 'existing-session');
  assert.deepEqual(selected(session.options), { model: 'gemini-4-neon', thought_level: 'high', mode: 'plan' });
});

test('validates model choices and thinking levels against the selected account catalog', { timeout: 5_000 }, async t => {
  const updates: AgyUpdate[] = [];
  const session = await startAgy({ cwd, resumeId: 'existing-session', env: { DSH_TEST_AGY_PROFILE: 'flash-only' },
    signal: t.signal, emit(type, params) { if (type === 'update') updates.push(params.update); } });
  t.after(() => session.close());
  assert.equal(selected(session.options).model, 'gemini-3.8-flash');
  assert.deepEqual(session.options.find(option => option.id === 'model')?.options, [
    { group: 'Models', name: 'Models', options: [{ value: 'gemini-3.8-flash', name: 'gemini-3.8-flash' }] },
  ]);
  await session.prompt('remove the active model');
  const models = updates.flatMap(configOptions).filter(option => option.id === 'model');
  assert.ok(models.length && models.every(option => option.options[0].group === 'Models'));
  await assert.rejects(session.configure('model', 'gemini-4-neon'), { status: 409, message: /available.*account/i });
  await assert.rejects(session.configure('thought_level', 'xhigh'), { status: 409, message: /available.*model/i });
  assert.equal((await session.prompt('stream')).stopReason, 'end_turn');
});

test('rechecks the active model after a live catalog change', { timeout: 5_000 }, async t => {
  const session = await startAgy({ cwd, signal: t.signal, emit() {} });
  t.after(() => session.close());
  await session.configure('model', 'gemini-4-neon');
  await session.prompt('remove the active model');
  assert.deepEqual(session.options.find(option => option.id === 'model')?.options.map(choice => choice.value), ['gemini-3.8-flash']);
  await assert.rejects(session.prompt('stream'), { status: 409, message: /available.*account/i });
  await session.configure('model', 'gemini-3.8-flash');
  assert.equal((await session.prompt('stream')).stopReason, 'end_turn');
});

test('loads transcript chunks separately from live updates and forwards native slash prompts and per-turn usage', { timeout: 5_000 }, async t => {
  const events: AgyEvent[] = [];
  const session = await startAgy({ cwd, resumeId: 'existing-session', replayHistory: true, signal: t.signal,
    emit: (...event) => events.push(event),
  });
  t.after(() => session.close());
  assert.deepEqual([...events], [
    ['update', { sessionId: 'existing-session', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'swarm', description: 'Start a swarm' }] } }],
    ['update', { sessionId: 'existing-session', update: { sessionUpdate: 'usage_update', used: 80, size: 1024 } }],
    ['history', { messages: [{ role: 'user', text: 'Old question' }, {
      role: 'assistant', phase: 'commentary', text: 'Old answer', thought: 'Old thought',
      steps: [{ kind: 'thought', text: 'Old thought' }],
    }, {
      role: 'assistant', text: '', tools: [{
        sessionUpdate: 'tool_call_update', toolCallId: 'old-read', title: 'read_file', kind: 'read', status: 'completed',
        locations: [{ path: 'file:///workspace/README.md', line: 3 }],
      }], steps: [
        { kind: 'tool', tool: {
          sessionUpdate: 'tool_call_update', toolCallId: 'old-read', title: 'read_file', kind: 'read', status: 'completed',
          locations: [{ path: 'file:///workspace/README.md', line: 3 }],
        } },
      ],
    }] }],
  ]);
  events.length = 0;
  const text = '/swarm worker task';
  for (let turn = 0; turn < 2; turn++) assert.equal((await session.prompt(text)).stopReason, 'end_turn');
  assert.deepEqual(events.filter(([type]) => type === 'usage').map(([, data]) => data), [
    { inputTokens: 74, outputTokens: 11, cacheReadTokens: 13, cacheWriteTokens: 0, reasoningTokens: 3 },
    { inputTokens: 74, outputTokens: 11, cacheReadTokens: 13, cacheWriteTokens: 0, reasoningTokens: 3 },
  ]);
  assert.deepEqual(events.filter(([type]) => type === 'turn_usage').map(([, data]) => data), Array(2).fill({
    totalTokens: 85, uncachedInputTokens: 61, outputTokens: 11, cacheReadTokens: 13, cacheWriteTokens: 0, reasoningTokens: 3,
  }));
  const updates = () => events.flatMap(([type, data]) => type === 'update' ? [data.update] : []);
  const received = updates().filter(update => update.sessionUpdate === 'user_message_chunk');
  assert.deepEqual(received.map(contentText), [text, text]);
  assert.equal((await session.prompt('file activity')).stopReason, 'end_turn');
  const tool = updates().find(update => update.toolCallId === 'new-write');
  assert(tool);
  assert.equal(tool.kind, 'write');
  assert.deepEqual(tool.locations, [{ path: 'notes.md' }]);
});

test('streams Antigravity command snapshots across turns and accepts an explicit zero exit code', { timeout: 5_000 }, async t => {
  const updates: AgyUpdate[] = [];
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'update' && params.update.toolCallId === 'command') updates.push(params.update);
  } });
  t.after(() => session.close());
  await session.prompt('start command');
  await session.prompt('command output');
  assert.deepEqual(updates.map(update => update.execution), [
    { command: 'echo fixture' },
    { command: 'echo fixture', output: 'first\n' },
    { command: 'echo fixture', output: 'first\nsecond\n' },
    { command: 'echo fixture', output: 'first\nsecond\n', exitCode: 0 },
  ]);
  assert.equal(JSON.stringify(updates).includes('private runtime data'), false);
});

test('a failed ACP history load discards its partial transcript and resumes the original session', { timeout: 5_000 }, async t => {
  const events: AgyEvent[] = [];
  const session = await startAgy({ cwd, resumeId: 'load-fails', replayHistory: true, signal: t.signal,
    emit: (...event) => events.push(event),
  });
  t.after(() => session.close());
  assert.equal(session.id, 'load-fails');
  assert.equal(selected(session.options).mode, 'plan');
  assert.equal(events.some(([type, data]) => type === 'history' || (type === 'update' && data.update.content)), false);
  assert.equal((await session.prompt('stream')).stopReason, 'end_turn');
});

test('uses the negotiated attachment capabilities for mixed and image-only prompts', { timeout: 5_000 }, async t => {
  const received: unknown[] = [];
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'update' && params.update.sessionUpdate === 'user_message_chunk') received.push(params.update.content);
  } });
  t.after(() => session.close());
  assert.deepEqual(session.capabilities, { image: true, audio: false });
  assert.equal(session.steeringConfirmation, 'deferred');
  const image = { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' } as const;
  const attachment = { ...image, name: 'image.png' };
  assert.equal((await session.prompt('Describe this', [attachment])).stopReason, 'end_turn');
  assert.deepEqual(received.splice(0), [{ type: 'text', text: 'Describe this' }, image]);
  assert.equal((await session.prompt('', [attachment])).stopReason, 'end_turn');
  assert.deepEqual(received.splice(0), [image]);
  await assert.rejects(session.prompt('', [{ type: 'audio', name: 'audio.wav', mimeType: 'audio/wav', data: 'YXVkaW8=' }]), /AGY ACP does not support audio attachments/);
  assert.deepEqual(received, []);
});

test('streams ACP updates and resolves permissions with the chosen option', { timeout: 5_000 }, async t => {
  const permission = Promise.withResolvers<Permission>();
  const updates: (AgyUpdate | undefined)[] = [];
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'permission') permission.resolve(params);
    else updates.push(type === 'update' ? params.update : undefined);
  } });
  t.after(() => session.close());
  const turn = session.prompt('permission');
  const params = await Promise.race([permission.promise, turn.then(() => assert.fail('Expected a permission request'))]);
  assert('sessionId' in params);
  assert.equal(params.sessionId, session.id);
  assert.equal(params.toolCall.toolCallId, 'tool-1');
  let accepted = 0;
  await session.steer('follow up', [], () => { accepted++ });
  assert.equal(accepted, 1);
  await assert.rejects(session.prompt('another turn'), /already running/);
  assert.throws(() => session.approve('tool-1', 'unoffered'), /Unknown AGY permission option/);
  const allow = params.options.find(option => option.kind === 'allow_once');
  assert(allow);
  session.approve(params.toolCall.toolCallId, allow.optionId);
  assert.equal((await turn).stopReason, 'end_turn');
  assert.deepEqual(updates.slice(-3), [
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'follow up' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
  ]);
});

test('Full Access auto-approves AGY permission requests until switched off', { timeout: 5_000 }, async t => {
  let observe: ((params: Permission) => void) | undefined;
  let liveOptions: unknown;
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'update' && params.update.sessionUpdate === 'config_option_update') liveOptions = params.update.configOptions;
    if (type === 'permission' && observe) {
      const resolve = observe;
      observe = undefined;
      resolve(params);
    }
  } });
  t.after(() => session.close());
  const mode = () => session.options.find(option => option.id === 'mode');
  await session.configure('mode', 'full-access');
  assert.equal(mode()?.currentValue, 'full-access');
  assert.equal(mode()?.options.find(choice => choice.value === 'full-access')?.name, 'Full Access');
  await session.prompt('remove the active model');
  assert.deepEqual(liveOptions, session.options);
  assert.equal((await session.prompt('permission')).stopReason, 'end_turn');

  const persistent = Promise.withResolvers<Permission>();
  observe = persistent.resolve;
  const pending = session.prompt('persistent permission');
  const manual = await Promise.race([persistent.promise, pending.then(() => assert.fail('Expected a manual permission request'))]);
  session.approve(manual.toolCall.toolCallId, 'reject-once');
  assert.equal((await pending).stopReason, 'end_turn');

  await session.configure('mode', 'default');
  assert.equal(mode()?.currentValue, 'default');
  const requested = Promise.withResolvers<Permission>();
  observe = requested.resolve;
  const turn = session.prompt('permission');
  const params = await Promise.race([requested.promise, turn.then(() => assert.fail('Expected a permission request'))]);
  const allow = params.options.find(option => option.kind === 'allow_once');
  assert(allow);
  session.approve(params.toolCall.toolCallId, allow.optionId);
  assert.equal((await turn).stopReason, 'end_turn');
});

test('steering finishes on its echoed input while native prompt responses are pending', { timeout: 5_000 }, async t => {
  const permission = Promise.withResolvers<Permission>();
  const previousReply = Promise.withResolvers<void>();
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'permission') permission.resolve(params);
    if (type === 'update' && contentText(params.update) === 'waiting for permission') previousReply.resolve();
  } });
  t.after(() => session.close());
  const turn = session.prompt('permission');
  const params = await permission.promise;
  let accepted = 0;
  await session.steer('queued follow-up', [], () => { accepted++; });
  assert.equal(accepted, 1);

  const repeated = session.steer('queued follow-up', [], () => { accepted++; });
  await previousReply.promise;
  assert.equal(accepted, 1);
  session.approve(params.toolCall.toolCallId, 'allow-once');
  await repeated;
  assert.equal(accepted, 2);
  assert.equal((await turn).stopReason, 'end_turn');
});

test('AGY signals a worker index change at invocation and completion only', async t => {
  let changes = 0;
  const session = await startAgy({ cwd, signal:t.signal, emit(type, _data) { if (type === 'agentIndexChanged') changes++; } });
  t.after(() => session.close());
  await session.prompt('spawn worker');
  assert.equal(changes, 2);
});

for (const action of ['cancel', 'finish', 'abort after finish', 'late acknowledgement']) {
  test(`AGY steering with no echo: ${action} releases the request and keeps the session usable`, { timeout: 5_000 }, async t => {
    const permission = Promise.withResolvers<Permission>();
    const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
      if (type === 'permission') permission.resolve(params);
    } });
    t.after(() => session.close());
    const turn = session.prompt('permission');
    const params = await permission.promise;
    const late = action === 'late acknowledgement';
    const controller = new AbortController();
    const steer = session.steer(late ? action : 'stalled follow-up', [], () => assert.fail('unexpected echo'), controller.signal);
    if (action === 'cancel') session.cancel();
    else session.approve(params.toolCall.toolCallId, 'allow-once');
    if (action === 'abort after finish') { await turn; controller.abort(); }
    if (late) await steer;
    else await assert.rejects(steer, { code: 'steering_unconfirmed' });
    assert.equal((await turn).stopReason, action === 'cancel' ? 'cancelled' : 'end_turn');
    assert.equal((await session.prompt('stream')).stopReason, 'end_turn');
  });
}

test('steering propagates a request rejection and accepts a successful response without an echo', { timeout: 5_000 }, async t => {
  const permission = Promise.withResolvers<Permission>();
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'permission') permission.resolve(params);
  } });
  t.after(() => session.close());
  const turn = session.prompt('permission');
  const params = await permission.promise;
  let accepted = 0;
  const accept = () => { accepted++; };
  await assert.rejects(session.steer('rejected follow-up', [], accept), /could not accept follow-up/);
  assert.equal(accepted, 0);
  await session.steer('acknowledged without echo', [], accept);
  assert.equal(accepted, 0);
  session.approve(params.toolCall.toolCallId, 'allow-once');
  assert.equal((await turn).stopReason, 'end_turn');
});

test('a late initial prompt echo cannot acknowledge an identical steering request', { timeout: 5_000 }, async t => {
  const permission = Promise.withResolvers<Permission>();
  const initialEcho = Promise.withResolvers<void>();
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'permission') permission.resolve(params);
    if (type === 'update' && contentText(params.update) === 'initial echo received') initialEcho.resolve();
  } });
  t.after(() => session.close());
  const text = 'permission with delayed initial echo';
  const turn = session.prompt(text);
  const params = await permission.promise;
  let accepted = false;
  const steer = session.steer(text, [], () => { accepted = true; });
  await initialEcho.promise;
  assert.equal(accepted, false);
  session.approve(params.toolCall.toolCallId, 'allow-once');
  await steer;
  assert.equal(accepted, true);
  assert.equal((await turn).stopReason, 'end_turn');
});

test('cancels outstanding approvals and keeps the ACP session usable', { timeout: 5_000 }, async t => {
  const permission = Promise.withResolvers<Permission>();
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'permission') permission.resolve(params);
  } });
  t.after(() => session.close());
  const turn = session.prompt('permission');
  await Promise.race([permission.promise, turn.then(() => assert.fail('Expected a permission request'))]);
  session.cancel();
  assert.equal((await turn).stopReason, 'cancelled');
  assert.throws(() => session.approve('tool-1', 'allow-once'), /permission request has expired/);
  assert.equal((await session.prompt('stream')).stopReason, 'end_turn');
});

test('streams elicitation/create requests and delivers structured answers', { timeout: 5_000 }, async t => {
  const elicitation = Promise.withResolvers<EngineEvents['elicitation']>();
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'elicitation') elicitation.resolve(params);
  } });
  t.after(() => session.close());
  const turn = session.prompt('elicitation');
  const params = await Promise.race([elicitation.promise, turn.then(() => assert.fail('Expected an elicitation request'))]);
  assert.equal(params.sessionId, session.id);
  assert.equal(params.mode, 'form');
  assert.equal(params.message, 'The agent has 2 questions.');
  assert.throws(() => session.elicit(params.id, { action: 'invalid' }), /Unknown AGY elicitation action/);
  session.elicit(params.id, { action: 'accept', content: { q1: 'opt1', q2: ['a', 'b'], q2_other: 'custom' } });
  assert.equal((await turn).stopReason, 'end_turn');
  assert.throws(() => session.elicit(params.id, { action: 'decline' }), /elicitation request has expired/);
});

test('cancels outstanding elicitations and keeps the ACP session usable', { timeout: 5_000 }, async t => {
  const elicitation = Promise.withResolvers<EngineEvents['elicitation']>();
  const session = await startAgy({ cwd, signal: t.signal, emit(type, params) {
    if (type === 'elicitation') elicitation.resolve(params);
  } });
  t.after(() => session.close());
  const turn = session.prompt('elicitation cancel');
  const params = await Promise.race([elicitation.promise, turn.then(() => assert.fail('Expected an elicitation request'))]);
  session.cancel();
  assert.equal((await turn).stopReason, 'cancelled');
  assert.throws(() => session.elicit(params.id, { action: 'accept', content: {} }), /elicitation request has expired/);
  assert.equal((await session.prompt('stream')).stopReason, 'end_turn');
});

test('isolated AGY ACP passes --gemini-dir while keeping the host real HOME and credential isolation env', { timeout: 5_000 }, async t => {
  assert.ok(homedir() === cwd, 'Native home must point to the isolated AGY fixture');
  const isolatedGemini = join(cwd, 'isolated-profile', '.gemini');
  const session = await startAgy({
    cwd,
    geminiDirectory: isolatedGemini,
    env: {
      HOME: join(cwd, 'isolated-profile'),
      XDG_CONFIG_HOME: join(cwd, 'isolated-profile', '.config'),
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null/dsh-agy-private-bus',
      DSH_TEST_AGY_GEMINI_DIR: isolatedGemini,
      DSH_TEST_EXPECTED_HOME: cwd,
    },
    signal: t.signal,
    emit() {},
  });
  t.after(() => session.close());
  assert.equal(session.id, 'new-session');
});

test('AGY defaults supplement only absent standalone MCP services at ACP launch', { skip: process.platform !== 'linux' }, async t => {
  const home = await mkdtemp(join(cwd, 'mcp-home-'));
  setFixtureHome(home);
  t.after(() => setFixtureHome(cwd));
  assert.ok(homedir() === home, 'MCP discovery must use the temporary native home');
  const native = join(home, '.gemini', 'config');
  await mkdir(native, {recursive:true,mode:0o700});
  const command = join(cwd,'agy'), local = {command, disabled:false};
  const inventory = JSON.stringify({mcpServers:{shared:local, conflict:local, off:local, invalid:local,
    remote:{serverUrl:'https://example.test'}, relative:{command:'relative'}, hidden:{...local,disabled:true},
    env:{command,env:{TOKEN:'fixture'}}, args:{command,args:['fixture']}, unsafe:{command,trust:true}}});
  const globalFile = join(native,'mcp_config.json');
  await writeFile(globalFile,inventory,{mode:0o600});
  const accounts = await Promise.all(['one','two'].map(async id => {
    const accountHome = join(home,'profiles','agy',id), geminiDirectory = join(accountHome,'.gemini');
    const config = join(geminiDirectory,'config'), data = join(geminiDirectory,'antigravity-cli');
    for (const dir of [config,join(data,'cache')]) await mkdir(dir,{recursive:true,mode:0o700});
    await writeFile(join(data,'antigravity-oauth-token'),'fixture',{mode:0o600});
    await writeFile(join(data,'cache','acp-auth-state.json'),'{"methodId":"oauth-personal"}',{mode:0o600});
    const file = join(config,'mcp_config.json');
    const text = JSON.stringify({mcpServers:{conflict:{command:'/other'},off:{...local,disabled:true},invalid:null,
      ...(id==='one' ? {} : {shared:local})}});
    await writeFile(file,text,{mode:0o600});
    const env = {HOME:accountHome,DBUS_SESSION_BUS_ADDRESS:'unix:path=/dev/null/dsh-agy-private-bus',
      DSH_TEST_AGY_GEMINI_DIR:geminiDirectory,DSH_TEST_EXPECTED_HOME:home,DSH_TEST_AGY_MCP:id==='one'?command:undefined};
    return {options:{geminiDirectory,env,isolatedProfile:{engine:'agy',profileId:id}},file,text};
  }));
  const [a,b] = accounts;
  const {startConfigured} = createSessionLaunch({store:home,signal:t.signal,capabilities:()=>engine,
    engineProfiles:()=>({defaultProfileId:'default',list:['one','two'].map(id=>({id,kind:'isolated'})),overrides:{},defaultOptions:{},defaultDshModels:{}}),
    agyAccountChanging:()=>false,prepareProfileLinks(){},dshGateway:{supports(id):id is never {return false},launch(){throw Error()}}});
  async function run(launch:Parameters<typeof startConfigured>[1],mode='new') {
    const adapter = await startConfigured({engine:'agy',cwd},launch,'session',options=>{
      const {fixedConfig,...nativeOptions} = options;
      assert.equal(fixedConfig,undefined);
      assert.deepEqual(options.agyMcpServers,launch.env?.DSH_TEST_AGY_MCP ? [{name:'shared',command,args:[],env:[]}] : undefined);
      const base = {cwd,...nativeOptions,emit() {}};
      if (mode==='fork') return engine.fork({...base,sourceId:'753c5154-f8d7-4799-8264-51fae8d01b68',env:{...options.env,DSH_TEST_AGY_FORK:'yes'}});
      return engine.start({...base,resumeId:mode==='new'?undefined:'existing-session',replayHistory:mode==='load'});
    });
    await adapter.close();
  }
  await Promise.all([run(a.options),run(b.options),run(a.options,'load'),run(a.options,'resume'),run(a.options,'fork')]);
  for (const {file,text} of accounts) assert.equal(await readFile(file,'utf8'),text);
  assert.equal(await readFile(globalFile,'utf8'),inventory);
  const plain = {...a.options,env:{...a.options.env,DSH_TEST_AGY_MCP:undefined}};
  await run({...plain,env:{...plain.env,GEMINI_API_KEY:'fixture'}});
  await writeFile(a.file,'{bad');
  await run(plain);
  await writeFile(a.file,a.text);
  await writeFile(globalFile,'{}');
  await run(plain);
});

test('fixed OAuth AGY starts and resumes in the account directory and releases only its lease', { skip: process.platform !== 'linux' }, async t => {
  assert.ok(homedir() === cwd, 'Fixed OAuth must use the restored fixture home');
  const accountHome = join(cwd, 'account'), parent = join(cwd, 'leases');
  const geminiDirectory = join(accountHome, '.gemini'), account = join(geminiDirectory, 'antigravity-cli');
  const config = join(geminiDirectory, 'config');
  await Promise.all([join(account, 'cache'), config, parent].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  for (const [name, text] of [['config.json', '{}'], ['hooks.json', '{}'], ['GEMINI.md', 'Fixture instructions.']]) {
    await writeFile(join(config, name), text);
  }
  await writeFile(join(account, 'cache', 'acp-auth-state.json'), '{"methodId":"oauth-personal"}');
  await writeFile(join(account, 'antigravity-oauth-token'), 'not a credential', { mode: 0o600 });
  await mkdir(join(config, 'projects'));
  await writeFile(join(config, '.migrated'), '');
  const path = join(cwd, 'shared');
  await mkdir(path);
  await writeFile(join(path, 'SKILL.md'), 'fixture skill');
  const options = { cwd, geminiDirectory, fixedConfig: { parent, accountHome, sourceEnv: {}, skills: [{ name: 'shared', path }], mcpServers: {} },
    env: { HOME: accountHome, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null/dsh-agy-private-bus', DSH_TEST_FIXED_ACCOUNT: account }, emit() {} };
  const [first, resumed] = await Promise.all([engine.start(options), engine.start({ ...options, resumeId: 'existing-session' })]);
  try {
    assert.equal(first.id, 'new-session');
    assert.equal(resumed.id, 'existing-session');
    assert.equal((await readdir(parent)).length, 2);
  } finally { await Promise.all([first.close(), resumed.close()]); }
  const controller = new AbortController();
  const interrupted = await engine.start({ ...options, signal: controller.signal });
  try {
    controller.abort();
    for (let i = 0; i < 100 && (await readdir(parent)).length; i++) await delay(20);
    assert.deepEqual(await readdir(parent), [], 'ACP exit must release its lease without an explicit adapter.close()');
  } finally { await interrupted.close(); }
  await assert.rejects(engine.start({ ...options, env: { ...options.env, DSH_TEST_AGY_EXIT: '1' } }));
  await assert.rejects(engine.start({ ...options, historyDirectory: cwd }), { status: 409 });
  const agyDsh = { model: 'fixture', models: [], imageMimeTypes: [], setModel() {}, setEffort() {} };
  await assert.rejects(engine.start({ ...options, agyDsh }), { status: 409 });
  process.env.GEMINI_API_KEY = 'fixture';
  t.after(() => { delete process.env.GEMINI_API_KEY; });
  await assert.rejects(engine.start(options), { code: 'agy_config_auth_unavailable' });
  assert.deepEqual(await readdir(parent), []);
  assert.equal(await readFile(join(account, 'antigravity-oauth-token'), 'utf8'), 'not a credential');
});

test('an AGY subagent reports running until its transcript goes quiet', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dchat-agy-child-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remoteId = '753c5154-f8d7-4799-8264-51fae8d01b68';
  const logs = join(directory, 'brain', remoteId, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  const transcript = join(logs, 'transcript.jsonl');
  const file = join(directory, 'conversation_summaries.db');
  const row = (value: unknown) => JSON.stringify(value) + '\n';
  const planner = (createdAt: string, toolCalls: number, content?: string) => row({
    step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: createdAt,
    ...(toolCalls === 0 ? { content } : { tool_calls: Array.from({ length: toolCalls }, () => ({ name: 'read_file' })) }),
  });
  const toolResult = (createdAt: string) => row({ step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: createdAt });

  // A tool batch completed seconds ago: the cascade is between planner steps, so it is still running.
  await writeFile(transcript, planner(new Date().toISOString(), 2) + toolResult(new Date().toISOString()));
  const activity = (status = 'idle') => engine.history.childActivity({ file, remoteId, status });
  assert.equal((await activity()).status, 'running');
  const startedAt = Date.now() - 20_000;
  const user = (time: number) => row({ type:'USER_INPUT', created_at:new Date(time).toISOString() });
  await writeFile(transcript, user(startedAt - 60_000) + user(startedAt) + toolResult(new Date().toISOString()));
  assert.deepEqual(await activity(), { status: 'running', startedAt });

  // The same transcript ten minutes later has gone quiet: the cascade stopped (finished or killed).
  const quiet = new Date(Date.now() - 10 * 60_000).toISOString();
  await writeFile(transcript, planner(quiet, 2) + toolResult(quiet));
  assert.notEqual((await activity()).status, 'running');

  // A planner reply with no tool calls and an answer ends the subagent.
  await writeFile(transcript, planner(quiet, 0, 'Investigation complete.'));
  assert.equal((await activity()).status, 'completed');

  // The parent row wins while the native cascade reports its own state.
  assert.equal((await activity('running')).status, 'running');
  assert.equal((await activity('running')).startedAt, undefined);
});
