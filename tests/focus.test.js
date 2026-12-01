import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { createTools } from '../index.js'
import { activateApp, pasteShortcut, setClipboard } from '../lib/clipboard.js'

// The focus/clipboard tools are exercised through injected doubles plus direct
// tests of lib/clipboard.js with a fake child_process.spawn, so the exact
// commands (`open -a`, pbcopy stdin, Cmd+V key events) stay under test.

const EXEC = { agent: { session: { id: 'session-a' } } }
const WS = { id: 'ws-a', path: '/ws-a', sessionIds: ['session-a'] }
const PAGE = { id: 'window-1', type: 'page', title: 'Session — DeepSeek Harness' }
const PANE = { id: 'pane-1', type: 'webview', parentId: 'window-1', url: 'https://example.com/' }

function fakeCtx() {
  return {
    get(key) {
      if (key === 'workspaceRegistry') return { list: () => [WS] }
      if (key === 'sessions') return { get: () => undefined }
      return undefined
    },
  }
}

/**
 * A stdin stream double: a real EventEmitter (so an unhandled `error` throws
 * exactly as a stream would) that also records writes and `end()`.
 */
function fakeStdin() {
  const stdin = new EventEmitter()
  stdin.writes = []
  stdin.ended = false
  stdin.write = (chunk) => {
    stdin.writes.push(chunk)
    return true
  }
  stdin.end = () => {
    stdin.ended = true
  }
  return stdin
}

/**
 * A child_process.spawn double. Records every invocation and gives each child a
 * real-EventEmitter stdin so the `error` guard can be exercised. `error` emits
 * `error` instead of `spawn`/`exit`; `signal` emits `exit` with code null and
 * that signal; `neverExit` emits nothing (a hung child) for timeout tests;
 * otherwise `spawn` then `exit` with `exitCode` are emitted asynchronously.
 * `unref`/`kill` are recorded so their use is assertable.
 */
function fakeSpawn({ error, exitCode = 0, signal = null, neverExit = false } = {}) {
  const calls = []
  const spawnFn = (command, args, options) => {
    const child = new EventEmitter()
    child.stdin = fakeStdin()
    child.unrefed = false
    child.unref = () => {
      child.unrefed = true
    }
    child.killed = false
    child.kill = () => {
      child.killed = true
    }
    calls.push({ command, args, options, child })
    if (!neverExit) {
      queueMicrotask(() => {
        if (error !== undefined) {
          child.emit('error', new Error(error))
          return
        }
        child.emit('spawn')
        setImmediate(() => {
          if (signal !== null) child.emit('exit', null, signal)
          else child.emit('exit', exitCode, null)
        })
      })
    }
    return child
  }
  return { spawnFn, calls }
}

/**
 * Tool set wired to a CDP double. `focused` is what `document.hasFocus()`
 * yields; activation, clipboard and paste calls are recorded, and the paste
 * double forwards to the real `pasteShortcut` so its key events stay under test.
 */
function harness({ focused = true } = {}) {
  const state = {
    calls: [],
    evaluated: [],
    activates: 0,
    clipboardWrites: [],
    sleeps: 0,
    focused,
  }
  const session = {
    async send(method, params = {}) {
      state.calls.push({ method, params })
      return {}
    },
    close() {},
  }
  const cdp = {
    async fetchTargets() {
      return [PAGE, PANE]
    },
    async readWindows() {
      return [{
        pageTargetId: PAGE.id,
        pageTitle: PAGE.title,
        page: PAGE,
        currentSessionId: 'session-a',
        visiblePaneUrl: PANE.url,
        restoring: false,
        readError: null,
        views: [PANE],
        pane: PANE,
        paneError: null,
        paneErrorMessage: null,
      }]
    },
    async connect() {
      return session
    },
    async evaluate(_session, expression) {
      state.evaluated.push(expression)
      if (expression.includes('hasFocus')) return state.focused
      return null
    },
    async sleep() {
      state.sleeps += 1
    },
    async activateApp() {
      state.activates += 1
    },
    async setClipboard(text) {
      state.clipboardWrites.push(text)
    },
    async pasteShortcut(s) {
      return pasteShortcut(s)
    },
  }
  const tools = createTools({
    ctx: fakeCtx(),
    endpoint: 'http://127.0.0.1:9222',
    cdp,
    cookieState: { restoreCookiesOnce: async () => 'skipped', snapshotCookies: async () => 0 },
  })
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
  return { state, session, cdp, tool: (name) => byName[name] }
}

