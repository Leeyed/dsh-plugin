import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'

const source = await readFile(new URL('./session-dialogs.tsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
const evaluate = compileFunction(code, ['module', 'exports', 'require'])

// Dispatch requestSubmit through the rendered form, including before React can re-render.
function mount(ready = true) {
  const requests: unknown[][] = []
  const completions: string[] = []
  let requestId = 0
  let submits = 0
  let onSubmit: unknown, onKeyDown: unknown
  let finished: unknown
  const form = {
    requestSubmit() {
      submits++
      assert.ok(typeof onSubmit === 'function')
      finished = onSubmit({ preventDefault() {} })
    },
  }
  const jsx = (tag: unknown, props: Record<string, unknown>) => {
    if (tag === 'textarea') onKeyDown = props.onKeyDown
    if (tag === 'form') {
      onSubmit = props.onSubmit
      const ref = props.ref
      assert.ok(ref && typeof ref === 'object' && 'current' in ref)
      ref.current = form
    }
  }
  const gate = Promise.withResolvers<void>()
  const modules = new Map<string, unknown>([
    ['react/jsx-runtime', { jsx, jsxs: jsx }],
    ['react', {
      useId: () => 'form', useLayoutEffect() {}, useRef: (current: unknown) => ({ current }),
      useState: (initial: unknown) => [Array.isArray(initial) ? [{ id: 0, text: ' Task ' }, { id: 1, text: ' ' }] : initial, () => {}],
    }],
    ['@deepseek-ai/dsh-client-ui-primitives', {}],
    ['./request-id.mts', { canCreateRequestId: () => true, createRequestId: () => String(++requestId) }],
    ['./chat-api.mts', { sessionAction(...args: unknown[]) { requests.push(args); return gate.promise } }],
  ])
  const module: { exports: unknown } = { exports: {} }
  evaluate(module, module.exports, (name: string) => modules.get(name))
  const component = module.exports
  assert.ok(component && typeof component === 'object' && 'ParallelTasks' in component)
  assert.ok(typeof component.ParallelTasks === 'function')
  component.ParallelTasks({ id: 'session', ready, t: (key: string) => key,
    launched: () => completions.push('launched'), close: () => completions.push('closed') })
  return {
    form, requests, completions, gate, get submits() { return submits }, get finished() { return finished },
    key(options: { ctrlKey?: boolean; metaKey?: boolean; repeat?: boolean; isComposing?: boolean; keyCode?: number }) {
      let prevented = false
      assert.ok(typeof onKeyDown === 'function')
      onKeyDown({ key: 'Enter', ...options, nativeEvent: { isComposing: options.isComposing }, currentTarget: { form },
        preventDefault() { prevented = true } })
      return prevented
    },
  }
}

for (const modifier of ['ctrlKey', 'metaKey']) {
  test(`${modifier}+Enter uses the parallel form exactly once`, async () => {
    const dialog = mount()
    assert.equal(dialog.key({ [modifier]: true }), true)
    assert.equal(dialog.submits, 1)
    dialog.key({ [modifier]: true, repeat: true })
    dialog.key({ [modifier]: true })
    assert.equal(dialog.submits, 1)
    assert.deepEqual(dialog.requests, [['session', 'parallel', { tasks: ['Task'], requestId: '1' }]])
    dialog.gate.resolve()
    await dialog.finished
    assert.deepEqual(dialog.completions, ['launched', 'closed'])
  })
}

test('plain Enter, IME confirmation, held shortcuts and disconnected sessions cannot launch tasks', () => {
  const dialog = mount()
  assert.equal(dialog.key({}), false)
  assert.equal(dialog.key({ ctrlKey: true, isComposing: true }), false)
  assert.equal(dialog.key({ metaKey: true, keyCode: 229 }), false)
  dialog.key({ ctrlKey: true, repeat: true })
  assert.equal(dialog.submits, 0)
  const disconnected = mount(false)
  disconnected.key({ ctrlKey: true })
  assert.equal(disconnected.requests.length, 0)
})

test('concurrent form submissions share a lock and a failed attempt can retry with the same request ID', async () => {
  const dialog = mount()
  dialog.form.requestSubmit()
  const first = dialog.finished
  dialog.form.requestSubmit()
  assert.equal(dialog.requests.length, 1)
  dialog.gate.reject(new Error('fixture failure'))
  await first
  assert.deepEqual(dialog.completions, [])
  dialog.key({ metaKey: true })
  await dialog.finished
  assert.equal(dialog.requests.length, 2)
  assert.deepEqual(dialog.requests[1], dialog.requests[0])
})
