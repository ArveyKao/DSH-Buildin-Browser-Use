/**
 * CDP endpoint discovery for the DSH Desktop built-in browser.
 *
 * DSH publishes its built-in browser only when it runs with
 * `--remote-debugging-port`, and nothing tells a plugin which port that is: the
 * user may have passed another port, and ANY Chromium app can already own 9222.
 * A candidate is therefore accepted only after identity verification:
 *
 * - `GET /json/version` must report a `Browser` containing `Chrome` or
 *   `Electron`, and
 * - `GET /json/list` must contain a `page` target that is DSH-owned: its `url`
 *   starts with `dsh-app://` or its `title` ends with the
 *   ` — DeepSeek Harness` suffix documented in `lib/scope.js`.
 *
 * A foreign endpoint is never returned. Failures are `EndpointResolutionError`s
 * carrying `code`, `endpoint`, `detail` and `remedy` so the caller can render a
 * structured, actionable message instead of a bare stack trace.
 */

/** Ports probed when neither config nor the environment names an endpoint. */
export const DEFAULT_CDP_PORTS = Object.freeze(
  Array.from({ length: 11 }, (_value, index) => 9222 + index),
)

/** Upper bound for one `/json/version` or `/json/list` request. */
export const ENDPOINT_PROBE_TIMEOUT_MS = 1500

/** An explicit config/env endpoint exists but is not DSH Desktop. */
export const ENDPOINT_MISMATCH = 'browser_endpoint_mismatch'

/** No endpoint in the probe range answered as DSH Desktop. */
export const ENDPOINT_UNAVAILABLE = 'browser_backend_unavailable'

/** Title suffix DSH appends to a session window title; see `lib/scope.js`. */
const DSH_TITLE_SUFFIX = ' — DeepSeek Harness'

/** URL scheme of the DSH shell page; other Chromium apps never use it. */
const DSH_URL_SCHEME = 'dsh-app://'

const RELAUNCH_QUIT = 'osascript -e \'quit app "DeepSeek Harness"\''
const RELAUNCH_START = 'nohup "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --remote-debugging-port=9222 >/tmp/dsh-cdp.log 2>&1 &'
const SELF_CHECK = 'curl -s http://127.0.0.1:9222/json/version'

/** One-step restart instructions shared by every backend-unavailable failure. */
export const CDP_RELAUNCH_REMEDY = `Relaunch DSH Desktop with CDP enabled: ${RELAUNCH_QUIT}; once it has exited, run `
  + `${RELAUNCH_START} Then verify the endpoint with: ${SELF_CHECK}`

/** Typed resolution failure; every diagnostic field is own-enumerable. */
export class EndpointResolutionError extends Error {
  constructor(code, message, { endpoint = null, detail = '', remedy = '' } = {}) {
    super(message)
    Object.defineProperty(this, 'name', {
      value: 'EndpointResolutionError',
      configurable: true,
      writable: true,
    })
    this.code = code
    this.endpoint = endpoint
    this.detail = detail
    this.remedy = remedy
  }
}

/** GET one CDP HTTP endpoint and parse its JSON; the resolver's default. */
export async function fetchCdpJson(url, timeoutMs = ENDPOINT_PROBE_TIMEOUT_MS) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json()
}

const describeError = (error) => (error instanceof Error ? error.message : String(error))

/** Reject once `timeoutMs` passes even if `fetchJson` never settles. */
function probeWithTimeout(fetchJson, url, timeoutMs) {
  let timer
  const timedOut = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`request to ${url} timed out after ${timeoutMs} ms`)),
      timeoutMs,
    )
  })
  const request = Promise.resolve().then(() => fetchJson(url, timeoutMs))
  return Promise.race([request, timedOut]).finally(() => clearTimeout(timer))
}

function normalizeEndpoint(endpoint) {
  return String(endpoint).trim().replace(/\/+$/, '')
}

/** A `page` target DSH itself owns, not just any Chromium page. */
function isDshShellTarget(target) {
  if (target?.type !== 'page') return false
  if (typeof target.url === 'string' && target.url.startsWith(DSH_URL_SCHEME)) return true
  return typeof target.title === 'string' && target.title.endsWith(DSH_TITLE_SUFFIX)
}

function pageTitles(targets) {
  return targets
    .filter((target) => target?.type === 'page')
    .map((target) => (typeof target.title === 'string' ? target.title : ''))
    .filter((title) => title.length > 0)
}

/**
 * Verify one candidate endpoint.
 * @returns `{ ok, base, browser, titles, reason, transport }`; `reason` explains
 *   a failure and `transport` says the candidate never answered, so it is
 *   unreachable rather than reachable-but-not-DSH.
 */