test('activateApp spawns open -a "DeepSeek Harness" and resolves on spawn', async () => {
  const { spawnFn, calls } = fakeSpawn()

  await activateApp({ spawn: spawnFn })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'open')
  assert.deepEqual(calls[0].args, ['-a', 'DeepSeek Harness'])
  assert.equal(calls[0].options.detached, true, 'the opener must be detached')
  assert.equal(calls[0].child.unrefed, true, 'the opener must be unref\'d')
})

test('activateApp rejects with a clear message when the spawn errors', async () => {
  const { spawnFn } = fakeSpawn({ error: 'spawn open ENOENT' })

  await assert.rejects(
    activateApp({ spawn: spawnFn }),
    /could not activate DeepSeek Harness: spawn open ENOENT/,
  )
})

test('setClipboard writes the exact text to pbcopy stdin and resolves on exit 0', async () => {
  const { spawnFn, calls } = fakeSpawn({ exitCode: 0 })

  await setClipboard('héllo\nworld', { spawn: spawnFn })

  assert.equal(calls[0].command, 'pbcopy')
  assert.deepEqual(calls[0].args, [])
  assert.deepEqual(calls[0].child.stdin.writes, ['héllo\nworld'])
  assert.equal(calls[0].child.stdin.ended, true)
})

test('setClipboard rejects on a non-zero exit and on a spawn error', async () => {
  await assert.rejects(
    setClipboard('x', { spawn: fakeSpawn({ exitCode: 1 }).spawnFn }),
    /pbcopy exited with code 1/,
  )
  await assert.rejects(
    setClipboard('x', { spawn: fakeSpawn({ error: 'spawn pbcopy ENOENT' }).spawnFn }),
    /could not run pbcopy: spawn pbcopy ENOENT/,
  )
})

test('setClipboard guards a stdin error and rejects through the child exit path', async () => {
  const { spawnFn, calls } = fakeSpawn({ neverExit: true })
  const promise = setClipboard('payload', { spawn: spawnFn })
  const { child } = calls[0]

  // The guard listener must be attached so an EPIPE on stdin is swallowed
  // rather than surfacing as an unhandled 'error' that crashes the host.
  assert.equal(child.stdin.listenerCount('error'), 1)
  assert.doesNotThrow(() => child.stdin.emit('error', new Error('write EPIPE')))
  // The stdin error is not the outcome; the child's own exit still decides it.
  child.emit('exit', 1, null)

  await assert.rejects(promise, /pbcopy exited with code 1/)
})

test('setClipboard reports a signal termination', async () => {
  await assert.rejects(
    setClipboard('x', { spawn: fakeSpawn({ signal: 'SIGKILL' }).spawnFn }),
    /pbcopy was terminated by SIGKILL/,
  )
})

test('setClipboard rejects and kills a hung child after the timeout', async () => {
  const { spawnFn, calls } = fakeSpawn({ neverExit: true })

  await assert.rejects(
    setClipboard('x', { spawn: spawnFn, timeoutMs: 25 }),
    /pbcopy did not finish within 25ms/,
  )
  assert.equal(calls[0].child.killed, true, 'a hung pbcopy must be killed')
})

test('browser_paste reports not-focused when the window did not activate', async () => {
  const h = harness({ focused: false })

  const output = await h.tool('browser_paste').execute({}, EXEC)

  assert.equal(
    output,
    'Paste: sent Cmd+V but window not-focused (paste may not land) | cookies persisted: 0',
  )
  assert.equal(h.state.activates, 1)
  // The shortcut is still sent so a slow activation can still land it.
  const events = h.state.calls.filter((call) => call.method === 'Input.dispatchKeyEvent')
  assert.deepEqual(events.map((call) => call.params.type), ['keyDown', 'keyUp'])
})

