import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'
import type { BrowserContext, Locator, Request, Response } from 'playwright'
import { checkAgentSwitch } from './agent-switch-browser.mts'
import {
  cliReply, holdPrompt, holdReply, nativeDeliveryReply, nativeReply, nativeSeed, startNativeHandoffProvider, userTexts,
  sendPrompt, toolReply, type ModelMessage,
} from './native-handoff-provider.ts'

export { startNativeHandoffProvider }

type Receipt = { engine: string; sessionId: string; deliveryId: string }
type HostMessage = {
  id: string; role: string; content: { type: string; text: string }[]
  source?: { rpcId?: string; directChatHandoff?: { targetSessionId: string; source: { id: string; engine: string; title?: string } } }
}
type HostEvent = {
  seq: number; type: string
  data?: Partial<HostMessage> & { message?: HostMessage; inserted?: HostMessage[] }
}
type CliSession = {
  id: string; busy: boolean; queue: unknown[]
  messages: { role: string; text: string; manualHandoff?: { deliveryId: string } }[]
  manualHandoffs?: { deliveryId: string; source: { id: string; engine: string }; nativeMessage?: { seq: number; messageId: string } }[]
}
type Options = {
  context: BrowserContext; address: string; home: string; dsh: string
  requests: { messages: ModelMessage[] }[]
  nativeProvider: Awaited<ReturnType<typeof startNativeHandoffProvider>>
}

async function waitFor<T>(label: string, probe: () => Promise<T | undefined>, details?: () => Promise<string>): Promise<T> {
  const deadline = Date.now() + 25000
  do {
    const result = await probe()
    if (result !== undefined) return result
    await delay(100)
  } while (Date.now() < deadline)
  throw Error(`Timed out waiting for ${label}${details ? ` (${await details()})` : ''}`)
}

async function readNativeLog(root: string, id: string): Promise<HostEvent[]> {
  assert.match(id, /^session-[\da-f-]+$/)
  const paths = (await readdir(root, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })).filter(path => basename(dirname(path)) === id && /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(basename(path)))
  if (!paths.length) return []
  assert.equal(paths.length, 1, 'Expected one persisted log for the fixture native session')
  const path = paths[0]!
  const bytes = await readFile(join(root, path))
  let text: string
  try { text = (path.endsWith('.zstd') ? zstdDecompressSync(bytes) : bytes).toString('utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ZSTD_error_srcSize_wrong') return [] // Append in flight.
    throw error
  }
  // Do not parse an append until its terminating newline is visible.
  const [header, ...rows] = text.split('\n').slice(0, -1)
  if (!header) return []
  assert.equal((JSON.parse(header) as { id: string }).id, id)
  return rows.map(row => JSON.parse(row) as HostEvent)
}

const messageText = (message: Partial<HostMessage> | undefined) => message?.content?.filter(b => b.type === 'text').map(b => b.text).join('')
const isDelivery = (req: Request) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/direct-chat/handoff/message'

async function accepted(response: Response, sessionId: string, engine: string): Promise<Receipt> {
  assert.equal(response.status(), 202, `Expected delivery to ${engine} to be accepted`)
  const receipt = await response.json() as Receipt
  assert.deepEqual(Object.keys(receipt).sort(), ['deliveryId', 'engine', 'sessionId'])
  assert.equal(receipt.sessionId, sessionId)
  assert.equal(receipt.engine, engine)
  assert.ok(receipt.deliveryId)
  return receipt
}

