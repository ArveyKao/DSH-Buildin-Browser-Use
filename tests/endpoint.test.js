import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_CDP_PORTS,
  ENDPOINT_MISMATCH,
  ENDPOINT_UNAVAILABLE,
  EndpointResolutionError,
  resolveCdpEndpoint,
} from '../lib/endpoint.js'

const CHROME_VERSION = { Browser: 'Chrome/120.0.0.0' }
const ELECTRON_VERSION = { Browser: 'Electron/33.0.0' }

/** DSH shell page identified by the `dsh-app://` URL scheme. */
const DSH_URL_PAGE = { id: 'shell', type: 'page', title: 'Inbox', url: 'dsh-app://shell/index.html' }

/** DSH shell page identified by the window-title suffix (em dash). */
const DSH_TITLE_PAGE = {
  id: 'shell',
  type: 'page',
  title: 'My Session — DeepSeek Harness',
  url: 'https://dsh.local/index.html',
}

/** A different Chromium app that happens to answer on the probed port. */
const FOREIGN_PAGE = { id: 'p1', type: 'page', title: 'Gmail', url: 'https://mail.example/' }

/**
 * Build a `fetchJson` double backed by canned per-port responses.
 * `'dead'` makes every request to that port fail like a closed port; requests
 * are recorded so a test can assert exactly what was probed.
 */
function fakeFetchJson(routes) {
  const calls = []
  const fetchJson = async (url) => {
    calls.push(url)
    const match = /^(http:\/\/127\.0\.0\.1:(\d+))\/json\/(version|list)$/.exec(url)
    assert.ok(match, `unexpected CDP fetch: ${url}`)
    const [, , port, path] = match
    const route = routes[Number(port)]
    if (route === undefined || route === 'dead') {
      throw new Error(`connect ECONNREFUSED 127.0.0.1:${port}`)
    }
    return path === 'version' ? route.version : route.targets
  }
  return { fetchJson, calls }
}

test('the default probe range is 9222-9232 inclusive', () => {
  assert.equal(DEFAULT_CDP_PORTS.length, 11)
  assert.equal(DEFAULT_CDP_PORTS[0], 9222)
  assert.equal(DEFAULT_CDP_PORTS[DEFAULT_CDP_PORTS.length - 1], 9232)
})

test('explicit config wins over env and scan', async () => {
  const { fetchJson, calls } = fakeFetchJson({
    9300: { version: ELECTRON_VERSION, targets: [DSH_URL_PAGE] },
    9222: { version: CHROME_VERSION, targets: [DSH_URL_PAGE] },
  })
  const endpoint = await resolveCdpEndpoint({
    configEndpoint: 'http://127.0.0.1:9300/',
    envEndpoint: 'http://127.0.0.1:9222',
    fetchJson,
    ports: [9222, 9223],
  })
  assert.equal(endpoint, 'http://127.0.0.1:9300')
  assert.deepEqual(calls, [
    'http://127.0.0.1:9300/json/version',
    'http://127.0.0.1:9300/json/list',
  ])
})

test('env is used when config is absent', async () => {
  const { fetchJson, calls } = fakeFetchJson({
    9222: { version: CHROME_VERSION, targets: [DSH_URL_PAGE] },
    9224: { version: CHROME_VERSION, targets: [DSH_URL_PAGE] },
  })
  const endpoint = await resolveCdpEndpoint({
    envEndpoint: 'http://127.0.0.1:9224',
    fetchJson,
    ports: [9222],
  })
  assert.equal(endpoint, 'http://127.0.0.1:9224')
  assert.ok(calls.length > 0)
  assert.ok(calls.every((url) => url.startsWith('http://127.0.0.1:9224/')))
})

