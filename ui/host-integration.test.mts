import assert from 'node:assert/strict'
import test from 'node:test'
import { configureHostIntegration, openExternalLink } from './host-integration.mts'

function mockWindow(windows: unknown[][]) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { open: (...args: unknown[]) => windows.push(args) } })
  return () => {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  }
}

function ctxFor({ linkOpening = 'sidebar', browser = true } = {}) {
  const opened: unknown[][] = []
  const windows: unknown[][] = []
  const ctx = {
    opened,
    windows,
    get(name: string) {
      if (name === 'configForms') {
        return { get: (namespace: string) => namespace === 'ui-chat' ? { getSnapshot: () => ({ value: { linkOpening } }) } : undefined }
      }
      if (name === 'sidebarRightTabs') return browser ? { get: (id: string) => id === 'browser' ? { id } : undefined } : undefined
      if (name === 'sidebarRight') return { openTab: (...args: unknown[]) => opened.push(args) }
      return undefined
    },
  }
  return ctx
}

test('openExternalLink follows the sidebar preference when the browser tab exists', () => {
  const ctx = ctxFor()
  configureHostIntegration(ctx)
  const restore = mockWindow(ctx.windows)
  try {
    openExternalLink('https://example.com/a')
    assert.deepEqual(ctx.opened, [['browser', { params: { url: 'https://example.com/a' } }]])
    assert.deepEqual(ctx.windows, [])
  } finally {
    restore()
  }
})

test('openExternalLink falls back to a new tab for new-tab, missing browser, or invalid input', () => {
  const windows: unknown[][] = []
  const restore = mockWindow(windows)
  try {
    for (const options of [{ linkOpening: 'new-tab' }, { browser: false }, { linkOpening: 'new-tab', browser: false }]) {
      const ctx = ctxFor(options)
      configureHostIntegration(ctx)
      windows.length = 0
      openExternalLink('https://example.com/b')
      assert.deepEqual(ctx.opened, [], JSON.stringify(options))
      assert.deepEqual(windows, [['https://example.com/b', '_blank', 'noopener,noreferrer']], JSON.stringify(options))
    }
    const ctx = ctxFor()
    configureHostIntegration(ctx)
    windows.length = 0
    openExternalLink('')
    openExternalLink(undefined)
    assert.deepEqual(ctx.opened, [])
    assert.deepEqual(windows, [])
  } finally {
    restore()
  }
})

test('openExternalLink defaults to the sidebar when the ui-chat form is unavailable', () => {
  const opened: unknown[][] = []
  const windows: unknown[][] = []
  configureHostIntegration({
    get(name) {
      if (name === 'sidebarRightTabs') return { get: () => ({ id: 'browser' }) }
      if (name === 'sidebarRight') return { openTab: (...args: unknown[]) => opened.push(args) }
      return undefined
    },
  })
  const restore = mockWindow(windows)
  try {
    openExternalLink('https://example.com/c')
    assert.deepEqual(opened, [['browser', { params: { url: 'https://example.com/c' } }]])
    assert.deepEqual(windows, [])
  } finally {
    restore()
  }
})
