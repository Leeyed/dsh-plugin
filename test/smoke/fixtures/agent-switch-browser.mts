import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Locator, Page } from 'playwright'

async function controlStyle(button: Locator) {
  return button.evaluate(async el=>{
    await Promise.allSettled(el.getAnimations().filter(a=>a instanceof CSSTransition).map(a=>a.finished))
    const {backgroundColor,backgroundImage,boxShadow,color,fontWeight} = getComputedStyle(el)
    return {backgroundColor,backgroundImage,boxShadow,color,fontWeight}
  },undefined,{timeout:4000})
}

export async function checkAgentThemes(page: Page, theme: string) {
  const selectors: Record<string,string> = {
    'dsh-plugin-eva-theme':'html[data-eva-magi] .eva-corner-stack',
    'dsh-theme-endfield':'[data-plugin="dsh-theme-endfield"]',
    'dsh-theme-cyberpunk2077':'#cp2077-hud',
    'dsh-claude-style':'body[data-dsh-claude-style]',
  }
  if (selectors[theme]) await page.locator(selectors[theme]).first().waitFor({state:'attached',timeout:6000})
  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:800})
    for (const colorScheme of ['light','dark'] as const) {
      if (theme==='dsh-theme-cyberpunk2077' && colorScheme==='light') continue
      await page.emulateMedia({colorScheme})
      await page.waitForFunction(dark=>document.body.hasAttribute('data-ds-dark-theme')===dark,colorScheme==='dark',{timeout:4000})
      await checkAgentSwitch(page,`${theme}-${width}-${colorScheme}`)
    }
  }
  console.log(theme,'agent menu passed')
}

export async function checkAgentSwitch(page: Page, capture: string) {
  const trigger = page.locator('.dchat-agent-switch:visible')
  const name = await trigger.locator('.dchat-agent-switch-label').textContent({timeout:4000})
  assert.ok(name)
  const eva = await page.locator('html[data-eva-magi]').count()
  let hover
  if (eva) {
    await page.mouse.move(1,1)
    const model = page.locator('[data-slot="conversation.input.model"] button:visible').first()
    const idle = await controlStyle(model)
    assert.notEqual(idle.backgroundImage,'none')
    assert.deepEqual(await controlStyle(trigger),idle,`${capture}: Agent should match the model selector`)
    await trigger.hover({timeout:4000})
    hover = await controlStyle(trigger)
    assert.equal(hover.backgroundImage,idle.backgroundImage)
    assert.notEqual(hover.backgroundColor,idle.backgroundColor)
  }
  await trigger.click({timeout:4000})
  if (hover) {
    await page.mouse.move(1,1)
    assert.deepEqual(await controlStyle(trigger),hover,`${capture}: expanded Agent keeps the hover treatment`)
  }
  const current = page.getByRole('menuitem',{name,exact:true})
  await current.waitFor({timeout:4000})
  if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',
    path:join(process.env.THEME_SCREENSHOT_DIR,`agent-${capture}.png`)})
  const state = await current.evaluate(el=>{
    const menu = el.closest('[role=menu]')!.getBoundingClientRect()
    const check = el.querySelector(':scope > svg')?.getBoundingClientRect()
    return {opacity:getComputedStyle(el).opacity, disabled:el.matches(':disabled'),
      checkVisible:!!check && el.contains(document.elementFromPoint(check.x+check.width/2,check.y+check.height/2)),
      fits:menu.left>=0 && menu.top>=0 && menu.right<=innerWidth && menu.bottom<=innerHeight}
  })
  assert.deepEqual(state,{opacity:'1',disabled:false,checkVisible:true,fits:true},capture)
  await current.click({timeout:3000})
  await current.waitFor({state:'hidden',timeout:3000})
  assert.equal(await trigger.locator('.dchat-agent-switch-label').textContent(),name)
}