test('scan skips a dead port and a foreign app, then picks DSH on 9224', async () => {
  const { fetchJson, calls } = fakeFetchJson({
    9222: 'dead',
    9223: { version: CHROME_VERSION, targets: [FOREIGN_PAGE] },
    9224: { version: CHROME_VERSION, targets: [DSH_TITLE_PAGE] },
  })
  const endpoint = await resolveCdpEndpoint({ fetchJson, ports: [9222, 9223, 9224] })
  assert.equal(endpoint, 'http://127.0.0.1:9224')
  assert.deepEqual(calls, [
    'http://127.0.0.1:9222/json/version',
    'http://127.0.0.1:9223/json/version',
    'http://127.0.0.1:9223/json/list',
    'http://127.0.0.1:9224/json/version',
    'http://127.0.0.1:9224/json/list',
  ])
})

test('a foreign Chromium under explicit config is refused and never used', async () => {
  const { fetchJson, calls } = fakeFetchJson({
    9222: { version: CHROME_VERSION, targets: [FOREIGN_PAGE] },
    9223: { version: CHROME_VERSION, targets: [DSH_URL_PAGE] },
  })
  const error = await resolveCdpEndpoint({
    configEndpoint: 'http://127.0.0.1:9222',
    envEndpoint: 'http://127.0.0.1:9223',
    fetchJson,
  }).then(() => null, (rejection) => rejection)

  assert.ok(error instanceof EndpointResolutionError)
  assert.equal(error.code, ENDPOINT_MISMATCH)
  assert.equal(error.endpoint, 'http://127.0.0.1:9222')
  assert.match(error.detail, /Chrome\/120/)
  assert.match(error.detail, /Gmail/)
  assert.match(error.remedy, /config\.cdpEndpoint/)
  assert.match(error.remedy, /real DSH Desktop CDP endpoint/)
  // No fallback to env or scan: the foreign endpoint was neither returned nor escaped.
  assert.ok(calls.every((url) => url.startsWith('http://127.0.0.1:9222/')))
  assert.deepEqual(Object.keys(error).sort(), ['code', 'detail', 'endpoint', 'remedy'])
})

test('a non-Chrome/Electron Browser string is rejected', async () => {
  const { fetchJson } = fakeFetchJson({
    9222: { version: { Browser: 'Safari/17.0' }, targets: [DSH_URL_PAGE] },
  })
  const error = await resolveCdpEndpoint({
    envEndpoint: 'http://127.0.0.1:9222',
    fetchJson,
  }).then(() => null, (rejection) => rejection)
  assert.equal(error.code, ENDPOINT_MISMATCH)
  assert.match(error.detail, /Safari\/17\.0/)
})

test('identity accepts the dsh-app:// URL signal', async () => {
  const { fetchJson } = fakeFetchJson({
    9222: {
      version: CHROME_VERSION,
      targets: [{ id: 'w1', type: 'webview', url: 'https://mail.example/' }, DSH_URL_PAGE],
    },
  })
  assert.equal(await resolveCdpEndpoint({ fetchJson, ports: [9222] }), 'http://127.0.0.1:9222')
})

test('identity accepts the title-suffix signal', async () => {
  const { fetchJson } = fakeFetchJson({
    9222: {
      version: CHROME_VERSION,
      targets: [{ ...DSH_TITLE_PAGE, url: 'https://example.test/other' }],
    },
  })
  assert.equal(await resolveCdpEndpoint({ fetchJson, ports: [9222] }), 'http://127.0.0.1:9222')
})

test('nothing valid yields browser_backend_unavailable with probed reasons and remedies', async () => {
  const { fetchJson } = fakeFetchJson({
    9222: 'dead',
    9223: { version: { Browser: 'node' }, targets: [] },
    9224: { version: CHROME_VERSION, targets: [FOREIGN_PAGE] },
  })
  const error = await resolveCdpEndpoint({ fetchJson, ports: [9222, 9223, 9224] })
    .then(() => null, (rejection) => rejection)

  assert.ok(error instanceof EndpointResolutionError)
  assert.equal(error.code, ENDPOINT_UNAVAILABLE)
  assert.equal(error.endpoint, null)
  for (const port of [9222, 9223, 9224]) {
    assert.match(error.detail, new RegExp(`127\\.0\\.0\\.1:${port}`))
  }
  assert.match(error.detail, /unreachable/)
  assert.match(error.detail, /"node"/)
  assert.match(error.detail, /Gmail/)
  assert.match(error.remedy, /osascript -e 'quit app "DeepSeek Harness"'/)
  assert.match(error.remedy, /nohup "\/Applications\/DeepSeek Harness\.app\/Contents\/MacOS\/DeepSeek Harness" --remote-debugging-port=9222 >\/tmp\/dsh-cdp\.log 2>&1 &/)
  assert.match(error.remedy, /curl -s http:\/\/127\.0\.0\.1:9222\/json\/version/)
  assert.deepEqual(Object.keys(error).sort(), ['code', 'detail', 'endpoint', 'remedy'])
})

