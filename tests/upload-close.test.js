import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTools } from '../index.js'
import { getPaneEvents } from '../lib/events.js'

// browser_upload / browser_close are driven through injected CDP doubles: the
// session records every DOM/Page command so the exact CDP calls stay under test.

const EXEC = { agent: { session: { id: 'session-a' } } }
const WS = { id: 'ws-a', path: '/ws-a', sessionIds: ['session-a'] }
const PAGE = { id: 'window-1', type: 'page', title: 'Session — DeepSeek Harness' }
const PANE = { id: 'pane-1', type: 'webview', parentId: 'window-1', url: 'https://example.com/' }
const OTHER_PANE = { id: 'pane-2', type: 'webview', parentId: 'window-2', url: 'https://other.test/' }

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
 * Tool set wired to a CDP double. The window shows the caller; `pane`/`views`
 * control its visible pane and `paneError` simulates an ambiguous match. `dom`
 * overrides the canned DOM replies (document, querySelector, describeNode).
 */
function harness({ pane = PANE, views = pane === null ? [] : [pane], paneError = null, dom = {}, closeError = null } = {}) {
  const state = { calls: [], connects: 0, connectArgs: [], sessionCloses: 0 }
  const session = {
    async send(method, params = {}) {
      state.calls.push({ method, params })
      if (method === 'Page.close' && closeError !== null) throw closeError
      switch (method) {
        case 'DOM.getDocument':
          return dom.document ?? { root: { nodeId: 7 } }
        case 'DOM.querySelector':
          return Object.hasOwn(dom, 'querySelector') ? dom.querySelector : { nodeId: 42 }
        case 'DOM.describeNode':
          return dom.describeNode ?? { node: { nodeName: 'INPUT' } }
        default:
          return {}
      }
    },
    close() {
      state.sessionCloses += 1
    },
  }
  const cdp = {
    async fetchTargets() {
      return [PAGE, PANE, OTHER_PANE]
    },
    async readWindows() {
      return [{
        pageTargetId: PAGE.id,
        pageTitle: PAGE.title,
        page: PAGE,
        currentSessionId: 'session-a',
        visiblePaneUrl: pane?.url ?? null,
        restoring: false,
        readError: null,
        views,
        pane,
        paneError,
        paneErrorMessage: null,
      }]
    },
    async connect(paneTarget) {
      state.connects += 1
      state.connectArgs.push(paneTarget)
      return session
    },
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

/** A throwaway directory, removed by `cleanup`. */
function withTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'browser-upload-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('browser_upload rejects empty, non-absolute, missing and directory paths before touching the pane', async () => {
  const { dir, cleanup } = withTempDir()
  try {
    const h = harness()
    const upload = h.tool('browser_upload')

    await assert.rejects(upload.execute({ selector: '#file' }, EXEC), /non-empty array/)
    await assert.rejects(upload.execute({ selector: '#file', paths: [] }, EXEC), /non-empty array/)
    await assert.rejects(upload.execute({ selector: '#file', paths: 'a.txt' }, EXEC), /non-empty array/)
    await assert.rejects(upload.execute({ selector: '#file', paths: [42] }, EXEC), /non-empty string/)
    await assert.rejects(
      upload.execute({ selector: '#file', paths: ['relative.txt'] }, EXEC),
      /path must be absolute: relative\.txt/,
    )
    await assert.rejects(
      upload.execute({ selector: '#file', paths: [join(tmpdir(), 'definitely-missing-upload.txt')] }, EXEC),
      /file does not exist/,
    )
    await assert.rejects(
      upload.execute({ selector: '#file', paths: [dir] }, EXEC),
      /not a regular file/,
    )

    assert.equal(h.state.connects, 0, 'invalid paths must never reach the pane')
    assert.deepEqual(h.state.calls, [])
  } finally {
    cleanup()
  }
})

test('browser_upload requires a selector', async () => {
  const h = harness()
  await assert.rejects(h.tool('browser_upload').execute({ paths: ['/tmp/x'] }, EXEC), /selector is required/)
  assert.equal(h.state.connects, 0)
})

test('browser_upload sets the exact files on the matched input node', async () => {
  const { dir, cleanup } = withTempDir()
  try {
    const first = join(dir, 'a.txt')
    const second = join(dir, 'B.PNG')
    writeFileSync(first, 'secret-contents')
    writeFileSync(second, 'x')
    const h = harness()

    const output = await h.tool('browser_upload').execute(
      { selector: 'input[type=file]', paths: [first, second] },
      EXEC,
    )

    assert.equal(output, 'Upload input[type=file]: 2 files | cookies persisted: 0')
    assert.ok(!output.includes('secret-contents'), 'file contents must never be read into the output')
    assert.deepEqual(h.state.calls.map((call) => call.method), [
      'DOM.getDocument',
      'DOM.querySelector',
      'DOM.describeNode',
      'DOM.setFileInputFiles',
    ])
    assert.deepEqual(h.state.calls[1].params, { nodeId: 7, selector: 'input[type=file]' })
    assert.deepEqual(h.state.calls[2].params, { nodeId: 42 })
    assert.deepEqual(h.state.calls[3].params, { files: [first, second], nodeId: 42 })
  } finally {
    cleanup()
  }
})

test('browser_upload reports a single file', async () => {
  const { dir, cleanup } = withTempDir()
  try {
    const file = join(dir, 'one.txt')
    writeFileSync(file, 'x')
    const h = harness()

    const output = await h.tool('browser_upload').execute({ selector: '#f', paths: [file] }, EXEC)

    assert.equal(output, 'Upload #f: 1 file | cookies persisted: 0')
  } finally {
    cleanup()
  }
})

