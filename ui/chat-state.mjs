const sessionsUrl = '/api/direct-chat/sessions'
const colonLine = /:([1-9]\d*)(?::[1-9]\d*)?$/

const attachmentMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i

export function engineLabel(catalog, id) {
  return catalog.find(engine => engine.id === id)?.label ?? id
}

// The built-in CLI profile and the engine's selected default can be different accounts.
export function composerAccount(bound, engine, draft, requestedId) {
  const profiles = engine?.profiles ?? []
  if (!profiles.length) return bound
  if (!draft) {
    if (!bound) return bound
    const withProfile = choice => {
      const profile = profiles.find(item => item.id === choice.id)
      const account = choice.account || (engine.id !== 'agy' ? profile?.account : undefined)
      return { ...choice, ...(account ? { account } : {}),
        ...(profile?.kind ? { kind: profile.kind } : {}),
        isDefault: choice.isDefault ?? (choice.id === (engine.defaultProfileId ?? 'default')) }
    }
    return { ...withProfile(bound), choices: bound.choices?.map(withProfile) }
  }
  const defaultId = engine.defaultProfileId ?? 'default'
  const choices = profiles.filter(profile => !profile.disabled).map(profile => {
    const known = bound?.choices?.find(choice => choice.id === profile.id) ?? (bound?.id === profile.id ? bound : undefined)
    const account = engine.id === 'agy' && known ? known.account : (known?.account || profile.account)
    const modes = profile.models?.map(model => model.routeMode)
    const routeMode = known?.routeMode ?? (modes?.length && modes.every(Boolean)
      ? (modes.every(mode => mode === modes[0]) ? modes[0] : 'mixed') : undefined)
    return { id: profile.id, label: known?.label || profile.name, account, kind: profile.kind,
      isDefault: profile.id === defaultId, ...(routeMode ? { routeMode } : {}) }
  })
  const preferred = requestedId ?? bound?.id ?? defaultId
  const selected = choices.find(choice => choice.id === preferred) ?? choices.find(choice => choice.id === defaultId) ?? choices[0]
  const id = selected?.id
  return { ...(id && bound?.id === id ? bound : {}), ...selected, id, choices,
    canSwitch: choices.some(choice => choice.id !== id) }
}

export function dshDraftSelection(engine, requestedId) {
  if (!Array.isArray(engine?.profiles)) return { profileId: requestedId }
  const profiles = engine.profiles.filter(item => !item.disabled)
  const defaultProfile = profiles.find(item => item.id === (engine.defaultProfileId ?? 'default')) ?? profiles[0]
  let profileId = requestedId
  let profile = profileId ? profiles.find(item => item.id === profileId) : defaultProfile
  let legacyModelId
  if (!profile) {
    // Older draft preferences stored the provider and model in a single profile ID.
    const parts = profileId?.split(':')
    const previous = parts?.[0] === 'dsh' && parts.length === 3
      ? profiles.find(item => item.kind === 'dsh' && item.id === parts.slice(0, 2).join(':'))
      : undefined
    legacyModelId = previous?.models?.find(item => encodeURIComponent(item.id) === parts[2])?.id
    profileId = previous?.id
    profile = previous ?? defaultProfile
  }
  if (profile?.kind !== 'dsh' || !profile.models?.length) return { profileId }
  const options = profile.models.map(({ id, name, routeMode }) => ({ value: id, name, ...(routeMode ? { routeMode } : {}) }))
  const currentValue = legacyModelId ?? options.find(option => option.value === profile.defaultModelId)?.value ?? options[0].value
  return { profileId, legacyModelId, model: { id: 'model', type: 'select', category: 'model', currentValue, options } }
}

export function accountChoiceLabel(item, defaultLabel) {
  const name = (item.label || item.name || '').trim()
  const identity = typeof item.account === 'string' ? item.account.trim() : ''
  const generic = !name || (item.id === 'default' && ['Default', 'Default configuration'].includes(name)) ||
    name === 'Google OAuth' || /^Antigravity #\d+$/.test(name)
  if (identity && identity !== 'Google OAuth') {
    return generic || identity === name ? identity : name + ' · ' + identity
  }
  return generic && item.id === 'default' ? defaultLabel : name || item.id
}

