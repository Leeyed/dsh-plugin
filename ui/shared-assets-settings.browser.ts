// Component smoke with synthetic assets and controlled fetch completions only.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { Browser, chromium as chromiumType } from 'playwright'

const require = createRequire(import.meta.url)
const { chromium }: { chromium: typeof chromiumType } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const resolveDir = fileURLToPath(new URL('.', import.meta.url))
const primitives = `
  export const Button = ({variant, size, ...props}) => <button {...props}/>;
  export const Input = props => <input {...props}/>;
  export const Tag = ({children}) => <span>{children}</span>, Tooltip = ({children}) => children;
  export const MarkdownText = ({text}) => <pre>{text}</pre>;
  export const SegmentedControl = ({options, onChange}) => options.map(({value, label}) =>
    <button key={value} onClick={() => onChange(value)}>{label}</button>);
  export const SegmentedTabs = ({items, onChange}) => items.map(({value, label}) =>
    <button key={value} onClick={() => onChange(value)}>{label}</button>);
  export const Switch = ({checked, label, onChange}) =>
    <input type="checkbox" aria-label={label} checked={checked} onChange={event => onChange(event.target.checked)} />;
  export const IconChevronDownOutlineRegular = () => null, IconChevronUpOutlineRegular = () => null,
    IconRefreshOutlineRegular = () => null, StateDot = () => null, writeClipboard = () => {};
`
const fixture = String.raw`
  import {useState} from 'react';
  import {createRoot} from 'react-dom/client';
  import {SkillsManager, sharedAssetsCopy} from './SharedAssetsSettings.tsx';
  import {DirectChatSettings, directChatSettingsCopy} from './DirectChatSettings.tsx';
  const t = (key, params) => (sharedAssetsCopy.en[key] || directChatSettingsCopy.en[key] || key).replace(/\{(\w+)\}/g, (_, k) => params[k]);
  function App() {
    const [report, setReport] = useState(() => JSON.parse(document.body.dataset.report));
    if (!report) return <DirectChatSettings initialTab="skills" t={t}/>;
    return <SkillsManager report={report} onReportChange={setReport} loading={false} t={t}/>;
  }
  createRoot(document.querySelector('main')).render(<App/>);
`
let browser: Browser
let script: string
before(async () => {
  const result = await build({
    stdin: { contents: fixture, resolveDir, loader: 'tsx' }, bundle: true, write: false, jsx: 'automatic',
    plugins: [{ name: 'fixture-primitives', setup(build) {
      build.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'primitives', namespace: 'fixture' }))
      build.onResolve({ filter: /^\.\/(Archive|Engine|SessionConfig)Settings\.tsx$/ }, () => ({ path: 'other-tabs', namespace: 'fixture' }))
      build.onLoad({ filter: /^other-tabs$/, namespace: 'fixture' }, () => ({
        contents: 'export const ArchiveSettings = () => null, EngineSettings = () => null, SessionConfigSettings = () => null',
      }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: primitives, resolveDir, loader: 'tsx' }))
    } }],
  })
  script = result.outputFiles[0].text
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close() })

const shared = { name: 'sample', scope: 'all', enabledEngines: ['dsh', 'claude', 'codex', 'agy'] }
const detail = { ...shared, content: 'original', sourceEngine: 'canonical', sources: [{ engine: 'canonical' }] }
const conflict = { name: 'conflict', scope: 'partial', enabledEngines: ['dsh', 'codex'], hasConflict: true, hasDuplicate: true }
const versions = { ...conflict, content: 'first', sourceEngine: 'dsh', sources: [{ engine: 'dsh' }, { engine: 'codex' }] }
const skillUrl = '/api/direct-chat/shared-assets/skill'
const instructionsUrl = '/api/direct-chat/shared-assets/instructions'

