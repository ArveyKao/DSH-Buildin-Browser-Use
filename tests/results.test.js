import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createTools } from '../index.js'
import {
  ENDPOINT_MISMATCH,
  ENDPOINT_UNAVAILABLE,
  EndpointResolutionError,
} from '../lib/endpoint.js'

const ENDPOINT = 'http://127.0.0.1:9222'
const EXEC = { agent: { session: { id: 'session-a' } } }
const WORKSPACES = [{ id: 'ws-a', path: '/ws-a', sessionIds: ['session-a'] }]

const RELAUNCH_QUIT = 'osascript -e \'quit app "DeepSeek Harness"\''
const SELF_CHECK = 'curl -s http://127.0.0.1:9222/json/version'

/** Every tool that talks to CDP, with arguments that pass its own validation. */
const CDP_TOOLS = [
  ['browser_targets', {}],
  ['browser_scope_probe', {}],
  ['browser_open', { url: 'https://example.com/' }],
  ['browser_attach', {}],
  ['browser_navigate', { url: 'https://example.com/' }],
  ['browser_snapshot', {}],
  ['browser_click', { selector: '#go' }],
  ['browser_type', { selector: '#q', text: 'query' }],
  ['browser_evaluate', { expression: '1 + 1' }],
  ['browser_screenshot', {}],
]

function fakeCtx() {
  return {
    get(key) {
      if (key === 'workspaceRegistry') return { list: () => WORKSPACES }
      if (key === 'sessions') return { get: () => undefined }
      return undefined
    },
  }
}

/** Tools wired to a CDP double; `endpoint` may be a URL or a rejecting provider. */
function toolSet({ cdp, endpoint = ENDPOINT }) {
  const tools = createTools({ ctx: fakeCtx(), endpoint, cdp })
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
  return (name) => byName[name]
}

/** Parse a structured failure result; fail loudly when the tool threw instead. */
async function failureResult(tool, args) {
  const output = await tool.execute(args, EXEC)
  assert.equal(typeof output, 'string', 'a structured failure is JSON text')
  return JSON.parse(output)
}

test('browser_open resolves with browser_backend_unavailable when fetchTargets rejects', async () => {
  const message = `Cannot reach the CDP endpoint at ${ENDPOINT} (connect ECONNREFUSED). `
    + 'DSH Desktop is running without --remote-debugging-port; launch it through the "DSH with CDP" launcher.'
  const tool = toolSet({ cdp: { async fetchTargets() { throw new Error(message) } } })

  const result = await failureResult(tool('browser_open'), { url: 'https://example.com/' })

  assert.equal(result.ok, false)
  assert.equal(result.code, ENDPOINT_UNAVAILABLE)
  assert.equal(result.endpoint, ENDPOINT)
  assert.ok(result.detail.includes(message), 'detail keeps the original message verbatim')
  assert.ok(result.remedy.includes(RELAUNCH_QUIT), 'remedy carries the relaunch command')
  assert.match(result.remedy, /--remote-debugging-port=9222/)
  assert.ok(result.remedy.includes(SELF_CHECK), 'remedy carries the curl self-check')
})

test('an identity mismatch resolves with browser_endpoint_mismatch and its remedy', async () => {
  const detail = 'Browser "Chrome/120.0.0.0" has no DSH page target (page titles: "Gmail")'
  const typed = new EndpointResolutionError(
    ENDPOINT_MISMATCH,
    `DSH_CDP_ENDPOINT points at ${ENDPOINT}, which is not the DSH Desktop built-in browser: ${detail}`,
    { endpoint: ENDPOINT, detail, remedy: 'Point DSH_CDP_ENDPOINT at the real DSH Desktop CDP endpoint.' },
  )
  const tool = toolSet({
    cdp: { async fetchTargets() { return [] } },
    endpoint: async () => { throw typed },
  })

  const result = await failureResult(tool('browser_targets'), {})

  assert.equal(result.ok, false)
  assert.equal(result.code, ENDPOINT_MISMATCH)
  assert.equal(result.endpoint, ENDPOINT)
  assert.ok(result.detail.includes(detail))
  assert.equal(result.remedy, typed.remedy)
})

test('every CDP-backed tool resolves a structured backend failure instead of rejecting', async () => {
  const tool = toolSet({
    cdp: {
      async fetchTargets() {
        throw new Error(`connect ECONNREFUSED ${ENDPOINT}`)
      },
    },
  })

  for (const [name, args] of CDP_TOOLS) {
    const result = await failureResult(tool(name), args)
    assert.equal(result.ok, false, `${name} must not report success`)
    assert.equal(result.code, ENDPOINT_UNAVAILABLE, `${name} must report the backend code`)
    assert.equal(result.endpoint, ENDPOINT, `${name} must name the endpoint`)
    assert.ok(result.detail.includes('ECONNREFUSED'), `${name} must keep the transport detail`)
    assert.match(result.remedy, /--remote-debugging-port=9222/, `${name} must carry the remedy`)
  }
})

test('page-level failures still throw through the tool boundary', async () => {
  const page = { id: 'window-1', type: 'page', title: 'Session — DeepSeek Harness' }
  const tool = toolSet({
    cdp: {
      async fetchTargets() { return [page] },
      async readWindows() {
        return [{
          pageTargetId: 'window-1',
          pageTitle: page.title,
          page,
          currentSessionId: 'session-a',
          visiblePaneUrl: '',
          restoring: false,
          readError: null,
          views: [],
          pane: null,
          paneError: null,
          paneErrorMessage: null,
        }]
      },
    },
  })

  await assert.rejects(
    tool('browser_snapshot').execute({}, EXEC),
    /no browser pane is visible in this session's view; call browser_open with an HTTP\(S\) url first/,
  )
})
