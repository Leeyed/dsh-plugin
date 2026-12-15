import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserContext, Page } from 'playwright'
import { jsonObject, jsonRows, jsonString } from './browser-types.mts'
import { checkAgentSwitch, checkAgentThemes } from './agent-switch-browser.mts'

async function checkQueueLayout(page: Page, id: string) {
  const input = page.locator('.dchat-composer textarea')
  const dock = page.locator('[data-queue-dock]')
  const send = page.locator('.dchat-send[type=submit]')
  const failures: string[] = []
  const snapshot = async (queue: object[] = [], retry?: {detail:string}) => {
    await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('queue-fixture',{detail})),{queue,retry})
  }
  for (const width of [390,1280]) {
    await page.setViewportSize({width,height:800})
    await snapshot()
    await page.locator('.dchat-send[type=button]').waitFor({timeout:4000})
    const initial = await page.locator('.dchat-composer').boundingBox()
    assert.ok(initial)
    const check = async (stage:string) => {
      await dock.waitFor({timeout:4000})
      const layout = await dock.evaluate(node=>{
        const card = document.querySelector('.dchat-composer')!.getBoundingClientRect()
        const region = document.querySelector('.dchat-scroll-body')!
        const queue = node.getBoundingClientRect()
        return {x:card.x,width:card.width,inset:queue.x-card.x,overlap:queue.bottom-card.top,
          overflow:region.scrollWidth-region.clientWidth,outer:region.scrollHeight-region.clientHeight}
      })
      if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',path:join(process.env.THEME_SCREENSHOT_DIR,`queue-${width}-${stage}.png`)})
      if (Math.abs(layout.width-initial.width)>1 || Math.abs(layout.x-initial.x)>1 || layout.inset!==8 || layout.overlap!==3 || layout.overflow || layout.outer) {
        failures.push(`${width} ${stage}: ${JSON.stringify(layout)}`)
      }
    }
    const text = 'long-queued-message-'.repeat(50)
    const gate = Promise.withResolvers<void>()
    const request = page.waitForRequest(`**/sessions/${id}/prompt`,{timeout:5000})
    await page.route(`**/sessions/${id}/prompt`,async route=>{
      await gate.promise
      await route.fulfill({json:{}})
    },{times:1})
    await input.fill(text)
    await send.click()
    const data = jsonObject((await request).postDataJSON())
    const item = {id:'queue-one',clientRequestId:data.clientRequestId,text}
    try {
      assert.equal(data.delivery,'queue')
      await dock.locator('[data-submission-echo]').waitFor({timeout:4000})
      await check('pending')
      await snapshot([item])
    } finally { gate.resolve() }
    await dock.locator('[data-submission-echo]').waitFor({state:'detached'})
    await page.locator('.dchat-send[type=button]').waitFor({timeout:4000})
    await check('admitted')
    await snapshot([item,{id:'queue-two',text:'Second'}])
    await dock.locator('button[aria-expanded=false]').click()
    await check('expanded')
    if (width === 390) {
      await snapshot(Array.from({length:8},(_,i)=>({id:`queued-${i}`,text:`Queued message ${i}`})))
      await input.fill(text)
      await page.setViewportSize({width,height:380})
      await check('keyboard')
      const list = dock.locator('ul')
      assert.ok(await list.evaluate(node=>node.scrollHeight>node.clientHeight))
      await list.getByText('Queued message 7').scrollIntoViewIfNeeded()
      await list.getByText('Queued message 7').click({trial:true,timeout:3000})
      await send.click({trial:true,timeout:3000})
      const button = await send.boundingBox()
      if (!button || button.y+button.height>380 || await page.locator('.dchat-transcript-area').evaluate(el=>el.clientHeight===0)) {
        failures.push('Expanded queue displaced the transcript or send button')
      }
      await input.fill('')
    }
    await snapshot()
    await dock.waitFor({state:'detached'})
    await snapshot([],{detail:'Retry fixture'})
    const notice = page.locator('.dchat-retry')
    await notice.waitFor({timeout:4000})
    const overlap = await notice.evaluate(el=>document.querySelector('.dchat-transcript')!.getBoundingClientRect().bottom-el.getBoundingClientRect().top)
    if (overlap>0) failures.push(`Transcript overlaps retry text by ${overlap}px`)
    await snapshot()
    await notice.waitFor({state:'detached'})
  }
  assert.deepEqual(failures,[])
  const steerSnapshot = {capabilities:{steer:true},queue:[]}
  const steerUpdate = (extra: object = {}) => page.evaluate(detail=>window.dispatchEvent(new CustomEvent('queue-fixture',{detail})),
    {...steerSnapshot,...extra})
  await steerUpdate()
  const gate = Promise.withResolvers<void>()
  const approvalGate = Promise.withResolvers<void>()
  const prompt = `**/sessions/${id}/prompt`
  const cancel = `**/sessions/${id}/cancel`
  const approve = `**/sessions/${id}/approve`
  const elicit = `**/sessions/${id}/elicit`
  const approval = page.getByRole('button',{name:'Allow fixture action',exact:true})
  const stop = page.locator('.dchat-send[type=button]')
  const waiting = page.locator('.dchat-message .dchat-status').filter({hasText:/确认|confirm/i})
  const permission = {toolCall:{toolCallId:'steer-approval',title:'Fixture permission'},options:[{optionId:'allow',name:'Allow fixture action'}]}
  const question = {id:'steer-question',mode:'form',message:'Fixture question',requestedSchema:{type:'object',required:['choice'],
    properties:{choice:{type:'string',title:'Choose a fixture',oneOf:[{const:'one',title:'First fixture'},{const:'two',title:'Second fixture'}]}}}}
  const plan = {id:'steer-plan',kind:'plan-review',message:'Fixture plan',planText:'## Fixture plan',requestedSchema:{type:'object',
    properties:{decision:{oneOf:[{const:'approve',title:'Approve fixture plan'},{const:'revise',title:'Revise fixture plan'}]}}}}
  let approvals = 0
  let prompts = 0
  await page.route(prompt,async route=>{
    prompts++
    await gate.promise
    await route.fulfill({status:409,json:{code:'steering_unconfirmed'}})
  })
  await page.route(cancel,route=>route.fulfill({json:{}}),{times:1})
  await page.route(approve,async route=>{
    approvals++
    await approvalGate.promise
    await route.fulfill({json:{id,busy:false,messages:[],permissions:[]}})
  })
  await page.route(elicit,route=>route.fulfill({json:{id,busy:false,messages:[],elicitations:[]}}),{times:2})
  try {
    await input.fill('Unconfirmed follow-up')
    const sent = page.waitForRequest(prompt,{timeout:5000})
    const steerKey = await send.getAttribute('aria-label') === '发给当前轮' ? 'Enter' : 'Control+Enter'
    await input.press(steerKey)
    assert.equal(jsonObject((await sent).postDataJSON()).delivery,'steer')
    await steerUpdate({permissions:[permission]})
    await approval.click({timeout:4000})
    await waiting.waitFor({timeout:4000})
    assert.match(await waiting.innerText(),/^(等待确认|Waiting for confirmation)$/)
    assert.equal(await approval.isDisabled(),true)
    await input.press(steerKey)
    const stopped = page.waitForRequest(cancel,{timeout:5000})
    await stop.click({timeout:4000})
    await stopped
    const approved = page.waitForResponse(approve,{timeout:5000})
    approvalGate.resolve()
    assert.deepEqual(jsonObject((await approved).request().postDataJSON()),{id:'steer-approval',option:'allow'})
    await stop.click({trial:true,timeout:4000})
    assert.equal(await waiting.isVisible(),true)
    assert.equal(await approval.isDisabled(),true)
    assert.equal(approvals,1)
    await steerUpdate({elicitations:[question]})
    await approval.waitFor({state:'detached',timeout:4000})
    const nativeQuestion = page.locator('div.dchat-native-question')
    await nativeQuestion.getByText('First fixture',{exact:true}).click({timeout:4000})
    const submit = nativeQuestion.getByRole('button',{name:/提交|Submit/i})
    assert.equal(await submit.count(),1,await nativeQuestion.ariaSnapshot())
    const answer = page.waitForResponse(elicit,{timeout:5000})
    await submit.click({timeout:4000})
    assert.deepEqual(jsonObject((await answer).request().postDataJSON()),{id:'steer-question',action:'accept',content:{choice:'one'}})
    await steerUpdate({elicitations:[plan]})
    await nativeQuestion.waitFor({state:'detached',timeout:4000})
    const planButton = page.getByRole('button',{name:'Approve fixture plan',exact:true})
    const planResponse = page.waitForResponse(elicit,{timeout:5000})
    await planButton.click({timeout:4000})
    assert.deepEqual(jsonObject((await planResponse).request().postDataJSON()),{id:'steer-plan',action:'accept',content:{decision:'approve'}})
    assert.equal(await planButton.isDisabled(),true)
    await steerUpdate()
    await planButton.waitFor({state:'detached',timeout:4000})
    assert.equal(await waiting.isVisible(),true)
    assert.equal(prompts,1)
  } finally { approvalGate.resolve(); gate.resolve() }
  await send.waitFor({timeout:4000})
  assert.equal(await input.inputValue(),'Unconfirmed follow-up')
}

