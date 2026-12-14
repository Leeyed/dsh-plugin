import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'
import * as failures from './pet-failures.mts'
import * as tasks from './session-pet-tasks.mts'

const source = await readFile(new URL('./SessionPet.tsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
const evaluate = compileFunction(code, ['module', 'exports', 'require', 'localStorage'])

// Capture the floating button's handlers without loading a host or running effects.
function mount() {
  const state: unknown[] = []
  let cursor = 0
  let button: Record<string, unknown> = {}
  const jsx = (tag: unknown, props: Record<string, unknown>) => {
    if (tag === 'button' && props.className === 'dchat-pet-fab') button = props
    if (typeof tag === 'function') tag(props)
  }
  const react = {
    useEffect() {}, useMemo: (read: () => unknown) => read(), useRef: (current: unknown) => ({ current }),
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
    useState(initial: unknown) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], (next: unknown) => { state[i] = typeof next === 'function' ? next(state[i]) : next }]
    },
  }
  const modules = new Map<string, unknown>([
    ['react', react], ['react/jsx-runtime', { jsx, jsxs: jsx }],
    ['./session-pet-tasks.mts', tasks], ['./pet-failures.mts', failures],
    ['./session-pet-alerts.mts', { PET_SIZES: [], petAlertStore: { seen: new Set(), getSnapshot: () => ({}) } }],
  ])
  const module: { exports: unknown } = { exports: {} }
  evaluate(module, module.exports, (name: string) => modules.get(name) ?? {}, { getItem: () => null, setItem() {} })
  const component = module.exports
  assert.ok(component && typeof component === 'object' && 'SessionPet' in component)
  const { SessionPet } = component
  assert.ok(typeof SessionPet === 'function')
  return () => {
    cursor = 0
    SessionPet({ t: (k: string) => k, statusStore: { getSnapshot: () => ({ petEnabled: true }) }, engineSource: { getSnapshot: () => ({ engines: [] }) } })
    return button
  }
}

test('floating task button toggles on native keyboard activation without pointer events', () => {
  const render = mount()
  for (const expected of [true, false]) {
    const button = render()
    // Enter and Space both generate a click with a zero click count.
    if (typeof button.onClick === 'function') button.onClick({ detail: 0 })
    assert.equal(render()['aria-expanded'], expected)
  }
})

test('a pointer click toggles only once and a drag does not toggle', () => {
  const render = mount()
  const currentTarget = {
    getBoundingClientRect: () => ({ left: 10, top: 10 }), setPointerCapture() {}, releasePointerCapture() {},
  }
  for (const distance of [0, 20]) {
    const button = render()
    const down = { currentTarget, pointerId: 1, button: 0, clientX: 10, clientY: 10 }
    const up = { ...down, clientX: 10 + distance }
    assert.ok(typeof button.onPointerDown === 'function' && typeof button.onPointerMove === 'function' && typeof button.onPointerUp === 'function')
    button.onPointerDown(down)
    button.onPointerMove(up)
    button.onPointerUp(up)
    if (typeof button.onClick === 'function') button.onClick({ detail: 1 })
    assert.equal(render()['aria-expanded'], true)
  }
})