async function mount(t: TestContext, skills?: (typeof shared & { hasDuplicate?: boolean; hasConflict?: boolean })[]) {
  const page = await browser.newPage()
  t.after(() => page.close())
  page.setDefaultTimeout(3000)
  await page.route('**/*', route => route.abort())
  await page.setContent('<main></main>')
  const calls = await page.evaluateHandle(report => {
    document.body.dataset.report = JSON.stringify(report)
    const calls: { url: string; method: string; body: unknown; resolve: (response: Response) => void }[] = []
    window.fetch = (input, init) => new Promise<Response>(resolve => {
      calls.push({ url: String(input), method: init?.method ?? 'GET', resolve,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null })
    })
    return calls
  }, skills ? { summary: {}, skills: { skills } } : null)
  await page.addScriptTag({ content: script })
  const requests = () => calls.evaluate(rows => rows.map(({ url, method, body }) => ({ url, method, body })))
  const reply = async (index: number, data: object, status = 200) => {
    await page.waitForFunction(({ rows, index }) => rows.length > index, { rows: calls, index })
    await calls.evaluate(async (rows, response) => {
      rows[response.index].resolve(Response.json(response.data, { status: response.status }))
      // Let fetch, body parsing and React's queued render finish before checking for stale updates.
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    }, { index, data, status })
  }
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true })
  const newDraft = async () => {
    await button('+ New').click()
    await page.getByPlaceholder('e.g. code-review').fill('new-skill')
    await page.locator('textarea').fill('unsaved draft')
  }
  return { page, button, requests, reply, newDraft }
}

const scan = (name: string) => ({ summary: {}, skills: { skills: [{ ...shared, name }] } })

test('a partial history migration reports the remaining work instead of success', async t => {
  const { page, button, requests, reply } = await mount(t)
  const profiles = [
    { engineId: 'claude', profileId: 'first', name: 'First account', needsMigration: true, divergedFiles: 1 },
    { engineId: 'codex', profileId: 'second', name: 'Second account', needsMigration: true, divergedFiles: 1 },
  ]
  const report = { ...scan('original'), profiles, summary: { profilesNeedingMigration: 2 } }
  await reply(0, report)
  await button('Engines & Accounts').click()
  assert.equal(await page.getByText(/Manual repair for separate conversation history only/).count(), 1)
  await button('Details').click()
  assert.deepEqual(await page.locator('.dchat-shared-subinfo').allTextContents(), ['ClaudeFirst accountUnmerged', 'CodexSecond accountUnmerged'])
  assert.deepEqual((await requests()).map(call => call.method), ['GET', 'GET'])
  await button('Merge History').click()
  assert.deepEqual((await requests())[2], { method: 'POST', url: '/api/direct-chat/shared-assets/migrate-history', body: { includeOrphans: true } })
  await reply(2, { ok: false, migratedCount: 1, scan: { ...report, profiles: profiles.slice(1), summary: { profilesNeedingMigration: 1 } } })
  assert.match(await page.getByRole('alert').innerText(), /incomplete.*Completed: 1/i)
  assert.equal(await page.getByText('First account', { exact: true }).count(), 0)
  assert.equal(await page.getByText('Second account', { exact: true }).count(), 1)
  assert.equal(await button('Copy backup path').count(), 0)
  assert.ok(await button('Merge History').isEnabled())
  await page.setViewportSize({ width: 390, height: 844 })
  await button('Merge History').click()
  await reply(3, { ok: true, migratedCount: 1, backupDir: '/fixture/backup', scan: scan('original') })
  assert.match(await page.getByRole('status').innerText(), /Merged history for 1/)
  assert.equal(await button('Copy backup path').count(), 1)
  assert.equal(await button('Merge History').count(), 0)
})
const instructions = (canonicalContent: string) => ({ canonicalContent, items: [
  { engine: 'codex', specificContent: 'codex rules', includeShared: false, status: 'custom' },
  { engine: 'claude', specificContent: 'claude rules', includeShared: true, status: 'composed' },
] })

test('an older scan cannot replace a newer scan', async t => {
  const { button, reply } = await mount(t)
  await reply(0, scan('original'))
  await button('Rescan').click()
  await button('Rescan').click()
  await reply(3, scan('latest'))
  await reply(2, scan('stale'))
  assert.equal(await button('latest').count(), 1)
})

test('a scan started before a skill operation cannot replace its result', async t => {
  const { button, reply, newDraft } = await mount(t)
  await reply(0, scan('original'))
  await button('Rescan').click()
  await newDraft()
  await button('Save').click()
  await reply(3, { scan: { ...scan('new-skill'), scannedAt: 300 } })
  await reply(2, { ...scan('stale'), scannedAt: 200 })
  assert.equal(await button('new-skill').count(), 1)
})

