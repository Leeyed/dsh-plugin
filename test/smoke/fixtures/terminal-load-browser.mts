import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Page } from 'playwright'

export async function checkTerminalLoad(first: Page, address: string, id: string, pid: number) {
  const rounds = Number(process.argv.find(arg=>arg.startsWith('--terminal-rounds='))?.split('=')[1] ?? 6)
  assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 360, 'Expected --terminal-rounds=1..360')
  const browser = first.context().browser()
  assert.ok(browser)
  const context = await browser.newContext({locale:'zh-CN',serviceWorkers:'block'})
  await context.route('**/*',route => new URL(route.request().url()).origin === new URL(address).origin ? route.fallback() : route.abort())
  try {
    const second = await context.newPage()
    const errors:string[] = []
    second.on('pageerror',error => errors.push(error.name))
    await second.addInitScript(id => {
      localStorage.setItem('dsh-direct-chat.active-session',id)
      localStorage.setItem('dsh-direct-chat.active-panel','1')
    },id)
    const intro = second.getByRole('dialog').getByRole('button',{name:'继续',exact:true})
    await second.addLocatorHandler(intro,()=>intro.click())
    await second.goto(address)
    const screen = (page:Page) => page.locator('[data-sidebar-terminal] .xterm-rows')
    const marker = (page:Page,text:string) => screen(page).getByText(text,{exact:true}).first().waitFor({timeout:20000})
    await second.locator('button.dchat-files-icon').waitFor()
    if (await intro.isVisible()) await intro.click()
    const panel = second.locator('#dchat-workspace-diff')
    if (!await panel.getAttribute('data-sidebar-right-open',{timeout:5000})) await second.locator('button.dchat-files-icon').click()
    const tab = await panel.locator('[data-sidebar-right-tab]:has([data-sidebar-terminal])').getAttribute('data-sidebar-right-tab',{timeout:8000})
    assert.ok(tab)
    await panel.locator(`[data-dockkit-tab="${tab}"]`).click({timeout:5000})
    await marker(second,'DIRECT_CHAT')
    const control = first.getByRole('button',{name:'接管终端'})
    await control.waitFor({timeout:5000})
    const pages = [first,second]
    const clients = await Promise.all(pages.map(page=>page.context().newCDPSession(page)))
    const memory = async () => {
      const heapMiB = await Promise.all(clients.map(async client => {
        await client.send('HeapProfiler.collectGarbage')
        return Math.round((await client.send('Runtime.getHeapUsage')).usedSize / 1048576)
      }))
      const status = readFileSync(`/proc/${pid}/status`,'utf8')
      const rss = Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1])
      assert.ok(rss > 0)
      return {hostRssMiB:Math.round(rss/1024),heapMiB}
    }
    const command = async (page:Page,text:string) => {
      await page.locator('[data-sidebar-terminal] .xterm-helper-textarea').focus()
      await page.keyboard.insertText(text)
      await page.keyboard.press('Enter')
    }
    console.log('Terminal baseline',await memory())
    // Each round writes 8 MiB before PTY newline expansion, paced to exercise both renderers.
    const start = performance.now()
    for (let round=1;round<=rounds;round++) {
      await command(second,`node -e 'let n=0;const s=("x".repeat(63)+"\\n").repeat(256),t=setInterval(()=>{process.stdout.write(s);if(++n===512){clearInterval(t);console.log("ROUND_"+${round})}},20)'`)
      await Promise.all(pages.map(page=>marker(page,`ROUND_${round}`)))
      console.log(`Terminal ${round*8} MiB`,{seconds:Math.round((performance.now()-start)/1000),...await memory()})
    }
    assert.deepEqual(errors,[])
    await second.close()
    // The control button disappears while reconnecting, before xterm enables stdin.
    const reconnect = Promise.withResolvers<void>()
    const status = first.locator('[data-sidebar-terminal] [role=status]')
    const path = `/api/direct-chat/sessions/${id}/terminal`
    await first.route(url=>url.pathname===path && url.searchParams.has('attach'),async route=>{
      await reconnect.promise
      await route.continue()
    },{times:1})
    try {
      await control.click({timeout:5000})
      await control.waitFor({state:'hidden',timeout:5000})
      assert.ok(await status.isVisible())
    } finally { reconnect.resolve() }
    await status.waitFor({state:'detached',timeout:5000})
    const [write] = await Promise.all([
      first.waitForResponse(res=>new URL(res.url()).pathname===path && res.request().method()==='POST' &&
        res.request().postDataJSON().action==='write',{timeout:5000}),
      command(first,'printf "RECLAIM_%s\\n" OK'),
    ])
    assert.equal(write.status(),200)
    await marker(first,'RECLAIM_OK')
  } finally { await context.close() }
}