export function createEngineCatalog(load = listEngines) {
  const listeners = new Set()
  let snapshot = { engines: [], status: 'idle' }
  let pending
  let invalidated = false
  const publish = next => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  let operations = new Map()
  const runOperation = async (id, kind, action) => {
    if (operations.has('all') || operations.has(id) || (id === 'all' && operations.size)) return
    operations = new Map(operations).set(id, kind)
    publish({ ...snapshot, operations })
    try {
      const result = await action()
      // An in-flight catalog read may predate this operation's completion.
      if (pending) await pending
      await refresh()
      return result
    } finally {
      operations = new Map(operations)
      operations.delete(id)
      publish({ ...snapshot, operations })
    }
  }
  const refresh = () => {
    if (pending) return pending
    pending = Promise.resolve().then(load).then(engines => {
      publish({ ...snapshot, engines, status: 'ready' })
    }, () => {
      publish({ ...snapshot, status: 'error' })
    }).finally(() => { pending = undefined })
    if (snapshot.status !== 'ready') publish({ ...snapshot, status: 'loading' })
    return pending
  }
  return {
    getSnapshot: () => snapshot,
    refresh,
    async invalidate() {
      if (snapshot.status === 'idle' || invalidated) return
      invalidated = true
      await pending
      invalidated = false
      return refresh()
    },
    runOperation,
    subscribe(listener) {
      listeners.add(listener)
      if (snapshot.status === 'idle') void refresh()
      return () => listeners.delete(listener)
    },
  }
}

export function attachmentKind(file, capabilities) {
  const type = file.type?.split('/')[0]
  if (!file.size || !attachmentMime.test(file.type ?? '')) return 'file'
  if (type === 'image' && capabilities.image &&
      (!capabilities.imageMimeTypes || capabilities.imageMimeTypes.includes(file.type))) return 'image'
  if (type === 'audio' && capabilities.audio) return 'audio'
  return 'file'
}

export function attachmentIssue(files) {
  if (files.length > 16) return 'attachment.count'
  if (files.some(file => !Number.isSafeInteger(file?.size) || file.size < 0)) return 'attachment.unsupported'
  if (files.reduce((size, file) => size + file.size, 0) > 8 * 1024 * 1024) return 'attachment.size'
  return ''
}

export function hasDraggedFiles(transfer) {
  return Array.from(transfer?.types ?? []).includes('Files')
}

export async function encodeAttachment(file, capabilities) {
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  return { type: attachmentKind(file, capabilities), mimeType: attachmentMime.test(file.type) ? file.type : 'application/octet-stream', data, name: file.name }
}

export async function listSessions(signal) {
  const result = await request(sessionsUrl, { signal })
  return result.sessions
}

export async function listEngines() {
  const result = await request('/api/direct-chat/engines')
  if (!Array.isArray(result.engines)) throw new Error('Invalid engine catalog')
  return result.engines
}

export function checkEngineUpdate(engineId = 'all') {
  return request(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/check`, { method: 'POST' })
}

export function updateEngineCli(engineId) {
  return request(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/update`, { method: 'POST' })
}

export function logoutEngineCli(engineId, profileId) {
  return sendJson(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/logout`, 'POST', profileId ? { profileId } : {})
}

export async function listEngineProfiles(engineId) {
  const result = await request(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/profiles`)
  return Array.isArray(result.profiles) ? result.profiles : []
}

export async function mutateEngineProfile(engineId, payload) {
  const result = await sendJson(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/profiles`, 'POST', payload)
  return Array.isArray(result.profiles) ? result.profiles : []
}

export function startEngineLogin(engineId, payload = {}) {
  return sendJson(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/login/start`, 'POST', payload)
}

export function readActiveEngineLogin(signal) {
  return request('/api/direct-chat/engines/all/login/active', { signal })
}

export function pollEngineLogin(engineId, loginId) {
  return request(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/login/${encodeURIComponent(loginId)}`)
}

export function submitEngineLoginCode(engineId, loginId, code) {
  return sendJson(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/login/${encodeURIComponent(loginId)}/code`, 'POST', { code })
}