for (const first of ['save','scan']) {
  test(`a newer skills scan survives a stale save snapshot (${first} responds first)`, async t => {
    const { button, reply, newDraft } = await mount(t)
    await reply(0, { ...scan('original'), scannedAt: 100 })
    await newDraft()
    await button('Save').click()
    await button(/Back to Skills/).click()
    await button('Rescan').click()
    const save = () => reply(2, { scan: { ...scan('older-snapshot'), scannedAt: 200 } })
    const refresh = () => reply(3, { ...scan('current-skill'), scannedAt: 300 })
    if (first === 'save') { await save(); await refresh() }
    else { await refresh(); await save() }
    assert.equal(await button('current-skill').count(), 1)
    assert.equal(await button('older-snapshot').count(), 0)
  })
}

test('shared-only fallback files show Shared without claiming specific rules', async t => {
  const { page, button, reply } = await mount(t)
  await button('Global Instructions').click()
  const data = instructions('shared rules')
  data.items[0] = { engine: 'codex', specificContent: '', includeShared: true, status: 'composed' }
  await reply(2, data)
  const label = page.locator('.dchat-inst-header .dchat-detail-title-group span')
  await page.getByRole('tab', { name: 'Codex' }).click()
  assert.equal(await label.textContent(), 'Shared')
  await page.getByRole('tab', { name: 'Claude' }).click()
  assert.equal(await label.textContent(), 'Shared + Specific')
})

test('instruction rescan keeps edits made after it started and still refreshes untouched drafts', async t => {
  const { page, button, reply } = await mount(t)
  await button('Global Instructions').click()
  await reply(2, instructions('original'))
  await button('Edit').click()
  await button('Rescan').click()
  await reply(3, instructions('fresh'))
  assert.equal(await page.locator('textarea').inputValue(), 'fresh')
  await button('Rescan').click()
  await page.locator('textarea').fill('my draft')
  await reply(4, instructions('outdated'))
  assert.equal(await page.locator('textarea').inputValue(), 'my draft')
  assert.ok(await button('Save & Sync').isEnabled())
})

test('a shared save updates the baseline without discarding later typing', async t => {
  const { page, button, reply, requests } = await mount(t)
  await button('Global Instructions').click()
  await reply(2, instructions('original'))
  await button('Edit').click()
  await page.locator('textarea').fill('saved')
  await button('Save & Sync').click()
  assert.deepEqual((await requests())[3], { method: 'POST', url: `${instructionsUrl}/shared`, body: { content: 'saved' } })
  await page.locator('textarea').fill('later edit')
  await reply(3, { instructions: instructions('saved') })
  assert.equal(await page.locator('textarea').inputValue(), 'later edit')
  assert.ok(await button('Save & Sync').isEnabled())
  await page.locator('textarea').fill('saved')
  assert.ok(await button('Save & Sync').isDisabled())
})

test('the initial prefetch cannot revive old instructions after a successful save', async t => {
  const { page, button, reply } = await mount(t)
  await button('Global Instructions').click()
  await reply(2, instructions('original'))
  await button('Edit').click()
  await page.locator('textarea').fill('saved')
  await button('Save & Sync').click()
  await reply(3, { instructions: instructions('saved') })
  await reply(1, instructions('stale prefetch'))
  await button('Skills').click()
  await button('Global Instructions').click()
  await button('Edit').click()
  assert.equal(await page.locator('textarea').inputValue(), 'saved')
})

test('a silent instruction read cannot replace a manual refresh or a later toggle', async t => {
  const { page, button, reply } = await mount(t)
  await reply(1, instructions('seed'))
  await button('Global Instructions').click()
  await button('Rescan').click()
  await reply(3, instructions('newer'))
  await reply(2, instructions('obsolete'))
  await button('Edit').click()
  assert.equal(await page.locator('textarea').inputValue(), 'newer')
  await page.getByRole('tab', { name: 'Codex' }).click()
  await button('Rescan').click()
  await page.getByRole('checkbox').check()
  await reply(4, instructions('refresh'))
  assert.ok(await page.getByRole('checkbox').isChecked())
})

