// Isolated component smoke: no DSH process, provider, or deployment bundle.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import type { chromium as chromiumType } from 'playwright'
import { en } from './copy.mts'

const require = createRequire(import.meta.url)
const { chromium }: { chromium: typeof chromiumType } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const address = 'http://direct-chat.test/'
const primitives = `
  import React from 'react';
  export const Tooltip = ({children}) => children;
  export const StateDot = () => null;
  export const Button = ({variant, size, ...props}) => <button {...props}/>;
  export const Modal = ({title, children, footer, className}) => <section role="dialog" aria-label={title} className={className}>{children}{footer}</section>;
  export const SegmentedControl = ({options, onChange}) => options.map(({value, label}) => <button type="button" role="tab" key={value} onClick={() => onChange(value)}>{label}</button>);
  export const FishLogo = () => null, Menu = () => null, IconShareOutlineRegular = () => null,
    IconChevronDownOutlineRegular = () => null, IconChevronRightOutlineRegular = () => null,
    IconFolderCloseRegular = () => null, IconFolderOpenRegular = () => null, IconSearchOutlineRegular = () => null;
`

const fixture = String.raw`
  import { useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { en } from './copy.mts';
  import styles from './styles.css';
  import { ManualHandoffModal } from './ManualHandoff.tsx';
  import { NativeAssistantHandoffAction, NativeMessageHandoffModalHost, NativeMessageHandoffOrigin } from './NativeMessageHandoff.tsx';
  import { createNativeMessageHandoffRequests } from './native-message-handoff.ts';
  const mode = new URLSearchParams(location.search).get('source');
  const requests = createNativeMessageHandoffRequests();
  const t = (key, vars) => (en[key] || key).replace(/\{(\w+)\}/g, (_, key) => vars?.[key] ?? '');
  const engines = [{id:'codex', label:'Codex'}];
  const workspace = {items:[{path:'/repo', title:'Fixture repo', sessionIds:['raw-source']}], archivedSessionIds:[]};
  const workspaceSource = {subscribe: () => () => {}, getSnapshot: () => workspace};
  const engineSnapshot = { engines };
  const engineSource = {subscribe: () => () => {}, getSnapshot: () => engineSnapshot};
  const onOpen = (engine, id) => { document.body.dataset.opened = engine + ':' + id; };
  const source = {seq:12,messageId:'final',blocks:[{kind:'text',text:'One '},{kind:'text',text:'answer'}]};
  const chat = {timeline:{turns:new Map([[1,{end:{data:{reason:{kind:'completed'}}},data:{get: () => ({closing:{finalNode:source}})}}]])}};
  function App() {
    const [cliOpen, setCliOpen] = useState(true);
    const scoped = {useAccess: () => true, useSession: sel => sel({openState:'open', running:mode==='busy', pendingSubmissions:[]}),
      useChat: sel => sel(chat), useSessions: sel => sel({byId:{'raw-source':{cwd:'/repo'}}}), useWorkspaces: sel => sel(workspace)};
    return <><style>{styles}</style>{mode==='cli' || mode==='no-navigation' ? cliOpen && <ManualHandoffModal
      request={{sourceSessionId:'cli-source', messageIndex:2, role:'user', text:'CLI text',requestId:'request'}}
      engines={engines} sourceEngine="codex" sourceCwd="/repo" workspaceSource={workspaceSource}
      openDirect={id => onOpen('cli',id)} openNative={mode==='cli' ? id => onOpen('native',id) : undefined}
      close={() => setCliOpen(false)} t={t} /> : <>
      <NativeAssistantHandoffAction {...scoped} requests={requests} sessionId="raw-source" messageId="final" t={t}/>
      <NativeMessageHandoffModalHost requests={requests} engineSource={engineSource} workspaceSource={workspaceSource}
        openDirect={id => onOpen('cli',id)} onSent={() => {}} t={t}/>
    </>}<NativeMessageHandoffOrigin matched={{id:'original-cli',engine:'codex'}} t={t} /></>;
  }
  createRoot(document.getElementById('app')).render(<App />);
`