export async function checkTurnFooter({ context, address, home, agentTheme }: { context: BrowserContext; address: string; home: string; agentTheme?: string }) {
  const bootstrap = await context.newPage()
  await bootstrap.goto(address)
  await bootstrap.close()
  const api = async (path: string, data?: object) => {
    const response = await context.request.fetch(new URL(`/api/direct-chat${path}`, address).href,
      data ? { method: 'POST', data } : undefined)
    assert.equal(response.ok(), true, `${path}: ${response.status()}`)
    return jsonObject(await response.json())
  }
  const id = jsonString((await api('/sessions', { engine: 'claude', profileId: 'api', cwd: home })).id)
  const path = `/sessions/${id}`
  for (let i = 1; i <= 2; i++) {
    await api(`${path}/prompt`, { text: `Footer fixture ${i}` })
    const deadline = Date.now() + 20000
    for (;;) {
      const session = await api(path)
      if (!session.busy) {
        assert.equal(jsonRows(session.messages).filter(row => row.turnUsage).length, i)
        break
      }
      assert.ok(Date.now() < deadline, 'Fixture prompt timed out')
      await delay(100)
    }
  }
  const messages = jsonRows((await api(path)).messages)
  const { completedAt, timestamp } = messages[1]
  assert.ok(typeof completedAt === 'number' && typeof timestamp === 'number' && completedAt >= timestamp)
  const page = await context.newPage()
  await page.clock.setFixedTime(completedAt + 2 * 86400000)
  await page.addInitScript(sessionId => {
    localStorage.setItem('dsh-direct-chat.active-session', sessionId)
    localStorage.setItem('dsh-direct-chat.active-panel', '1')
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url,init)
        if (!this.url.includes(`/sessions/${sessionId}/events`)) return
        this.addEventListener('message',event=>{
          const frame = JSON.parse(event.data)
          window.addEventListener('queue-fixture', e=>{
            const data = {...frame.data,busy:true,capabilities:{steer:false},...(e as CustomEvent).detail}
            this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'snapshot',data})}))
          })
        },{once:true})
      }
    }
  }, id)
  const intro = page.getByRole('dialog').getByRole('button', { name: '继续', exact: true })
  await page.addLocatorHandler(intro, () => intro.click())
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(address)
  if (agentTheme) {
    await page.locator('article.dchat-message[data-message-index="3"]').waitFor()
    await checkAgentThemes(page,agentTheme)
    await page.close()
    return
  }
  const row = (i: number) => page.locator(`article.dchat-message[data-message-index="${i}"]`)
  const priorBranch = row(1).getByRole('button', { name: '在新对话中分支' })
  const tipBranch = row(3).getByRole('button', { name: '在新对话中分支' })
  await priorBranch.waitFor()
  const meter = page.locator('[data-dchat-stat="context"] button')
  const details = page.locator('[data-stat-panel="context"]')
  let contextRequests = 0
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith(`${path}/context`)) contextRequests++
  })
  await meter.hover({timeout:5000})
  await delay(500)
  assert.equal(await details.isVisible(), false)
  assert.equal(contextRequests, 0)
  await page.getByRole('tooltip').filter({hasText:await meter.getAttribute('aria-label') ?? ''}).waitFor({timeout:3000})
  if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',path:join(process.env.THEME_SCREENSHOT_DIR,'context-hover.png')})
  await meter.click()
  await details.waitFor({timeout:3000})
  await page.keyboard.press('Escape')
  await details.waitFor({state:'hidden'})
  assert.equal(await priorBranch.isDisabled(), true)
  assert.equal(await priorBranch.evaluate(button => document.getElementById(button.getAttribute('aria-describedby') ?? '')?.textContent),
    '这是较早的回复，仅能从最新的已完成回复分支。')
  assert.equal(await tipBranch.isEnabled(), true)
  const forks: unknown[] = []
  await page.route('**/sessions/*/fork', async route => {
    forks.push(route.request().postDataJSON())
    await route.fulfill({ status: 409, json: { code: 'fork_tail_changed' } })
  })
  await priorBranch.focus()
  await priorBranch.press('Enter')
  assert.deepEqual(forks, [])
  const expected = await page.evaluate(time => {
    const d = new Date(time)
    const clock = [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
    const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}年`
    return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${clock}`
  }, completedAt)
  assert.equal(await row(1).getByText(expected, { exact: true }).count(), 1)
  const usage = row(1).getByRole('button', { name: '用量 16 tok' })
  await usage.click()
  const dialog = page.getByRole('dialog', { name: '本轮用量' })
  await dialog.waitFor()
  assert.equal(await dialog.getByText('12 tok', { exact: true }).count(), 1)
  assert.equal(await dialog.locator('dd').filter({ hasText: /^4 tok/ }).count(), 1)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  const eva = Boolean(process.env.EVA_THEME_DIR)
  if (eva) await page.locator('html[data-eva-magi] .eva-corner-stack').waitFor({state:'attached',timeout:6000})
  const input = page.locator('.dchat-composer textarea[data-composer-input]')
  const send = page.locator('button.dchat-send[type="submit"]')
  const side = page.getByRole('dialog',{name:'旁问'})
  await input.fill('/btw')
  await page.getByRole('option').filter({hasText:'旁问'}).filter({hasText:'btw'}).click({timeout:5000})
  await input.fill('Side question fixture')
  await input.press('Enter')
  await side.getByText('fixture-reply-browser',{exact:true}).waitFor({timeout:10000})
  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:800})
    if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',path:join(process.env.THEME_SCREENSHOT_DIR,`btw-${width}.png`)})
    assert.ok(await side.evaluate(node=>node.scrollWidth<=node.clientWidth))
  }
  await page.keyboard.press('Escape')
  await side.waitFor({state:'hidden'})
  assert.equal(await input.inputValue(),'')
  await page.setViewportSize({width:1280,height:800})
  const privateDraft = '/btw unfinished question'
  for (const delivery of [undefined,'queue']) {
    const response = await context.request.post(new URL(`/api/direct-chat${path}/prompt`,address).href,
      {data:{text:privateDraft,delivery}})
    assert.equal(response.status(),400)
  }
  const sidePath = `**/sessions/${id}/side-question`
  await page.route(sidePath,route=>route.fulfill({status:409,json:{message:'Unavailable'}}),{times:1})
  await input.fill(privateDraft)
  await input.press('Enter')
  await side.getByRole('alert').waitFor({timeout:5000})
  await page.keyboard.press('Escape')
  await side.waitFor({state:'hidden'})
  assert.equal(await input.inputValue(),privateDraft)
  const hold = Promise.withResolvers<void>()
  await page.route(sidePath,async route=>{
    await hold.promise
    await route.fulfill({json:{text:'late reply'}}).catch(()=>{})
  },{times:1})
  try {
    const pending = page.waitForRequest(sidePath,{timeout:5000})
    await input.press('Enter')
    await pending
    await side.getByRole('status').waitFor({timeout:5000})
    await page.keyboard.press('Escape')
    await side.waitFor({state:'hidden'})
  } finally { hold.resolve() }
  assert.equal(await input.inputValue(),privateDraft)
  assert.deepEqual((await api(path)).messages,messages)
  assert.deepEqual((await api(path)).queue,[])
  await input.fill('Unsent theme check')
  const touch = await context.newCDPSession(page)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 })
    if (width === 390) await touch.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1})
    for (const colorScheme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme})
      await page.waitForFunction(dark=>document.body.hasAttribute('data-ds-dark-theme')===dark,colorScheme==='dark',{timeout:4000})
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
      if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',
        path:join(process.env.THEME_SCREENSHOT_DIR,`${eva?'eva':'native'}-${width}-${colorScheme}.png`)})
      await checkAgentSwitch(page,`${eva?'eva':'native'}-${width}-${colorScheme}`)
      assert.equal(await input.inputValue(),'Unsent theme check')
      for (const control of [input,send]) {
        const rect = await control.boundingBox()
        assert.ok(rect && rect.x>=0 && rect.y>=0 && rect.x+rect.width<=width && rect.y+rect.height<=800)
        await control.click({trial:true,timeout:2500})
      }
      if (eva) {
        const offset = await page.locator('.eva-corner-stack').evaluate(node => getComputedStyle(node).translate)
        assert.equal(offset, 'none', `EVA owns its overlay placement at ${width}px ${colorScheme}`)
      }
      assert.equal(await page.locator('.dchat-scroll-body').evaluate(el=>el.scrollHeight-el.clientHeight),0)
    }
    const footer = row(3).locator('.dchat-message-actions')
    const box = await footer.boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= width)
    assert.equal(await footer.evaluate(node => node.scrollWidth > node.clientWidth), false)
  }
  if (!eva) {
    await send.evaluate(button=>button.style.setProperty('--dsw-alias-label-on-color','rgb(17, 33, 49)'))
    assert.equal(await send.evaluate(button=>getComputedStyle(button).color),'rgb(17, 33, 49)')
  }
  await input.fill('')
  await tipBranch.click()
  assert.deepEqual(forks, [{ tail: { index: 3, text: messages[3].text } }])
  await checkQueueLayout(page,id)
  await page.close()
  console.log('CLI footer: live usage, dated clock, safe historical branch, responsive layout and queue dock passed.')
}