test('pasteShortcut dispatches a trusted Meta+V with no text field', async () => {
  const calls = []
  const session = {
    async send(method, params = {}) {
      calls.push({ method, params })
    },
  }

  await pasteShortcut(session)

  const events = calls.filter((call) => call.method === 'Input.dispatchKeyEvent')
  assert.deepEqual(events.map((event) => event.params.type), ['keyDown', 'keyUp'])
  const [keyDown, keyUp] = events.map((event) => event.params)
  for (const params of [keyDown, keyUp]) {
    assert.equal(params.key, 'v')
    assert.equal(params.code, 'KeyV')
    assert.equal(params.windowsVirtualKeyCode, 86)
    assert.equal(params.nativeVirtualKeyCode, 86)
    assert.equal(params.modifiers, 4)
    assert.ok(!Object.hasOwn(params, 'text'), 'a shortcut must not insert a literal character')
    assert.ok(!Object.hasOwn(params, 'unmodifiedText'))
  }
  // The explicit CDP paste command is what runs the browser paste pipeline; a
  // bare Meta+V keyDown alone does not insert anything.
  assert.deepEqual(keyDown.commands, ['paste'])
  assert.ok(!Object.hasOwn(keyUp, 'commands'), 'only keyDown carries the paste command')
})

test('browser_focus activates the window, waits, and reports focused', async () => {
  const h = harness({ focused: true })

  const output = await h.tool('browser_focus').execute({}, EXEC)

  assert.equal(output, 'Focus: focused')
  assert.equal(h.state.activates, 1)
  assert.ok(h.state.sleeps >= 1, 'focus must wait for the activation to land')
  assert.ok(h.state.evaluated.some((expression) => expression.includes('document.hasFocus()')))
})

test('browser_focus reports not-focused when the window stays inactive', async () => {
  const h = harness({ focused: false })

  const output = await h.tool('browser_focus').execute({}, EXEC)

  assert.equal(output, 'Focus: not-focused (window did not activate)')
})

test('browser_focus surfaces an activation failure instead of reporting focus', async () => {
  const h = harness()
  h.cdp.activateApp = async () => {
    throw new Error('could not activate DeepSeek Harness: spawn open ENOENT')
  }

  await assert.rejects(
    h.tool('browser_focus').execute({}, EXEC),
    /could not activate DeepSeek Harness/,
  )
})

test('browser_clipboard_set writes the exact text and reports the char count', async () => {
  const h = harness()

  const output = await h.tool('browser_clipboard_set').execute({ text: 'hello world' }, EXEC)

  assert.equal(output, 'Clipboard set: 11 chars')
  assert.deepEqual(h.state.clipboardWrites, ['hello world'])
})

test('browser_clipboard_set rejects a non-string text', async () => {
  const h = harness()

  await assert.rejects(
    h.tool('browser_clipboard_set').execute({ text: 42 }, EXEC),
    /text must be a string/,
  )
  assert.equal(h.state.clipboardWrites.length, 0)
})

test('browser_paste activates the window and sends a trusted Cmd+V', async () => {
  const h = harness()

  const output = await h.tool('browser_paste').execute({}, EXEC)

  assert.equal(output, 'Paste: sent Cmd+V | cookies persisted: 0')
  assert.equal(h.state.activates, 1)
  const events = h.state.calls
    .filter((call) => call.method === 'Input.dispatchKeyEvent')
    .map((call) => call.params)
  assert.deepEqual(events.map((params) => params.type), ['keyDown', 'keyUp'])
  assert.equal(events[0].modifiers, 4)
  assert.equal(events[0].key, 'v')
  assert.equal(events[0].code, 'KeyV')
  assert.ok(!Object.hasOwn(events[0], 'text'), 'the paste must be a shortcut, not a literal v')
})