for (const status of [200, 500]) {
  test(`an instruction read (${status}) cannot overwrite a later save or its notice`, async t => {
    const { page, button, reply } = await mount(t)
    await button('Global Instructions').click()
    await reply(2, instructions('original'))
    await button('Edit').click()
    await button('Rescan').click()
    await page.locator('textarea').fill('saved')
    await button('Save & Sync').click()
    await reply(4, { instructions: instructions('saved') })
    await reply(3, status === 200 ? instructions('stale') : { message: 'stale error' }, status)
    assert.equal(await page.locator('textarea').inputValue(), 'saved')
    assert.ok(await button('Save & Sync').isDisabled())
    assert.ok(await button('Rescan').isEnabled())
    assert.equal(await page.getByRole('alert').count(), 0)
  })
}

test('a late engine rescan and save cannot overwrite another engine or its shared toggle', async t => {
  const { page, button, reply, requests } = await mount(t)
  await button('Global Instructions').click()
  await reply(2, instructions('original'))
  await page.getByRole('tab', { name: 'Codex' }).click()
  await button('Rescan').click()
  await page.getByRole('tab', { name: 'Claude' }).click()
  await button('Edit').click()
  await page.locator('textarea').fill('edited')
  await reply(3, instructions('refresh'))
  assert.equal(await page.locator('textarea').inputValue(), 'edited')
  assert.ok(await page.getByRole('checkbox').isChecked())
  await button('Save').click()
  assert.deepEqual((await requests())[4], { method: 'POST', url: `${instructionsUrl}/engine`,
    body: { engine: 'claude', includeShared: true, specificContent: 'edited' } })
  await page.getByRole('tab', { name: 'Codex' }).click()
  await button('Edit').click()
  await page.locator('textarea').fill('codex edit')
  await reply(4, { instructions: instructions('saved') })
  assert.equal(await page.locator('textarea').inputValue(), 'codex edit')
  assert.equal(await page.getByRole('checkbox').isChecked(), false)
})

test('linking an identical copy to shared clears only the submitted specific content', async t => {
  const { page, button, reply, requests } = await mount(t)
  await button('Global Instructions').click()
  const seed = instructions('codex rules')
  await reply(2, { ...seed, items: [{ ...seed.items[0], matchesShared: true }] })
  await page.getByRole('tab', { name: 'Codex' }).click()
  await button('Link to Shared').click()
  assert.deepEqual((await requests())[3], { method: 'POST', url: `${instructionsUrl}/engine`,
    body: { engine: 'codex', includeShared: true, specificContent: '' } })
  await button('Edit').click()
  await page.locator('textarea').fill('new rules')
  await reply(3, { instructions: { ...seed, items: [{ ...seed.items[0], includeShared: true, specificContent: '', status: 'linked' }] } })
  assert.equal(await page.locator('textarea').inputValue(), 'new rules')
  assert.ok(await page.getByRole('checkbox').isChecked())
  assert.ok(await button('Save').isEnabled())
})

test('a previous tab read cannot replace the reopened manager cache', async t => {
  const { page, button, reply } = await mount(t)
  await button('Global Instructions').click()
  await button('Skills').click()
  await button('Global Instructions').click()
  await reply(3, instructions('current'))
  await reply(2, instructions('old tab'))
  await button('Skills').click()
  await button('Global Instructions').click()
  await button('Edit').click()
  assert.equal(await page.locator('textarea').inputValue(), 'current')
})

test('a delayed instruction save cannot replace a newer manual skills scan', async t => {
  const { page, button, reply } = await mount(t)
  await reply(0, scan('initial-skill'))
  await button('Global Instructions').click()
  await reply(2, instructions('original'))
  await button('Edit').click()
  await page.locator('textarea').fill('saved')
  await button('Save & Sync').click()
  await button('Skills').click()
  await button('Rescan').click()
  await reply(4, scan('current-skill'))
  await reply(3, { instructions: instructions('saved'), scan: scan('initial-skill') })
  assert.equal(await button('current-skill').count(), 1)
  assert.equal(await button('initial-skill').count(), 0)
})