async function inspectEndpoint(endpoint, fetchJson, timeoutMs) {
  const base = normalizeEndpoint(endpoint)

  let version
  try {
    version = await probeWithTimeout(fetchJson, `${base}/json/version`, timeoutMs)
  } catch (error) {
    return {
      ok: false,
      base,
      browser: null,
      titles: [],
      transport: true,
      reason: `unreachable: ${describeError(error)}`,
    }
  }
  if (version === null || typeof version !== 'object' || Array.isArray(version)) {
    return { ok: false, base, browser: null, titles: [], transport: false, reason: '/json/version did not return a JSON object' }
  }
  const browser = typeof version.Browser === 'string' ? version.Browser : ''
  if (!browser.includes('Chrome') && !browser.includes('Electron')) {
    return {
      ok: false,
      base,
      browser,
      titles: [],
      transport: false,
      reason: `Browser is ${browser.length > 0 ? JSON.stringify(browser) : '(missing)'}; not a Chrome or Electron app`,
    }
  }

  let targets
  try {
    targets = await probeWithTimeout(fetchJson, `${base}/json/list`, timeoutMs)
  } catch (error) {
    return {
      ok: false,
      base,
      browser,
      titles: [],
      transport: true,
      reason: `target list unreachable: ${describeError(error)}`,
    }
  }
  if (!Array.isArray(targets)) {
    return { ok: false, base, browser, titles: [], transport: false, reason: '/json/list did not return an array' }
  }
  if (!targets.some(isDshShellTarget)) {
    const titles = pageTitles(targets)
    const shown = titles.length > 0
      ? titles.slice(0, 3).map((title) => JSON.stringify(title)).join(', ')
      : '(no page titles)'
    return {
      ok: false,
      base,
      browser,
      titles,
      transport: false,
      reason: `Browser ${JSON.stringify(browser)} has no DSH page target (page titles: ${shown})`,
    }
  }
  return { ok: true, base, browser, titles: pageTitles(targets), transport: false }
}

/**
 * Resolve the DSH Desktop CDP endpoint, identity-verified.
 *
 * Order: explicit `config.cdpEndpoint`, then `DSH_CDP_ENDPOINT`, then a scan of
 * `ports` in ascending order. An explicit candidate that fails verification is
 * never returned and never silently replaced by a scan result; a scan candidate
 * that fails is skipped and recorded. An explicit candidate that never answers
 * fails as `browser_backend_unavailable`; one that answers as another app fails
 * as `browser_endpoint_mismatch`.
 *
 * @param configEndpoint - `config.cdpEndpoint` from the bundle patch.
 * @param envEndpoint - `process.env.DSH_CDP_ENDPOINT`.
 * @param fetchJson - `(url, timeoutMs) => parsed JSON`; injectable for tests.
 * @param ports - port numbers to scan when nothing is explicit.
 * @param timeoutMs - per-request bound; a dead port cannot hang resolution.
 * @returns the verified endpoint URL, e.g. `http://127.0.0.1:9222`.
 */
export async function resolveCdpEndpoint({
  configEndpoint,
  envEndpoint,
  fetchJson = fetchCdpJson,
  ports = DEFAULT_CDP_PORTS,
  timeoutMs = ENDPOINT_PROBE_TIMEOUT_MS,
} = {}) {
  const explicit = [
    ['config.cdpEndpoint', configEndpoint],
    ['DSH_CDP_ENDPOINT', envEndpoint],
  ]
  for (const [source, candidate] of explicit) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue
    const result = await inspectEndpoint(candidate, fetchJson, timeoutMs)
    if (result.ok) return result.base
    if (result.transport) {
      throw new EndpointResolutionError(
        ENDPOINT_UNAVAILABLE,
        `${source} points at ${result.base}, which is unreachable: ${result.reason}`,
        { endpoint: result.base, detail: result.reason, remedy: CDP_RELAUNCH_REMEDY },
      )
    }
    throw new EndpointResolutionError(
      ENDPOINT_MISMATCH,
      `${source} points at ${result.base}, which is not the DSH Desktop built-in browser: ${result.reason}`,
      {
        endpoint: result.base,
        detail: result.reason,
        remedy: 'Point config.cdpEndpoint (or DSH_CDP_ENDPOINT) at the real DSH Desktop CDP '
          + `endpoint, or remove it so the resolver scans ports 9222-9232. Verify a candidate with: ${SELF_CHECK}`,
      },
    )
  }

  const rejected = []
  for (const port of ports) {
    const endpoint = `http://127.0.0.1:${port}`
    const result = await inspectEndpoint(endpoint, fetchJson, timeoutMs)
    if (result.ok) return result.base
    rejected.push({ endpoint, reason: result.reason })
  }

  throw new EndpointResolutionError(
    ENDPOINT_UNAVAILABLE,
    'No DSH Desktop CDP endpoint answered on any probed port',
    {
      endpoint: null,
      detail: `Probed ${rejected.length} endpoints: ${rejected
        .map(({ endpoint, reason }) => `${endpoint} (${reason})`)
        .join('; ')}`,
      remedy: CDP_RELAUNCH_REMEDY,
    },
  )
}
