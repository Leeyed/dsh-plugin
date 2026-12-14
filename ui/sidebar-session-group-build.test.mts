import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'
import { patchWorkspaceBrowser } from './workspace-browser-build.mts'

const require = createRequire(import.meta.url)
const hostPath = require.resolve('@deepseek-ai/dsh-client-ui-workspace/src/client/rows/WorkspaceBrowser.tsx')

function between(source: string, start: string, end: string) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, `Missing source section: ${start}`)
  return source.slice(from, to)
}

const contents = patchWorkspaceBrowser(await readFile(hostPath, 'utf8'))
const { code } = await transform(`
  ${between(contents, 'const SESSION_WATERMARK_BASE', '/** Keep controlled input')}
  ${between(contents, 'function SessionTree(', 'function FlatList(')}
`, { loader: 'tsx', jsxFactory: 'element', jsxFragment: 'Fragment' })

type Session = { id: string | number; directChat?: boolean }
type Section = { id: string; expanded: boolean; sessions: Session[] }
type Props = Record<string, unknown> & { ready?: boolean; resetKey?: string; onClick?: () => void; onCollapse?: () => void }
type TreeNode = { type: unknown; props: Props; children: unknown[] }
const element = (type: unknown, props: Props | null, ...children: unknown[]): TreeNode => ({ type, props: props ?? {}, children })
const keyRow = (key: string) => element('div', { 'data-row-key': key })
const Fragment = Symbol('Fragment')
function nodes(node: unknown): TreeNode[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  if (!node || typeof node !== 'object' || !('children' in node) || !Array.isArray(node.children)
    || !('type' in node) || !('props' in node)) return []
  return [node as TreeNode, ...node.children.flatMap(nodes)]
}

function mountTree(sections: Section[]) {
  const state: unknown[] = []
  let hook = 0
  const workspace = { key: 'workspace', expanded: true, sessions: [{ id: 'loose-cli', directChat: true }] }
  const bindings = {
    element, Fragment, AnimatedRows: 'AnimatedRows', HoverCardGroup: 'HoverCardGroup',
    useState: (initial: unknown) => {
      const index = hook++
      if (!(index in state)) state[index] = initial
      return [state[index], (update: (previous: unknown) => unknown) => { state[index] = update(state[index]) }]
    },
    useRef: (initial: unknown) => ({ current: initial }), useMemo: (read: () => unknown) => read(), useEffect() {}, useNativeDragAcceptance() {},
    deriveGroups: () => [workspace], UNGROUPED_KEY: 'ungrouped', clsx() {}, css: {}, RowsCss: {}, timeLabel() {}, directChatFormatTime() {},
    ProjectRowItem: 'ProjectRowItem', SessionNodeItem: 'SessionNodeItem', EmptySessions: 'EmptySessions',
  }
  const SessionTree = compileFunction(`${code}\nreturn SessionTree`, Object.keys(bindings))(...Object.values(bindings))
  const extension = {
    groups: () => [{ ...workspace, sessionGroups: sections.map(section => ({
      ...section, key: `group:${section.id}`, count: section.sessions.length, sessions: section.expanded ? section.sessions : [],
    })) }],
    renderRow: (node: Session) => keyRow(`session:${node.id}`),
    renderSessionGroup: (group: Section & { count: number }, _css: unknown, children: unknown, onCollapse: () => void) => element('section', { onCollapse, id: group.id },
      keyRow(`session-group:${group.id}`),
      group.expanded && (group.count ? children : keyRow(`session-group-empty:${group.id}`))),
  }
  return () => {
    hook = 0
    const tree = SessionTree({
      extension, list: { phase: 'ready', byId: {} }, workspaces: [], rowState: {}, groupExpansion: {},
      workspaceReady: true, animationResetKey: 'workspace/manual/all', usePanelInfo: () => false,
      useSessionStatus: () => ({}), shortcuts: [], t: (key: string) => key,
    })
    const rows = nodes(tree).find(node => node.type === 'AnimatedRows')
    assert.ok(rows && Array.isArray(rows.props.rowKeys) && rows.props.rowKeys.every(key => typeof key === 'string'))
    const rowKeys: string[] = rows.props.rowKeys
    return { ...rows, props: { ...rows.props, rowKeys } }
  }
}

test('workspace AnimatedRows tracks native, CLI, and empty group rows in tree order', () => {
  const mixed = { id: 'mixed', expanded: false, sessions: [{ id: 'native' }, { id: 'cli', directChat: true }] }
  const empty = { id: 'empty', expanded: false, sessions: [] }
  const render = mountTree([mixed, empty])
  const folded = render().props
  assert.deepEqual(folded.rowKeys, ['workspace:workspace', 'session:loose-cli', 'session-group:mixed', 'session-group:empty'])

  mixed.expanded = empty.expanded = true
  const expanded = render().props
  assert.equal(expanded.ready, true)
  assert.equal(expanded.resetKey, folded.resetKey)
  assert.deepEqual(expanded.rowKeys, [
    'workspace:workspace', 'session:loose-cli', 'session-group:mixed', 'session:native', 'session:cli',
    'session-group:empty', 'session-group-empty:empty',
  ])

  mixed.expanded = empty.expanded = false
  assert.deepEqual(render().props, folded)
})

test('folding a session group clears its overflow watermark without resetting row motion', () => {
  const group = { id: 'overflow', expanded: true, sessions: Array.from({ length: 7 }, (_, id) => ({ id })) }
  const render = mountTree([group])
  const initial = render()
  const toggleOverflow = (tree: TreeNode) => {
    const button = nodes(tree).find(row => row.props['data-row-key'] === 'overflow:group:overflow')
    assert.ok(button?.props.onClick)
    button.props.onClick()
  }
  toggleOverflow(initial)
  const raised = render()
  assert.notEqual(raised.props.resetKey, initial.props.resetKey)
  assert.ok(raised.props.rowKeys.includes('session:6'))

  const section = nodes(raised).find(node => node.props.id === group.id)
  assert.ok(section?.props.onCollapse)
  section.props.onCollapse()
  group.expanded = false
  const folded = render()
  assert.equal(folded.props.resetKey, raised.props.resetKey)
  assert.ok(!folded.props.rowKeys.includes('overflow:group:overflow'))
  assert.ok(!folded.props.rowKeys.includes('session:0'))

  group.expanded = true
  const reopened = render()
  assert.equal(reopened.props.resetKey, folded.props.resetKey)
  assert.deepEqual(reopened.props.rowKeys, initial.props.rowKeys)
  toggleOverflow(reopened)
  const reraised = render()
  toggleOverflow(reraised)
  const overflowCollapsed = render()
  assert.notEqual(overflowCollapsed.props.resetKey, reraised.props.resetKey)
  assert.deepEqual(overflowCollapsed.props.rowKeys, initial.props.rowKeys)
})
