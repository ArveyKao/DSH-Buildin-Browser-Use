import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, buildHostProbeReport, createTools } from '../index.js'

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

/** A plugin scope that records the tools apply registers. */
function applyCtx() {
  const tools = []
  const ctx = { get: () => undefined, tools: { register: (tool) => { tools.push(tool) } } }
  return { tools, ctx }
}

async function waitFor(predicate, timeoutMs = 1000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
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

test('buildHostProbeReport returns the report object on a successful import', async () => {
  const page = fakeWebContents({ id: 1, url: 'https://example.com/' })

  const report = await buildHostProbeReport(async () => fakeElectron([page.wc]))

  assert.equal(typeof report, 'object')
  assert.equal(report.importElectron, 'ok')
  assert.deepEqual(report.host, {
    processType: null,
    electronKeys: ['webContents'],
    hasIpcMain: false,
    hasIpcRenderer: false,
    hasApp: false,
    hasBrowserWindow: false,
    hasWebContents: true,
    pid: process.pid,
  })
  assert.equal(report.webContents.present, true)
  assert.equal(report.webContents.count, 1)
  assert.equal(report.probe.evaluateValue, 2)
})

test('buildHostProbeReport host flags reflect the actual electron module keys', async () => {
  const electron = {
    app: { whenReady: () => Promise.resolve() },
    BrowserWindow: function BrowserWindow() {},
    ipcMain: { handle: () => {} },
    webContents: { getAllWebContents: () => [] },
  }

  const report = await buildHostProbeReport(async () => electron)

  assert.deepEqual(report.host.electronKeys, ['BrowserWindow', 'app', 'ipcMain', 'webContents'])
  assert.equal(report.host.hasIpcMain, true)
  assert.equal(report.host.hasIpcRenderer, false)
  assert.equal(report.host.hasApp, true)
  assert.equal(report.host.hasBrowserWindow, true)
  assert.equal(report.host.hasWebContents, true)
  assert.equal(report.host.pid, process.pid)
})

test('buildHostProbeReport keeps the host diagnostics when webContents is absent', async () => {
  const report = await buildHostProbeReport(async () => ({ app: { whenReady: () => Promise.resolve() } }))

  assert.equal(report.importElectron, 'ok')
  assert.deepEqual(report.host, {
    processType: null,
    electronKeys: ['app'],
    hasIpcMain: false,
    hasIpcRenderer: false,
    hasApp: true,
    hasBrowserWindow: false,
    hasWebContents: false,
    pid: process.pid,
  })
  assert.deepEqual(report.webContents, { present: false, count: null, list: [] })
  assert.equal(report.probe, null)
})

test('buildHostProbeReport returns the error report object when the import fails', async () => {
  const report = await buildHostProbeReport(async () => {
    throw new Error('Cannot find module electron')
  })

  assert.deepEqual(report, {
    importElectron: { error: 'Cannot find module electron' },
    host: null,
    webContents: null,
    probe: null,
    error: null,
  })
})

test('apply with DSH_HOST_PROBE=1 writes the probe report to the injected path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-probe-'))
  const previous = process.env.DSH_HOST_PROBE
  process.env.DSH_HOST_PROBE = '1'
  try {
    const page = fakeWebContents({ id: 1, url: 'https://example.com/' })
    const writes = []
    const reportPath = join(dir, 'browser-state', 'host-probe.json')
    const { ctx } = applyCtx()

    apply(ctx, {}, {
      importElectron: async () => fakeElectron([page.wc]),
      probeReportPath: reportPath,
      writeFile: async (path, contents) => { writes.push({ path, contents }) },
    })

    await waitFor(() => writes.length === 1)
    assert.equal(writes[0].path, reportPath)
    const report = JSON.parse(writes[0].contents)
    assert.equal(report.importElectron, 'ok')
    assert.deepEqual(report.host.electronKeys, ['webContents'])
    assert.equal(report.host.hasWebContents, true)
    assert.equal(report.webContents.count, 1)
    assert.equal(report.probe.evaluateValue, 2)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOST_PROBE
    else process.env.DSH_HOST_PROBE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply without DSH_HOST_PROBE writes no receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-probe-'))
  const previous = process.env.DSH_HOST_PROBE
  delete process.env.DSH_HOST_PROBE
  try {
    const writes = []
    const { ctx } = applyCtx()

    apply(ctx, {}, {
      importElectron: async () => fakeElectron([]),
      probeReportPath: join(dir, 'host-probe.json'),
      writeFile: async (path, contents) => { writes.push({ path, contents }) },
    })

    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(writes.length, 0, 'the receipt is gated on DSH_HOST_PROBE=1')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOST_PROBE
    else process.env.DSH_HOST_PROBE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply never throws when the probe import rejects and still writes an error receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-probe-'))
  const previous = process.env.DSH_HOST_PROBE
  process.env.DSH_HOST_PROBE = '1'
  try {
    const writes = []
    const { ctx } = applyCtx()

    assert.doesNotThrow(() => {
      apply(ctx, {}, {
        importElectron: async () => { throw new Error('no electron') },
        probeReportPath: join(dir, 'host-probe.json'),
        writeFile: async (path, contents) => { writes.push({ path, contents }) },
      })
    })

    await waitFor(() => writes.length === 1)
    const report = JSON.parse(writes[0].contents)
    assert.deepEqual(report.importElectron, { error: 'no electron' })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOST_PROBE
    else process.env.DSH_HOST_PROBE = previous
    await rm(dir, { recursive: true, force: true })
  }
})