export function cancelEngineLogin(engineId, loginId) {
  return sendJson(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/login/${encodeURIComponent(loginId)}/cancel`, 'POST', {})
}

export function previewFile(id, path, signal) {
  const query = new URLSearchParams({ path })
  return request(`${sessionsUrl}/${encodeURIComponent(id)}/file?${query}`, { signal })
}

export function previewAttachment(id, key, signal) {
  const query = new URLSearchParams({ key })
  return request(`${sessionsUrl}/${encodeURIComponent(id)}/attachment?${query}`, { signal })
}

export function fileUriReference(href) {
  if (typeof href !== 'string' || !/^file:\/\//i.test(href)) return
  let url
  try { url = new URL(href) } catch { return }
  if (url.protocol !== 'file:' || (url.hostname && url.hostname.toLowerCase() !== 'localhost')) return
  let pathname
  try { pathname = decodeURIComponent(url.pathname) } catch { return }
  if (/^\/[a-z]:\//i.test(pathname)) pathname = pathname.slice(1)
  if (!pathname) return
  const hash = url.hash ? url.hash.slice(1) : ''
  const frag = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(hash)
  if (frag) {
    const line = Number(frag[1])
    if (Number.isSafeInteger(line)) return { path: pathname, line }
  }
  return markdownFileReference(pathname)
}

export function markdownFileReference(path, line) {
  if (typeof path === 'string' && /^file:\/\//i.test(path)) {
    const parsed = fileUriReference(path)
    if (parsed) return { path: parsed.path, line: line ?? parsed.line }
  }
  if (line !== undefined) return { path, line }
  const position = colonLine.exec(path)
  const sourceLine = position ? Number(position[1]) : undefined
  if (Number.isSafeInteger(sourceLine) && position.index > 0) {
    return { path: path.slice(0, position.index), line: sourceLine }
  }
  return { path, line }
}

export function normalizeMarkdownFileUrls(text) {
  if (typeof text !== 'string' || !text.includes('file://')) return text ?? ''
  return text.replace(/\]\((file:\/\/[^)\s]+)\)/gi, (full, href) => {
    const parsed = fileUriReference(href)
    if (!parsed) return full
    const hashIndex = href.indexOf('#')
    const hash = hashIndex >= 0 ? href.slice(hashIndex) : (parsed.line ? `#L${parsed.line}` : '')
    return `](${encodeURI(parsed.path)}${hash})`
  })
}

