import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type { BrowserContext } from 'playwright'
import { nativeId } from '../../../server/native-history.mjs'

export async function seedSubagentViews(home: string) {
  const parent = randomUUID(), child = randomUUID(), claude = randomUUID()
  const directory = join(home, '.gemini', 'antigravity-cli')
  const logsFor = (id: string) => join(directory, 'brain', id, '.system_generated', 'logs')
  const logs = logsFor(child), parentLogs = logsFor(parent)
  const project = join(home, '.claude', 'projects', 'fixture')
  const agents = join(project, claude, 'subagents')
  for (const path of [logs, parentLogs, agents]) await mkdir(path, { recursive:true })
  const db = new DatabaseSync(join(directory, 'conversation_summaries.db'))
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id,title,workspace_uris,step_count,parent_conversation_id,status,created_at)')
    const add = db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?)')
    for (const id of [parent, child]) add.run(id, 'Fixture', JSON.stringify([pathToFileURL(home).href]), 1,
      id === parent ? null : parent, 'CASCADE_RUN_STATUS_IDLE', '2000-01-01T00:00:00.000Z')
  } finally { db.close() }
  const request = { type:'user', uuid:'u', parentUuid:null, sessionId:claude, cwd:home,
    timestamp:new Date().toISOString(), message:{content:'Fixture task'} }
  await writeFile(join(project, claude + '.jsonl'), JSON.stringify(request) + '\n')
  await writeFile(join(agents, 'agent-worker.jsonl'), JSON.stringify({ ...request, isSidechain:true, agentId:'worker' }) + '\n')
  const input = { type:'USER_INPUT', step_index:0, content:'<USER_REQUEST>Fixture task</USER_REQUEST>' }
  await writeFile(join(parentLogs, 'transcript.jsonl'), JSON.stringify(input) + '\n')
  const setRunning = async (running: boolean, timed = true) => {
    const startedAt = Date.now() - 45_000
    await writeFile(join(logs, 'transcript.jsonl'), [
      timed ? { ...input, created_at:new Date(startedAt).toISOString() } : input,
      { type:'PLANNER_RESPONSE', step_index:1, source:'MODEL', status:running ? 'GENERATING' : 'DONE', content:running ? '' : 'Fixture result' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    return startedAt
  }
  return { setRunning, agy:nativeId('agy', child), claude:nativeId('claude', claude) }
}

export async function checkSubagentViews(context: BrowserContext, address: string, fixture: Awaited<ReturnType<typeof seedSubagentViews>>) {
  const screenshots = process.env.SUBAGENT_SCREENSHOT_DIR
  if (screenshots) await mkdir(screenshots, {recursive:true})
  for (const width of [1280, 390]) {
    for (const engine of ['agy','claude'] as const) {
      const page = await context.newPage()
      try {
        await fixture.setRunning(true)
        await page.setViewportSize({width, height:800})
        if (width === 390) await (await context.newCDPSession(page)).send('Emulation.setTouchEmulationEnabled', {enabled:true})
        await page.addInitScript(id => {
          localStorage.setItem('dsh-direct-chat.active-session', id)
          localStorage.setItem('dsh-direct-chat.active-panel', '1')
        }, fixture[engine])
        const intro = page.getByRole('dialog').getByRole('button', {name:'继续', exact:true})
        await page.addLocatorHandler(intro, () => intro.click())
        await page.goto(address)
        const status = (text:string) => page.locator('.dchat-transcript .dchat-status').getByText(text, {exact:true})
        if (engine === 'claude') {
          const trigger = page.locator('button.dchat-agent-trigger')
          await trigger.focus({timeout:8000})
          await trigger.press('Enter')
          const row = page.locator('.dchat-agent-row').filter({hasText:'状态未知'})
          await row.press('Enter', {timeout:5000})
          await status('状态未知').waitFor({timeout:5000})
          assert.equal(await page.locator('.dchat-send, textarea[data-composer-input]').count(), 0)
        } else {
          await status('运行中').waitFor({timeout:8000})
          assert.equal(await page.getByRole('button', {name:'停止当前回复'}).count(), 0)
          assert.equal(await page.locator('.dchat-transcript').getByText('本轮已结束，未返回正文').count(), 0)
          await fixture.setRunning(false)
          await status('已完成').waitFor({timeout:8000})
          await page.getByText('Fixture result', {exact:true}).waitFor({timeout:5000})
          assert.equal(await status('运行中').count(), 0)
        }
        assert.ok(await page.locator('.dchat-transcript .dchat-status').evaluate(node =>
          node.getBoundingClientRect().right <= innerWidth && node.scrollWidth <= node.clientWidth))
        if (engine === 'agy') {
          await fixture.setRunning(true, false)
          await page.getByRole('button', {name:'返回父会话'}).click({timeout:5000})
          const trigger = page.locator('button.dchat-agent-trigger')
          await trigger.press('Enter', {timeout:5000})
          const panel = page.getByRole('dialog', {name:'子代理会话'})
          const rowStatus = panel.locator('.dchat-agent-status')
          await rowStatus.getByText('运行中', {exact:true}).waitFor({timeout:8000})
          if (screenshots) await page.screenshot({animations:'disabled', path:join(screenshots, `subagents-untimed-${width}.png`)})

          const startedAt = await fixture.setRunning(true)
          await page.clock.setFixedTime(startedAt + 45_000)
          await rowStatus.getByText('运行中 · 45秒', {exact:true}).waitFor({timeout:12_000})
          await page.clock.setFixedTime(startedAt + 47_000)
          await rowStatus.getByText('运行中 · 47秒', {exact:true}).waitFor({timeout:5000})
          assert.ok(await panel.evaluate(node => {
            const { left, right } = node.getBoundingClientRect()
            return left >= 0 && right <= innerWidth
          }))
          if (screenshots) await page.screenshot({animations:'disabled', path:join(screenshots, `subagents-timed-${width}.png`)})

          await fixture.setRunning(false)
          await rowStatus.getByText('已完成', {exact:true}).waitFor({timeout:12_000})
        }
        console.log(engine, width, 'subagent view passed')
      } finally { await page.close() }
    }
  }
}
