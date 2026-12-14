import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserContext } from 'playwright'
import { jsonObject, jsonRows, jsonString } from './browser-types.mts'

export async function checkTurnFooter({ context, address, home }: { context: BrowserContext; address: string; home: string }) {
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
  }, id)
  const intro = page.getByRole('dialog').getByRole('button', { name: '继续', exact: true })
  await page.addLocatorHandler(intro, () => intro.click())
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(address)
  const row = (i: number) => page.locator(`article.dchat-message[data-message-index="${i}"]`)
  const priorBranch = row(1).getByRole('button', { name: '在新对话中分支' })
  const tipBranch = row(3).getByRole('button', { name: '在新对话中分支' })
  await priorBranch.waitFor()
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
  await page.close()
  console.log('CLI footer: live usage, dated clock, safe historical branch and responsive layout passed.')
}
