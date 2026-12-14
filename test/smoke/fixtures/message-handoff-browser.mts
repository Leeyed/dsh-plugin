import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import type { BrowserContext, Locator, Page, Request, Response } from 'playwright'
import { jsonObject, jsonRows, jsonString, listeningPort } from './browser-types.mts'
import type { ClaudeFixtureRequest } from './claude-provider.mts'
import { sendFixtureResponse } from './responses-event.mts'

const plan='Implement the selected browser fixture plan.'
const commentary='INTERMEDIATE_BROWSER_STEP_NOT_FOR_HANDOFF'
const reply='fixture-reply-browser'
const busyPrompt='Hold a Codex turn open for the browser retry check.'
type Options = { context: BrowserContext; address: string; home: string; requests: readonly ClaudeFixtureRequest<'browser'>[] }
type ProviderTurn = { codexInputs: string[]; held: Promise<void>; release: () => void }
type Api = (path: string, body?: object) => Promise<Record<string, unknown>>
type Group = { id: string; name: string }
type GroupMembers = { cwd: string; group: Group; memberId: string; looseId: string }

export async function checkMessageHandoff(options: Options) {
  const codexInputs: string[]=[]
  const held=Promise.withResolvers<void>(), release=Promise.withResolvers<void>()
  let holdNextBusyTurn=true, firstResponse=true
  const server=createServer(async(req,res)=>{
    if (!req.url?.endsWith('/responses')) return res.writeHead(404).end()
    let body='';for await(const part of req) body+=part
    const input=JSON.stringify(jsonObject(JSON.parse(body)).input)
    codexInputs.push(body)
    if (holdNextBusyTurn && input.includes(busyPrompt)) {
      holdNextBusyTurn=false
      held.resolve()
      await release.promise
    }
    const steps=firstResponse ? {commentary,usage:{input_tokens:31000,output_tokens:1000,total_tokens:32000,
      input_tokens_details:{cached_tokens:20000},output_tokens_details:{reasoning_tokens:100}}} : undefined
    firstResponse=false
    sendFixtureResponse(res,input.includes(reply) ? 'Review received.' : plan,steps)
  })
  await new Promise<void>((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok))
  try {
    const root=join(options.home,'.codex')
    await mkdir(root,{recursive:true})
    await writeFile(join(root,'config.toml'),`model="gpt-5"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${listeningPort(server)}/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n`)
    await run(options,{codexInputs,held:held.promise,release:release.resolve})
  } finally {release.resolve();server.closeAllConnections();server.close()}
  console.log('Turn footer, usage, dates, grouped search, sidebar group mutations, existing/new CLI sends, busy retry, and source privacy passed.')
}

async function createFixtureGroup(api: Api,cwd: string,name: string,sessionId: string): Promise<Group> {
  const {groups}=await api('/session-groups',{action:'create',cwd,name})
  const group=jsonRows(groups).find(item=>item.cwd===cwd && item.name===name)
  assert.ok(group?.id,`Expected the backend to create ${name}`)
  const id=jsonString(group.id)
  await api('/session-groups',{action:'move',cwd,kind:'direct',sessionId,groupId:id})
  return {id,name}
}

