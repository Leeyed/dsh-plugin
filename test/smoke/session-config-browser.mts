// Requires local dsh, claude, codex and Playwright Chromium. No real profile, key or provider is used.
import assert from 'node:assert/strict'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { savedSession } from '../session-db-fixture.mts'
import { createRequire } from 'node:module'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Browser, BrowserContext, Locator, Page, Request } from 'playwright'
import { claudeProvider, type ClaudeFixtureRequest } from './fixtures/claude-provider.mts'
import { checkMessageHandoff } from './fixtures/message-handoff-browser.mts'
import { checkTurnFooter } from './fixtures/turn-footer-browser.mts'
import { checkTerminalLoad } from './fixtures/terminal-load-browser.mts'
import { checkLongTranscript } from './fixtures/long-transcript-browser.mts'
import { seedLongTranscripts } from './fixtures/long-transcripts.mts'
import { stageRelease } from './fixtures/release-candidate.mts'
import { checkSubagentViews, seedSubagentViews } from './fixtures/subagent-browser.mts'
import { checkNativeSessionGroup } from './fixtures/native-session-group-browser.mts'
import { isObject, isPlaywrightModule, jsonObject, jsonRows, jsonString, listeningPort } from './fixtures/browser-types.mts'

const nativeHandoff=process.argv.includes('--native-message-handoff')
const terminalResume=process.argv.includes('--terminal-resume')
const terminalLoad=process.argv.includes('--terminal-load')
const sidebarTerminal=terminalLoad || process.argv.includes('--sidebar-terminal')
const eva=(nativeHandoff || process.argv.includes('--turn-footer')) ? process.env.EVA_THEME_DIR : undefined
if (nativeHandoff || terminalResume || sidebarTerminal || eva) assert.ok(Object.values(networkInterfaces()).flat().every(address=>address?.internal),
  'This smoke requires a loopback-only network namespace (unshare -Urn, then ip link set lo up).')
const nativeFixture=nativeHandoff ? await import('./fixtures/native-message-handoff-browser.ts') : undefined
const playwright: unknown=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
assert.ok(isPlaywrightModule(playwright), 'Expected Playwright Chromium')
const { chromium }=playwright
const button=(p: Page | Locator,name: string)=>p.getByRole('button',{name,exact:true})

async function openSettings(page: Page,address: string) {
  await page.goto(address)
  const intro=page.getByRole('dialog').getByRole('button',{name:'继续',exact:true})
  await page.addLocatorHandler(intro,()=>intro.click())
  await button(page,'账号菜单').click();await page.getByText('设置',{exact:true}).first().click()
  await page.getByText('CLI 直连',{exact:true}).first().click();await page.getByRole('tab',{name:'会话配置'}).click()
}

async function checkDshOrigin(page: Page,address: string) {
  const profile = {id:'dsh:fixture',name:'Fixture source',kind:'dsh',routePolicy:'direct',routeBlocked:true,baseUrl:'https://old.example/v1'}
  await page.route('**/api/direct-chat/engines', route=>route.fulfill({json:{engines:[{
    id:'custom',label:'Custom',dshProtocol:'anthropic-messages',profiles:[profile],
  }]}}))
  await page.route('**/api/direct-chat/engines/custom/profiles',route=>route.request().method()==='POST'
    ? route.fulfill({status:400,json:{code:'dsh_direct_origin',message:'Invalid origin'}})
    : route.fulfill({json:{profiles:[profile]}}))
  await openSettings(page,address)
  await page.getByRole('tab',{name:'引擎与账号'}).click()
  await page.getByRole('button',{name:/连接源（1）/}).click()
  const row = page.locator('.dchat-profile-row').filter({hasText:'Fixture source'})
  await row.getByText('模型路由受阻',{exact:true}).waitFor()
  assert.ok(!(await row.innerText()).includes(profile.baseUrl))
  await row.locator('.dchat-engine-icon-btn').click()
  await page.getByText('编辑',{exact:true}).click()
  await row.getByText('鉴权头',{exact:true}).waitFor()
  const input = row.getByLabel('直连基址（可选）')
  assert.equal(await input.getAttribute('type'),'password')
  await input.fill('https://new.example/path')
  await button(row,'保存').click()
  await page.getByRole('alert').filter({hasText:'未保存'}).waitFor()
  assert.equal(await input.inputValue(),'https://new.example/path')
  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:800})
    const box=await input.boundingBox()
    assert.ok(box && box.x>=0 && box.x+box.width<=width)
    assert.equal(await row.evaluate(element=>element.scrollWidth>element.clientWidth+1),false)
  }
  console.log('DSH origin warning, external protocol controls, localized rejection and draft retention passed.')
}