export function inlineFileReference(value) {
  if (!value || value.trim() !== value) return
  if (/^file:\/\//i.test(value)) return fileUriReference(value)
  const fragment = /#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(value)
  const position = fragment ?? colonLine.exec(value)
  const line = position ? Number(position[1]) : undefined
  if (line !== undefined && !Number.isSafeInteger(line)) return
  if (fragment?.[2] && (!Number.isSafeInteger(Number(fragment[2])) || Number(fragment[2]) < line)) return
  const path = position ? value.slice(0, position.index) : value
  if (!path || /[\u0000-\u001f\u007f]/.test(path) || /^[\\/]{2}/.test(path)) return
  if (line === undefined && /^(?:thread|turn|account|item|model|skills)\/(?:[a-z][a-zA-Z]*\/)*(?:resume|start|read|list|updated|completed|set|clear|fork|interrupt|archive|unarchive|delete)$/.test(path)) return
  const drive = /^[a-z]:[\\/]/i.test(path)
  if (drive || /^(?:[\\/]|\.{1,2}[\\/])/.test(path)) return { path, line }
  if (/^[a-z][a-z\d+.-]*:/i.test(path) || /\s/.test(path)) return
  if (/[\\/]/.test(path) || /\.[a-z\d-]{1,12}$/i.test(path) || /^(README|LICENSE|Makefile|Dockerfile)$/i.test(path)) {
    return { path, line }
  }
}

export function createSession(engine, cwd, profileId, dshModel) {
  return sendJson(sessionsUrl, 'POST', { engine, cwd: cwd || undefined, profileId: profileId || undefined, dshModel, draft: true })
}

export function sessionAction(id, action, data = {}) {
  return sendJson(`${sessionsUrl}/${encodeURIComponent(id)}/${action}`, 'POST', data)
}

export function archiveWorkspace(cwd) {
  return sendJson('/api/direct-chat/workspaces/archive', 'POST', { cwd })
}

export function getGitBranches(cwd, signal) {
  return request(`/api/direct-chat/workspaces/git-branches?cwd=${encodeURIComponent(cwd || '')}`, { signal })
}

export function createWorktree(cwd, from) {
  return sendJson('/api/direct-chat/workspaces/worktree', 'POST', { cwd, from: from ?? null })
}

export function deleteSession(id) {
  return sendJson(`${sessionsUrl}/${encodeURIComponent(id)}`, 'DELETE', { confirmId: id })
}

export function openEvents(id) {
  return new EventSource(`${sessionsUrl}/${encodeURIComponent(id)}/events`)
}

function sendJson(url, method, data) {
  return request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

async function request(url, options) {
  const response = await fetch(url, { ...options, credentials: 'same-origin' })
  const result = await response.json().catch(() => undefined)
  if (!response.ok || !result) {
    const message = result?.message ?? result?.error
    throw Object.assign(new Error(typeof message === 'string' ? message : `HTTP ${response.status}`), { status: response.status, code:result?.code })
  }
  return result
}

export function permissionId(permission) {
  return permission.toolCall.toolCallId
}

export function configGroups(option) {
  const groups = []
  let ungrouped
  const isChoice = row => typeof row?.value === 'string' && typeof row?.name === 'string'
  for (const row of Array.isArray(option?.options) ? option.options : []) {
    if (Array.isArray(row?.options)) {
      const choices = row.options.filter(isChoice)
      if (choices.length > 0) groups.push({ name: typeof row.name === 'string' ? row.name : undefined, choices })
      ungrouped = undefined
    } else if (isChoice(row)) {
      if (!ungrouped) {
        ungrouped = []
        groups.push({ choices: ungrouped })
      }
      ungrouped.push(row)
    }
  }
  return groups
}

export function pendingSteerText(echo, session) {
  if (!echo || echo.id !== session?.id) return ''
  if (echo.ids) {
    const next = session.queue.find(item => echo.ids.includes(item.id))
    return next?.text || next?.attachments?.map(file => file.name).join(', ') || ''
  }
  const confirmed = session.messages.slice(echo.start).some(message =>
    message.role === 'user' && message.text === echo.text && !message.queueItemId)
  return confirmed ? '' : echo.text
}

export function promptDelivery(busy, canSteer, preferred, alternate = false, hasQueue = false) {
  if (!busy) return hasQueue ? 'queue' : undefined
  if (!canSteer) return 'queue'
  return (preferred === 'steer') !== alternate ? 'steer' : 'queue'
}

export function stageCommand(text, name, commands) {
  const existing = /^\/(\S+)/.exec(text)
  if (existing && commands.some(command => command.name === existing[1])) {
    return `/${name}${text.slice(existing[0].length) || ' '}`
  }
  return `/${name} ${text}`
}

export function applyEvent(session, { type, data }) {
  if (type === 'snapshot') return {
    ...data,
    ...(Array.isArray(data?.updates) ? { updates: compactToolUpdates(data.updates) } : {}),
    error: typeof data?.error === 'string' ? data.error : '',
  }
  if (!session) return session
  switch (type) {
    case 'retry':
      return { ...session, retry: data ?? null }
    case 'options':
      return { ...session, options: data }
    case 'capabilities':
      return { ...session, capabilities: data }
    case 'metrics':
      return { ...session, metrics: data }
    case 'agents':
      return { ...session, agents: data }
    case 'permission': {
      const id = permissionId(data)
      const permissions = (session.permissions ?? []).filter(item => permissionId(item) !== id)
      return { ...session, retry: null, permissions: [...permissions, data] }
    }
    case 'permission_resolved':
      return { ...session, permissions: (session.permissions ?? []).filter(item => permissionId(item) !== data.id) }
    case 'elicitation': {
      const elicitations = (session.elicitations ?? []).filter(item => item.id !== data.id)
      return { ...session, retry: null, elicitations: [...elicitations, data] }
    }
    case 'elicitation_resolved':
      return { ...session, elicitations: (session.elicitations ?? []).filter(item => item.id !== data.id) }
    case 'done':
      return { ...session, busy: false, runStartedAt: undefined, retry: null, permissions: [], elicitations: [], stopReason: data.stopReason }
    case 'error':
      return { ...session, busy: false, runStartedAt: undefined, retry: null, permissions: [], elicitations: [],
        error: data.message, errorCode: typeof data.code === 'string' ? data.code : undefined }
    case 'message': {
      const { index, message, clearActivity } = data
      if (!Number.isInteger(index) || index < 0 || index > session.messages.length) return session
      const messages = session.messages.slice()
      messages[index] = message
      const updates = clearActivity ? session.updates.filter(({ update }) =>
        ['available_commands_update', 'usage_update'].includes(update?.sessionUpdate)) : session.updates
      return { ...session, messages, updates }
    }
    case 'update': {
      const next = applyUpdate(session, data)
      const kind = data?.update?.sessionUpdate
      return next && (kind === 'agent_message_chunk' || kind === 'tool_call') ? { ...next, retry: null } : next
    }
    default:
      return session
  }
}

function toolUpdateId(update) {
  if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') return update.toolCallId
}

function compactToolUpdates(updates) {
  const compacted = []
  const positions = new Map()
  for (const params of updates) {
    const id = toolUpdateId(params.update)
    const index = positions.get(id)
    if (index !== undefined) {
      compacted[index] = { ...params, update: { ...compacted[index].update, ...params.update } }
    } else {
      if (id) positions.set(id, compacted.length)
      compacted.push(params)
    }
  }
  return compacted
}

function applyUpdate(session, params) {
  const update = params.update
  if (!update) return session
  if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
    const messages = session.messages.slice()
    const index = messages.length - 1
    if (messages[index]?.role === 'assistant') {
      messages[index] = { ...messages[index], text: messages[index].text + update.content.text }
    } else {
      messages.push({ role: 'assistant', text: update.content.text })
    }
    return { ...session, messages }
  }
  if (update.sessionUpdate === 'config_option_update') {
    return Array.isArray(update.configOptions) ? { ...session, options: update.configOptions } : session
  }
  const toolCallId = toolUpdateId(update)
  if (toolCallId) {
    const index = session.updates.findIndex(item => toolUpdateId(item.update) === toolCallId)
    if (index !== -1) {
      const updates = session.updates.slice()
      updates[index] = { ...params, update: { ...updates[index].update, ...update } }
      return { ...session, updates }
    }
  }
  return { ...session, updates: [...session.updates, params] }
}

export function projectActivity(updates) {
  let thought = ''
  let plan = []
  let commands = []
  let usage
  const tools = new Map()
  const steps = []
  const toolStepById = new Map()
  let planStep
  for (const { update } of updates) {
    switch (update?.sessionUpdate) {
      case 'agent_thought_chunk':
        if (update.content?.type === 'text') {
          const chunk = update.content.text
          thought += chunk
          const last = steps.at(-1)
          if (last?.kind === 'thought') last.text += chunk
          else steps.push({ kind: 'thought', text: chunk })
        }
        break
      case 'tool_call':
      case 'tool_call_update': {
        const { toolCallId } = update
        const nextTool = { ...tools.get(toolCallId), ...update }
        tools.set(toolCallId, nextTool)
        const existingStep = toolStepById.get(toolCallId)
        if (existingStep) existingStep.tool = nextTool
        else {
          const step = { kind: 'tool', tool: nextTool }
          toolStepById.set(toolCallId, step)
          steps.push(step)
        }
        break
      }
      case 'plan':
        if (!Array.isArray(update.entries)) break
        plan = update.entries
        if (!planStep && plan.length) {
          planStep = { kind: 'plan' }
          steps.push(planStep)
        }
        if (planStep) planStep.entries = plan
        break
      case 'available_commands_update':
        commands = update.availableCommands
        break
      case 'usage_update':
        usage = update
        break
    }
  }
  const cleanSteps = steps
    .map(step => step.kind === 'thought' ? { kind: 'thought', text: step.text.trim() } : step)
    .filter(step => (step.kind !== 'thought' || step.text) && (step.kind !== 'plan' || step.entries.length))
  return { thought, plan, commands, usage, tools: [...tools.values()], steps: cleanSteps }
}

function schemaChoices(schema) {
  const list = Array.isArray(schema?.oneOf) ? schema.oneOf
    : Array.isArray(schema?.anyOf) ? schema.anyOf
    : Array.isArray(schema?.enum) ? schema.enum.map(value => ({ const: value, title: String(value) }))
    : []
  return list
    .filter(item => item && Object.hasOwn(item, 'const') && item.const !== undefined)
    .map(item => ({
      value: String(item.const),
      label: String(item.title ?? item.const),
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      ...(typeof item.preview === 'string' && item.preview ? { preview: item.preview } : {}),
    }))
}

export function elicitationQuestions(requestedSchema) {
  const properties = requestedSchema?.properties && typeof requestedSchema.properties === 'object' && !Array.isArray(requestedSchema.properties)
    ? requestedSchema.properties : {}
  const required = new Set(Array.isArray(requestedSchema?.required) ? requestedSchema.required : [])
  const consumed = new Set()
  const fields = []
  for (const [key, prop] of Object.entries(properties)) {
    if (consumed.has(key) || !prop || typeof prop !== 'object') continue
    const otherKey = `${key}_other`
    const otherProp = Object.hasOwn(properties, otherKey) && properties[otherKey] && typeof properties[otherKey] === 'object'
      && properties[otherKey].type === 'string' && !schemaChoices(properties[otherKey]).length
      ? properties[otherKey]
      : null
    if (otherProp) consumed.add(otherKey)
    const itemChoices = prop.type === 'array' ? schemaChoices(prop.items) : []
    const singleChoices = prop.type !== 'array' ? schemaChoices(prop) : []
    const kind = prop.type === 'array' && itemChoices.length ? 'multi'
      : singleChoices.length ? 'single'
      : prop.type === 'boolean' ? 'boolean'
      : prop.type === 'number' || prop.type === 'integer' ? 'number'
      : 'text'
    const choices = kind === 'multi' ? itemChoices : singleChoices
    const title = String(prop.title || prop.description || key)
    const description = prop.title && prop.description && prop.description !== prop.title ? String(prop.description) : ''
    const header = typeof prop.header === 'string' && prop.header ? prop.header : ''
    fields.push({
      key,
      ...(header ? { header } : {}),
      ...(otherProp ? {
        otherKey,
        otherTitle: String(otherProp.title || ''),
        otherDescription: String(otherProp.description || ''),
      } : {}),
      kind,
      title,
      description,
      required: required.has(key),
      choices,
      integer: prop.type === 'integer',
      ...(prop.format === 'password' ? { secret: true } : {}),
      ...(Object.hasOwn(prop, 'default') ? { defaultValue: prop.default } : {}),
    })
  }
  return fields
}

export function buildElicitationContent(questions, values = {}) {
  const content = {}
  let valid = true
  for (const q of questions) {
    const raw = values[q.key]
    if (q.kind === 'multi') {
      const selected = Array.isArray(raw) ? raw.filter(item => typeof item === 'string' && item.length > 0) : []
      if (selected.length) content[q.key] = selected
    } else if (q.kind === 'single') {
      if (typeof raw === 'string' && raw.length > 0) content[q.key] = raw
    } else if (q.kind === 'boolean') {
      if (typeof raw === 'boolean') content[q.key] = raw
    } else if (q.kind === 'number') {
      if (raw !== '' && raw !== undefined && raw !== null) {
        const num = Number(raw)
        if (Number.isFinite(num) && (!q.integer || Number.isInteger(num))) content[q.key] = num
      }
    } else if (typeof raw === 'string' && raw.trim().length > 0) {
      content[q.key] = raw.trim()
    }
    const otherRaw = q.otherKey ? values[q.otherKey] : undefined
    if (q.otherKey && typeof otherRaw === 'string' && otherRaw.trim().length > 0) {
      content[q.otherKey] = otherRaw.trim()
    }
    if (q.required) {
      const hasPrimary = q.kind === 'multi' ? Array.isArray(content[q.key]) && content[q.key].length > 0 : Object.hasOwn(content, q.key)
      const hasOther = q.otherKey ? Object.hasOwn(content, q.otherKey) : false
      if (!hasPrimary && !hasOther) valid = false
    }
  }
  return { content, valid }
}

export function resolvePreviewChoice(q, selectedValue, explicitValue) {
  const choices = Array.isArray(q?.choices) ? q.choices : []
  if (explicitValue) {
    const matched = choices.find(choice => choice.value === explicitValue && choice.preview)
    if (matched) return matched
  }
  if (Array.isArray(selectedValue)) {
    for (let i = selectedValue.length - 1; i >= 0; i--) {
      const matched = choices.find(choice => choice.preview && choice.value === selectedValue[i])
      if (matched) return matched
    }
  } else if (typeof selectedValue === 'string' && selectedValue) {
    const matched = choices.find(choice => choice.value === selectedValue && choice.preview)
    if (matched) return matched
  }
  return choices.find(choice => choice.preview) ?? null
}

export function nativeApprovalDetail(pending, locale) {
  const display = pending?.displayReason
  if (display && typeof display === 'object') {
    const lang = (locale || (typeof document !== 'undefined' ? document.documentElement?.lang : '') || 'en').toLowerCase()
    const base = lang.split(/[-_]/)[0]
    if (typeof display[lang] === 'string' && display[lang]) return display[lang]
    if (base && typeof display[base] === 'string' && display[base]) return display[base]
    if (typeof display.en === 'string' && display.en) return display.en
    const first = Object.values(display).find(value => typeof value === 'string' && value)
    if (first) return first
  }
  return typeof pending?.reason === 'string' ? pending.reason : ''
}

export function nativeQuestionsToSchema(questions) {
  const properties = {}
  const required = []
  if (!Array.isArray(questions)) return { type: 'object', properties, required }
  // Index-based fields keep host IDs out of the form and its reserved _other suffix.
  questions.forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    const key = `question_${index + 1}`
    const options = Array.isArray(item.options) ? item.options.filter(opt => opt && typeof opt.label === 'string' && opt.label) : []
    const meta = {
      title: String(item.question || item.id || key),
      ...(typeof item.header === 'string' && item.header ? { header: item.header } : {}),
      ...(typeof item.detail === 'string' && item.detail ? { description: item.detail } : {}),
    }
    if (options.length > 0) {
      const oneOf = options.map(opt => ({
        const: opt.label,
        title: opt.label,
        ...(typeof opt.description === 'string' && opt.description ? { description: opt.description } : {}),
      }))
      properties[key] = item.multiSelect
        ? { type: 'array', ...meta, items: { oneOf } }
        : { type: 'string', ...meta, oneOf }
      if (item.intent?.kind !== 'plan-review') {
        properties[`${key}_other`] = { type: 'string', title: 'Other' }
      }
    } else {
      properties[key] = { type: 'string', ...meta }
    }
    required.push(key)
  })
  return { type: 'object', properties, required }
}

