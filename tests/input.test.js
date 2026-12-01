import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createTools } from '../index.js'
import { clickAt, dragAt, hoverAt, pressKey, typeText } from '../lib/cdp.js'

// Trusted-input tools are exercised through injected CDP doubles: the double
// records tool-level calls and forwards to the real lib/cdp primitives, so the
// actual CDP commands those primitives dispatch stay under test.

const EXEC = { agent: { session: { id: 'session-a' } } }
const WS = { id: 'ws-a', path: '/ws-a', sessionIds: ['session-a'] }
const PAGE = { id: 'window-1', type: 'page', title: 'Session — DeepSeek Harness' }
const PANE = { id: 'pane-1', type: 'webview', parentId: 'window-1', url: 'https://example.com/' }

const PLAIN_INPUT = { found: true, x: 40, y: 60, tag: 'input', isContentEditable: false, isPlainInput: true }

function fakeCtx() {
  return {
    get(key) {
      if (key === 'workspaceRegistry') return { list: () => [WS] }
      if (key === 'sessions') return { get: () => undefined }
      return undefined
    },
  }
}

function fakeSession(state) {
  return {
    get calls() {
      return state.calls
    },
    async send(method, params = {}) {
      state.calls.push({ method, params })
      return {}
    },
    close() {},
  }
}

/**
 * Tool set wired to a CDP double. `points` maps a selector to the element-point
 * JSON the page would return; unlisted selectors fall back to `defaultPoint`.
 * `fillOutcome` is what the value-setter script yields.
 */
function harness({ points = {}, defaultPoint = PLAIN_INPUT, fillOutcome = 'typed' } = {}) {
  const state = {
    calls: [],
    evaluates: [],
    clicks: [],
    hovers: [],
    drags: [],
    types: [],
    keys: [],
    sleeps: 0,
    points,
    fillOutcome,
  }
  const session = fakeSession(state)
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
      state.evaluates.push(expression)
      if (expression.includes('focus-for-typing')) return 'focus-for-typing'
      if (expression.includes('isPlainInput')) {
        for (const [selector, point] of Object.entries(state.points)) {
          if (expression.includes(JSON.stringify(selector))) return JSON.stringify(point)
        }
        return JSON.stringify(defaultPoint)
      }
      if (expression.includes('HTMLTextAreaElement')) return state.fillOutcome
      return null
    },
    async clickAt(s, x, y) {
      state.clicks.push({ x, y })
      return clickAt(s, x, y)
    },
    async hoverAt(s, x, y) {
      state.hovers.push({ x, y })
      return hoverAt(s, x, y)
    },
    async dragAt(s, from, to, steps = 8) {
      state.drags.push({ from, to, steps })
      return dragAt(s, from, to, steps)
    },
    async typeText(s, text) {
      state.types.push(text)
      return typeText(s, text)
    },
    async pressKey(s, stroke) {
      state.keys.push(stroke)
      return pressKey(s, stroke)
    },
    async sleep() {
      state.sleeps += 1
    },
    async openPaneInWindow() {},
  }
  const tools = createTools({
    ctx: fakeCtx(),
    endpoint: 'http://127.0.0.1:9222',
    cdp,
    cookieState: { restoreCookiesOnce: async () => 'skipped', snapshotCookies: async () => 0 },
  })
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
  return { state, session, tool: (name) => byName[name] }
}

const mouseEvents = (session) =>
  session.calls.filter((call) => call.method === 'Input.dispatchMouseEvent').map((call) => call.params)
const keyEvents = (session) =>
  session.calls.filter((call) => call.method === 'Input.dispatchKeyEvent').map((call) => call.params)