test('browser_upload rejects when the selector matches no element', async () => {
  const { dir, cleanup } = withTempDir()
  try {
    const file = join(dir, 'a.txt')
    writeFileSync(file, 'x')
    const h = harness({ dom: { querySelector: { nodeId: 0 } } })

    await assert.rejects(
      h.tool('browser_upload').execute({ selector: '.missing', paths: [file] }, EXEC),
      /no element matches selector "\.missing"/,
    )
    assert.ok(!h.state.calls.some((call) => call.method === 'DOM.setFileInputFiles'))
  } finally {
    cleanup()
  }
})

test('browser_upload rejects a node that is not an INPUT', async () => {
  const { dir, cleanup } = withTempDir()
  try {
    const file = join(dir, 'a.txt')
    writeFileSync(file, 'x')
    const h = harness({ dom: { describeNode: { node: { nodeName: 'DIV' } } } })

    await assert.rejects(
      h.tool('browser_upload').execute({ selector: '#drop', paths: [file] }, EXEC),
      /matched DIV, not an INPUT/,
    )
    assert.ok(!h.state.calls.some((call) => call.method === 'DOM.setFileInputFiles'))
  } finally {
    cleanup()
  }
})

test('browser_upload rejects a non-number nodeId from querySelector', async () => {
  const { dir, cleanup } = withTempDir()
  try {
    const file = join(dir, 'a.txt')
    writeFileSync(file, 'x')
    const h = harness({ dom: { querySelector: { nodeId: '42' } } })

    await assert.rejects(
      h.tool('browser_upload').execute({ selector: '#f', paths: [file] }, EXEC),
      /no element matches selector "#f"/,
    )
    assert.ok(!h.state.calls.some((call) => call.method === 'DOM.describeNode'))
    assert.ok(!h.state.calls.some((call) => call.method === 'DOM.setFileInputFiles'))
  } finally {
    cleanup()
  }
})

test('browser_upload rejects a describeNode reply with no node', async () => {
  const { dir, cleanup } = withTempDir()
  try {
    const file = join(dir, 'a.txt')
    writeFileSync(file, 'x')
    const h = harness({ dom: { describeNode: {} } })

    await assert.rejects(
      h.tool('browser_upload').execute({ selector: '#f', paths: [file] }, EXEC),
      /matched an unknown node, not an INPUT/,
    )
    assert.ok(!h.state.calls.some((call) => call.method === 'DOM.setFileInputFiles'))
  } finally {
    cleanup()
  }
})

test('browser_close sends Page.close on the caller pane and disposes its event buffer', async () => {
  const events = getPaneEvents(PANE)
  const h = harness()

  const output = await h.tool('browser_close').execute({}, EXEC)

  assert.equal(output, 'Closed pane pane-1')
  assert.equal(h.state.connects, 1, 'the tool connects exactly once')
  assert.equal(h.state.connectArgs.length, 1)
  assert.equal(h.state.connectArgs[0]?.id, 'pane-1', 'connect targets the caller pane, never another webview')
  assert.notEqual(h.state.connectArgs[0], OTHER_PANE)
  const closes = h.state.calls.filter((call) => call.method === 'Page.close')
  assert.equal(closes.length, 1, 'exactly one Page.close is sent')
  assert.equal(h.state.sessionCloses, 1, 'the transient CDP session is closed')
  assert.equal(events.disposed, true, 'the closed pane buffer must be disposed')
})

test('browser_close still disposes the event buffer and closes the session when Page.close rejects', async () => {
  const events = getPaneEvents(PANE)
  const h = harness({ closeError: new Error('Target closed while closing') })

  await assert.rejects(
    h.tool('browser_close').execute({}, EXEC),
    /Target closed while closing/,
  )

  assert.equal(h.state.connectArgs[0]?.id, 'pane-1')
  assert.equal(h.state.connects, 1)
  assert.equal(h.state.sessionCloses, 1, 'the transient CDP session is closed even on failure')
  assert.equal(events.disposed, true, 'a dead pane must not leak its event session')
})

test('browser_close reports success when the event-buffer dispose throws', async () => {
  const events = getPaneEvents(PANE)
  const realDispose = events.dispose.bind(events)
  let attempts = 0
  events.dispose = () => {
    attempts += 1
    throw new Error('dispose exploded')
  }
  try {
    const h = harness()

    const output = await h.tool('browser_close').execute({}, EXEC)

    assert.equal(output, 'Closed pane pane-1')
    assert.equal(attempts, 1, 'dispose is attempted once')
    assert.equal(h.state.sessionCloses, 1)
    assert.equal(h.state.calls.filter((call) => call.method === 'Page.close').length, 1)
  } finally {
    realDispose()
  }
})

test('browser_close refuses an ambiguous scope and sends nothing', async () => {
  const h = harness({ pane: null, views: [], paneError: 'same-url-panes' })

  await assert.rejects(
    h.tool('browser_close').execute({}, EXEC),
    /could not identify the browser pane/,
  )
  assert.equal(h.state.connects, 0)
  assert.deepEqual(h.state.calls, [])
})

test('browser_close refuses when no pane is visible and sends nothing', async () => {
  const h = harness({ pane: null, views: [] })

  await assert.rejects(
    h.tool('browser_close').execute({}, EXEC),
    /no browser pane is visible/,
  )
  assert.equal(h.state.connects, 0)
  assert.deepEqual(h.state.calls, [])
})

test("browser_close refuses another session's pane by id", async () => {
  const h = harness()

  await assert.rejects(
    h.tool('browser_close').execute({ targetId: OTHER_PANE.id }, EXEC),
    /not this session's browser pane/,
  )
  assert.equal(h.state.connects, 0)
  assert.deepEqual(h.state.calls, [])
})