export function schemaContentToNativeQuestionAnswer(questions, content) {
  const answers = []
  if (!Array.isArray(questions)) return { answers }
  questions.forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    const key = `question_${index + 1}`
    const id = item.id ?? key
    const options = Array.isArray(item.options) ? item.options : []
    const raw = content?.[key]
    const custom = typeof content?.[`${key}_other`] === 'string' ? content[`${key}_other`].trim() : ''
    if (options.length > 0) {
      const selected = item.multiSelect
        ? (Array.isArray(raw) ? raw.map(String) : [])
        : (typeof raw === 'string' && raw ? [raw] : [])
      answers.push({
        id,
        selected: !custom || item.multiSelect ? selected : [],
        ...(custom ? { custom } : {}),
      })
    } else {
      const text = typeof raw === 'string' ? raw.trim() : ''
      answers.push({
        id,
        selected: [],
        ...(text ? { custom: text } : {}),
      })
    }
  })
  return { answers }
}

export function canUseNativeQuestionComposer(questions) {
  return Array.isArray(questions) && questions.length > 0 &&
    questions.every(q => !q.secret && !q.choices?.some(choice => choice.preview) &&
      (q.kind === 'single' || q.kind === 'multi' || q.kind === 'text'))
}

export function toNativeQuestionItems(questions) {
  return questions.map(q => ({
    id: q.key,
    question: q.title,
    ...(q.header ? { header: q.header } : {}),
    ...(q.description ? { detail: q.description } : {}),
    ...(q.kind === 'multi' ? { multiSelect: true } : {}),
    ...(q.choices.length ? {
      options: q.choices.map(choice => ({
        label: choice.label,
        ...(choice.description ? { description: choice.description } : {}),
      })),
    } : {}),
  }))
}