export async function checkNativeMessageHandoff({ context, address, home, dsh, requests, nativeProvider }: Options) {
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  await page.setViewportSize({ width: 1280, height: 800 })
  // The isolated namespace has only loopback; the native feed pauses while Chromium reports offline.
  await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { get: () => true }))
  const button = (scope: typeof page | Locator, name: string | RegExp) => scope.getByRole('button', { name, exact: true })
  const intro = button(page.getByRole('dialog'), '继续')
  await page.addLocatorHandler(intro, () => intro.click())
  try {
    await page.goto(address)
    const request = async <T>(path: string, data?: object): Promise<T> => {
      const res = await context.request.fetch(new URL(path, address).href,
        { timeout: 20000, ...(data ? { method: 'POST', data } : {}) })
      assert.ok(res.ok(), `${path} returned ${res.status()}`)
      return await res.json() as T
    }
    async function rpc<T>(method: string, args: object): Promise<T> {
      const { result } = await request<{ result: { ok: true; value: T } | { ok: false; error: { code: string } } }>(`/api/${method}`,
        { type: 'client-request', rpcId: randomUUID(), method, payload: { args } })
      if (!result.ok) throw Error(`${method} failed: ${result.error.code}`)
      return result.value
    }
    const api = <T>(path: string, data?: object) => request<T>(`/api/direct-chat${path}`, data)
    const nativeCwd = join(home, 'native-handoff-host')
    const cliCwd = join(home, 'native-handoff-cli')
    await Promise.all([mkdir(nativeCwd), mkdir(cliCwd)])
    await mkdir(join(nativeCwd,'briefs'))
    const { workspace } = await rpc<{ workspace: { workspaceId: string } }>('workspace/create', { request: { path: nativeCwd } })
    assert.ok(workspace.workspaceId, 'Expected the host to register the native fixture workspace')
    const { sessionId: nativeId } = await rpc<{ sessionId: string }>('session/create', { request: { workspaceId: workspace.workspaceId } })
    const promptNative = (text: string) => rpc<{ accepted: boolean }>('session/prompt', { request: {
      requestId: randomUUID(), sessionId: nativeId, mode: 'queue', content: [{ type: 'text', text }],
    } })
    const { id: cliId } = await api<{ id: string }>('/sessions', { engine: 'claude', profileId: 'api', cwd: cliCwd })
    const cliState = () => api<CliSession>(`/sessions/${cliId}`)
    const cliSeed = 'CLI_HANDOFF_SEED_PRIVATE'
    const nativeLog = () => readNativeLog(join(dsh, 'sessions'), nativeId)
    const nativeTurn = (text: string) => waitFor(`completed native turn: ${text}`, async () => {
      const log = await nativeLog()
      const reply = log.find(row => row.type === 'assistant/message' && messageText(row.data?.message) === text)
      if (reply && log.some(row => row.type === 'turn/end' && row.seq > reply.seq)) return reply
    }, async () => `model calls: ${nativeProvider.inputs.length}; exact seed inputs: ${nativeProvider.inputs.filter(call => userTexts(call).includes(nativeSeed)).length}; recent events: ${(await nativeLog()).slice(-8).map(row => row.type).join(', ')}`)
    const [seeded] = await Promise.all([promptNative(nativeSeed), api(`/sessions/${cliId}/prompt`, { text: cliSeed })])
    assert.equal(seeded.accepted, true)
    const original = await nativeTurn(nativeReply)
    await waitFor('settled registered CLI fixture', async () => {
      const state = await cliState()
      if (!state.busy && state.messages.some(m => m.role === 'assistant' && m.text === cliReply)) return state
    })

    const nativeWorkspace = page.locator('[data-row-key^="workspace:"]').filter({ hasText: basename(nativeCwd) })
    await nativeWorkspace.waitFor()
    if (await nativeWorkspace.getAttribute('aria-expanded') === 'false') await nativeWorkspace.click()
    const nativeRow = page.locator(`[data-row-key="session:${nativeId}"]`)
    await nativeRow.click()
    await nativeRow.and(page.locator('[aria-selected="true"]')).waitFor()
    await page.getByText(nativeReply, { exact: true }).waitFor()
    await checkAgentSwitch(page,'host')
    if (process.env.THEME_SCREENSHOT_DIR) {
      const skin = process.env.EVA_THEME_DIR ? 'eva' : 'native'
      if (skin === 'eva') await page.locator('html[data-eva-magi] .eva-corner-stack').waitFor({ state: 'attached' })
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 800 })
        await page.getByText(nativeReply, { exact: true }).waitFor()
        await page.screenshot({ animations: 'disabled', path: join(process.env.THEME_SCREENSHOT_DIR, `host-${skin}-${width}.png`) })
        await page.emulateMedia({ colorScheme: 'dark' })
        await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
        await page.screenshot({ animations: 'disabled', path: join(process.env.THEME_SCREENSHOT_DIR, `host-${skin}-${width}-dark.png`) })
        await checkAgentSwitch(page,`host-${skin}-${width}-dark`)
        await page.emulateMedia({ colorScheme: null })
        await page.waitForFunction(() => !document.body.hasAttribute('data-ds-dark-theme'))
      }
    }
    const sendLabel = /^发送到会话[.…]*$/
    const dialog = page.getByRole('dialog', { name: sendLabel })
    const submit = (label = '发送消息') => Promise.all([
      page.waitForResponse(res => isDelivery(res.request())), button(dialog, label).click(),
    ]).then(([res]) => res)
    const target = (id: string) => dialog.locator(`input[type="radio"][value=${JSON.stringify(id)}]`)
    const choose = async (id: string, query: string, text: string) => {
      assert.equal(await dialog.locator('pre').textContent(), text)
      await dialog.getByRole('searchbox', { name: '搜索目标会话' }).fill(query)
      await target(id).check()
    }
    const nativeComposer = page.locator('[data-input-scroll] [contenteditable="true"]')
    const nativeDraft = 'NATIVE_HANDOFF_UNSENT_DRAFT'
    await nativeComposer.fill(nativeDraft)
    // The plugin action must be inside the host assistant icon row, not merely anywhere in the page.
    const nativeAction = button(page.locator('[data-turn-tail] [data-clock="end"]'), sendLabel)
    await nativeAction.click()
    await choose(cliId, basename(cliCwd), nativeReply)
    const scope = dialog.getByRole('combobox',{name:'发送范围'})
    await scope.selectOption('agent')
    const drafted = page.waitForResponse(response=>response.url().endsWith('/handoff/message/draft'))
    await button(dialog,'预览整理结果').click()
    assert.equal((await drafted).status(),200)
    await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('.dchat-manual-preview textarea')?.value==='Native fixture response.')
    const sourcePrompt = userTexts(nativeProvider.inputs.at(-1)!).join('\n')
    assert.ok(sourcePrompt.includes(nativeReply) && sourcePrompt.includes(nativeSeed))
    assert.ok(!sourcePrompt.includes(nativeDraft) && !sourcePrompt.includes(cliSeed))
    await scope.selectOption('final')
    const outboundResponse = await submit()
    const outbound = await accepted(outboundResponse, cliId, 'claude')
    const nativeMessage = { seq: original.seq, messageId: original.data?.message?.id }
    assert.ok(nativeMessage.messageId)
    const outPayload = outboundResponse.request().postDataJSON() as Record<string, unknown>
    assert.deepEqual(outPayload.nativeMessage, nativeMessage)
    assert.equal(outPayload.sourceSessionId, nativeId)
    assert.equal(outPayload.text, nativeReply)
    assert.equal(outPayload.role, 'assistant')
    assert.equal('messageIndex' in outPayload, false)
    assert.equal(await nativeComposer.innerText(), nativeDraft)
    const delivered = await waitFor('saved CLI user message and completed CLI turn', async () => {
      const state = await cliState()
      if (!state.busy && state.messages.filter(m => m.role === 'assistant' && m.text === cliReply).length === 2) return state
    })
    const cliUsers = delivered.messages.filter(m => m.role === 'user')
    assert.deepEqual(cliUsers.map(m => m.text), [cliSeed, nativeReply])
    assert.deepEqual(cliUsers[1]?.manualHandoff, { deliveryId: outbound.deliveryId })
    const cliReceipt = delivered.manualHandoffs?.find(entry => entry.deliveryId === outbound.deliveryId)
    assert.equal(cliReceipt?.source.id, nativeId)
    assert.equal(cliReceipt?.source.engine, 'native')
    assert.deepEqual(cliReceipt.nativeMessage, nativeMessage)
    const cliCalls = requests.filter(call => userTexts(call.messages).includes(nativeReply))
    assert.equal(cliCalls.length, 1)
    assert.ok(userTexts(cliCalls[0]!.messages).includes(cliSeed), 'Registered CLI target must retain its existing context')
    assert.ok(cliCalls.every(call => !JSON.stringify(call.messages).includes(nativeSeed) && !JSON.stringify(call.messages).includes(nativeDraft)))
    console.log('Native host assistant slot -> existing Claude CLI: saved receipt and fixture model request confirmed.')

    await button(dialog, '打开目标会话').click()
    await dialog.waitFor({ state: 'hidden' })
    const cliComposer = page.locator('textarea[data-composer-input]')
    const cliDraft = 'CLI_HANDOFF_UNSENT_DRAFT'
    await cliComposer.fill(cliDraft)
    const cliAssistant = page.locator('article.dchat-message[data-role="assistant"]').filter({ hasText: cliReply }).last()
    await button(cliAssistant.getByRole('group', { name: '消息操作' }), sendLabel).click()
    await choose(`native:${nativeId}`, basename(nativeCwd), cliReply)

    // Hold a real native model turn after selection so rejection comes from the host, not from a picker filter.
    assert.equal((await promptNative(holdPrompt)).accepted, true)
    await Promise.race([nativeProvider.held, delay(20000, undefined, { ref: false }).then(() => { throw Error('Native busy fixture never reached the model') })])
    const rejected = await submit()
    assert.equal(rejected.status(), 409)
    assert.equal((await rejected.json() as { code: string }).code, 'handoff_target_busy')
    await dialog.getByRole('alert').filter({ hasText: /未发送/ }).waitFor()
    assert.equal(await target(`native:${nativeId}`).isChecked(), true)
    const retryPayload = rejected.request().postDataJSON() as Record<string, unknown>
    const inboxMessages = (log: HostEvent[]) => log.filter(row => row.type === 'agent/inbox/spliced').flatMap(row => row.data?.inserted ?? [])
    assert.ok(!inboxMessages(await nativeLog()).some(m => messageText(m) === cliReply), 'Busy rejection must not queue the delivery')
    nativeProvider.release()
    await nativeTurn(holdReply)
    assert.ok(nativeProvider.inputs.every(input => !userTexts(input).includes(cliReply)), 'Busy attempt must not reach the model')

    const inboundResponse = await submit('重试发送')
    const inbound = await accepted(inboundResponse, nativeId, 'native')
    assert.notEqual(inbound.deliveryId, outbound.deliveryId)
    assert.deepEqual(inboundResponse.request().postDataJSON(), retryPayload)
    assert.equal(retryPayload.sourceSessionId, cliId)
    assert.equal(retryPayload.targetSessionId, nativeId)
    assert.equal(retryPayload.targetEngine, 'native')
    assert.equal(retryPayload.targetCwd, nativeCwd)
    assert.equal(retryPayload.text, cliReply)
    assert.equal('newSession' in retryPayload, false)
    assert.equal(await cliComposer.inputValue(), cliDraft)
    await nativeTurn(nativeDeliveryReply)
    const log = await nativeLog()
    const inserts = inboxMessages(log).filter(m => messageText(m) === cliReply)
    assert.equal(inserts.length, 1)
    assert.equal(inserts[0]?.id, inbound.deliveryId)
    assert.equal(inserts[0]?.source?.rpcId, retryPayload.requestId)
    assert.equal(inserts[0]?.source?.directChatHandoff?.targetSessionId, nativeId)
    const origin = inserts[0]?.source?.directChatHandoff?.source
    assert.equal(origin?.id, cliId)
    assert.equal(origin?.engine, 'claude')
    assert.ok(origin?.title)
    const consumed = log.filter(row => row.type === 'user/message' && messageText(row.data) === cliReply)
    assert.equal(consumed.length, 1)
    assert.equal(consumed[0]?.data?.id, inbound.deliveryId)
    const nativeCalls = nativeProvider.inputs.filter(input => userTexts(input).includes(cliReply))
    assert.equal(nativeCalls.length, 1)
    assert.ok(userTexts(nativeCalls[0]!).includes(nativeSeed), 'Native delivery must use the existing conversation')
    assert.ok(nativeCalls.every(call => !JSON.stringify(call).includes(cliSeed) && !JSON.stringify(call).includes(cliDraft)))
    await button(dialog, '打开目标会话').click()
    await dialog.waitFor({ state: 'hidden' })
    await nativeRow.and(page.locator('[aria-selected="true"]')).waitFor()
    await page.getByText(cliReply, { exact: true }).waitFor()
    await page.locator('.dchat-manual-message-meta').getByTitle(origin.title, { exact: true }).waitFor()
    await page.getByText(nativeDeliveryReply, { exact: true }).waitFor()
    console.log('Claude CLI -> existing native: busy rejected without queueing; retry receipt, transcript, and fixture model request confirmed.')
    await nativeComposer.fill(`${sendPrompt} `)
    await nativeComposer.press('End')
    await page.keyboard.insertText('@')
    const recipient = page.getByRole('option').filter({hasText:'Claude Code ·'}).filter({hasText:`/${basename(cliCwd)} ·`})
    await page.getByRole('option').filter({hasText:'briefs'}).waitFor({timeout:5000})
    await recipient.waitFor({timeout:5000})
    const options = await page.getByRole('option').allTextContents()
    assert.ok(options.findIndex(item=>item.includes('briefs')) < options.findIndex(item=>item.includes('Claude Code ·')))
    await page.keyboard.insertText('会话')
    await page.getByRole('option').filter({hasText:'briefs'}).waitFor({state:'hidden'})
    await recipient.hover()
    assert.equal(await recipient.evaluate(node=>getComputedStyle(node,'::after').content),'"Tab"')
    await page.setViewportSize({width:390,height:800})
    assert.equal(await recipient.evaluate(node=>{
      const [_,title,details]=node.children
      return details.getBoundingClientRect().top>=title.getBoundingClientRect().bottom && details.scrollWidth<=details.clientWidth
    }), true, 'Narrow native session details must fit below the title')
    if (process.env.HANDOFF_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',path:join(process.env.HANDOFF_SCREENSHOT_DIR,'native-recipient.png')})
    await page.setViewportSize({width:1280,height:800})
    await recipient.hover()
    await nativeComposer.press('Tab')
    assert.equal(await page.getByRole('dialog').count(),0)
    const addressed=(await nativeComposer.innerText()).trim()
    assert.ok(addressed.startsWith(`${sendPrompt} @会话「`) && addressed.endsWith(`」[${cliId}]`))
    assert.ok(!addressed.includes(cliSeed))
    await nativeComposer.press('Enter')
    const approval=page.locator('[data-chat-send="request"]')
    await approval.waitFor()
    assert.equal(await approval.locator('[data-chat-send-remember]').count(),0)
    assert.equal(await approval.locator('[data-chat-send-draft]').inputValue(),'Plan draft')
    await approval.locator(`[data-chat-send-target][value="${cliId}"]`).check()
    const reviewed='NATIVE_SEND_EDITED'
    await approval.locator('[data-chat-send-draft]').fill(reviewed)
    if (process.env.HANDOFF_SCREENSHOT_DIR) {
      for (const width of [390,1280]) {
        await page.setViewportSize({width,height:800})
        await approval.waitFor()
        await page.screenshot({animations:'disabled',path:join(process.env.HANDOFF_SCREENSHOT_DIR,`native-send-${width}.png`)})
      }
    }
    await approval.locator('[data-chat-send-action="send"]').click()
    await approval.waitFor({state:'hidden'})
    await nativeTurn(toolReply)
    const after = await cliState()
    assert.equal(after.messages.filter(m=>m.role==='user' && m.text===reviewed).length,1)
    assert.ok(!after.messages.some(m=>m.text==='Plan draft'))
    const sent=after.manualHandoffs?.at(-1)
    const event=(await nativeLog()).find(row=>row.type==='user/message' && messageText(row.data)===addressed)
    assert.ok(event)
    assert.equal(sent?.source.id,nativeId)
    assert.deepEqual(sent?.nativeMessage,{seq:event?.seq,messageId:event?.data?.id})
    const finalInput=JSON.stringify(nativeProvider.inputs.at(-1))
    assert.ok(finalInput.includes(cliSeed) && !finalInput.includes(cliCwd) && !finalInput.includes(cliDraft))
    console.log('Native send_to_session -> existing CLI: owner approval, edited text, original event and model receipt confirmed.')
  } finally {
    nativeProvider.release()
    await page.close()
  }
}
