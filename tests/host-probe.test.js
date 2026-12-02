import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createTools } from '../index.js'

const EXEC = { agent: { session: { id: 'session-a' } } }

const fakeCtx = { get: () => undefined }

/** One fake webContents double with a recording internal debugger. */
function fakeWebContents({ id, type = 'webview', url = '', destroyed = false, attached = false } = {}) {
  const calls = { attach: [], detach: 0, send: [] }
  const wc = {
    id,
    getType: () => type,
    getURL: () => url,
    isDestroyed: () => destroyed,
    debugger: {
      isAttached: () => attached,
      attach: (version) => { calls.attach.push(version) },
      detach: () => { calls.detach += 1 },
      sendCommand: async (method, params) => {
        calls.send.push({ method, params })
        return { result: { type: 'number', value: 2 } }
      },
    },
  }
  return { wc, calls }
}

/** A fake electron module whose webContents module lists `list`. */
function fakeElectron(list) {
  return { webContents: { getAllWebContents: () => list } }
}

/** The browser_host_probe tool wired to an injected electron loader. */
function hostProbe(importElectron) {
  return createTools({ ctx: fakeCtx, importElectron })
    .find((tool) => tool.name === 'browser_host_probe')
}

async function runProbe(importElectron) {
  const output = await hostProbe(importElectron).execute({}, EXEC)
  assert.equal(typeof output, 'string', 'browser_host_probe returns JSON text')
  return JSON.parse(output)
}

test('browser_host_probe is registered with a text-tool contract', () => {
  const tool = hostProbe(async () => {
    throw new Error('electron is unavailable')
  })

  assert.ok(tool, 'browser_host_probe is registered')
  assert.equal(typeof tool.execute, 'function')
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.properties, {}, 'the probe takes no parameters')
  assert.equal(typeof tool.output.render, 'function')
})

test('browser_host_probe attaches, evaluates 1+1 and detaches only when it attached', async () => {
  const page = fakeWebContents({ id: 1, url: 'https://example.com/' })
  const other = fakeWebContents({ id: 2, type: 'window', url: 'devtools://devtools' })

  const report = await runProbe(async () => fakeElectron([page.wc, other.wc]))

  assert.equal(report.importElectron, 'ok')
  assert.equal(report.webContents.present, true)
  assert.equal(report.webContents.count, 2)
  assert.deepEqual(report.webContents.list, [
    { id: 1, type: 'webview', url: 'https://example.com/' },
    { id: 2, type: 'window', url: 'devtools://devtools' },
  ])
  assert.equal(report.probe.targetId, 1, 'prefers the http page target')
  assert.equal(report.probe.debuggerPresent, true)
  assert.equal(report.probe.alreadyAttached, false)
  assert.equal(report.probe.attachedByProbe, true)
  assert.equal(report.probe.evaluateValue, 2)
  assert.equal(report.probe.detached, true)
  assert.equal(report.probe.error, null)

  assert.deepEqual(page.calls.attach, ['1.3'], 'attaches with protocol 1.3')
  assert.deepEqual(page.calls.send, [
    { method: 'Runtime.evaluate', params: { expression: '1+1', returnByValue: true } },
  ])
  assert.equal(page.calls.detach, 1, 'detaches the attachment it made')
  assert.equal(other.calls.attach.length, 0, 'only the chosen pane is probed')
})

test('browser_host_probe leaves a pre-existing attachment alone', async () => {
  const page = fakeWebContents({ id: 7, url: 'https://example.com/', attached: true })

  const report = await runProbe(async () => fakeElectron([page.wc]))

  assert.equal(report.probe.alreadyAttached, true)
  assert.equal(report.probe.attachedByProbe, false)
  assert.equal(report.probe.detached, false)
  assert.equal(report.probe.evaluateValue, 2)
  assert.equal(page.calls.attach.length, 0, 'does not attach over an existing attachment')
  assert.equal(page.calls.detach, 0, 'does not detach an attachment it did not make')
})

test('browser_host_probe captures a failed electron import in the report', async () => {
  const report = await runProbe(async () => {
    throw new Error('Cannot find module electron')
  })

  assert.deepEqual(report.importElectron, { error: 'Cannot find module electron' })
  assert.equal(report.webContents, null)
  assert.equal(report.probe, null)
})

test('browser_host_probe captures a sendCommand failure and still detaches', async () => {
  const calls = { detach: 0 }
  const wc = {
    id: 3,
    getType: () => 'webview',
    getURL: () => 'https://example.com/',
    isDestroyed: () => false,
    debugger: {
      isAttached: () => false,
      attach: () => {},
      detach: () => { calls.detach += 1 },
      sendCommand: async () => { throw new Error('Debugger is not attached') },
    },
  }

  const report = await runProbe(async () => fakeElectron([wc]))

  assert.equal(report.probe.error, 'Debugger is not attached')
  assert.equal(report.probe.evaluateValue, null)
  assert.equal(report.probe.attachedByProbe, true)
  assert.equal(report.probe.detached, true, 'still cleans up the attachment it made')
  assert.equal(calls.detach, 1)
})
