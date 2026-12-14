import test from 'node:test'
import assert from 'node:assert/strict'
import { handleTerminalClipboardKeyDown } from './terminal-clipboard.mts'

type Options = Partial<Omit<Parameters<typeof handleTerminalClipboardKeyDown>[0], 'key'|'target'|'stopPropagation'|'preventDefault'>> &
  {selection?:string;platform?:string;terminalInput?:boolean}
function shortcut(key:string, { selection = '', platform = 'Linux x86_64', terminalInput = true, ...modifiers }:Options = {}) {
  const actions:string[] = []
  const terminal = {
    dispatchEvent(event:{type:string; bubbles?:boolean; clipboardData:MapClipboard}) {
      assert.equal(event.type, 'copy')
      assert.equal(event.bubbles, undefined)
      event.clipboardData.setData('text/plain', selection)
    },
  }
  const event = {
    key,
    ctrlKey: true,
    target: {
      matches: (selector:string) => selector === 'textarea.xterm-helper-textarea' && terminalInput,
      closest: (selector:string) => selector === '.xterm' ? terminal : null,
      ownerDocument: {
        execCommand: (command:string) => { actions.push(command); return true },
        defaultView: {
          navigator: { platform },
          DataTransfer: MapClipboard,
          ClipboardEvent: class {
            constructor(type:string, options:object) { Object.assign(this, { type, ...options }) }
          },
        },
      },
    },
    stopPropagation: () => actions.push('stop'),
    preventDefault: () => actions.push('prevent'),
    ...modifiers,
  }
  handleTerminalClipboardKeyDown(event)
  return actions
}

class MapClipboard extends Map<string,string> {
  setData(type:string, text:string) { this.set(type, text) }
  getData(type:string) { return this.get(type) ?? '' }
}

test('Ctrl+C reaches the PTY unless xterm has a selection', () => {
  assert.deepEqual(shortcut('c'), [])
  assert.deepEqual(shortcut('c', { selection: 'selected text' }), ['stop'])
})

test('Ctrl+Shift+C copies selected text through the terminal copy event', () => {
  assert.deepEqual(shortcut('C', { shiftKey: true, selection: 'selected text' }), ['stop', 'prevent', 'copy'])
  assert.deepEqual(shortcut('C', { shiftKey: true }), ['stop', 'prevent'])
})

test('paste shortcuts preserve the browser default and leave other inputs alone', () => {
  assert.deepEqual(shortcut('v'), ['stop'])
  assert.deepEqual(shortcut('V', { shiftKey: true }), ['stop'])
  assert.deepEqual(shortcut('v', { terminalInput: false }), [])
  assert.deepEqual(shortcut('v', { altKey: true }), [])
  assert.deepEqual(shortcut('v', { nativeEvent: { isComposing: true } }), [])
})

test('macOS clipboard shortcuts use Command and preserve terminal Ctrl+C and Ctrl+V', () => {
  const platform = 'MacIntel'
  assert.deepEqual(shortcut('c', { platform, selection: 'selected text' }), [])
  assert.deepEqual(shortcut('v', { platform }), [])
  assert.deepEqual(shortcut('v', { platform, ctrlKey: false, metaKey: true }), ['stop'])
  assert.deepEqual(shortcut('c', { platform, ctrlKey: false, metaKey: true, selection: 'selected text' }), ['stop'])
})