for (const status of [200, 500]) {
  test(`an older instruction save finishes after a newer save (${status}) on a reopened tab`, async t => {
    const { page, button, reply } = await mount(t)
    const editor = page.locator('textarea')
    const save = async (read: number, baseline: string, content: string) => {
      await button('Global Instructions').click()
      await reply(read, instructions(baseline))
      await button('Edit').click()
      await editor.fill(content)
      await button('Save & Sync').click()
    }
    await save(2, 'original', 'first save')
    await button('Skills').click()
    await save(4, 'original', 'second save')
    await reply(5, status === 200 ? { instructions: instructions('second save') } : { message: 'failed' }, status)
    await reply(3, { instructions: instructions('first save') })
    assert.equal(await editor.inputValue(), 'second save')
    assert.equal(await button('Save & Sync').isDisabled(), status === 200)
    await button('Skills').click()
    await button('Global Instructions').click()
    await button('Edit').click()
    assert.equal(await editor.inputValue(), status === 200 ? 'second save' : 'first save')
  })
}

for (const editAgain of [false, true]) {
  test(`a save spanning a tab change supersedes the reopened read (new draft: ${editAgain})`, async t => {
    const { page, button, reply } = await mount(t)
    await button('Global Instructions').click()
    await reply(2, instructions('original'))
    await button('Edit').click()
    await page.locator('textarea').fill('saved')
    await button('Save & Sync').click()
    await button('Skills').click()
    await button('Global Instructions').click()
    await button('Edit').click()
    if (editAgain) await page.locator('textarea').fill('next draft')
    await reply(3, { instructions: instructions('saved') })
    await reply(4, instructions('stale'))
    assert.equal(await page.locator('textarea').inputValue(), editAgain ? 'next draft' : 'saved')
    await page.locator('textarea').fill('saved')
    assert.ok(await button('Save & Sync').isDisabled())
  })
}

for (const status of [200, 500]) {
  test(`a late detail response (${status}) cannot replace a new skill or show its error`, async t => {
    const { page, button, requests, reply, newDraft } = await mount(t, [shared])
    await button('sample').click()
    await newDraft()
    await reply(0, status === 200 ? detail : { message: 'stale error' }, status)
    assert.equal(await page.getByText('New Skill', { exact: true }).count(), 1)
    assert.equal(await page.getByRole('alert').count(), 0)
    assert.equal(await page.locator('textarea').inputValue(), 'unsaved draft')
    assert.equal((await requests()).length, 1)
  })
}

test('removing a conflicting skill opens source selection and saves only the chosen version and remaining engines', async t => {
  const { page, button, requests, reply } = await mount(t, [conflict])
  await page.getByRole('tab', { name: /Codex/ }).click()
  await button('Remove').click()
  assert.deepEqual(await requests(), [{ method: 'GET', url: `${skillUrl}?name=conflict`, body: null }])
  await reply(0, versions)
  assert.equal(await button('Save').isDisabled(), true)
  await button('Edit').click()
  await page.locator('textarea').press('Control+s')
  assert.equal((await requests()).length, 1)
  await page.locator('.dchat-source-pills').getByText('Codex').click()
  await reply(1, { ...versions, sourceEngine: 'codex', content: 'second' })
  await button('Save').click()
  assert.deepEqual((await requests())[2], { method: 'POST', url: skillUrl,
    body: { name: 'conflict', sourceEngine: 'codex', content: 'second', engines: ['dsh'] } })
})

test('conflict preview and a failed or pending version switch cannot implicitly choose the source', async t => {
  const { page, button, requests, reply } = await mount(t, [conflict])
  await page.getByRole('tab', { name: /Codex/ }).click()
  await button(/conflict/i).click()
  await reply(0, versions)
  assert.equal(await button('Save').isDisabled(), true)
  const sources = page.locator('.dchat-source-pills')
  await sources.getByText('DSH').click()
  await reply(1, versions)
  assert.equal(await button('Save').isEnabled(), true)
  await sources.getByText('Codex').click()
  assert.equal(await button('Save').isDisabled(), true)
  await reply(2, { message: 'unavailable' }, 500)
  assert.equal(await button('Save').isDisabled(), true)
  await sources.getByText('Codex').click()
  await reply(3, versions)
  assert.equal(await button('Save').isDisabled(), true)
  assert.ok((await requests()).every(call => call.method === 'GET'))
})