test('browser_hover dispatches one trusted mouse move with no buttons', async () => {
  const h = harness()
  const output = await h.tool('browser_hover').execute({ selector: '#go' }, EXEC)

  assert.match(output, /^Hover #go: hovered \| cookies persisted: 0$/)
  assert.deepEqual(h.state.hovers, [{ x: 40, y: 60 }])
  const moves = mouseEvents(h.session)
  assert.equal(moves.length, 1)
  assert.equal(moves[0].type, 'mouseMoved')
  assert.equal(moves[0].buttons, 0)
  assert.equal(moves[0].x, 40)
  assert.equal(moves[0].y, 60)
})

test('browser_hover reports not-found when the selector misses', async () => {
  const h = harness({ points: { '#missing': { found: false } } })
  const output = await h.tool('browser_hover').execute({ selector: '#missing' }, EXEC)

  assert.match(output, /^Hover #missing: not-found \| cookies persisted: 0$/)
  assert.equal(mouseEvents(h.session).length, 0)
})

test('browser_click dispatches a trusted press/release, never element.click()', async () => {
  const h = harness()
  const output = await h.tool('browser_click').execute({ selector: '#go' }, EXEC)

  assert.match(output, /^Click #go: clicked \| cookies persisted: 0$/)
  assert.deepEqual(h.state.clicks, [{ x: 40, y: 60 }])
  assert.deepEqual(mouseEvents(h.session).map((params) => params.type), [
    'mouseMoved',
    'mousePressed',
    'mouseReleased',
  ])
  assert.deepEqual(mouseEvents(h.session).map((params) => params.buttons), [0, 1, 0])
  assert.ok(
    h.state.evaluates.every((expression) => !expression.includes('.click(')),
    'the synthetic value path must be gone',
  )
})

test('browser_click reports not-found and dispatches nothing when the selector misses', async () => {
  const h = harness({ points: { '#nope': { found: false } } })
  const output = await h.tool('browser_click').execute({ selector: '#nope' }, EXEC)

  assert.match(output, /^Click #nope: not-found \| cookies persisted: 0$/)
  assert.equal(h.state.clicks.length, 0)
  assert.equal(mouseEvents(h.session).length, 0)
})

test('browser_click dispatches nothing for a zero-size element', async () => {
  // `elementPoint` reports a zero-size rect as { found: false } (see ops.test.js);
  // the tool must then never dispatch a trusted event at the viewport corner.
  const h = harness({ points: { '#zero': { found: false } } })
  const output = await h.tool('browser_click').execute({ selector: '#zero' }, EXEC)

  assert.match(output, /^Click #zero: not-found \| cookies persisted: 0$/)
  assert.equal(h.state.clicks.length, 0)
  assert.equal(mouseEvents(h.session).length, 0)
})

test('browser_key uppercases the derived text under Shift', async () => {
  const h = harness()
  const output = await h.tool('browser_key').execute({ key: 'a', modifiers: ['Shift'] }, EXEC)

  assert.match(output, /^Key a: pressed \| cookies persisted: 0$/)
  assert.deepEqual(h.state.keys, [
    { key: 'a', code: 'KeyA', virtualKeyCode: 65, text: 'A', modifiers: 8 },
  ])
  const events = keyEvents(h.session)
  assert.deepEqual(events.map((params) => params.type), ['keyDown', 'keyUp'])
  assert.equal(events[0].modifiers, 8)
  assert.equal(events[0].text, 'A')
  assert.equal(events[0].windowsVirtualKeyCode, 65)
  assert.equal(events[1].text, undefined)
})

test('browser_key drops the derived text under Control or Meta shortcuts', async () => {
  for (const modifier of ['Control', 'Meta']) {
    const h = harness()
    await h.tool('browser_key').execute({ key: 'a', modifiers: [modifier] }, EXEC)

    const [down, up] = keyEvents(h.session)
    assert.equal(down.key, 'a')
    assert.equal(down.text, undefined, `${modifier}+a must not insert a character`)
    assert.equal(down.unmodifiedText, undefined)
    assert.equal(up.text, undefined)
  }
})

test('browser_key honors an explicit text override unchanged', async () => {
  const h = harness()
  await h.tool('browser_key').execute(
    { key: 'a', modifiers: ['Control', 'Shift'], text: 'a!' },
    EXEC,
  )

  assert.equal(h.state.keys[0].text, 'a!')
  const [down] = keyEvents(h.session)
  assert.equal(down.text, 'a!')
  assert.equal(down.unmodifiedText, 'a!')
})

test('browser_key maps Enter to a submitting key stroke', async () => {
  const h = harness()
  await h.tool('browser_key').execute({ key: 'Enter' }, EXEC)

  const [stroke] = h.state.keys
  assert.equal(stroke.key, 'Enter')
  assert.equal(stroke.code, 'Enter')
  assert.equal(stroke.virtualKeyCode, 13)
  assert.equal(stroke.text, '\r')
  assert.equal(stroke.modifiers, 0)
})

test('browser_key maps digits, function keys and arrows', async () => {
  const h = harness()
  for (const key of ['7', 'F5', 'ArrowLeft']) {
    await h.tool('browser_key').execute({ key }, EXEC)
  }

  assert.deepEqual(h.state.keys.map((stroke) => [stroke.key, stroke.code, stroke.virtualKeyCode]), [
    ['7', 'Digit7', 55],
    ['F5', 'F5', 116],
    ['ArrowLeft', 'ArrowLeft', 37],
  ])
})

test('browser_key rejects an unknown key with a clear error', async () => {
  const h = harness()
  await assert.rejects(
    h.tool('browser_key').execute({ key: 'NoSuchKey' }, EXEC),
    /unknown key "NoSuchKey"/,
  )
  assert.equal(h.state.keys.length, 0)
})

test('browser_key rejects an unknown modifier', async () => {
  const h = harness()
  await assert.rejects(
    h.tool('browser_key').execute({ key: 'a', modifiers: ['Hyper'] }, EXEC),
    /unknown modifier "Hyper"/,
  )
  assert.equal(h.state.keys.length, 0)
})

test('browser_drag presses the source, moves in steps and releases on the target', async () => {
  const h = harness({
    points: {
      '#from': { found: true, x: 10, y: 10, tag: 'div', isContentEditable: false, isPlainInput: false },
      '#to': { found: true, x: 110, y: 90, tag: 'div', isContentEditable: false, isPlainInput: false },
    },
  })
  const output = await h.tool('browser_drag').execute({ fromSelector: '#from', toSelector: '#to' }, EXEC)

  assert.match(output, /^Drag #from -> #to: dragged \| cookies persisted: 0$/)
  assert.deepEqual(h.state.drags, [{ from: { x: 10, y: 10 }, to: { x: 110, y: 90 }, steps: 8 }])
  const events = mouseEvents(h.session)
  assert.equal(events[0].type, 'mousePressed')
  assert.equal(events[0].x, 10)
  assert.equal(events[0].y, 10)
  assert.equal(events[0].buttons, 1)
  assert.equal(events[0].button, 'left')
  const moves = events.slice(1, -1)
  assert.equal(moves.length, 8)
  assert.deepEqual(moves.map((params) => [params.x, params.y]), [
    [23, 20],
    [35, 30],
    [48, 40],
    [60, 50],
    [73, 60],
    [85, 70],
    [98, 80],
    [110, 90],
  ])
  assert.ok(moves.every((params) => params.type === 'mouseMoved' && params.buttons === 1))
  const last = events[events.length - 1]
  assert.equal(last.type, 'mouseReleased')
  assert.equal(last.x, 110)
  assert.equal(last.y, 90)
  assert.equal(last.buttons, 0)
})

test('browser_drag reports not-found when either endpoint misses', async () => {
  const h = harness({
    points: {
      '#from': { found: true, x: 10, y: 10, tag: 'div', isContentEditable: false, isPlainInput: false },
      '#to': { found: false },
    },
  })
  const output = await h.tool('browser_drag').execute({ fromSelector: '#from', toSelector: '#to' }, EXEC)

  assert.match(output, /^Drag #from -> #to: not-found \| cookies persisted: 0$/)
  assert.equal(h.state.drags.length, 0)
  assert.equal(mouseEvents(h.session).length, 0)
})

test('dragAt clamps steps: 0 falls back to 8, negatives floor to 1, fractions truncate', async () => {
  const cases = [
    [0, 8],
    [-4, 1],
    [0.5, 1],
    [2.7, 2],
    [undefined, 8],
  ]
  for (const [steps, expected] of cases) {
    const calls = []
    const session = { async send(method, params = {}) { calls.push({ method, params }) } }
    await dragAt(session, { x: 0, y: 0 }, { x: 10, y: 10 }, steps)

    const moves = calls.filter((call) => call.params.type === 'mouseMoved')
    assert.equal(moves.length, expected, `steps=${steps} should produce ${expected} moves`)
  }
})

test("browser_type insertMode 'type' focuses the target and calls Input.insertText", async () => {
  const h = harness({
    defaultPoint: { found: true, x: 5, y: 6, tag: 'div', isContentEditable: true, isPlainInput: false },
  })
  const output = await h.tool('browser_type').execute(
    { selector: '#editor', text: 'hello', insertMode: 'type' },
    EXEC,
  )

  assert.match(output, /^Type #editor: typed \| cookies persisted: 0$/)
  assert.deepEqual(h.state.types, ['hello'])
  assert.ok(h.state.evaluates.some((expression) => expression.includes('focus-for-typing')))
  const inserts = h.session.calls.filter((call) => call.method === 'Input.insertText')
  assert.deepEqual(inserts.map((call) => call.params.text), ['hello'])
  assert.ok(!output.includes('warning'), 'type mode must not warn')
})

test("browser_type default fill path sets the value through the prototype setter", async () => {
  const h = harness()
  const output = await h.tool('browser_type').execute({ selector: '#q', text: 'hi' }, EXEC)

  assert.match(output, /^Type #q: typed \| cookies persisted: 0$/)
  assert.ok(h.state.evaluates.some((expression) => expression.includes('setter.call')))
  assert.equal(h.state.types.length, 0)
  assert.ok(!output.includes('warning'), 'a plain input must not warn')
})

test("browser_type fill on a rich editor appends the insertMode warning", async () => {
  const h = harness({
    defaultPoint: { found: true, x: 5, y: 6, tag: 'div', isContentEditable: true, isPlainInput: false },
  })
  const output = await h.tool('browser_type').execute({ selector: '#editor', text: 'hi' }, EXEC)

  assert.ok(
    output.includes("| warning: fill on a rich editor appends rather than replaces; use insertMode:'type'"),
    output,
  )
  assert.match(output, /^Type #editor: typed/, 'the existing prefix is kept')
})

test('browser_type reports not-found in either mode without typing', async () => {
  const h = harness({ points: { '#missing': { found: false } } })

  const typed = await h.tool('browser_type').execute(
    { selector: '#missing', text: 'x', insertMode: 'type' },
    EXEC,
  )
  const filled = await h.tool('browser_type').execute({ selector: '#missing', text: 'x' }, EXEC)

  assert.match(typed, /^Type #missing: not-found \| cookies persisted: 0$/)
  assert.match(filled, /^Type #missing: not-found \| cookies persisted: 0$/)
  assert.equal(h.state.types.length, 0)
  assert.equal(h.session.calls.filter((call) => call.method === 'Input.insertText').length, 0)
})

test('browser_type submit presses Enter after a trusted insert', async () => {
  const h = harness({
    defaultPoint: { found: true, x: 5, y: 6, tag: 'div', isContentEditable: true, isPlainInput: false },
  })
  await h.tool('browser_type').execute(
    { selector: '#editor', text: 'hi', insertMode: 'type', submit: true },
    EXEC,
  )

  assert.deepEqual(h.state.keys.map((stroke) => stroke.key), ['Enter'])
})

test('browser_type rejects an unknown insertMode', async () => {
  const h = harness()
  await assert.rejects(
    h.tool('browser_type').execute({ selector: '#q', text: 'x', insertMode: 'paste' }, EXEC),
    /insertMode must be 'fill' or 'type'/,
  )
})
