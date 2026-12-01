import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CdpSession } from '../lib/cdp.js'
import {
  BUFFER_CAP,
  PaneEvents,
  getPaneEvents,
  waitForPageCondition,
  waitProbeScript,
} from '../lib/events.js'

/** CDP session double: records commands and replays events to subscribers. */
class FakeSession {
  constructor() {
    this.handlers = new Set()
    this.calls = []
    this.closed = false
  }

  subscribe(handler) {
    this.handlers.add(handler)
    return () => {
      this.handlers.delete(handler)
    }
  }

  async send(method, params = {}) {
    this.calls.push({ method, params })
    return {}
  }

  emit(method, params = {}) {
    for (const handler of this.handlers) handler({ method, params })
  }

  close() {
    this.closed = true
  }
}

/** PaneEvents wired to one FakeSession, plus the connect spy. */
function makePaneEvents() {
  const session = new FakeSession()
  const connects = []
  const events = new PaneEvents(
    { id: 'pane-1', url: 'https://example.com' },
    {
      connect: async (target) => {
        connects.push(target)
        return session
      },
    },
  )
  return { events, session, connects }
}

/** Minimal WebSocket double for CdpSession. */
class FakeSocket {
  constructor() {
    this.listeners = new Map()
    this.sent = []
    this.closed = false
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) ?? []
    list.push(handler)
    this.listeners.set(type, list)
  }

  emit(type, event = {}) {
    for (const handler of this.listeners.get(type) ?? []) handler(event)
  }

  send(data) {
    this.sent.push(JSON.parse(data))
  }

  close() {
    this.closed = true
    this.emit('close')
  }
}

test('PaneEvents connects once and enables the capture domains', async () => {
  const { events, session, connects } = makePaneEvents()
  await events.ensureConnected()
  await events.ensureConnected()
  assert.equal(connects.length, 1)
  assert.deepEqual(session.calls.map((call) => call.method), [
    'Runtime.enable',
    'Network.enable',
    'Page.enable',
    'Log.enable',
  ])
  assert.equal(session.handlers.size, 1)
})

test('a failed connect is retried by the next call', async () => {
  const session = new FakeSession()
  let attempts = 0
  const events = new PaneEvents({ id: 'pane-retry' }, {
    connect: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('backend down')
      return session
    },
  })
  await assert.rejects(events.ensureConnected(), /backend down/)
  const connected = await events.ensureConnected()
  assert.equal(connected, session)
  assert.equal(attempts, 2)
})

test('console buffer captures consoleAPICalled and Log.entryAdded', async () => {
  const { events, session } = makePaneEvents()
  await events.ensureConnected()
  session.emit('Runtime.consoleAPICalled', {
    type: 'log',
    args: [{ value: 'hello' }, { value: 42 }],
    timestamp: 1000,
  })
  session.emit('Runtime.consoleAPICalled', {
    type: 'error',
    args: [{ type: 'object', description: 'Error: boom' }],
    timestamp: 1001,
  })
  session.emit('Log.entryAdded', { entry: { level: 'warning', text: 'deprecated', timestamp: 1002 } })

  const messages = events.consoleMessages()
  assert.deepEqual(messages.map((message) => message.type), ['log', 'error', 'warning'])
  assert.equal(messages[0].text, 'hello 42')
  assert.equal(messages[0].ts, 1_000_000)
  assert.equal(messages[1].text, 'Error: boom')
  assert.equal(messages[2].text, 'deprecated')
  assert.equal(messages[2].ts, 1_002_000)
})

test('network buffer records requests and updates response/failure', async () => {
  const { events, session } = makePaneEvents()
  await events.ensureConnected()
  session.emit('Network.requestWillBeSent', {
    requestId: 'r1',
    request: { method: 'GET', url: 'https://a.test/' },
    timestamp: 10,
  })
  session.emit('Network.responseReceived', {
    requestId: 'r1',
    response: { status: 200, mimeType: 'text/html' },
  })
  session.emit('Network.requestWillBeSent', {
    requestId: 'r2',
    request: { method: 'POST', url: 'https://b.test/api' },
    timestamp: 11,
  })
  session.emit('Network.loadingFailed', { requestId: 'r2' })

  const requests = events.networkRequests()
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0], {
    requestId: 'r1',
    method: 'GET',
    url: 'https://a.test/',
    status: 200,
    mimeType: 'text/html',
    ts: 10_000,
    failed: false,
  })
  assert.equal(requests[1].method, 'POST')
  assert.equal(requests[1].status, null)
  assert.equal(requests[1].failed, true)
})

test('buffers honour the ring cap and the limit argument', async () => {
  const { events, session } = makePaneEvents()
  await events.ensureConnected()
  for (let i = 0; i < BUFFER_CAP + 25; i += 1) {
    session.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: `m${i}` }] })
  }
  const all = events.consoleMessages()
  assert.equal(all.length, BUFFER_CAP)
  assert.equal(all[0].text, 'm25')
  assert.equal(all.at(-1).text, `m${BUFFER_CAP + 24}`)

  const lastThree = events.consoleMessages(3)
  assert.deepEqual(lastThree.map((message) => message.text), [
    `m${BUFFER_CAP + 22}`,
    `m${BUFFER_CAP + 23}`,
    `m${BUFFER_CAP + 24}`,
  ])
})