async function checkMcpBindings(page: Page,address: string) {
  const configs: Record<string, unknown>[]=[
      {id:'preset',name:'Preset',readOnly:true,skills:[],mcpServers:['shared'],mcpBindings:{shared:'agy'}},
      {id:'legacy',name:'Legacy',readOnly:false,skills:[],mcpServers:['agy-only']},
  ]
  const snapshot={skills:[],mcpOrigins:{shared:['agy','claude'],'agy-only':['agy'],'claude-only':['claude']},configs}
  const saves: Record<string, unknown>[]=[]
  // Keep a pre-save catalog read in flight until the form has received the new snapshot.
  const release = Promise.withResolvers<void>()
  let readsAfterSave = 0
  await page.route('**/api/direct-chat/engines', async route => {
    if (!saves.length) await release.promise
    else readsAfterSave++
    await route.fulfill({ json: { engines: [] } })
  })
  await page.route('**/api/direct-chat/session-configs',async route=>{
    if(route.request().method()==='POST') {
      const {action,...entry}=jsonObject(route.request().postDataJSON())
      assert.equal(action,'save')
      saves.push(entry)
      snapshot.configs=snapshot.configs.filter(config=>config.id!==entry.id)
      snapshot.configs.push({...entry,id:entry.id ?? 'mcp-review',readOnly:false})
    }
    await route.fulfill({json:snapshot})
  })
  await openSettings(page,address)
  const row=(name: string)=>page.getByRole('listitem').filter({has:page.getByText(name,{exact:true})})
  const checkbox=(name: string)=>page.getByRole('checkbox',{name,exact:true})
  const binding=(name: string)=>page.getByRole('combobox',{name:`${name} 的 MCP 来源`,exact:true})
  await row('Preset').getByText(/shared（固定：AGY）/).waitFor()
  assert.equal(await button(row('Preset'),'编辑').isDisabled(),true)
  await button(row('Legacy'),'编辑').click()
  assert.equal(await binding('agy-only').inputValue(),'claude')
  assert.equal(await binding('agy-only').locator('option[value=claude]').isDisabled(),true)
  await button(page,'取消').click()

  await button(page,'新建配置').click();await page.getByLabel('名称',{exact:true}).fill('MCP Review')
  assert.equal(await binding('shared').count(),0)
  await checkbox('shared').check();await checkbox('agy-only').check();await checkbox('claude-only').check()
  assert.equal(await binding('shared').inputValue(),'claude')
  assert.equal(await binding('agy-only').inputValue(),'agy')
  await binding('shared').selectOption('agy')
  await checkbox('shared').uncheck();await binding('shared').waitFor({state:'detached'});await checkbox('shared').check()
  assert.equal(await binding('shared').inputValue(),'agy')
  await binding('shared').selectOption('engine');await checkbox('claude-only').uncheck()
  for(const width of [1280,390]) {
    await page.setViewportSize({width,height:800})
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
    const box=await binding('shared').boundingBox();assert.ok(box && box.x>=0 && box.x+box.width<=width)
  }
  await button(page,'保存').click();await row('MCP Review').getByText(/shared（跟随引擎）/).waitFor()
  release.resolve()
  await page.getByText('配置已保存。', { exact: true }).waitFor()
  assert.ok(readsAfterSave > 0, 'saving must reload the engine catalog after a pending read')
  assert.deepEqual(saves[0].mcpBindings,{'agy-only':'agy',shared:'engine'})
  await button(row('MCP Review'),'编辑').click()
  assert.equal(await binding('shared').inputValue(),'engine')
  assert.equal(await binding('agy-only').inputValue(),'agy')
  await checkbox('agy-only').uncheck();await button(page,'保存').click()
  await row('MCP Review').getByText(/shared（跟随引擎）/).waitFor()
  assert.deepEqual(saves[1].mcpServers,['shared'])
  assert.deepEqual(saves[1].mcpBindings,{shared:'engine'})
  console.log('Per-server MCP defaults, fixed/follow, edit persistence, and read-only presets passed.')
}

