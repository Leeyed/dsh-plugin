import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserContext, Locator, Page } from 'playwright'
import { isObject, jsonObject, jsonRows, jsonString } from './browser-types.mts'

declare global {
  interface Window { groupMotion: string[] }
}

export async function checkNativeSessionGroup({context,address,home}: { context: BrowserContext; address: string; home: string }) {
  const page=await context.newPage()
  // The network-isolated fixture has only loopback. DSH pauses its native feed
  // when Chromium reports the OS offline, even though the host is reachable.
  await page.addInitScript(()=>Object.defineProperty(navigator,'onLine',{get:()=>true}))
  await page.goto(address)
  const api=async(path: string,data?: object)=>{
    const response=await context.request.fetch(new URL('/api/direct-chat'+path,address).href,data ? {method:'POST',data} : {})
    assert.equal(response.ok(),true,`${path} returned ${response.status()}`)
    return jsonObject(await response.json())
  }
  const groups=async()=>jsonRows((await api('/session-groups')).groups)
  const nativeIds=async()=>(await groups())[0].nativeIds
  const cwd=join(home,'native-group-project'); await mkdir(cwd)
  const sourceId=jsonString((await api('/sessions',{engine:'claude',profileId:'api',cwd})).id)
  await api(`/sessions/${sourceId}/prompt`,{text:'Native group fixture'})
  const deadline=Date.now()+20000
  while ((await api(`/sessions/${sourceId}`)).busy) { assert.ok(Date.now()<deadline); await delay(100) }
  const seeded=await api('/handoff/create',{sourceEngine:'claude',sourceSessionId:sourceId,targetEngine:'native'})
  assert.equal(seeded.seeded,true)
  const id=jsonString(seeded.targetSessionId)
  await page.setViewportSize({width:1280,height:800})
  const button=(scope: Page | Locator,name: string)=>scope.getByRole('button',{name,exact:true})
  const dialog=(name: string)=>page.getByRole('dialog',{name,exact:true})
  const intro=button(page.getByRole('dialog'),'继续')
  await page.addLocatorHandler(intro,()=>intro.click())
  await page.reload()
  const workspace=page.locator('[data-row-key^="workspace:"]').filter({hasText:'native-group-project'}).first()
  const createButton=workspace.locator('button[aria-label="新建会话组"]')
  await createButton.waitFor({state:'attached'})
  await page.mouse.move(1000,700)
  assert.equal(await createButton.isVisible(),false,'Workspace actions should be hidden at rest')
  await workspace.hover()
  assert.equal(await createButton.isVisible(),true)
  await page.mouse.move(1000,700)
  assert.equal(await createButton.isVisible(),false)
  await workspace.click({position:{x:14,y:14}})
  await page.mouse.move(1000,700); await page.keyboard.press('Tab'); await workspace.focus()
  await createButton.waitFor({state:'visible'}); await page.keyboard.press('Tab')
  assert.equal(await createButton.evaluate(el=>el===document.activeElement),true,await page.evaluate(()=>{
    const active=document.activeElement
    return `${active?.tagName}: ${active?.getAttribute('aria-label') || active?.className}`
  }))
  await page.keyboard.press('Enter')
  const create=dialog('新建会话组')
  await create.getByText('工作区：native-group-project',{exact:true}).waitFor()
  await create.getByText(cwd,{exact:true}).waitFor()
  await create.getByRole('textbox',{name:'会话组名称'}).fill('Native and CLI')
  await button(create,'创建').click(); await create.waitFor({state:'hidden'})
  const groupId=jsonString((await groups())[0].id)
  const nativeRow=page.locator(`[data-row-key="session:${id}"]`)
  const group=page.locator('[data-session-group]').filter({has:button(page,'Native and CLI')})
  const toggle=button(group,'Native and CLI'), heading=group.locator('.dchat-session-group-heading')
  const quick=heading.locator('button[aria-label="新建会话"]')
  const icon=toggle.locator('span[aria-hidden=true]').nth(0), arrow=toggle.locator('span[aria-hidden=true]').nth(1)
  await toggle.waitFor(); await workspace.focus(); await page.mouse.move(1000,700)
  assert.deepEqual(await heading.evaluate(el=>[matchMedia('(hover:hover)').matches,el.matches(':hover'),el.matches(':has(:focus-visible)')]),[true,false,false])
  await group.getByText('会话组 · 0',{exact:true}).waitFor()
  assert.deepEqual(await Promise.all([icon.isVisible(),arrow.isVisible(),quick.isVisible()]),[true,false,false])
  if (process.env.GROUP_SCREENSHOT_DIR) await group.screenshot({path:join(process.env.GROUP_SCREENSHOT_DIR,'group-empty.png')})
  await toggle.hover()
  assert.deepEqual(await Promise.all([icon.isVisible(),arrow.isVisible(),quick.isVisible()]),[false,true,true])
  if (process.env.GROUP_SCREENSHOT_DIR) await group.screenshot({path:join(process.env.GROUP_SCREENSHOT_DIR,'group-hover.png')})
  await page.mouse.move(1000,700); await page.keyboard.press('Tab'); await toggle.focus()
  await page.keyboard.press('Tab'); await page.keyboard.press('Tab')
  assert.equal(await quick.evaluate(el=>el===document.activeElement),true)
  const mobile=await context.newPage(); await mobile.setViewportSize({width:1024,height:800})
  await mobile.addInitScript(()=>Object.defineProperty(navigator,'onLine',{get:()=>true}))
  const touch=await context.newCDPSession(mobile)
  await touch.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1})
  await mobile.goto(address)
  const mobileWorkspace=mobile.locator('[data-row-key^="workspace:"]').filter({hasText:'native-group-project'}).first()
  const mobileCreate=mobileWorkspace.locator('button[aria-label="新建会话组"]')
  for (const expanded of [false,true]) {
    if ((await mobileWorkspace.getAttribute('aria-expanded'))!==String(expanded)) await mobileWorkspace.click()
    assert.equal(await mobileCreate.isVisible(),expanded)
  }
  const mobileGroup=mobile.locator('[data-session-group]').filter({has:button(mobile,'Native and CLI')})
  const mobileToggle=button(mobileGroup,'Native and CLI'), mobileQuick=mobileGroup.locator('button[aria-label="新建会话"]')
  for (const expanded of [false,true]) {
    if ((await mobileToggle.getAttribute('aria-expanded'))!==String(expanded)) await mobileToggle.click()
    assert.equal(await mobileQuick.isVisible(),expanded)
  }
  await mobile.close(); await page.bringToFront()
  await button(group,'添加已有会话').click()
  const manage=dialog('管理组内会话')
  const search=manage.getByRole('searchbox',{name:'搜索会话'})
  for (const width of [390,1280]) {
    await page.setViewportSize({width,height:800})
    const box=await search.boundingBox()
    assert.ok(box && box.x>=0 && box.x+box.width<=width)
    if (process.env.GROUP_SCREENSHOT_DIR) await manage.screenshot({path:join(process.env.GROUP_SCREENSHOT_DIR,`group-manage-${width}.png`)})
  }
  await search.fill('no-such-session'); await manage.getByText('没有匹配的会话').waitFor()
  await search.fill('')
  const native=manage.getByRole('checkbox',{name:/DSH 原生/}), cli=manage.getByRole('checkbox',{name:/claude/i})
  await native.check(); await native.uncheck(); await cli.check()
  await button(manage,'完成').click(); await manage.waitFor({state:'hidden'})
  const cliRow=group.locator(`[data-row-key="session:direct-chat:session:${sourceId}"]`)
  await cliRow.waitFor()
  const bounds=await cliRow.boundingBox()
  assert.ok(bounds)
  const point={x:Math.floor(bounds.width/2),y:12}
  await cliRow.click({button:'right',position:point})
  const menu=page.getByRole('menu').filter({hasText:'复制会话 ID'})
  await menu.waitFor()
  const menuBounds=await menu.boundingBox()
  assert.ok(menuBounds && Math.abs(menuBounds.x-bounds.x-point.x)<24,`CLI context menu should open at x=${bounds.x+point.x}, got ${menuBounds?.x}`)
  await page.keyboard.press('Escape'); await menu.waitFor({state:'hidden'})
  await cliRow.hover(); await cliRow.locator('[data-direct-menu-trigger]').click()
  await menu.waitFor(); await page.keyboard.press('Escape'); await menu.waitFor({state:'hidden'})
  await nativeRow.hover()
  await button(nativeRow,'归档会话').waitFor()
  await button(nativeRow,'置顶会话').click()
  await nativeRow.hover(); await button(nativeRow,'取消置顶').click()
  await nativeRow.hover(); await button(nativeRow,'置顶会话').waitFor()
  await button(nativeRow,'移动到会话组…').click()
  const move=dialog('移动会话到组')
  await move.getByRole('combobox',{name:'目标会话组'}).selectOption(groupId)
  await button(move,'移动').click(); await move.waitFor({state:'hidden'})
  assert.deepEqual(await nativeIds(),[id])
  await group.locator(`[data-row-key="session:${id}"]`).waitFor()
  await page.reload(); await workspace.waitFor()
  if (!await group.isVisible()) await workspace.click()
  if ((await toggle.getAttribute('aria-expanded'))!=='true') await toggle.click()
  await group.locator(`[data-row-key="session:direct-chat:session:${sourceId}"]`).waitFor()
  await page.evaluate(()=>{
    const animate=Element.prototype.animate
    window.groupMotion=[]
    Element.prototype.animate=function(this: Element,...args) {
      if (this.hasAttribute('data-direct-row')) window.groupMotion.push(this.getAttribute('data-row-key') || 'exit')
      return animate.apply(this,args)
    }
  })
  await toggle.click(); await toggle.click()
  const motion=await page.evaluate(()=>window.groupMotion)
  assert.ok(motion.includes('exit') && motion.includes(`session:direct-chat:session:${sourceId}`),'Native row entry and exit animations should include CLI members')
  await page.emulateMedia({reducedMotion:'reduce'}); await page.evaluate(()=>window.groupMotion.length=0)
  await toggle.click(); await toggle.click(); assert.deepEqual(await page.evaluate(()=>window.groupMotion),[])
  await page.emulateMedia({reducedMotion:'no-preference'})
  await nativeRow.click()
  await page.locator(`[data-row-key="session:${id}"][aria-selected="true"]`).waitFor()
  const nativeTitle=nativeRow.locator(':scope > span').nth(1)
  await nativeTitle.dblclick()
  const rename=dialog('重命名会话')
  await rename.waitFor({timeout:3500})
  await page.keyboard.press('Escape'); await rename.waitFor({state:'hidden'})
  for (const [action,title] of [['重命名','重命名工作区'],['删除工作区','删除工作区']]) {
    await workspace.click({button:'right'})
    await page.getByRole('menuitem',{name:action,exact:true}).click()
    await dialog(title).waitFor({timeout:3500})
    await page.keyboard.press('Escape'); await dialog(title).waitFor({state:'hidden'})
  }
  async function startInGroup() {
    await toggle.hover(); await quick.click()
    assert.equal(await dialog('新建会话').count(),0)
  }
  async function switchEngine(name: string) {
    await page.getByRole('button',{name:/切换或交接 Agent/}).click()
    await page.getByRole('menuitem',{name,exact:true}).click()
  }
  await startInGroup()
  await group.locator(`[aria-selected="true"][data-row-key^="session:"]:not([data-direct-row]):not([data-row-key="session:${id}"])`).waitFor()
  assert.deepEqual(await nativeIds(),[id],'A provisional native session is not a persisted member')
  await switchEngine('Claude Code')
  await group.locator('[data-row-key^="session:direct-chat:draft:"]').waitFor()
  const composer=page.locator('textarea[data-composer-input]')
  await composer.fill('Grouped session fixture'); await page.locator('button.dchat-send').click()
  const groupedCli=group.locator(`[data-direct-row][data-row-key^="session:direct-chat:session:"]:not([data-row-key="session:direct-chat:session:${sourceId}"])`)
  await groupedCli.waitFor()
  const membership=jsonRows((await api('/sessions')).sessions).find(row=>row.id!==sourceId)?.sessionGroup
  assert.equal(isObject(membership) ? membership.id : undefined,groupId)
  assert.deepEqual(await nativeIds(),[id],'Abandoned native draft must not claim another session')
  await startInGroup()
  await group.locator('[data-row-key^="session:direct-chat:draft:"]').waitFor()
  await switchEngine('DSH 原生')
  const nativeDraft=group.locator(`[aria-selected="true"][data-row-key^="session:"]:not([data-direct-row]):not([data-row-key="session:${id}"])`)
  const newId=jsonString(await nativeDraft.getAttribute('data-row-key')).slice('session:'.length)
  const nativeComposer=page.locator('[data-input-scroll] [contenteditable="true"]')
  await nativeComposer.fill('Native group membership fixture')
  await nativeComposer.press('Enter')
  const saved=Date.now()+12000
  for (;;) {
    const ids=await nativeIds()
    assert.ok(Array.isArray(ids))
    if (ids.includes(newId)) break
    assert.ok(Date.now()<saved,'First native message should persist membership'); await delay(100)
  }
  const removeWorkspace = async (row: Locator) => {
    await row.click({button:'right'})
    await page.getByRole('menuitem',{name:'删除工作区',exact:true}).click()
    const remove = dialog('删除工作区')
    await button(remove,'删除工作区').click()
    await remove.waitFor({state:'hidden',timeout:5000})
    await row.waitFor({state:'detached',timeout:5000})
  }
  await removeWorkspace(workspace)
  await page.reload()
  const folders = page.locator('[data-row-key^="direct-chat:cwd:"], [data-row-key^="workspace:"]')
  await folders.first().waitFor({timeout:8000})
  await page.locator('.dchat-sidebar-refresh:not([aria-disabled])').waitFor({state:'attached',timeout:8000})
  assert.equal(await workspace.count(),0,'The host registration should stay removed after reload')
  assert.ok(jsonRows((await api('/sessions')).sessions).some(row=>row.id===sourceId))
  assert.ok((await groups()).some(row=>row.id===groupId))
  assert.ok((await api(`/sessions/${sourceId}`)).messages, 'CLI history must remain readable after removal')
  const ungrouped = page.locator('[data-row-key="workspace:"]')
  const folder = page.locator('[data-row-key^="direct-chat:cwd:"]').filter({hasText:'native-group-project'})
  const expand = async (row: Locator) => {
    if (await row.getAttribute('aria-expanded') === 'false') await row.click({position:{x:14,y:14}})
  }
  const verifyMembers = async () => {
    await expand(toggle)
    await cliRow.waitFor({timeout:5000})
    await groupedCli.waitFor({timeout:5000})
    for (const member of [id,newId]) await group.locator(`[data-row-key="session:${member}"]`).waitFor({timeout:5000})
  }
  assert.equal(await ungrouped.count(),1)
  await expand(ungrouped)
  await folder.waitFor({timeout:5000})
  const indent = (row: Locator) => row.evaluate(el => getComputedStyle(el).getPropertyValue('--dsh-workspace-indent').trim())
  assert.equal(await indent(folder),'12px')
  await expand(folder)
  await verifyMembers()
  await ungrouped.click()
  await folder.waitFor({state:'detached',timeout:5000})
  await expand(ungrouped)
  await cliRow.waitFor({timeout:5000})
  const register = async (directory: Locator) => {
    await directory.hover()
    await directory.locator('[data-direct-menu-trigger]').click()
    await page.getByRole('menuitem',{name:'添加到 DSH 工作区',exact:true}).click()
    await directory.waitFor({state:'detached',timeout:5000})
  }
  await register(folder)
  await workspace.waitFor({timeout:5000})
  await expand(workspace)
  await verifyMembers()
  console.log('Workspace removal, nested directory collapse, registration and mixed session membership passed.')

  const seedDirectory = async (path: string) => {
    await mkdir(path,{recursive:true})
    const session = jsonString((await api('/sessions',{engine:'claude',profileId:'api',cwd:path})).id)
    await api(`/sessions/${session}/prompt`,{text:'Workspace tree fixture'})
    const deadline = Date.now()+15000
    while ((await api(`/sessions/${session}`)).busy) { assert.ok(Date.now()<deadline); await delay(100) }
    return {
      directory: page.locator(`[data-row-key=${JSON.stringify('direct-chat:cwd:'+path)}]`),
      row: page.locator(`[data-row-key="session:direct-chat:session:${session}"]`),
    }
  }
  const child = await seedDirectory(join(cwd,'repo'))
  const other = await seedDirectory(join(home,'other','repo'))
  await page.reload()
  await expand(ungrouped)
  await register(child.directory)
  const childWorkspace = page.locator('[data-row-key^="workspace:"]').filter({hasText:'repo'})
  const view = async (name: string) => {
    await button(page,'视图选项').click()
    await page.getByRole('menuitem',{name,exact:true}).click()
  }
  await view('按工作区树')
  await expand(workspace)
  await expand(childWorkspace)
  await expand(ungrouped)
  await expand(other.directory)
  for (const mode of ['最近更新','手动排序']) {
    await view(mode)
    assert.equal(await indent(childWorkspace),'12px')
    assert.equal(await indent(other.directory),'12px')
    await child.row.waitFor({timeout:5000})
    await other.row.waitFor({timeout:5000})
    await workspace.click()
    await child.row.waitFor({state:'detached',timeout:5000})
    await other.row.waitFor({timeout:5000})
    await expand(workspace)
    await child.row.waitFor({timeout:5000})
    await ungrouped.click()
    await other.row.waitFor({state:'detached',timeout:5000})
    await child.row.waitFor({timeout:5000})
    await expand(ungrouped)
  }
  await view('按工作区')
  assert.equal(await indent(childWorkspace),'0px')
  assert.equal(await indent(other.directory),'12px')
  console.log('Registered child and identically named unregistered directory remain independent in both workspace views.')
  await other.directory.hover()
  await other.directory.locator('[data-direct-menu-trigger]').click()
  await page.getByRole('menuitem',{name:'新建直连会话',exact:true}).click()
  const draft = page.locator('[data-row-key^="session:direct-chat:draft:"]')
  await draft.waitFor({timeout:5000})
  await composer.fill('Unsent workspace draft')
  const savedChildKey = jsonString(await childWorkspace.getAttribute('data-row-key'))
  await register(other.directory)
  const otherWorkspace = page.locator(`[data-row-key^="workspace:"]:not([data-row-key=${JSON.stringify(savedChildKey)}])`).filter({hasText:'repo'})
  await otherWorkspace.waitFor({timeout:5000})
  await draft.waitFor({timeout:5000})
  if (await ungrouped.isVisible() && await ungrouped.getAttribute('aria-expanded')==='true') await ungrouped.click()
  await removeWorkspace(otherWorkspace)
  await other.directory.waitFor({timeout:5000})
  await draft.waitFor({timeout:5000})
  await ungrouped.click()
  await draft.waitFor({state:'detached',timeout:5000})
  await expand(ungrouped)
  await draft.waitFor({timeout:5000})
  assert.equal(await composer.inputValue(),'Unsent workspace draft')
  console.log('Active CLI draft survives registration, removal and explicit folding.')
  await page.close()
  console.log('Workspace context, membership editing, abandoned drafts and first-turn persistence for native and CLI group sessions passed.')
}