export function fromNativeQuestionAnswer(questions, answer) {
  const content = {}
  const entries = Array.isArray(answer?.answers) ? answer.answers : []
  for (const entry of entries) {
    const q = questions.find(item => item.key === entry?.id)
    if (!q) continue
    const selectedLabels = Array.isArray(entry.selected) ? entry.selected : []
    const mapped = selectedLabels
      .map(label => q.choices.find(choice => choice.label === label)?.value ?? label)
      .filter(value => typeof value === 'string' && value.length > 0)
    if (q.kind === 'multi') {
      if (mapped.length) content[q.key] = mapped
    } else if (q.kind === 'single') {
      if (mapped.length) content[q.key] = mapped[0]
    }
    const custom = typeof entry.custom === 'string' ? entry.custom.trim() : ''
    if (custom) {
      if (q.otherKey) content[q.otherKey] = custom
      else if (q.kind === 'text') content[q.key] = custom
      else if (q.kind === 'multi') content[q.key] = [...(content[q.key] ?? []), custom]
      else content[q.key] = custom
    }
  }
  return content
}

export function stripClientHandoffEnvelope(text) {
  if (typeof text !== 'string') return ''
  const trimmed = text.trimStart()
  if (!trimmed.startsWith('<conversation_handoff>')) return text
  const endIdx = trimmed.indexOf('</conversation_handoff>')
  if (endIdx < 0) return text
  return trimmed.slice(endIdx + '</conversation_handoff>'.length).replace(/^\s+/, '')
}