const home=await mkdtemp(join(tmpdir(),'direct-chat-browser-')), dsh=join(home,'dsh'), profile=join(dsh,'profiles','web')
const requests: ClaudeFixtureRequest<'browser'>[]=[]
const provider=claudeProvider('browser',requests)
const host: { child?: ChildProcess; exit?: Promise<unknown[]>; timer?: NodeJS.Timeout }={}
let browser: Browser | undefined
let nativeProvider: Awaited<ReturnType<NonNullable<typeof nativeFixture>['startNativeHandoffProvider']>> | undefined
try {
  await new Promise<void>((ok,fail)=>provider.once('error',fail).listen(0,'127.0.0.1',ok))
  nativeProvider=await nativeFixture?.startNativeHandoffProvider()
  await mkdir(join(profile,'node_modules'),{recursive:true})
  const release = process.argv.includes('--release') || process.argv.includes('--require-clean')
  const plugin = release ? join(home,'candidate') : fileURLToPath(new URL('../../',import.meta.url))
  if (release) console.log(`Testing standalone Direct Chat: ${await stageRelease(plugin)} runtime files`)
  await symlink(plugin,join(profile,'node_modules','dsh-direct-chat'),'dir')
  const plugins: Record<string,string> = {'dsh-direct-chat':`link:${plugin}`}
  if (eva) {
    await symlink(eva,join(profile,'node_modules','dsh-plugin-eva-theme'),'dir')
    plugins['dsh-plugin-eva-theme']=`link:${eva}`
  }
  await writeFile(join(profile,'package.json'),JSON.stringify({name:'dsh-profile-web',private:true,dependencies:plugins,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',...Object.keys(plugins)]}}}))
  await writeFile(join(profile,'cordis.yml'),'[]\n')
  await mkdir(join(home,'.claude','skills','ui-check'),{recursive:true})
  await writeFile(join(home,'.claude','settings.json'),'{}')
  await writeFile(join(home,'.claude','skills','ui-check','SKILL.md'),'---\nname: ui-check\ndescription: Fixture\n---\nFixture.\n')
  await mkdir(join(dsh,'direct-chat'))
  const providerPort=listeningPort(provider)
  await writeFile(join(dsh,'direct-chat','profiles.json'),JSON.stringify({claude:{defaultProfileId:'api',list:[{id:'api',name:'Fixture API',kind:'env',env:{ANTHROPIC_API_KEY:'fixture-browser',ANTHROPIC_BASE_URL:`http://127.0.0.1:${providerPort}`}}]}}))
  const cliEnv={HOME:home,PATH:process.env.PATH,ANTHROPIC_BASE_URL:`http://127.0.0.1:${providerPort}`,
    ANTHROPIC_API_KEY:'fixture-browser',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DBUS_SESSION_BUS_ADDRESS:`unix:path=${home}/no-session-bus`}
  async function startHost() {
    const child=spawn('dsh',['web','--host','127.0.0.1','--port','0','--no-open'],{cwd:home,env:{HOME:home,DSH_HOME:dsh,PATH:process.env.PATH,DEEPSEEK_API_KEY:'fixture',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost',...(nativeProvider && {DEEPSEEK_BASE_URL:nativeProvider.baseUrl}),...(terminalResume && cliEnv)},stdio:['ignore','pipe','ignore']})
    host.child=child
    const exit=host.exit=once(child,'exit'), ready=Promise.withResolvers<string>()
    const timer=host.timer=setTimeout(()=>ready.reject(Error('Test host startup timed out')),35000)
    createInterface({input:child.stdout}).on('line',line=>{const m=/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)/.exec(line);if(m)ready.resolve(m[1])})
    try { return await Promise.race([ready.promise,exit.then(()=>{throw Error('Test host exited')})]) } finally { clearTimeout(timer) }
  }
  const transcripts=process.argv.includes('--long-transcript') ? await seedLongTranscripts(dsh,home) : undefined
  const workers=process.argv.includes('--subagents') ? await seedSubagentViews(home) : undefined
  let address=await startHost()
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,...((nativeHandoff || terminalResume) && {env:{HOME:home,PATH:process.env.PATH}})})
  const context=await browser.newContext({locale:'zh-CN',serviceWorkers:'block'})
  if (eva) await context.addInitScript(()=>sessionStorage.setItem('dsh-eva-magi-theme:booted','1'))
  await context.route('**/*',route=>new URL(route.request().url()).origin===new URL(address).origin ? route.fallback() : route.abort())
  if (transcripts) await checkLongTranscript(context,address,transcripts)
  else if (workers) await checkSubagentViews(context,address,workers)
  else if (terminalResume || sidebarTerminal) {
    const page=await context.newPage()
    await page.goto(address)
    const first=await context.request.post(new URL('/api/direct-chat/sessions',address).href,{data:{engine:'claude',profileId:sidebarTerminal?'api':'default',cwd:home}})
    assert.equal(first.status(),201)
    const id=jsonString(jsonObject(await first.json()).id)
    await page.addInitScript(id=>{localStorage.setItem('dsh-direct-chat.active-session',id);localStorage.setItem('dsh-direct-chat.active-panel','1')},id)
    const intro=page.getByRole('dialog').getByRole('button',{name:'继续',exact:true})
    await page.addLocatorHandler(intro,()=>intro.click())
    await page.goto(address)
    if (sidebarTerminal) {
      const errors: string[]=[]
      page.on('pageerror',error=>errors.push(error.name))
      page.on('console',message=>{
        if (/Maximum update depth|#185\b|getSnapshot should be cached/.test(message.text())) errors.push('unstable snapshot')
      })
      await page.locator('button.dchat-files-icon').click()
      const panel=page.locator('#dchat-workspace-diff:visible')
      await panel.getByText('新建终端',{exact:true}).click()
      const terminal=panel.locator('[data-sidebar-terminal]')
      const input=terminal.locator('.xterm-helper-textarea')
      await input.waitFor({state:'attached',timeout:10000})
      await input.focus()
      await page.keyboard.type('printf "DIRECT_%s\\n" CHAT')
      await page.keyboard.press('Enter')
      await terminal.locator('.xterm-rows').getByText('DIRECT_CHAT',{exact:true}).first().waitFor({timeout:8000})
      const palette = async (colorScheme: 'dark'|'light') => {
        await page.emulateMedia({colorScheme})
        await page.waitForFunction(dark=>document.body.hasAttribute('data-ds-dark-theme')===dark,colorScheme==='dark',{timeout:4000})
        const screen=terminal.locator('.xterm-rows')
        await screen.getByText('DIRECT_CHAT',{exact:true}).first().waitFor({timeout:4000})
        return screen.evaluate(node=>getComputedStyle(node).color)
      }
      const light=await palette('light')
      assert.notEqual(await palette('dark'),light)
      assert.equal(await palette('light'),light)
      assert.deepEqual(errors,[])
      const url=new URL(`/api/direct-chat/sessions/${id}/terminal`,address).href
      const list=async()=>jsonRows(jsonObject(await (await context.request.get(`${url}?list=1`)).json()).terminals)
      const terminals=await list()
      assert.equal(terminals.length,1)
      const termId=jsonString(terminals[0].id)
      if (terminalLoad) {
        assert.ok(host.child?.pid)
        await checkTerminalLoad(page,address,id,host.child.pid)
        assert.deepEqual(errors,[])
        assert.deepEqual((await list()).map(row=>row.id),[termId])
      }
      const closeTab=panel.locator('[data-dockkit-tab-close]')
      const closing=panel.getByText('正在关闭终端…',{exact:true})
      let fail=true
      const attempted=Promise.withResolvers<void>()
      await page.route(url,async route=>{
        const request=route.request()
        if (request.method()!=='POST' || jsonObject(request.postDataJSON()).action!=='close') return route.fallback()
        assert.equal(jsonObject(request.postDataJSON()).termId,termId)
        if (!fail) return route.fallback()
        await attempted.promise
        await route.fulfill({status:503,json:{error:'fixture-close-unavailable'}})
      })
      await closeTab.click({timeout:5000})
      try {
        await closing.waitFor({timeout:5000})
        assert.equal(await closeTab.count(),0)
      } finally { attempted.resolve() }
      await panel.getByRole('alert').filter({hasText:'fixture-close-unavailable'}).waitFor({timeout:5000})
      assert.equal((await list()).length,1)
      fail=false
      const result=page.waitForResponse(response=>response.url()===url && response.request().method()==='POST' &&
        jsonObject(response.request().postDataJSON()).action==='close',{timeout:10000})
      const start=performance.now()
      await closeTab.click({timeout:5000})
      const closed=await result
      const closeMs=Math.round(performance.now()-start)
      assert.equal(closed.status(),200)
      await terminal.waitFor({state:'detached',timeout:5000})
      assert.deepEqual(await list(),[])
      console.log(`Workspace terminal echoed output, closed in ${closeMs} ms and left the terminal list.`)
    } else {
      const input=page.locator('textarea[data-composer-input]')
      const send=async(text: string,count: number)=>{
        await input.fill(text);await input.press('Enter')
        await page.locator('article.dchat-message').getByText('fixture-reply-browser',{exact:true}).nth(count-1).waitFor()
        await page.locator('button[type=submit].dchat-send').waitFor({state:'attached'})
        await page.waitForFunction(async id=>{
          const session: unknown=await(await fetch('/api/direct-chat/sessions/'+id)).json()
          return typeof session==='object' && session!==null && 'busy' in session && session.busy===false
        },id)
      }
      await send('BROWSER_FIRST',1)
      await page.goto('about:blank');assert.ok(host.child);host.child.kill();await host.exit;host.child=undefined
      address=await startHost();await page.goto(address)
      const released=await context.request.get(new URL('/api/direct-chat/sessions',address).href)
      const command=jsonRows(jsonObject(await released.json()).sessions).find(row=>row.id===id)?.resumeCommand
      const match=/^claude --resume ([\da-f-]{36})$/.exec(typeof command==='string' ? command : '')
      assert.ok(match,'released session missing its native command')
      const native=promisify(execFile)('claude',['--resume',match[1],'-p','TERMINAL_SECOND'],{env:cliEnv,cwd:home,timeout:60000})
      assert.ok(native.child.stdin);native.child.stdin.end();assert.match((await native).stdout,/fixture-reply-browser/)
      await page.locator('button.dchat-native-sync:not([aria-disabled=true])').click()
      await page.locator('article.dchat-message').getByText('TERMINAL_SECOND',{exact:true}).waitFor()
      await send('BROWSER_BACK',3)
      const transcript=jsonObject(await (await context.request.get(new URL('/api/direct-chat/sessions/'+id,address).href)).json())
      assert.deepEqual(jsonRows(transcript.messages).map(m=>m.text),['BROWSER_FIRST','fixture-reply-browser','TERMINAL_SECOND','fixture-reply-browser','BROWSER_BACK','fixture-reply-browser'])
      assert.ok(requests.some(r=>['BROWSER_FIRST','TERMINAL_SECOND','BROWSER_BACK'].every(text=>JSON.stringify(r.messages).includes(text))))
      console.log('Chromium composer -> native Claude -> Chromium transcript and composer: same conversation, three turns.')
    }
  } else if (nativeFixture) {
    assert.ok(nativeProvider)
    await nativeFixture.checkNativeMessageHandoff({context,address,home,dsh,requests,nativeProvider})
  }
  else if (process.argv.includes('--message-handoff')) await checkMessageHandoff({context,address,home,requests})
  else if (process.argv.includes('--session-groups')) await checkNativeSessionGroup({context,address,home})
  else if (process.argv.includes('--turn-footer')) await checkTurnFooter({context,address,home})
  else if (process.argv.includes('--dsh-origin')) await checkDshOrigin(await context.newPage(),address)
  else await checkConfigurations(context,address)
} finally {
  clearTimeout(host.timer);await browser?.close();await nativeProvider?.close();if(host.child?.pid){host.child.kill();await host.exit}provider.closeAllConnections();provider.close()
  await rm(home,{recursive:true,force:true,maxRetries:5,retryDelay:150})
}

function postedConfigId(request: Request): unknown {
  const payload: unknown=request.postDataJSON()
  return isObject(payload) ? payload.configId : undefined
}

async function checkMentionNavigation(page: Page) {
  const input = page.locator('textarea[data-composer-input]')
  const pending = Promise.withResolvers<void>()
  const errors: string[] = []
  const capture = (error: Error) => { errors.push(error.name) }
  page.on('pageerror', capture)
  await page.route('**/api/direct-chat/sessions/*/files?*', async route => {
    await pending.promise
    await route.fulfill({ json: { entries: ['one.txt', 'two.txt'].map(name => ({ name, path: name, directory: false })) } })
  }, { times: 1 })
  try {
    await input.fill('@')
    const menu = page.locator('[data-composer-overlay] [role=listbox]')
    await menu.getByRole('status').waitFor()
    await input.press('ArrowDown')
    await input.press('ArrowUp')
    assert.equal(await input.inputValue(), '@')
    pending.resolve()
    await menu.getByRole('option').last().waitFor()
    await input.press('ArrowDown')
    const selected = await menu.getByRole('option').nth(1).getAttribute('id')
    assert.ok(selected)
    assert.deepEqual({ errors, active: await input.getAttribute('aria-activedescendant') }, { errors: [], active: selected })
    await input.press('Enter')
    assert.equal(await input.inputValue(), '@two.txt ')
    await input.fill('')
    let attempts = 0
    await page.route('**/api/direct-chat/sessions/*/files?path=docs', async route => {
      if (++attempts === 1) return route.fulfill({ status: 503, json: {} })
      await route.fulfill({ json: { entries: [{ name: 'readme', path: 'docs/readme', directory: false }] } })
    }, { times: 2 })
    const failed = page.waitForResponse(response => response.status() === 503 && response.url().endsWith('/files?path=docs'))
    await input.fill('@docs/')
    await failed
    await menu.waitFor({ state: 'detached' })
    await input.fill('')
    await input.fill('@docs/')
    await menu.getByRole('option').waitFor({ timeout: 3000 })
    assert.equal(attempts, 2)
    await input.fill('')
  } finally {
    pending.resolve()
    page.off('pageerror', capture)
  }
}

async function checkConfigurations(context: BrowserContext,address: string) {
  const mcpPage=await context.newPage()
  await checkMcpBindings(mcpPage,address);await mcpPage.close()
  const page=await context.newPage();await openSettings(page,address)
  await button(page,'新建配置').click();await page.getByLabel('名称',{exact:true}).fill('Review')
  await page.getByRole('checkbox',{name:'ui-check'}).click();await button(page,'保存').click()
  await page.getByText('Review',{exact:true}).waitFor()
  for(const width of [1280,390]) {
    await page.setViewportSize({width,height:800});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  }
  // Enter a blank Claude draft via the actual agent switch from an existing empty chat.
  const configId=await page.evaluate(async()=>{
    const snapshot: unknown=await(await fetch('/api/direct-chat/session-configs')).json()
    if (typeof snapshot==='object' && snapshot!==null && 'configs' in snapshot && Array.isArray(snapshot.configs)) {
      const configs: readonly unknown[]=snapshot.configs
      for (const config of configs) {
        if (typeof config==='object' && config!==null && 'name' in config && config.name==='Review' && 'id' in config && typeof config.id==='string') return config.id
      }
    }
    throw Error('Missing Review configuration ID')
  })
  const seed=await page.evaluate(async cwd=>{
    const r=await fetch('/api/direct-chat/sessions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({engine:'codex',cwd})})
    if(!r.ok)throw Error(`Seed: ${r.status}`)
    const data: unknown=await r.json()
    if(typeof data==='object' && data!==null && 'id' in data && typeof data.id==='string')return data.id
    throw Error('Missing seeded session ID')
  },home)
  const chat=await context.newPage()
  const repairs: unknown[]=[], prompts: string[]=[], prepared: string[]=[]
  const configPosts: string[]=[]
  const configEndpoint=/^\/api\/direct-chat\/sessions\/[^/]+\/config$/
  let sessionCreates=0
  let repaired=false, failRefresh=false
  chat.on('request',request=>{
    if(request.method()!=='POST')return
    const path=new URL(request.url()).pathname
    if(path.endsWith('/prompt'))prompts.push(path)
    if(configEndpoint.test(path))configPosts.push(path)
    if(path==='/api/direct-chat/sessions') {
      sessionCreates++
      const posted=postedConfigId(request)
      if(posted===configId || posted==='alternate-conflict')prepared.push(path)
    }
  })
  await chat.route('**/api/direct-chat/engines',async route=>{
    if(failRefresh){failRefresh=false;return route.fulfill({status:503,json:{}})}
    if(repaired)return route.fallback()
    const response=await route.fetch(), catalog=jsonObject(await response.json())
    const engine=jsonRows(catalog.engines).find(item=>item.id==='claude')
    const profile=jsonRows(engine?.profiles).find(item=>item.id==='api')
    assert.ok(profile)
    profile.sessionConfigs=[{id:configId,name:'Review',unavailable:true,mcpName:'browser-mcp',origin:'agy'},
      {id:'alternate-conflict',name:'Alternate conflict',available:false,mcpName:'alternate-mcp',origin:'agy'},
      {id:'missing-inventory',name:'Missing inventory',unavailable:true},
      {id:'incomplete-conflict',name:'Incomplete conflict',available:false,mcpName:'incomplete-mcp'}]
    await route.fulfill({json:catalog})
  })
  await chat.route('**/api/direct-chat/session-configs',async route=>{
    if(route.request().method()!=='POST')return route.fallback()
    repairs.push(route.request().postDataJSON())
    if(repairs.length===1)return route.fulfill({status:409,json:{code:'config_active'}})
    repaired=true;failRefresh=true
    await route.fulfill({json:{}})
  })
  await chat.addInitScript(id=>{
    localStorage.setItem('dsh-direct-chat.active-session',id);localStorage.setItem('dsh-direct-chat.active-panel','1')
  },seed)
  await chat.goto(new URL(address).origin)
  await checkMentionNavigation(chat)
  await chat.getByRole('button',{name:/切换或交接 Agent: Codex/i}).click();await chat.getByText('Claude Code',{exact:true}).last().click()
  await chat.setViewportSize({width:390,height:800})
  const picker=chat.locator('select[aria-label="会话配置"]');await picker.waitFor({state:'attached'})
  const more=button(chat,'会话选项和账号')
  if(await more.getAttribute('aria-expanded')==='false')await more.click()
  await picker.waitFor({state:'visible'})
  assert.equal(await picker.inputValue(),'default')
  for(const label of ['Missing inventory（不可用）','Incomplete conflict（不可用）']) {
    assert.equal(await picker.locator('option').filter({hasText:label}).isDisabled(),true)
  }
  for(const label of ['Alternate conflict（不可用）','Review（不可用）']) {
    assert.equal(await picker.locator('option').filter({hasText:label}).isEnabled(),true)
  }
  const follow=button(chat,'将此 MCP 改为跟随引擎')
  await picker.selectOption('alternate-conflict')
  await chat.getByRole('alert').filter({hasText:/Antigravity \/ alternate-mcp.*Claude Code \/ alternate-mcp/}).waitFor()
  await picker.selectOption(configId)
  await chat.getByRole('alert').filter({hasText:/Antigravity \/ browser-mcp.*Claude Code \/ browser-mcp/}).waitFor()
  assert.equal(await picker.inputValue(),configId)
  const input=chat.locator('textarea[data-composer-input]');await input.fill('BROWSER_CONFIG_TURN');await input.press('Enter')
  await button(chat,'选择其他配置').click();await chat.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='会话配置')
  assert.equal(await chat.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  assert.deepEqual([repairs.length,prompts.length,prepared.length],[0,0,0])
  await follow.click();await chat.getByRole('alert').filter({hasText:'请先关闭正在使用此配置的会话'}).waitFor()
  assert.equal(await picker.inputValue(),configId)
  await follow.click();await chat.getByRole('alert').filter({hasText:'绑定已保存，但未能刷新目录'}).waitFor()
  assert.deepEqual([prompts.length,prepared.length],[0,0])
  const response=chat.waitForResponse(r=>{
    if(!r.url().endsWith('/api/direct-chat/sessions') || r.request().method()!=='POST')return false
    const posted=postedConfigId(r.request())
    return Boolean(posted) && posted!=='default'
  })
  await button(chat,'刷新目录').click();const result=await response;assert.equal(result.status(),201)
  assert.deepEqual(repairs,[{action:'follow-mcp',id:configId,mcpName:'browser-mcp',origin:'agy'},
    {action:'follow-mcp',id:configId,mcpName:'browser-mcp',origin:'agy'}])
  const data=jsonObject(await result.json());assert.equal(data.configId,configId);assert.equal(data.configId,await picker.inputValue())
  const persisted=await chat.evaluate(async id=>{
    const session: unknown=await(await fetch('/api/direct-chat/sessions/'+encodeURIComponent(id))).json()
    if(typeof session==='object' && session!==null && 'configId' in session)return session.configId
  },jsonString(data.id));assert.equal(persisted,data.configId)
  await chat.locator('button[type=submit].dchat-send:not(:disabled)').waitFor()
  assert.equal(prompts.length,0);assert.equal(await input.inputValue(),'BROWSER_CONFIG_TURN')
  await input.press('Enter')
  await chat.getByText('fixture-reply-browser',{exact:true}).first().waitFor()
  assert.ok(requests.some(r=>JSON.stringify(r.messages).includes('BROWSER_CONFIG_TURN')))
  await button(page,'删除').click();await button(page,'确认删除').click();await page.getByText(/仍有会话引用这份配置/).waitFor()

  const id=jsonString(data.id), sessionPath='/api/direct-chat/sessions/'+encodeURIComponent(id)
  const configPath=sessionPath+'/config'
  const second='BROWSER_DEFAULT_CONFIG_TURN', unsent='BROWSER_REVIEW_DRAFT', reply='fixture-reply-browser'
  const firstTurn=['BROWSER_CONFIG_TURN',reply], bothTurns=[...firstTurn,second,reply]
  const waitForIdle=async()=>{
    await chat.waitForFunction(async path=>{
      const response=await fetch(path)
      if (!response.ok) return false
      const state: unknown=await response.json()
      return typeof state==='object' && state!==null && 'busy' in state && state.busy===false &&
        'canSwitchConfig' in state && state.canSwitchConfig===true
    },sessionPath,{polling:200})
  }
  const readSnapshot=async()=>{
    const response=await context.request.get(new URL(sessionPath,address).href)
    assert.equal(response.status(),200)
    return jsonObject(await response.json())
  }
  const readStored=async()=>jsonObject(JSON.parse(savedSession(join(dsh,'direct-chat'),id)))
  const messageTexts=(state: Record<string, unknown>)=>jsonRows(state.messages).map(message=>message.text)
  await waitForIdle()
  const initial=await readStored(), remoteId=jsonString(initial.remoteId)
  assert.ok(remoteId,'the first real Claude turn must have a native session ID')
  const assertSession=async(next: string,texts: string[])=>{
    const current=await readSnapshot()
    assert.deepEqual([current.id,current.engine,jsonObject(current.account).id,current.configId],[id,'claude','api',next])
    assert.deepEqual(messageTexts(current),texts)
    const stored=await readStored()
    assert.deepEqual([stored.id,stored.engine,stored.profileId,stored.remoteId,stored.configId],[id,'claude','api',remoteId,next])
    assert.deepEqual(messageTexts(stored),texts)
    return current
  }
  const assertModel=(state: Record<string, unknown>)=>{
    const model=jsonRows(state.options).find(option=>option.category==='model')
    assert.ok(model,'Claude must expose a model option after the turn')
    assert.ok(jsonRows(model.options).some(choice=>choice.value===model.currentValue),'the selected model must be advertised')
    return model.currentValue
  }
  const model=assertModel(await assertSession(configId,firstTurn))
  const assertTranscript=async(p: Page,texts: string[])=>{
    const messages=p.locator('article.dchat-message')
    for (const [index,text] of texts.entries()) await messages.nth(index).getByText(text,{exact:true}).waitFor()
    assert.equal(await p.evaluate(()=>localStorage.getItem('dsh-direct-chat.active-session')),id)
  }
  const showOptions=async(p: Page)=>{
    const picker=p.locator('select[aria-label="会话配置"]:enabled')
    await picker.waitFor({state:'attached'})
    const toggle=button(p,'会话选项和账号')
    if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded')==='false') await toggle.click()
    await picker.waitFor()
    return picker
  }
  const switchConfig=async(from: string,to: string,draft: string,texts: string[],width: number)=>{
    await chat.setViewportSize({width,height:800})
    const enabledPicker=await showOptions(chat)
    assert.equal(await picker.inputValue(),from)
    assert.equal(await picker.locator('option').filter({hasText:/^Review$/}).isEnabled(),true)
    assert.equal(await picker.locator('option[value=default]').isEnabled(),true)
    const box=await picker.boundingBox();assert.ok(box && box.x>=0 && box.x+box.width<=width)
    await input.fill(draft)
    const send=await chat.locator('button[type=submit].dchat-send').boundingBox()
    const bar=await chat.locator('.dchat-composer-bar').boundingBox()
    assert.ok(send && bar && Math.abs(bar.x+bar.width-send.x-send.width)<20,'send button must stay at the end of the toolbar')
    if (process.env.DC_SCREENSHOTS) await chat.screenshot({path:join(process.env.DC_SCREENSHOTS,`config-${width}.png`)})
    const switched=chat.waitForResponse(r=>r.request().method()==='POST' && configEndpoint.test(new URL(r.url()).pathname))
    await picker.selectOption(to)
    const result=await switched
    assert.equal(new URL(result.url()).pathname,configPath)
    assert.deepEqual(result.request().postDataJSON(),{configId:to})
    assert.equal(result.status(),200)
    await enabledPicker.waitFor()
    assert.equal(await picker.inputValue(),to)
    await assertTranscript(chat,texts)
    assert.equal(await input.inputValue(),draft)
    await assertSession(to,texts)
  }
  // The blank composer already prepared a native-default draft before Review was chosen.
  const createsBeforeSwitch=sessionCreates
  await switchConfig(configId,'default',second,firstTurn,390)
  const requestStart=requests.length
  await chat.locator('button[type=submit].dchat-send:not(:disabled)').waitFor()
  await input.press('Enter')
  await assertTranscript(chat,bothTurns)
  await waitForIdle()
  assert.equal(assertModel(await assertSession('default',bothTurns)),model)
  assert.ok(requests.slice(requestStart).some(({messages})=>{
    const transcript=JSON.stringify(messages)
    return firstTurn.every(text=>transcript.includes(text)) && transcript.includes(second)
  }),'the resumed Claude provider request must contain both turns and the first reply')
  await switchConfig('default',configId,unsent,bothTurns,1280)
  assert.deepEqual(configPosts,[configPath,configPath])
  assert.deepEqual(prompts,[sessionPath+'/prompt',sessionPath+'/prompt'])
  assert.equal(sessionCreates,createsBeforeSwitch,'switching configurations must not create another session')

  // A fresh page uses the saved session and draft instead of the seed init script.
  await chat.close()
  const reopened=await context.newPage()
  await reopened.setViewportSize({width:1680,height:900})
  await reopened.goto(new URL(address).origin)
  await assertTranscript(reopened,bothTurns)
  const reopenedPicker=await showOptions(reopened)
  assert.equal(await reopenedPicker.inputValue(),configId)
  assert.equal(await reopened.locator('textarea[data-composer-input]').inputValue(),unsent)
  await reopened.close()
  console.log('MCP repair, deletion protection, and mobile/desktop config switches passed with the same Claude history, source, and saved draft.')
}