test('dialog opening is pending and handleDialog sends accept/promptText then clears it', async () => {
  const { events, session } = makePaneEvents()
  await events.ensureConnected()
  session.emit('Page.javascriptDialogOpening', {
    type: 'prompt',
    message: 'Your name?',
    url: 'https://a.test/',
  })

  const pending = events.pendingDialog()
  assert.equal(pending.type, 'prompt')
  assert.equal(pending.message, 'Your name?')

  const handled = await events.handleDialog(true, 'Ada')
  assert.equal(handled.type, 'prompt')
  const call = session.calls.find((entry) => entry.method === 'Page.handleJavaScriptDialog')
  assert.deepEqual(call.params, { accept: true, promptText: 'Ada' })
  assert.equal(events.pendingDialog(), null)

  session.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' })
  const dismissed = await events.handleDialog(false)
  assert.equal(dismissed.type, 'confirm')
  assert.equal(session.calls.at(-1).params.accept, false)
})

test('handleDialog reports no pending dialog without sending', async () => {
  const { events, session } = makePaneEvents()
  const before = session.calls.length
  assert.equal(await events.handleDialog(true), null)
  assert.equal(session.calls.length, before)
})

test('dispose closes the session and drops the buffers', async () => {
  const { events, session } = makePaneEvents()
  await events.ensureConnected()
  session.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'x' }] })
  session.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'hi' })
  events.dispose()
  assert.equal(session.closed, true)
  assert.equal(session.handlers.size, 0)
  assert.deepEqual(events.consoleMessages(), [])
  assert.equal(events.pendingDialog(), null)
})

test('getPaneEvents reuses one buffer per pane target id', () => {
  const deps = { connect: async () => new FakeSession() }
  const first = getPaneEvents({ id: 'pane-shared' }, deps)
  assert.equal(getPaneEvents({ id: 'pane-shared' }, deps), first)
  const second = getPaneEvents({ id: 'pane-other' }, deps)
  assert.notEqual(second, first)
  first.dispose()
  second.dispose()
  const replacement = getPaneEvents({ id: 'pane-shared' }, deps)
  assert.notEqual(replacement, first)
  replacement.dispose()
})

test('CdpSession.subscribe delivers events and unsubscribe stops them', () => {
  const socket = new FakeSocket()
  const session = new CdpSession('target-1', socket)
  const seen = []
  const unsubscribe = session.subscribe((message) => seen.push(message))

  socket.emit('message', {
    data: JSON.stringify({ method: 'Runtime.consoleAPICalled', params: { type: 'log' } }),
  })
  assert.deepEqual(seen, [{ method: 'Runtime.consoleAPICalled', params: { type: 'log' } }])

  unsubscribe()
  socket.emit('message', {
    data: JSON.stringify({ method: 'Runtime.consoleAPICalled', params: { type: 'log' } }),
  })
  assert.equal(seen.length, 1)
})

test('CdpSession subscribes to id-less messages only; replies still resolve', async () => {
  const socket = new FakeSocket()
  const session = new CdpSession('target-1', socket)
  const seen = []
  session.subscribe((message) => seen.push(message))
  session.subscribe(() => {
    throw new Error('a throwing subscriber must not break the session')
  })

  const reply = session.send('Runtime.evaluate', { expression: '1' })
  socket.emit('message', { data: JSON.stringify({ id: 1, method: 'Runtime.evaluate', result: { value: 1 } }) })
  assert.deepEqual(await reply, { value: 1 })
  assert.deepEqual(seen, [])

  socket.emit('message', { data: JSON.stringify({ method: 'Page.loadEventFired', params: {} }) })
  assert.deepEqual(seen, [{ method: 'Page.loadEventFired', params: {} }])
})

test('waitProbeScript includes only the requested checks', () => {
  const selectorOnly = waitProbeScript({ selector: '#a' })
  assert.match(selectorOnly, /querySelector\("#a"\)/)
  assert.doesNotMatch(selectorOnly, /innerText/)
  const textOnly = waitProbeScript({ text: 'Done' })
  assert.match(textOnly, /innerText/)
  assert.doesNotMatch(textOnly, /querySelector/)
})

test('browser_wait resolves when the selector appears', async () => {
  const outcomes = ['waiting', 'selector']
  let index = 0
  const result = await waitForPageCondition({}, {
    selector: '#ready',
    timeoutMs: 200,
    deps: {
      evaluate: async () => outcomes[Math.min(index++, outcomes.length - 1)],
      sleep: async () => {},
    },
  })
  assert.deepEqual(result, { matchedBy: 'selector' })
})

test('browser_wait resolves when the text appears', async () => {
  const outcomes = ['waiting', 'waiting', 'text']
  let index = 0
  const result = await waitForPageCondition({}, {
    text: 'Welcome back',
    timeoutMs: 500,
    deps: {
      evaluate: async () => outcomes[Math.min(index++, outcomes.length - 1)],
      sleep: async () => {},
    },
  })
  assert.deepEqual(result, { matchedBy: 'text' })
})

test('browser_wait throws a clear page-level error on timeout', async () => {
  await assert.rejects(
    waitForPageCondition({}, {
      selector: '#never',
      timeoutMs: 40,
      intervalMs: 10,
      deps: { evaluate: async () => 'waiting', sleep: async () => {} },
    }),
    /waited 40ms for selector #never in the pane but it never appeared/,
  )
})

test('browser_wait requires at least one condition', async () => {
  await assert.rejects(waitForPageCondition({}, {}), /needs a non-empty selector or text/)
  await assert.rejects(waitForPageCondition({}, { selector: '', text: '' }), /needs a non-empty selector or text/)
})
