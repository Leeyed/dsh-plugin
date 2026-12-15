import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'

const source = await readFile(new URL('./TranscriptActivity.tsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
const evaluate = compileFunction(code, ['module', 'exports', 'require'])
const globe = Symbol('globe')
const search = Symbol('search')
const disclosure = Symbol('disclosure')
type Element = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Record<string, unknown>): Element => ({ type, props })
const modules = new Map<string, unknown>([
  ['@deepseek-ai/dsh-client-ui-primitives', { IconGlobeOutlineRegular: globe, IconSearchOutlineRegular: search, DisclosureRow: disclosure }],
  ['react', { useState: (value: unknown) => [value, () => {}], useMemo: (create: () => unknown) => create() }],
  ['react/jsx-runtime', { jsx, jsxs: jsx, Fragment: Symbol('fragment') }],
])
const module: { exports: unknown } = { exports: {} }
evaluate(module, module.exports, (name: string) => modules.get(name) ?? {})
const { describeTool, TranscriptActivity } = module.exports as Pick<typeof import('./TranscriptActivity.tsx'), 'describeTool' | 'TranscriptActivity'>
const t = (key: string) => key
const markdown = { labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' }, footnotes: 'Footnotes' } }

test('web search detail keeps the localized globe row and stays out of workspace file locations', () => {
  for (const summary of ['fixture manual; fixture setup', 'https://example.test/manual', "'setup' in https://example.test/manual"]) {
    const tool = { kind: 'search', title: `Web search: ${summary}` }
    const step = { kind: 'tool', tool } as const
    const root = TranscriptActivity({ activity: { plan: [], tools: [tool], steps: [step] },
      t, openFile: () => assert.fail('Web search details are not workspace file locations'), markdown }) as unknown as Element
    const [[row]] = root.props.children as [Element[]]
    assert.ok(typeof row.type === 'function')
    const view: Element = row.type(row.props)
    assert.equal(view.type, disclosure)
    assert.equal(view.props.title, 'activity.webSearch')
    assert.equal((view.props.icon as Element).type, globe)
    const [content] = (view.props.collapsedContent as Element).props.children as Element[]
    assert.deepEqual(content, jsx('span', { className: 'dchat-flow-summary', title: summary, children: summary }))
  }
  for (const title of ['Web search', 'WebSearch']) {
    const row = describeTool({ kind: 'search', title }, t)
    assert.deepEqual([row.title, row.Icon, row.summary], ['activity.webSearch', globe, ''])
  }
  const local = describeTool({ kind: 'search', title: 'Grep: fixture' }, t)
  assert.deepEqual([local.title, local.Icon, local.summary], ['activity.search', search, 'fixture'])
})
