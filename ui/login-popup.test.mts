import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLoginPopupController } from './login-popup.mts'

type FakeWindow = {
  closed: boolean
  opener: string | null
  document: { title: string; body: { textContent: string } }
  replacedWith: string | null
  initialUrl?: string
  target?: string
  closeCalls: number
  location: { replace(href: string): void }
  close(): void
}

function makeWindow() {
  const win: FakeWindow = {
    closed: false,
    opener: 'parent',
    document: { title: '', body: { textContent: '' } },
    replacedWith: null,
    closeCalls: 0,
    location: {
      replace(href) { win.replacedWith = href },
    },
    close() {
      win.closeCalls++
      win.closed = true
    },
  }
  return win
}

test('keeps the navigated Google OAuth popup reference and closes it on completion', () => {
  const windows: FakeWindow[] = []
  const controller = createLoginPopupController((url, target) => {
    const win = makeWindow()
    win.initialUrl = url
    win.target = target
    windows.push(win)
    return win
  })

  assert.equal(controller.openPlaceholder('Preparing…'), true)
  assert.equal(windows.length, 1)
  assert.equal(windows[0].initialUrl, 'about:blank')
  assert.equal(windows[0].opener, null)

  const authUrl = 'https://accounts.google.com/o/oauth2/auth?state=test'
  assert.equal(controller.navigateGoogleAuth(authUrl), true)
  assert.equal(windows[0].replacedWith, authUrl)
  assert.equal(windows[0].closed, false)
  assert.equal(controller.hasOpenPopup(), true)

  controller.close()
  assert.equal(windows[0].closeCalls, 1)
  assert.equal(windows[0].closed, true)
  assert.equal(controller.hasOpenPopup(), false)
})

test('closes the placeholder popup if authUrl is not Google OAuth', () => {
  const win = makeWindow()
  const controller = createLoginPopupController(() => win)
  assert.equal(controller.openPlaceholder('Preparing…'), true)
  assert.equal(controller.navigateGoogleAuth('https://evil.example/oauth'), false)
  assert.equal(win.closeCalls, 1)
  assert.equal(win.closed, true)
})

test('tracks manually opened https login pages and closes them when finished', () => {
  const windows: FakeWindow[] = []
  const controller = createLoginPopupController((url, target) => {
    const win = makeWindow()
    win.initialUrl = url
    win.target = target
    windows.push(win)
    return win
  })

  assert.equal(controller.openUrl('javascript:alert(1)'), false)
  assert.equal(windows.length, 0)

  assert.equal(controller.openUrl('https://claude.ai/oauth/authorize?state=1'), true)
  assert.equal(windows.length, 1)
  assert.equal(windows[0].opener, null)
  assert.equal(controller.hasOpenPopup(), true)

  controller.close()
  assert.equal(windows[0].closeCalls, 1)
  assert.equal(windows[0].closed, true)
})
