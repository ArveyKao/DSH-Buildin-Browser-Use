import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createTools } from '../index.js'
import {
  CDP_RELAUNCH_REMEDY,
  ENDPOINT_MISMATCH,
  ENDPOINT_UNAVAILABLE,
  EndpointResolutionError,
} from '../lib/endpoint.js'

const ENDPOINT = 'http://127.0.0.1:9222'
const EXEC = { agent: { session: { id: 'session-a' } } }

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const LAUNCHER = join(REPO_ROOT, 'scripts', 'launch-dsh-cdp.sh')

const fakeCtx = { get: () => undefined }

/** The browser_status tool wired to injected endpoint/cdp/cookie doubles. */
function statusTool({ endpoint, cdp = {}, cookieState } = {}) {
  return createTools({ ctx: fakeCtx, endpoint, cdp, cookieState })
    .find((tool) => tool.name === 'browser_status')
}

/** Run browser_status and parse its JSON text result. */
async function runStatus(options) {
  const output = await statusTool(options).execute({}, EXEC)
  assert.equal(typeof output, 'string', 'browser_status returns JSON text')
  return JSON.parse(output)
}

test('browser_status reports available with endpoint and identity, with no side effects', async () => {
  const paneCalls = []
  const cookieCalls = []
  const cdp = {
    async fetchVersion() {
      return { Browser: 'Chrome/120.0.0.0' }
    },
    async fetchTargets() { paneCalls.push('fetchTargets'); return [] },
    async connect() { paneCalls.push('connect') },
    async readWindows() { paneCalls.push('readWindows'); return [] },
    async openPaneInWindow() { paneCalls.push('openPaneInWindow') },
    async openInSystemBrowser() { paneCalls.push('openInSystemBrowser') },
  }
  const cookieState = {
    async restoreCookiesOnce() { cookieCalls.push('restore') },
    async snapshotCookies() { cookieCalls.push('snapshot') },
  }

  const result = await runStatus({ endpoint: async () => ENDPOINT, cdp, cookieState })

  assert.deepEqual(result, { available: true, endpoint: ENDPOINT, identity: 'Chrome/120.0.0.0' })
  assert.deepEqual(paneCalls, [], 'browser_status must not open panes, navigate or read windows')
  assert.deepEqual(cookieCalls, [], 'browser_status must not restore or persist cookies')
})

test('browser_status reports an unavailable backend with code, reason and a full remedy', async () => {
  const detail = 'Probed 3 endpoints: http://127.0.0.1:9222 (unreachable: connect ECONNREFUSED)'
  const failure = new EndpointResolutionError(
    ENDPOINT_UNAVAILABLE,
    'No DSH Desktop CDP endpoint answered on any probed port',
    { endpoint: null, detail, remedy: CDP_RELAUNCH_REMEDY },
  )

  const result = await runStatus({ endpoint: async () => { throw failure }, cdp: {} })

  assert.equal(result.available, false)
  assert.equal(result.code, ENDPOINT_UNAVAILABLE)
  assert.equal(result.endpoint, null)
  assert.equal(result.reason, detail, 'reason is the resolver detail')
  assert.match(result.remedy, /osascript -e 'quit app "DeepSeek Harness"'/)
  assert.match(result.remedy, /--remote-debugging-port=9222/)
  assert.ok(
    result.remedy.includes('curl -s http://127.0.0.1:9222/json/version'),
    'remedy carries the curl self-check',
  )
  assert.ok(
    result.remedy.includes('scripts/launch-dsh-cdp.sh'),
    'remedy points at the maintained launcher',
  )
})

test('browser_status passes through browser_endpoint_mismatch and still points at the launcher', async () => {
  const detail = 'Browser "Chrome/120.0.0.0" has no DSH page target (page titles: "Gmail")'
  const failure = new EndpointResolutionError(
    ENDPOINT_MISMATCH,
    `DSH_CDP_ENDPOINT points at ${ENDPOINT}, which is not the DSH Desktop built-in browser: ${detail}`,
    { endpoint: ENDPOINT, detail, remedy: 'Point DSH_CDP_ENDPOINT at the real DSH Desktop CDP endpoint.' },
  )

  const result = await runStatus({ endpoint: async () => { throw failure }, cdp: {} })

  assert.equal(result.available, false)
  assert.equal(result.code, ENDPOINT_MISMATCH)
  assert.equal(result.endpoint, ENDPOINT)
  assert.equal(result.reason, detail)
  assert.ok(result.remedy.includes('scripts/launch-dsh-cdp.sh'))
})

test('launcher is bash-syntax clean', () => {
  const result = spawnSync('bash', ['-n', LAUNCHER], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})

test('launcher --dry-run prints the plan and exits 0 without acting', () => {
  const result = spawnSync('bash', [LAUNCHER, '--dry-run'], { encoding: 'utf8', timeout: 10000 })
  assert.equal(result.status, 0, result.stderr)
  const out = result.stdout

  assert.match(out, /--remote-debugging-port=9222/, 'dry-run shows the launch flag')
  assert.ok(
    out.includes('http://127.0.0.1:9222/json/version'),
    'dry-run shows the curl self-check URL',
  )
  assert.match(out, /quit app "DeepSeek Harness"/, 'dry-run shows the quit step')
  assert.match(out, /nohup/, 'dry-run shows the launch step')
  assert.match(out, /open -a "DeepSeek Harness"/, 'dry-run shows the bring-forward step')

  const launchAt = out.indexOf('nohup')
  const verifyAt = out.lastIndexOf('/json/version')
  const activateAt = out.indexOf('open -a "DeepSeek Harness"')
  assert.ok(launchAt !== -1 && verifyAt !== -1 && activateAt !== -1, 'dry-run shows all steps')
  assert.ok(launchAt < verifyAt, 'dry-run launches before it polls')
  assert.ok(verifyAt < activateAt, 'dry-run brings the app forward only after verification')
})

test('launcher opens the app only after the verify loop (no singleton-lock race)', () => {
  const source = readFileSync(LAUNCHER, 'utf8')
  const scriptLines = source.split('\n').filter((line) => !line.includes('[dry-run]'))
  const verifyAt = scriptLines.findIndex((line) => line.includes('--- self-verify'))

  assert.ok(verifyAt !== -1, 'launcher has a self-verify block')

  const openLines = scriptLines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.includes('open -a'))

  assert.equal(openLines.length, 1, 'exactly one real "open -a" line')
  assert.ok(
    openLines[0].index > verifyAt,
    'the only "open -a" runs after the verify block, never before the flagged launch verifies',
  )
})

test('launcher rejects out-of-range ports with exit 2 and no action', () => {
  for (const port of ['0', '70000']) {
    const result = spawnSync('bash', [LAUNCHER, '--port', port], {
      encoding: 'utf8',
      timeout: 10000,
    })
    assert.equal(result.status, 2, `--port ${port} exits 2 (stderr: ${result.stderr})`)
    assert.match(result.stderr, /--port must be between 1 and 65535/)
    assert.equal(result.stdout, '', `--port ${port} takes no action`)
  }
})

test('launcher --port override is used consistently in the dry run', () => {
  const result = spawnSync('bash', [LAUNCHER, '--dry-run', '--port', '9300'], {
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /--remote-debugging-port=9300/)
  assert.ok(result.stdout.includes('http://127.0.0.1:9300/json/version'))
})