async function checkSidebarSessionGroup(page: Page,api: Api,{cwd,group,memberId,looseId}: GroupMembers) {
  const button=(scope: Page | Locator,name: string)=>scope.getByRole('button',{name,exact:true})
  const rowKey=(key: string)=>page.locator(`[data-row-key=${JSON.stringify(key)}]`)
  const workspace=page.getByRole('treeitem').and(rowKey('direct-chat:cwd:'+cwd))
  const section=(name: string)=>page.getByRole('treeitem',{name,exact:true})
  const row=(scope: Page | Locator,id: string)=>scope.getByRole('treeitem').and(rowKey('session:direct-chat:session:'+id))
  const menuItem=(name: string)=>page.getByRole('menuitem',{name,exact:true})
  const sidebarDialog=(name: string)=>page.getByRole('dialog',{name,exact:true})
  const assertMembership=async(id: string,expected: Group | undefined)=>{
    const {sessions}=await api('/sessions')
    const found=jsonRows(sessions).find(item=>item.id===id)
    assert.ok(found,`Session ${id} must still be listed`)
    assert.deepEqual(found.sessionGroup,expected)
  }
  const waitExpanded=(expanded: boolean)=>workspace.and(page.locator(`[aria-expanded="${expanded}"]`)).waitFor()
  const expandSection=async(name: string)=>{
    const groupRow=section(name)
    await groupRow.waitFor()
    if (await groupRow.getAttribute('aria-expanded')==='false') await button(groupRow,name).click()
    await groupRow.and(page.locator('[aria-expanded="true"]')).waitFor()
  }

  const ungrouped = rowKey('workspace:')
  if (await ungrouped.getAttribute('aria-expanded') === 'false') await ungrouped.click()
  await workspace.waitFor()
  if (await workspace.getAttribute('aria-expanded')==='false') await workspace.click()
  await expandSection(group.name)
  await row(section(group.name),memberId).waitFor()
  assert.equal(await row(section(group.name),looseId).count(),0)
  await workspace.click()
  await waitExpanded(false)
  await section(group.name).waitFor({state:'hidden'})
  await workspace.click()
  await waitExpanded(true)
  await expandSection(group.name)
  await row(section(group.name),memberId).waitFor()
  if (process.env.HANDOFF_SCREENSHOT_DIR) {
    await mkdir(process.env.HANDOFF_SCREENSHOT_DIR,{recursive:true})
    await page.screenshot({animations:'disabled',path:join(process.env.HANDOFF_SCREENSHOT_DIR,'sidebar-session-group.png')})
  }

  const openGroupMenu=async(name: string,item: string)=>{
    const treeitem=section(name)
    await button(treeitem,name).hover()
    await button(treeitem,`${name}的更多操作`).click()
    await menuItem(item).click()
  }
  const renamed='Release Review Renamed'
  await openGroupMenu(group.name,'重命名会话组')
  const rename=sidebarDialog('重命名会话组')
  await rename.getByRole('textbox',{name:'会话组名称',exact:true}).fill(renamed)
  await button(rename,'保存').click()
  await rename.waitFor({state:'hidden'})
  await section(group.name).waitFor({state:'hidden'})
  await expandSection(renamed)
  await row(section(renamed),memberId).waitFor()
  await assertMembership(memberId,{id:group.id,name:renamed})

  const move=async(session: Locator,from: string,to: string)=>{
    await session.click({button:'right'})
    await menuItem('移动到会话组…').click()
    const dialog=sidebarDialog('移动会话到组')
    const destination=dialog.getByRole('combobox',{name:'目标会话组',exact:true})
    assert.equal(await destination.inputValue(),from)
    await destination.selectOption(to)
    await button(dialog,'移动').click()
    await dialog.waitFor({state:'hidden'})
  }
  await move(row(section(renamed),memberId),group.id,'')
  await row(section(renamed),memberId).waitFor({state:'hidden'})
  await row(page,memberId).waitFor()
  await assertMembership(memberId,undefined)

  await move(row(page,looseId),'',group.id)
  await expandSection(renamed)
  await row(section(renamed),looseId).waitFor()
  await assertMembership(looseId,{id:group.id,name:renamed})
  await openGroupMenu(renamed,'解散会话组')
  const disband=sidebarDialog('解散这个会话组？')
  await button(disband,'解散会话组').click()
  await disband.waitFor({state:'hidden'})
  await section(renamed).waitFor({state:'hidden'})
  await row(page,looseId).waitFor()
  await row(page,memberId).waitFor()
  await assertMembership(looseId,undefined)
  const {groups}=await api('/session-groups')
  assert.equal(jsonRows(groups).some(item=>item.id===group.id),false)
}