test('the latest source wins even when the previous selection finishes last', async t => {
  const { page, button, requests, reply } = await mount(t, [conflict])
  await page.getByRole('tab', { name: /Codex/ }).click()
  assert.equal(await button(/Dedupe/).count(), 0)
  await button('Remove').click()
  await reply(0, versions)
  const sources = page.locator('.dchat-source-pills')
  await sources.getByText('Codex').click()
  await sources.getByText('DSH').click()
  await reply(2, versions)
  await reply(1, { ...versions, sourceEngine: 'codex', content: 'second' })
  await button('Edit').click()
  await page.locator('textarea').press('Control+s')
  assert.deepEqual((await requests())[3].body, { name: 'conflict', sourceEngine: 'dsh', content: 'first', engines: ['dsh'] })
})

test('a conflict-free duplicate still supports one-click dedupe without concurrent batch writes', async t => {
  const { button, requests, reply } = await mount(t, [{ ...shared, hasDuplicate: true }])
  await button('Dedupe').click()
  assert.deepEqual(await requests(), [{ method: 'POST', url: skillUrl,
    body: { name: shared.name, engines: shared.enabledEngines } }])
  assert.equal(await button('Dedupe (1)').count(), 0)
  await reply(0, { scan: { summary: {}, skills: { skills: [shared] } } })
  assert.equal(await button(/Dedupe/).count(), 0)
})

test('batch dedupe skips known conflicts and rechecks the latest scan before each next write', async t => {
  const first = { ...shared, hasDuplicate: true }
  const second = { ...first, name: 'second' }
  const { button, requests, reply } = await mount(t, [first, second, conflict])
  await button('Dedupe (2)').click()
  await reply(0, { scan: { summary: {}, skills: { skills: [shared, { ...second, hasConflict: true }, conflict] } } })
  assert.deepEqual(await requests(), [{ method: 'POST', url: skillUrl,
    body: { name: 'sample', engines: shared.enabledEngines } }])
})

test('parallel individual dedupes publish the newest scan, not the last response', async t => {
  const second = { ...shared, name: 'second' }
  const { button, reply } = await mount(t, [{ ...shared, hasDuplicate: true }, { ...second, hasDuplicate: true }])
  await button('Dedupe').first().click()
  await button('Dedupe').click()
  await reply(1, { scan: { scannedAt: 300, summary: {}, skills: { skills: [shared, second] } } })
  await reply(0, { scan: { scannedAt: 200, summary: {}, skills: { skills: [shared, { ...second, hasDuplicate: true }] } } })
  assert.equal(await button(/Dedupe/).count(), 0)
})

test('refreshing an earlier save cannot write into a new draft', async t => {
  const { page, button, reply, newDraft } = await mount(t, [shared])
  await button('sample').click()
  await reply(0, detail)
  await button('Edit').click()
  await page.locator('textarea').fill('saved')
  await button('Save').click()
  await reply(1, { ok: true })
  await button(/Back to Skills/).click()
  await newDraft()
  await reply(2, { ...detail, content: 'saved' })
  assert.equal(await page.locator('textarea').inputValue(), 'unsaved draft')
})

test('the previous create cannot close a later draft', async t => {
  const { page, button, requests, reply, newDraft } = await mount(t, [])
  await newDraft()
  await button('Save').click()
  assert.equal((await requests())[0].method, 'POST')
  await button(/Back to Skills/).click()
  await newDraft()
  await page.getByPlaceholder('e.g. code-review').fill('later-skill')
  await reply(0, { ok: true })
  assert.equal(await page.getByPlaceholder('e.g. code-review').inputValue(), 'later-skill')
  assert.equal(await button('Save').isEnabled(), true)
})

test('deletion requires a visibly destructive confirmation and its completion cannot close a later draft', async t => {
  const { page, button, requests, reply, newDraft } = await mount(t, [shared])
  await button('sample').click()
  await reply(0, detail)
  assert.equal(await button('Delete').evaluate(element => element.classList.contains('dchat-profile-danger')), true)
  await button('Delete').click()
  assert.equal((await requests()).length, 1)
  const confirm = button('Confirm delete')
  const destructive = await confirm.evaluate(element => element.classList.contains('dchat-profile-danger'))
  await confirm.click()
  assert.deepEqual((await requests())[1], { method: 'DELETE', url: skillUrl, body: { name: 'sample' } })
  await button(/Back to Skills/).click()
  await newDraft()
  await reply(1, { ok: true })
  assert.equal(await page.getByText('New Skill', { exact: true }).count(), 1)
  assert.equal(destructive, true)
})