test('native source and existing native destination share the manual handoff modal', async () => {
  const { outputFiles } = await build({
    stdin: { contents: fixture, resolveDir: fileURLToPath(new URL('.', import.meta.url)), loader: 'tsx' },
    bundle: true, write: false, outdir: 'unused', jsx: 'automatic',
    loader: { '.css': 'text', '.module.css': 'local-css', '.png': 'dataurl' },
    plugins: [{ name: 'fixture-primitives', setup(build) {
      build.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'primitives', namespace: 'fixture' }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: primitives, loader: 'tsx',
        resolveDir: fileURLToPath(new URL('.', import.meta.url)) }))
    } }],
  })
  const script = outputFiles.find(file => file.path.endsWith('.js'))!
  const css = outputFiles.find(file => file.path.endsWith('.css'))?.text ?? ''
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
  try {
    for (const { source, width } of [{ source: 'native', width: 390 }, { source: 'cli', width: 1280 },
      { source: 'no-navigation', width: 390 }, { source: 'busy', width: 390 }, { source: 'no-crypto', width: 390 }]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } })
      const sends: unknown[] = []
      const queries: (string | null)[] = []
      await page.route('**/*', route => {
        const url = new URL(route.request().url())
        if (url.origin !== new URL(address).origin) return route.abort()
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main id="app"></main>' })
        if (url.pathname === '/api/direct-chat/sessions') {
          queries.push(url.searchParams.get('relatedTo'))
          return route.fulfill({ json: { sessions: [
            { id: 'same', engine: 'codex', title: 'CLI target', cwd: '/repo' },
            { id: 'native:same', nativeSessionId: 'same', native: true, engine: 'native', title: 'DSH target', cwd: '/repo', busy: true },
          ] } })
        }
        if (url.pathname === '/api/direct-chat/handoff/message') {
          sends.push(route.request().postDataJSON())
          if (source === 'cli' && sends.length === 1) return route.fulfill({ status: 409, json: { code: 'handoff_target_busy' } })
          return route.fulfill({ status: 202, json: { sessionId: 'same', engine: source === 'native' ? 'codex' : 'native' } })
        }
        return route.abort()
      })
      await page.goto(`${address}?source=${source}`)
      if (source === 'no-crypto') await page.evaluate(() => { Object.defineProperty(window, 'crypto', { value: undefined }) })
      await page.addStyleTag({ content: css })
      await page.addScriptTag({ content: script.text })
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const open = button('Send to session…')
      if (source === 'busy' || source === 'no-crypto') {
        await open.waitFor()
        assert.equal(await open.getAttribute('aria-disabled'), 'true')
        assert.equal(await open.getAttribute('aria-description'), en[source === 'busy' ? 'manualHandoff.sourceBusy' : 'request.randomUnavailable'])
        await open.dispatchEvent('click')
        assert.equal(await page.getByRole('dialog').count(), 0)
        assert.deepEqual(sends, [])
        assert.deepEqual(queries, [])
        await page.close()
        continue
      }
      if (source === 'native') await open.click()
      const dialog = page.getByRole('dialog', { name: 'Send to session' })
      await button('Fixture repo').click()
      const native = page.getByRole('radio', { name: /DSH target/ })
      if (source === 'native') {
        assert.equal(await native.count(), 0)
        assert.match(await dialog.locator('pre').textContent() ?? '', /^One answer$/)
        await page.getByRole('radio', { name: /CLI target/ }).check()
      } else {
        await page.getByRole('tab', { name: 'New session' }).click()
        assert.deepEqual(await dialog.getByLabel(en['engine.choose']).locator('option').allTextContents(), ['Codex'])
        await page.getByRole('tab', { name: 'Existing session' }).click()
        await button('Fixture repo').click()
        await native.check()
      }
      assert.deepEqual(queries, [source === 'native' ? 'native:raw-source' : 'cli-source'])
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      await button('Send message').click()
      if (source === 'cli') await button(en['manualHandoff.retry']).click()
      await dialog.getByText(en['manualHandoff.sentSuccess']).waitFor()
      const openTarget = button(en['manualHandoff.openTarget'])
      if (source === 'no-navigation') assert.equal(await openTarget.count(), 0)
      else {
        await openTarget.click()
        assert.equal(await page.locator('body').getAttribute('data-opened'), source === 'native' ? 'cli:same' : 'native:same')
      }
      const expected = source === 'native'
        ? { sourceSessionId: 'raw-source', nativeMessage: { seq: 12, messageId: 'final' }, role: 'assistant', text: 'One answer', targetEngine: 'codex' }
        : { sourceSessionId: 'cli-source', messageIndex: 2, role: 'user', text: 'CLI text', targetEngine: 'native' }
      assert.deepEqual(sends, Array.from({ length: source === 'cli' ? 2 : 1 }, () => ({
        ...expected, targetSessionId: 'same', targetCwd: '/repo',
        requestId: (sends[0] as { requestId: string }).requestId,
      })))
      await page.getByText('From original-cli').waitFor()
      await page.close()
    }
  } finally {
    await browser.close()
  }
})