async function run({context,address,home,requests}: Options,{codexInputs,held,release}: ProviderTurn) {
  const bootstrap=await context.newPage()
  await bootstrap.goto(address)
  await bootstrap.close()
  context.setDefaultTimeout(20000)
  const api: Api=async(path,body)=>{
    const res=await context.request.fetch(new URL('/api/direct-chat'+path,address).href,{timeout:20000,...(body ? {method:'POST',data:body} : {})})
    if (!res.ok()) throw Error(`Fixture API ${path} returned ${res.status()}`)
    return jsonObject(await res.json())
  }
  const createSession=async(body: { engine: string; cwd: string; profileId?: string })=>{
    const session=await api('/sessions',body)
    return {id:jsonString(session.id),engine:session.engine}
  }
  const cwdA=join(home,'planner'),cwdB=join(home,'executor')
  await Promise.all([cwdA,cwdB].map(dir=>mkdir(dir)))
  const [a,b]=await Promise.all([createSession({engine:'codex',cwd:cwdA}),createSession({engine:'claude',cwd:cwdB,profileId:'api'})])
  const waitIdle=async(id: string,count: number)=>{
    const end=Date.now()+30000
    do {
      const data=await api('/sessions/'+id)
      if (!data.busy && jsonRows(data.messages).filter(m=>m.role==='assistant' && m.text && m.phase!=='commentary').length>=count) return data
      await new Promise(resolve=>setTimeout(resolve,100))
    } while (Date.now()<end)
    throw Error('Fixture conversation did not finish its expected turn')
  }
  const send=async(id: string,text: string,count: number)=>{await api(`/sessions/${id}/prompt`,{text});return waitIdle(id,count)}
  const privateA='A_ONLY_NOT_FOR_HANDOFF',privateB='B_ONLY_NOT_FOR_HANDOFF'
  const draftText='Unsent planner draft'
  const firstTurnStarted=Date.now()
  const [{planner,firstTurnFinished},executor]=await Promise.all([
    send(a.id,privateA,1).then(planner=>({planner,firstTurnFinished:Date.now()})),
    send(b.id,privateB,1),
  ])
  assert.deepEqual(jsonRows(planner.messages).filter(m=>m.role==='assistant').map(m=>[m.phase,m.text]),[
    ['commentary',commentary],['final_answer',plan],
  ])
  const unrelated=await createSession({engine:'claude',cwd:cwdB,profileId:'api'})
  await send(unrelated.id,'Unrelated workspace session',1)
  const plannerGroup=await createFixtureGroup(api,cwdA,'Planning Circle',a.id)
  const executorGroup=await createFixtureGroup(api,cwdB,'Release Review',b.id)
  await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(address).origin})
  const openPlannerPage=async(profile: BrowserContext=context,{fixedTime}: {fixedTime?: number}={})=>{
    const tab=await profile.newPage()
    if (fixedTime) await tab.clock.setFixedTime(fixedTime)
    await tab.addInitScript(id=>{
      localStorage.setItem('dsh-direct-chat.active-session',id)
      localStorage.setItem('dsh-direct-chat.active-panel','1')
    },a.id)
    const intro=tab.getByRole('dialog').getByRole('button',{name:'继续',exact:true})
    await tab.addLocatorHandler(intro,()=>intro.click())
    await tab.setViewportSize({width:1280,height:800})
    await tab.goto(new URL(address).origin)
    return tab
  }
  const page=await openPlannerPage()
  const button=(scope: Page | Locator,name: string)=>scope.getByRole('button',{name,exact:true})
  const findMessage=(tab: Page,role: string,text: string)=>tab.locator(`article.dchat-message[data-role="${role}"]`).filter({hasText:text}).last()
  const message=(role: string,text: string)=>findMessage(page,role,text)
  const actions=(scope: Locator)=>scope.getByRole('group',{name:'消息操作',exact:true})
  const copyLabel=/^复制(?:消息)?$/
  const sendLabel=/^发送到会话[.…]*$/
  const sendAction=(scope: Locator)=>actions(scope).getByRole('button',{name:sendLabel})
  const dialog=page.getByRole('dialog',{name:sendLabel})
  const destination=(id: string)=>dialog.locator(`input[type="radio"][value="${id}"]`)
  let posts=0
  const isDelivery=(request: Request)=>request.url().endsWith('/api/direct-chat/handoff/message') && request.method()==='POST'
  page.on('request',request=>{if (isDelivery(request)) posts++})
  const submit=async(name: string)=>{
    const [res]=await Promise.all([
      page.waitForResponse(r=>isDelivery(r.request())),button(dialog,name).click(),
    ])
    assert.equal(Object.hasOwn(jsonObject(res.request().postDataJSON()),'returnTaskId'),false)
    return res
  }
  const accepted=async(res: Response,target: Awaited<ReturnType<typeof createSession>>)=>{
    assert.equal(res.status(),202)
    const delivery=jsonObject(await res.json())
    assert.deepEqual(Object.keys(delivery).sort(),['deliveryId','engine','sessionId'])
    assert.equal(delivery.sessionId,target.id)
    assert.equal(delivery.engine,target.engine)
    assert.ok(typeof delivery.deliveryId==='string' && delivery.deliveryId.length>0)
    return delivery.deliveryId
  }
  const userTexts=(data: Record<string, unknown>)=>jsonRows(data.messages).filter(m=>m.role==='user').map(m=>m.text)
  const marked=(data: Record<string, unknown>,text: string,deliveryId: string,origin: Record<string, unknown>)=>{
    const matches=jsonRows(data.messages).filter(m=>m.role==='user' && m.text===text)
    assert.equal(matches.length,1)
    assert.deepEqual(matches[0].manualHandoff,{deliveryId})
    const [entry,...rest]=jsonRows(data.manualHandoffs ?? [])
    assert.equal(rest.length,0)
    assert.equal(entry?.deliveryId,deliveryId)
    const source=jsonObject(entry.source)
    assert.equal(source.id,origin.id)
    for (const key of ['kind','taskId','returned']) assert.equal(Object.hasOwn(entry,key),false)
    return jsonString(source.title || source.id)
  }
  const checkSourceHint=async(text: string,label: string)=>{
    const hint=message('user',text).locator('.dchat-manual-message-meta')
    await hint.getByText(/来自/).waitFor()
    assert.ok((await hint.innerText()).includes(label))
    assert.equal(await page.locator('.dchat-manual-notices').count(),0)
  }
  const expectPrivate=(input: string,...values: string[])=>{
    for (const value of values) assert.ok(!input.includes(value),`Model request contained source data: ${value}`)
  }
  const assertIcon=async(action: Locator)=>{
    await action.waitFor({state:'visible'})
    assert.equal(await action.locator('svg').count(),1)
    assert.equal((await action.innerText()).trim(),'')
  }
  const checkCopy=async(scope: Locator,text: string)=>{
    const copy=actions(scope).getByRole('button',{name:copyLabel})
    await assertIcon(copy)
    await copy.click()
    await page.waitForFunction(async expected=>await navigator.clipboard.readText()===expected,text)
  }
  const userMessage=message('user',privateA), finalMessage=message('assistant',plan)
  const processMessage=message('assistant',commentary)
  await processMessage.waitFor()
  assert.equal(await actions(processMessage).count(),0)
  assert.equal(await actions(page.locator('article.dchat-message[data-role="assistant"]')).count(),1)
  await checkCopy(userMessage,privateA)
  await checkCopy(finalMessage,plan)
  const usage=actions(finalMessage).getByRole('button',{name:/用量.*32K\s*tok/i})
  assert.equal(await actions(finalMessage).getByRole('button',{name:'在新对话中分支'}).isEnabled(),true)
  assert.equal(await usage.count(),1,await actions(finalMessage).ariaSnapshot())
  await usage.click()
  await page.getByRole('dialog',{name:/本轮用量/}).waitFor()
  await usage.click()
  // A fresh page with a different wall clock must still show the recorded turn time.
  const clockPage=await openPlannerPage(context,{fixedTime:firstTurnFinished+2*86400000})
  try {
    for (const [role,text] of [['user',privateA],['assistant',plan]]) {
      const saved=jsonRows(planner.messages).find(m=>m.role===role && m.text===text)
      const time=saved?.completedAt ?? saved?.timestamp
      assert.ok(typeof time==='number' && Number.isFinite(time) && time>=firstTurnStarted && time<=firstTurnFinished,
        `The ${role} message must have a real timestamp from the turn`)
      const expected=await clockPage.evaluate(time=>{
        const date=new Date(time)
        return `${date.getMonth()+1}月${date.getDate()}日 `+[date.getHours(),date.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':')
      },time)
      const clock=actions(findMessage(clockPage,role,text)).getByText(/\b\d{2}:\d{2}$/)
      await clock.waitFor()
      assert.ok((await clock.innerText()).trim().endsWith(expected),
        `The ${role} clock must show a time from the recorded turn`)
    }
  } finally {
    await clockPage.close()
  }
  const draft=page.locator('textarea[data-composer-input]')
  await draft.fill(draftText)
  await assertIcon(sendAction(finalMessage))
  await sendAction(finalMessage).click()
  const branch=(scope: Locator,name: string)=>scope.getByRole('group',{name,exact:true})
  const workspace=(name: string)=>button(branch(dialog,name),name)
  const executorBranch=branch(branch(dialog,'executor'),executorGroup.name)
  const executorHeading=button(executorBranch,executorGroup.name)
  await workspace('executor').waitFor()
  assert.equal(await workspace('executor').getAttribute('aria-expanded'),'false')
  await workspace('executor').press('Enter')
  assert.equal(await executorHeading.getAttribute('aria-expanded'),'false')
  await destination(unrelated.id).waitFor()
  assert.equal(await destination(b.id).count(),0)
  await executorHeading.press('Enter')
  assert.equal(await executorBranch.getByRole('radio').count(),1)
  assert.equal(await button(dialog,'发送消息').isDisabled(),true)
  await destination(b.id).check()
  await executorHeading.press('Enter')
  assert.equal(await destination(b.id).count(),0)
  assert.equal(await button(dialog,'发送消息').isDisabled(),true)
  assert.equal(posts,0)
  const search=dialog.getByRole('searchbox',{name:'搜索目标会话'})
  await search.fill('no-matching-fixture')
  await dialog.getByText('没有匹配的会话。').waitFor()
  await search.fill('release review')
  await executorBranch.getByRole('radio').waitFor()
  assert.equal(await destination(unrelated.id).count(),0)
  assert.equal(await button(dialog,'发送消息').isDisabled(),true)
  await destination(b.id).check()
  await search.fill('no-matching-fixture')
  await dialog.getByText('已选中 · 不在搜索结果中').waitFor()
  assert.equal(await destination(b.id).isChecked(),true)
  await search.fill('release review')
  await executorBranch.getByRole('radio').waitFor()
  assert.equal(await dialog.locator('pre').innerText(),plan)
  async function inspect(label: string) {
    const rect=await dialog.boundingBox(),view=page.viewportSize()
    assert.ok(rect && view && rect.x>=0 && rect.y>=0 && rect.x+rect.width<=view.width+1 && rect.y+rect.height<=view.height+1)
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
    if (process.env.HANDOFF_SCREENSHOT_DIR) {
      await mkdir(process.env.HANDOFF_SCREENSHOT_DIR,{recursive:true})
      await page.screenshot({animations:'disabled',path:join(process.env.HANDOFF_SCREENSHOT_DIR,`${label}.png`)})
    }
  }
  await inspect('outbound-desktop')
  const outbound=await accepted(await submit('发送消息'),b)
  assert.equal(await draft.inputValue(),draftText)
  const target=await waitIdle(b.id,2)
  const plannerLabel=marked(target,plan,outbound,planner)
  assert.deepEqual(userTexts(target),[privateB,plan])
  const claudeDeliveries=requests.filter(r=>JSON.stringify(r.messages).includes(plan))
  assert.ok(claudeDeliveries.some(request=>JSON.stringify(request.messages).includes(privateB)),
    'The destination conversation must retain its own prior context')
  for (const request of claudeDeliveries) {
    expectPrivate(JSON.stringify(request),privateA,commentary,draftText,a.id,cwdA,outbound)
  }
  await button(dialog,'打开目标会话').click()
  await dialog.waitFor({state:'hidden'})
  await checkSourceHint(plan,plannerLabel)
  await page.setViewportSize({width:390,height:800})
  const resultMessage=message('assistant',reply)
  assert.equal(await button(resultMessage,'关联任务回传').count(),0)
  await sendAction(resultMessage).click()
  await workspace('executor').waitFor()
  assert.equal(await workspace('executor').getAttribute('aria-expanded'),'false')
  await workspace('executor').press('Enter')
  await destination(unrelated.id).check()
  await dialog.getByRole('checkbox',{name:'只看关联会话',exact:true}).check()
  const plannerBranch=branch(branch(dialog,'planner'),plannerGroup.name)
  await plannerBranch.getByRole('radio').waitFor()
  assert.equal(await destination(unrelated.id).count(),0)
  assert.equal(await button(dialog,'发送消息').isDisabled(),true)
  assert.equal(posts,1)
  await destination(a.id).check()
  await workspace('planner').click()
  assert.equal(await destination(a.id).count(),0)
  assert.equal(await button(dialog,'发送消息').isDisabled(),true)
  await workspace('planner').click()
  await destination(a.id).check()
  assert.equal(await dialog.locator('pre').innerText(),reply)

  const browser=context.browser()
  assert.ok(browser)
  const observer=await browser.newContext({storageState:await context.storageState(),locale:'zh-CN'})
  const sourcePage=await openPlannerPage(observer)
  const oldMessage=sourcePage.locator('article.dchat-message[data-role="user"]').filter({hasText:privateA})
  const sourceAction=sendAction(oldMessage)
  const disabledAction=sourceAction.and(sourcePage.locator(':disabled, [aria-disabled="true"]'))
  const enabledAction=sourceAction.and(sourcePage.locator(':enabled:not([aria-disabled="true"])'))
  const checkDesktopAction=async(latest:boolean)=>{
    await sourceAction.waitFor({state:'visible'})
    await sourcePage.mouse.move(0,0)
    assert.equal(await sourcePage.evaluate(()=>matchMedia('(hover: hover)').matches),true)
    assert.equal(await oldMessage.evaluate(el=>el.matches(':hover, :focus-within')),false)
    // Playwright considers elements with opacity: 0 visible.
    const isRevealed=()=>sourceAction.evaluate(async el=>{
      const ancestors: Element[]=[]
      for (let node: Element | null=el;node;node=node.parentElement) ancestors.push(node)
      const transitions=ancestors.flatMap(node=>node.getAnimations())
        .filter(animation=>'transitionProperty' in animation && animation.transitionProperty==='opacity')
      await Promise.allSettled(transitions.map(animation=>animation.finished))
      return ancestors.every(node=>Number(getComputedStyle(node).opacity)>0)
    })
    assert.equal(await isRevealed(),latest,'Only the latest user action should stay visible without hover')
    if (!latest) {
      await oldMessage.hover()
      assert.equal(await isRevealed(),true,'Hover must reveal the historical send action')
    }
  }
  await enabledAction.waitFor()
  await checkDesktopAction(true)
  if (process.env.HANDOFF_SCREENSHOT_DIR) await sourcePage.screenshot({animations:'disabled',path:join(process.env.HANDOFF_SCREENSHOT_DIR,'message-action-desktop.png')})

  // Start the destination turn after selection to exercise a real busy conflict at submit time.
  await api(`/sessions/${a.id}/prompt`,{text:busyPrompt})
  const timer=AbortSignal.timeout(20000)
  await Promise.race([held,new Promise((_,reject)=>timer.addEventListener('abort',()=>reject(timer.reason),{once:true}))])
  const before=await api('/sessions/'+a.id)
  assert.equal(before.busy,true)
  await disabledAction.waitFor()
  assert.equal(await sourceAction.count(),1)
  const disabledReason=await sourceAction.evaluate(el=>[
    'title' in el ? el.title : undefined,el.getAttribute('aria-description'),
    ...(el.getAttribute('aria-describedby') ?? '').split(/\s+/).map(id=>el.ownerDocument.getElementById(id)?.textContent),
  ].filter(Boolean).join(' '))
  assert.match(disabledReason,/忙|运行中|进行中|正在(?:运行|响应|处理|生成|执行|回复)|(?:完成|结束)后/,
    'The disabled action must explain why the source cannot send')
  const rejected=await submit('发送消息')
  assert.equal(rejected.status(),409)
  assert.equal(jsonObject(await rejected.json()).code,'handoff_target_busy')
  await dialog.getByRole('alert').filter({hasText:/未发送/}).waitFor()
  assert.equal(await destination(a.id).isChecked(),true)
  assert.equal(await dialog.locator('pre').innerText(),reply)
  await inspect('busy-retry-mobile')
  const after=await api('/sessions/'+a.id)
  assert.equal(after.busy,true)
  assert.deepEqual(userTexts(after),userTexts(before))
  assert.deepEqual(after.queue,[])
  release()
  const idle=await waitIdle(a.id,2)
  await enabledAction.waitFor()
  await checkDesktopAction(false)
  await observer.close()
  assert.deepEqual(userTexts(idle),[privateA,busyPrompt])
  assert.deepEqual(idle.queue,[])
  assert.equal(posts,2)
  assert.ok(codexInputs.every(input=>!input.includes(reply)))

  const inbound=await accepted(await submit('重试发送'),a)
  assert.notEqual(inbound,outbound)
  assert.equal(posts,3)
  const source=await waitIdle(a.id,3)
  const executorLabel=marked(source,reply,inbound,executor)
  assert.deepEqual(userTexts(source),[privateA,busyPrompt,reply])
  const codexDeliveries=codexInputs.filter(input=>input.includes(reply))
  assert.ok(codexDeliveries.length>0)
  for (const input of codexDeliveries) expectPrivate(input,privateB,b.id,cwdB,inbound,outbound)
  await button(dialog,'打开目标会话').click()
  await checkSourceHint(reply,executorLabel)
  assert.equal(await actions(finalMessage).getByRole('button',{name:'在新对话中分支'}).isDisabled(),true)
  // Reopen the original multi-part turn; public commentary is sent only by explicit choice.
  const original=page.locator('article.dchat-message[data-role="assistant"]').filter({hasText:plan}).first()
  await sendAction(original).click()
  const scope=dialog.getByRole('combobox',{name:'发送范围'})
  assert.equal(await scope.inputValue(),'final')
  assert.equal(await dialog.locator('pre').textContent(),plan)
  await scope.selectOption('turn')
  const fullText=commentary+'\n\n'+plan
  assert.equal(await dialog.locator('pre').textContent(),fullText)
  await dialog.getByRole('tab',{name:'新会话',exact:true}).click()
  assert.equal(await dialog.getByRole('combobox',{name:'选择引擎',exact:true}).count(),1,await dialog.ariaSnapshot())
  await dialog.getByLabel('选择引擎',{exact:true}).selectOption('claude')
  await dialog.getByLabel('连接源',{exact:true}).selectOption('api')
  await dialog.getByLabel('工作区',{exact:true}).selectOption(cwdB)
  await button(dialog,'模型与权限').click()
  const modelSelect=dialog.getByRole('combobox',{name:'模型',exact:true})
  const selectedModel=jsonString(await modelSelect.locator('option:not([value=""])').first().getAttribute('value'))
  await modelSelect.selectOption(selectedModel)
  await dialog.getByRole('combobox',{name:'权限',exact:true}).selectOption('manual')
  await inspect('new-session-mobile')
  const freshResponse=await submit('发送消息')
  assert.equal(freshResponse.status(),202)
  const posted=jsonObject(freshResponse.request().postDataJSON())
  assert.equal(jsonObject(posted.newSession).model,selectedModel)
  const fresh=jsonObject(await freshResponse.json())
  const freshId=jsonString(fresh.sessionId)
  assert.ok(![a.id,b.id].includes(freshId))
  const created=await waitIdle(freshId,1)
  assert.equal(created.cwd,cwdB); assert.equal(jsonObject(created.account).id,'api')
  const createdOptions=jsonRows(created.options)
  assert.equal(createdOptions.find(o=>o.category==='model')?.currentValue,selectedModel)
  assert.equal(createdOptions.find(o=>o.category==='mode')?.currentValue,'manual')
  assert.deepEqual(userTexts(created),[fullText])
  marked(created,fullText,jsonString(fresh.deliveryId),source)
  const fullRequests=requests.filter(r=>JSON.stringify(r.messages).includes(commentary))
  assert.ok(fullRequests.length)
  for (const r of fullRequests) expectPrivate(JSON.stringify(r.messages),privateA,privateB,draftText)
  assert.equal(created.handoffContext,undefined)
  await page.close()
  const sidebarPage=await openPlannerPage()
  try {
    await checkSidebarSessionGroup(sidebarPage,api,{cwd:cwdB,group:executorGroup,memberId:b.id,looseId:unrelated.id})
  } finally { await sidebarPage.close() }
}