async function handoffJson(url, payload, signal) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(data.error || data.message || `Request failed (${response.status})`)
    error.status = response.status
    if (typeof data.code === 'string') error.code = data.code
    throw error
  }
  return data
}

export function previewHandoff(payload, signal) {
  return handoffJson('/api/direct-chat/handoff/preview', payload, signal)
}

export function createHandoff(payload, signal) {
  return handoffJson('/api/direct-chat/handoff/create', payload, signal)
}

export function attachNativeHandoff(payload, signal) {
  return handoffJson('/api/direct-chat/handoff/native/attach', payload, signal)
}

export function clearNativeHandoff(sessionId) {
  return handoffJson('/api/direct-chat/handoff/native/clear', { sessionId })
}

export function clearDirectHandoff(sessionId) {
  return handoffJson(`${sessionsUrl}/${encodeURIComponent(sessionId)}/clear-handoff`, {})
}

export async function getHandoffContext(handoffId, signal) {
  const response = await fetch(`/api/direct-chat/handoff/context/${encodeURIComponent(handoffId)}`, {
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(data.error || data.message || `Request failed (${response.status})`)
    error.status = response.status
    throw error
  }
  return data
}

export function createDirectStatusStore() {
  const listeners = new Set()
  let completedSeq = 0
  let snapshot = { list: [], byId: new Map(), lastCompleted: null, nativeHandoffs: { pending: {}, links: {} } }
  let source = null
  let retryTimer = null
  const publish = (list, completed, nativeHandoffs) => {
    const rows = Array.isArray(list) ? list : snapshot.list
    const lastCompleted = completed?.id
      ? { id: completed.id, at: completed.at || 0, seq: ++completedSeq }
      : snapshot.lastCompleted
    const nextNative = nativeHandoffs && typeof nativeHandoffs === 'object'
      ? {
          pending: nativeHandoffs.pending && typeof nativeHandoffs.pending === 'object' ? nativeHandoffs.pending : {},
          links: nativeHandoffs.links && typeof nativeHandoffs.links === 'object' ? nativeHandoffs.links : {},
        }
      : snapshot.nativeHandoffs
    snapshot = {
      list: rows,
      byId: new Map(rows.map(item => [item.id, item])),
      lastCompleted,
      nativeHandoffs: nextNative,
    }
    for (const listener of listeners) listener()
  }
  const connect = () => {
    if (typeof EventSource !== 'function' || source) return
    const es = new EventSource('/api/direct-chat/status')
    source = es
    es.onmessage = ({ data }) => {
      try {
        const parsed = JSON.parse(data)
        publish(parsed?.sessions, parsed?.completed, parsed?.nativeHandoffs)
      } catch {}
    }
    es.onerror = () => {
      es.close()
      if (source === es) source = null
      if (listeners.size && !retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null
          if (listeners.size) connect()
        }, 3000)
      }
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      connect()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          clearTimeout(retryTimer)
          retryTimer = null
          source?.close()
          source = null
        }
      }
    },
    setNativePending(sessionId, entry) {
      if (!sessionId) return
      const nextPending = { ...(snapshot.nativeHandoffs?.pending || {}) }
      if (entry) nextPending[sessionId] = { ...entry, targetSessionId: sessionId }
      else delete nextPending[sessionId]
      publish(undefined, undefined, {
        pending: nextPending,
        links: snapshot.nativeHandoffs?.links || {},
      })
    },
    async refreshNativeHandoffs() {
      try {
        const response = await fetch('/api/direct-chat/handoff/native', { credentials: 'same-origin' })
        if (!response.ok) return
        const data = await response.json()
        publish(undefined, undefined, data)
      } catch {}
    },
    ack(id) {
      const isTerminalUnread = state => state === 'done' || state === 'error'
      if (id) {
        const next = snapshot.list.filter(item => !(item.id === id && isTerminalUnread(item.state)))
        if (next.length !== snapshot.list.length) publish(next)
      } else {
        const next = snapshot.list.filter(item => !isTerminalUnread(item.state))
        if (next.length !== snapshot.list.length) publish(next)
      }
      return fetch('/api/direct-chat/status/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(id ? { id } : {}),
      }).catch(() => {})
    },
  }
}