test('an unreachable explicit endpoint is backend_unavailable, not a mismatch', async () => {
  const { fetchJson, calls } = fakeFetchJson({
    9223: { version: CHROME_VERSION, targets: [DSH_URL_PAGE] },
  })
  const error = await resolveCdpEndpoint({
    configEndpoint: 'http://127.0.0.1:9399',
    envEndpoint: 'http://127.0.0.1:9223',
    fetchJson,
  }).then(() => null, (rejection) => rejection)

  assert.ok(error instanceof EndpointResolutionError)
  assert.equal(error.code, ENDPOINT_UNAVAILABLE)
  assert.equal(error.endpoint, 'http://127.0.0.1:9399')
  assert.match(error.detail, /unreachable/)
  assert.match(error.message, /config\.cdpEndpoint/)
  assert.doesNotMatch(error.message, /not the DSH Desktop built-in browser/)
  assert.match(error.remedy, /osascript -e 'quit app "DeepSeek Harness"'/)
  assert.match(error.remedy, /curl -s http:\/\/127\.0\.0\.1:9222\/json\/version/)
  assert.deepEqual(Object.keys(error).sort(), ['code', 'detail', 'endpoint', 'remedy'])
  // The dead explicit endpoint is not silently replaced by the env candidate.
  assert.ok(calls.every((url) => url.startsWith('http://127.0.0.1:9399/')))
})

test('an explicit endpoint whose target list is unreachable is backend_unavailable', async () => {
  const fetchJson = async (url) => {
    if (url.endsWith('/json/version')) return CHROME_VERSION
    throw new Error('connect ECONNREFUSED 127.0.0.1:9222')
  }
  const error = await resolveCdpEndpoint({
    envEndpoint: 'http://127.0.0.1:9222',
    fetchJson,
  }).then(() => null, (rejection) => rejection)

  assert.ok(error instanceof EndpointResolutionError)
  assert.equal(error.code, ENDPOINT_UNAVAILABLE)
  assert.equal(error.endpoint, 'http://127.0.0.1:9222')
  assert.match(error.detail, /target list unreachable/)
  assert.match(error.remedy, /curl -s http:\/\/127\.0\.0\.1:9222\/json\/version/)
})

test('a request that never settles is bounded by the per-request timeout', async () => {
  let calls = 0
  const fetchJson = () => {
    calls += 1
    return new Promise(() => {})
  }
  const started = Date.now()
  const error = await resolveCdpEndpoint({
    envEndpoint: 'http://127.0.0.1:9222',
    fetchJson,
    timeoutMs: 20,
  }).then(() => null, (rejection) => rejection)
  const elapsed = Date.now() - started

  assert.equal(calls, 1)
  assert.ok(error instanceof EndpointResolutionError)
  // A silent endpoint never answered, so it is unreachable, not a foreign app.
  assert.equal(error.code, ENDPOINT_UNAVAILABLE)
  assert.equal(error.endpoint, 'http://127.0.0.1:9222')
  assert.match(error.detail, /timed out/)
  assert.match(error.detail, /unreachable/)
  assert.match(error.remedy, /osascript -e 'quit app "DeepSeek Harness"'/)
  assert.ok(elapsed < 1000, `resolution took ${elapsed} ms despite a 20 ms bound`)
})
