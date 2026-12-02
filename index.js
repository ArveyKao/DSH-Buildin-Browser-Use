/**
 * Per-session-view built-in browser control for DSH Desktop.
 *
 * DSH keeps one browser-pane UI per session VIEW: each view in a window has its
 * own address bar and webview target, and only the view the user is looking at
 * is visible. The tools therefore drive the pane VISIBLE in the caller's view:
 * the window's visible address-bar URL is matched against that window's webview
 * targets, and when several webviews show that same URL only the one completing
 * a frame capture is chosen (hidden panes never complete), and `browser_open`
 * loads the URL through the caller's visible bar.
 * Other session views' webviews are never driven. A view restored from a
 * previous process shows a "Restore page" screen whose bar is stale and which
 * owns no webview; `browser_open` trusted-clicks Restore page first. A Session
 * not shown in any window gets a clear error. Cookie snapshots stay keyed by the
 * calling Session's workspace.
 *
 * A native Host plugin is required because only a Host tool sees the calling
 * Session (`exec.agent.session`); an MCP stdio server cannot tell callers apart,
 * which is why the earlier MCP bundle drove panes belonging to other windows.
 *
 * Window → Session mapping uses the exact bridge each window writes to its own
 * `localStorage['dsh.sessions.current']`, with window-title matching only as a
 * fallback. See `lib/windows.js` and `lib/scope.js`.
 *
 * This bundle imports nothing from `@deepseek-ai/*`: a linked local bundle
 * resolves bare specifiers from its own directory, which has no node_modules.
 */

import { existsSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

import { clickAt, connect, dragAt, evaluate, fetchTargets, hoverAt, pressKey, sleep, typeText } from './lib/cdp.js'
import { activateApp, pasteShortcut, setClipboard } from './lib/clipboard.js'
import { getPaneEvents, waitForPageCondition } from './lib/events.js'
import {
  CDP_RELAUNCH_REMEDY,
  ENDPOINT_UNAVAILABLE,
  EndpointResolutionError,
  fetchCdpJson,
  resolveCdpEndpoint,
} from './lib/endpoint.js'
import { elementPoint, openInSystemBrowser, openPaneInWindow, SNAPSHOT_SCRIPT, typeScript } from './lib/ops.js'
import { chooseCallerPane, describeTargets, matchVisiblePane, sessionTitle } from './lib/scope.js'
import { restoreCookiesOnce, snapshotCookies } from './lib/state.js'
import { readWindows } from './lib/windows.js'

/** Stable Loader identity. */
export const name = 'workspace-browser'

/** Services required before this plugin activates. */
export const inject = ['tools']

/**
 * Verified CDP endpoint cached for this process. A transport failure clears it
 * so the next call re-resolves: DSH may have been relaunched on another port.
 */
let cachedEndpoint = null

/** Resolve and identity-verify the DSH CDP endpoint, caching the result. */
async function resolveEndpoint(configEndpoint) {
  if (cachedEndpoint === null) {
    cachedEndpoint = await resolveCdpEndpoint({
      configEndpoint,
      envEndpoint: process.env.DSH_CDP_ENDPOINT,
    })
  }
  return cachedEndpoint
}

/** `Page.captureScreenshot` never completes on a hidden webview, so bound it. */
const SCREENSHOT_TIMEOUT_MS = 15000
const SCREENSHOT_TIMED_OUT = Symbol('screenshot-timed-out')

/** Maintained in-repo relaunch path advertised by `browser_status` failures. */
const LAUNCHER_POINTER = 'Or run the maintained launcher from this repository: scripts/launch-dsh-cdp.sh'

/** CDP operations the tools use; tests replace this bundle with doubles. */
const DEFAULT_CDP = {
  activateApp,
  clickAt,
  connect,
  dragAt,
  evaluate,
  fetchTargets,
  fetchVersion: (endpoint) => fetchCdpJson(`${endpoint}/json/version`),
  hoverAt,
  openInSystemBrowser,
  openPaneInWindow,
  pasteShortcut,
  pressKey,
  readWindows,
  setClipboard,
  sleep,
  typeText,
}

/** Key names `browser_key` accepts, with their CDP code and virtual key code. */
const NAMED_KEYS = {
  Enter: { code: 'Enter', virtualKeyCode: 13, text: '\r' },
  Tab: { code: 'Tab', virtualKeyCode: 9 },
  Escape: { code: 'Escape', virtualKeyCode: 27 },
  Backspace: { code: 'Backspace', virtualKeyCode: 8 },
  Delete: { code: 'Delete', virtualKeyCode: 46 },
  ArrowUp: { code: 'ArrowUp', virtualKeyCode: 38 },
  ArrowDown: { code: 'ArrowDown', virtualKeyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', virtualKeyCode: 37 },
  ArrowRight: { code: 'ArrowRight', virtualKeyCode: 39 },
  Home: { code: 'Home', virtualKeyCode: 36 },
  End: { code: 'End', virtualKeyCode: 35 },
  PageUp: { code: 'PageUp', virtualKeyCode: 33 },
  PageDown: { code: 'PageDown', virtualKeyCode: 34 },
}
for (let n = 1; n <= 12; n += 1) {
  NAMED_KEYS[`F${n}`] = { code: `F${n}`, virtualKeyCode: 111 + n }
}

/** Modifier bits as CDP's `Input.dispatchKeyEvent.modifiers` expects them. */
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }

/** Map one `browser_key` key name to the stroke `pressKey` dispatches. */
function resolveKeyStroke(key) {
  if (Object.hasOwn(NAMED_KEYS, key)) return { ...NAMED_KEYS[key], key }
  if (/^[a-z]$/.test(key)) {
    return { key, code: `Key${key.toUpperCase()}`, virtualKeyCode: key.toUpperCase().charCodeAt(0), text: key }
  }
  if (/^[0-9]$/.test(key)) {
    return { key, code: `Digit${key}`, virtualKeyCode: key.charCodeAt(0), text: key }
  }
  throw new Error(
    `unknown key "${key}"; use Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, `
      + 'Home, End, PageUp, PageDown, a-z, 0-9 or F1-F12',
  )
}

/** Turn a `browser_key` modifier list into the CDP bitmask. */
function modifierMask(modifiers) {
  if (modifiers === undefined) return 0
  if (!Array.isArray(modifiers)) throw new Error("modifiers must be an array such as ['Shift','Control']")
  let mask = 0
  for (const modifier of modifiers) {
    const bit = MODIFIER_BITS[modifier]
    if (bit === undefined) throw new Error(`unknown modifier "${modifier}"; use Alt, Control, Meta or Shift`)
    mask |= bit
  }
  return mask
}

/** Optional buffer `limit` argument: a positive integer, or undefined for all. */
function normalizeLimit(limit) {
  if (limit === undefined) return undefined
  const value = Number(limit)
  if (!Number.isFinite(value) || value <= 0) throw new Error('limit must be a positive number')
  return Math.trunc(value)
}

/**
 * Validate `browser_upload` paths: a non-empty array of absolute paths naming
 * existing regular files. Contents are never read, only stat'd.
 */
function normalizeUploadPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('paths must be a non-empty array of absolute local file paths')
  }
  for (const candidate of paths) {
    if (typeof candidate !== 'string' || candidate.length === 0) {
      throw new Error('each path must be a non-empty string')
    }
    if (!isAbsolute(candidate)) {
      throw new Error(`path must be absolute: ${candidate}`)
    }
    if (!existsSync(candidate)) {
      throw new Error(`file does not exist: ${candidate}`)
    }
    if (!statSync(candidate).isFile()) {
      throw new Error(`not a regular file: ${candidate}`)
    }
  }
  return [...paths]
}

/** Lowercased message from any thrown value, for `browser_host_probe` reports. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** One webContents inventory row; a destroyed target must not throw. */
function describeWebContents(wc) {
  const row = { id: null, type: null, url: null }
  try { row.id = wc.id } catch {}
  try { row.type = wc.getType() } catch {}
  try { row.url = wc.getURL().slice(0, 80) } catch {}
  return row
}

/** Prefer an http(s) page target, else the first non-destroyed webContents. */
function pickProbeTarget(all) {
  const live = []
  for (const wc of all) {
    let destroyed = false
    try { if (typeof wc.isDestroyed === 'function') destroyed = wc.isDestroyed() } catch { destroyed = true }
    if (!destroyed) live.push(wc)
  }
  for (const wc of live) {
    try { if (wc.getURL().startsWith('http')) return wc } catch {}
  }
  return live[0] ?? null
}

/**
 * Attach Electron's internal webContents.debugger, evaluate `1+1`, then detach
 * only when this probe made the attachment. Read-only; every failure is
 * captured in the returned report instead of thrown.
 */
async function probeHostDebugger(wc) {
  const probe = {
    targetId: null,
    debuggerPresent: false,
    alreadyAttached: null,
    attachedByProbe: false,
    evaluateValue: null,
    detached: false,
    error: null,
  }
  if (wc === null) {
    probe.error = 'no live webContents to probe'
    return probe
  }
  try { probe.targetId = wc.id } catch {}
  const dbg = wc.debugger
  probe.debuggerPresent = dbg !== null && dbg !== undefined && typeof dbg.sendCommand === 'function'
  if (!probe.debuggerPresent) {
    probe.error = 'the candidate webContents has no debugger'
    return probe
  }
  try {
    probe.alreadyAttached = typeof dbg.isAttached === 'function' ? dbg.isAttached() : null
    if (probe.alreadyAttached !== true) {
      dbg.attach('1.3')
      probe.attachedByProbe = true
    }
    const response = await dbg.sendCommand('Runtime.evaluate', { expression: '1+1', returnByValue: true })
    probe.evaluateValue = response?.result?.value ?? null
  } catch (error) {
    probe.error = errorMessage(error)
  } finally {
    // Leave a pre-existing attachment for whatever owns it.
    if (probe.attachedByProbe) {
      try {
        dbg.detach()
        probe.detached = true
      } catch (error) {
        if (probe.error === null) probe.error = errorMessage(error)
      }
    }
  }
  return probe
}

/**
 * Host diagnostics for a successful electron import: process.type separates a
 * non-main-process placement from a shimmed module (actual export keys). Plain
 * Node's undefined process.type becomes null so the JSON receipt keeps the field.
 */
function describeHost(electron) {
  const host = {
    processType: null,
    electronKeys: [],
    hasIpcMain: false,
    hasIpcRenderer: false,
    hasApp: false,
    hasBrowserWindow: false,
    hasWebContents: false,
    pid: null,
  }
  try {
    host.processType = typeof process.type === 'string' ? process.type : null
    host.pid = process.pid
  } catch {}
  try {
    host.electronKeys = Object.keys(electron ?? {}).sort()
  } catch {}
  try {
    host.hasIpcMain = typeof electron?.ipcMain !== 'undefined'
    host.hasIpcRenderer = typeof electron?.ipcRenderer !== 'undefined'
    host.hasApp = typeof electron?.app !== 'undefined'
    host.hasBrowserWindow = typeof electron?.BrowserWindow !== 'undefined'
    host.hasWebContents = typeof electron?.webContents !== 'undefined'
  } catch {}
  return host
}

/**
 * Probe Electron's host-side webContents.debugger and return the report OBJECT.
 * Shared by `browser_host_probe` and the env-gated apply receipt. On a
 * successful import the report also carries `host` diagnostics (process.type,
 * actual electron export keys) even when `webContents` is absent. Never
 * throws: every failure is captured in the report.
 */
export async function buildHostProbeReport(importElectron = () => import('electron')) {
  const report = { importElectron: null, host: null, webContents: null, probe: null, error: null }
  let electron
  try {
    electron = await importElectron()
    report.importElectron = 'ok'
  } catch (error) {
    report.importElectron = { error: errorMessage(error) }
    return report
  }

  report.host = describeHost(electron)

  try {
    const wcModule = electron?.webContents
    const present = wcModule !== null && wcModule !== undefined
      && typeof wcModule.getAllWebContents === 'function'
    report.webContents = { present, count: null, list: [] }
    if (!present) return report

    const all = wcModule.getAllWebContents()
    const items = Array.isArray(all) ? all : []
    report.webContents.count = items.length
    report.webContents.list = items.map(describeWebContents)
    report.probe = await probeHostDebugger(pickProbeTarget(items))
  } catch (error) {
    report.error = errorMessage(error)
  }
  return report
}

/**
 * Build the workspace-browser tool definitions.
 * @param ctx - plugin registration scope (workspace and session services).
 * @param endpoint - fixed CDP URL (tests) or a provider that lazily resolves
 *   and identity-verifies the live endpoint.
 * @param cdp - CDP operations; production uses `DEFAULT_CDP`.
 * @param cookieState - cookie snapshot helpers; tests inject spies to prove
 *   `browser_status` has no cookie side effects.
 * @param importElectron - electron loader; tests inject a fake module so the
 *   host probe can be exercised without a real Electron main process.
 */
export function createTools({
  ctx,
  endpoint,
  cdp = DEFAULT_CDP,
  cookieState = { restoreCookiesOnce, snapshotCookies },
  importElectron = () => import('electron'),
} = {}) {
  const endpointProvider = typeof endpoint === 'function'
    ? endpoint
    : async () => (typeof endpoint === 'string' && endpoint.length > 0 ? endpoint : resolveEndpoint())

  /**
   * Fetch the live endpoint's targets; a transport failure drops the cache and
   * becomes a typed backend failure so the tool boundary can render it.
   */
  async function fetchLiveTargets() {
    const resolved = await endpointProvider()
    try {
      return { endpoint: resolved, targets: await cdp.fetchTargets(resolved) }
    } catch (error) {
      cachedEndpoint = null
      if (error instanceof EndpointResolutionError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new EndpointResolutionError(ENDPOINT_UNAVAILABLE, message, {
        endpoint: resolved,
        detail: message,
        remedy: CDP_RELAUNCH_REMEDY,
      })
    }
  }

  /**
   * Render an endpoint/transport failure as structured text, or return null for
   * page-level errors (pane, navigation, screenshot), which keep throwing.
   */
  function backendFailure(error) {
    if (!(error instanceof EndpointResolutionError)) return null
    const message = typeof error.message === 'string' ? error.message : String(error)
    const detail = typeof error.detail === 'string' ? error.detail : ''
    return {
      ok: false,
      code: error.code,
      endpoint: error.endpoint ?? null,
      detail: detail.length === 0 || message.includes(detail) ? message : `${message}: ${detail}`,
      remedy: typeof error.remedy === 'string' && error.remedy.length > 0
        ? error.remedy
        : CDP_RELAUNCH_REMEDY,
    }
  }

  /** Wrap a tool body: backend failures resolve as JSON text, other errors throw. */
  const backendChecked = (execute) => async (args, exec) => {
    try {
      return await execute(args, exec)
    } catch (error) {
      const failure = backendFailure(error)
      if (failure === null) throw error
      return JSON.stringify(failure, null, 2)
    }
  }

  const tools = []

  /** Resolve the calling Session, its workspace, windows and chosen pane. */
  async function resolveScope(exec) {
    const session = exec.agent?.session
    if (session === undefined) throw new Error('browser tools require a Session-bound agent')

    const registry = ctx.get('workspaceRegistry')
    const sessions = ctx.get('sessions')
    const workspaces = typeof registry?.list === 'function' ? registry.list() : []
    const workspace = workspaces.find(
      (candidate) => Array.isArray(candidate.sessionIds) && candidate.sessionIds.includes(session.id),
    )

    const sessionIds = workspace?.sessionIds ?? []
    const titles = {}
    for (const id of sessionIds) {
      if (id === session.id) {
        titles[id] = sessionTitle(session) ?? null
        continue
      }
      const live = typeof sessions?.get === 'function' ? sessions.get(id) : undefined
      titles[id] = sessionTitle(live) ?? null
    }

    const { endpoint: cdpEndpoint, targets } = await fetchLiveTargets()
    const windows = await cdp.readWindows(targets)
    const choice = chooseCallerPane(windows, {
      callerSessionId: session.id,
      callerTitle: sessionTitle(session),
      titles,
    })

    return { session, workspace, sessionIds, titles, endpoint: cdpEndpoint, targets, windows, choice }
  }

  /** Window rows shared by the listing/diagnostic tools. */
  function describeWindows(scope) {
    return scope.windows.map((win) => ({
      pageTargetId: win.pageTargetId,
      windowTitle: win.pageTitle,
      currentSessionId: win.currentSessionId,
      visiblePaneUrl: win.visiblePaneUrl,
      restoring: win.restoring === true,
      readError: win.readError,
      webviewCount: win.views.length,
      paneTargetId: win.pane?.id ?? null,
      paneUrl: win.pane?.url ?? null,
      paneError: win.paneError ?? null,
      showsCaller: win.currentSessionId === scope.session.id,
      workspaceMatch: win.currentSessionId !== null && scope.sessionIds.includes(win.currentSessionId),
    }))
  }

  /**
   * Open a pane in the session view showing the calling Session by loading `url`
   * through that view's VISIBLE address bar, then wait for its webview target.
   *
   * DSH only spawns a pane's webview CDP target once an HTTP(S) URL has been
   * loaded, so waiting after opening an empty pane can never succeed. The
   * window's webview ids and URLs are captured first. A fresh id means the
   * visible view spawned its pane; without one, only a pre-existing view whose
   * URL CHANGED to the refreshed visible-bar URL counts as the bar's target.
   * A hidden view that already showed that URL stays untouched. A view restored
   * from a previous process spawns its own pane when the opener trusted-clicks
   * Restore page, so that pane is a fresh id too.
   */
  async function openPaneInCallerWindow(scope, url) {
    const window = scope.choice.callerWindow
    if (window === null) {
      throw new Error(`cannot open a browser: ${scope.choice.reason}`)
    }
    const before = new Map(window.views.map((view) => [view.id, view.url ?? '']))
    await cdp.openPaneInWindow(window.page, url)
    for (let i = 0; i < 25; i += 1) {
      await cdp.sleep(300)
      const targets = (await fetchLiveTargets()).targets
      // Polling identifies the spawned view by target events, never by `pane`,
      // so skip the capture probe's ~2.5s cost on every poll.
      const windows = await cdp.readWindows(targets, {}, { probe: false })
      const refreshed = windows.find((candidate) => candidate.pageTargetId === window.pageTargetId)
      if (refreshed === undefined) continue
      const spawned = refreshed.views.filter((view) => !before.has(view.id))
      if (spawned.length > 0) {
        return matchVisiblePane(spawned, refreshed.visiblePaneUrl) ?? spawned[0]
      }
      const matched = matchVisiblePane(refreshed.views, refreshed.visiblePaneUrl)
      if (matched !== null && (matched.url ?? '') !== (before.get(matched.id) ?? '')) {
        return matched
      }
    }
    throw new Error('the browser pane opened but no page target appeared')
  }

  /**
   * Resolve the pane for one call: the pane visible in the caller's session view
   * by default, or an explicit `targetId` that must be that same pane.
   */
  function resolvePane(scope, targetId) {
    if (targetId === undefined) return scope.choice.chosen

    const target = scope.targets.find((candidate) => candidate.id === targetId)
    if (target === undefined) {
      throw new Error(`no CDP target with id ${targetId}; call browser_targets to list targets`)
    }
    if (target.type !== 'webview') {
      throw new Error(`CDP target ${targetId} is a ${target.type}, not a browser pane`)
    }
    if (target.id !== scope.choice.chosen?.id) {
      throw new Error(
        `CDP target ${targetId} is not this session's browser pane; call browser_targets to list targets`,
      )
    }
    return target
  }

  /**
   * Resolve only the pane for the event-buffer tools. They never navigate, and
   * the cookie restore `withPane` performs (Network-domain cookie commands such
   * as Network.setCookies, see lib/state.js) is skipped here: these tools are
   * read-only, and restoring cookies first would only add transient cookie churn.
   */
  async function resolvePaneForInspection(exec, targetId) {
    const scope = await resolveScope(exec)
    if (scope.choice.paneError) {
      throw new Error(scope.choice.paneErrorMessage
        ?? "could not identify the browser pane visible in this session's view; bring this session's DSH window to the front and retry")
    }
    const pane = resolvePane(scope, targetId)
    if (pane === null) {
      throw new Error(
        "no browser pane is visible in this session's view; call browser_open with an HTTP(S) url first",
      )
    }
    return pane
  }

  /**
   * Run a callback against the browser pane visible in the caller's session view.
   * @param exec - tool execution context (carries the calling Session).
   * @param args - tool arguments; `targetId` overrides the caller's visible pane.
   * @param openUrl - HTTP(S) URL used when a pane must be opened; undefined when
   *   the call may only reuse an existing pane.
   * @param callback - `(cdpSession, { pane, workspace, opened }) => value`;
   *   `opened` says the pane just loaded `openUrl` through its address bar.
   */
  async function withPane(exec, args, openUrl, callback) {
    const scope = await resolveScope(exec)
    if (scope.workspace === undefined) {
      throw new Error('this Session is not attached to a workspace yet, so cookies cannot be stored')
    }
    // A same-URL ambiguity is not a "no pane yet" state: opening another pane
    // or retrying browser_open cannot identify the visible one, so fail before
    // resolvePane and the open path with the probe's own message.
    if (scope.choice.paneError) {
      throw new Error(scope.choice.paneErrorMessage
        ?? "could not identify the browser pane visible in this session's view; bring this session's DSH window to the front and retry")
    }

    let pane = resolvePane(scope, args.targetId)
    let opened = false
    if (pane === null) {
      if (openUrl === undefined) {
        // Opening an empty pane yields no webview target, so waiting for one
        // only burns the timeout; fail fast and name the tool that can open it.
        throw new Error(
          "no browser pane is visible in this session's view; call browser_open with an HTTP(S) url first",
        )
      }
      pane = await openPaneInCallerWindow(scope, openUrl)
      opened = true
    }

    const session = await cdp.connect(pane)
    try {
      let restored = 'skipped'
      try {
        restored = await cookieState.restoreCookiesOnce(session, scope.workspace)
      } catch {
        restored = 'failed'
      }
      const value = await callback(session, { pane, workspace: scope.workspace, opened })
      let persisted = 0
      try {
        persisted = await cookieState.snapshotCookies(session, scope.workspace)
      } catch {
        persisted = -1
      }
      return { value, pane, workspace: scope.workspace, opened, restored, persisted }
    } finally {
      session.close()
    }
  }

  /** A tool definition whose result is rendered as text. */
  const textTool = (definition) => ({
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    ...definition,
  })

  /** A text tool that reports CDP backend failures as structured results. */
  const cdpTool = (definition) => textTool({ ...definition, execute: backendChecked(definition.execute) })

  /** Resolve a selector to the point trusted input should use, in the pane. */
  async function resolveElementPoint(session, selector) {
    const raw = await cdp.evaluate(session, elementPoint(selector))
    const point = typeof raw === 'string' ? JSON.parse(raw) : raw
    return point ?? { found: false }
  }

  const targetIdParameter = {
    type: 'string',
    description: "Optional CDP target id; it must be the pane visible in this session's view.",
  }

  tools.push(textTool({
    name: 'browser_status',
    description: 'Report whether the DSH Desktop CDP backend is reachable and identity-verified, '
      + 'with its endpoint and Browser identity, or a structured failure carrying a code, reason and '
      + 'one-step remedy. Read-only: it never restores cookies, opens a pane or navigates. Call it '
      + 'first when a browser tool fails, to tell an absent backend from a page problem.',
    async execute() {
      let endpoint
      try {
        endpoint = await endpointProvider()
        const version = await cdp.fetchVersion(endpoint)
        const identity = typeof version?.Browser === 'string' ? version.Browser : ''
        return JSON.stringify({ available: true, endpoint, identity }, null, 2)
      } catch (error) {
        const typed = error instanceof EndpointResolutionError
          ? error
          : new EndpointResolutionError(
            ENDPOINT_UNAVAILABLE,
            error instanceof Error ? error.message : String(error),
            {
              endpoint: endpoint ?? null,
              detail: error instanceof Error ? error.message : String(error),
              remedy: CDP_RELAUNCH_REMEDY,
            },
          )
        // `reason` is the resolver's own `detail`, verbatim.
        const reason = typeof typed.detail === 'string' && typed.detail.length > 0
          ? typed.detail
          : (typeof typed.message === 'string' ? typed.message : String(typed))
        const baseRemedy = typeof typed.remedy === 'string' && typed.remedy.length > 0
          ? typed.remedy
          : CDP_RELAUNCH_REMEDY
        return JSON.stringify({
          available: false,
          endpoint: typed.endpoint ?? null,
          code: typed.code,
          reason,
          remedy: `${baseRemedy} ${LAUNCHER_POINTER}`,
        }, null, 2)
      }
    },
  }))

  tools.push(cdpTool({
    name: 'browser_targets',
    description: 'List DSH windows, the Session each window shows, the visible pane URL and every '
      + 'webview each window hosts, plus every CDP target. Use it to confirm the built-in browser '
      + "is reachable and to see which webview is the pane visible in this session's view.",
    async execute(_args, exec) {
      const scope = await resolveScope(exec)
      const report = {
        cdpEndpoint: scope.endpoint,
        sessionId: scope.session.id,
        workspace: scope.workspace === undefined
          ? null
          : { id: scope.workspace.id ?? null, path: scope.workspace.path ?? null, sessionIds: scope.sessionIds },
        windows: describeWindows(scope),
        targets: describeTargets(scope.targets),
      }
      return JSON.stringify(report, null, 2)
    },
  }))

  tools.push(cdpTool({
    name: 'browser_scope_probe',
    description: 'Report the calling Session, its workspace, every window with the Session it shows, '
      + "each window's visible pane URL and webview count, the pane visible in the caller's view, "
      + 'and why. Use it to diagnose why a browser action found no pane or landed in the wrong view.',
    async execute(_args, exec) {
      const scope = await resolveScope(exec)
      const report = {
        cdpEndpoint: scope.endpoint,
        sessionId: scope.session.id,
        sessionTitle: sessionTitle(scope.session) ?? null,
        workspace: scope.workspace === undefined
          ? null
          : { id: scope.workspace.id ?? null, path: scope.workspace.path ?? null, sessionIds: scope.sessionIds },
        workspaceSessionTitles: scope.titles,
        windows: describeWindows(scope),
        chosenPane: scope.choice.chosen === null
          ? null
          : { id: scope.choice.chosen.id, url: scope.choice.chosen.url, title: scope.choice.chosen.title },
        matchedBy: scope.choice.matchedBy,
        paneError: scope.choice.paneError ?? null,
        reason: scope.choice.reason,
        callerWindowId: scope.choice.callerWindow?.pageTargetId ?? null,
      }
      return JSON.stringify(report, null, 2)
    },
  }))

  tools.push(cdpTool({
    name: 'browser_open',
    description: "Open the browser pane visible in this session's view, optionally loading a URL. "
      + 'Reuses that visible pane; otherwise restores a previously opened pane if its restore '
      + 'screen is showing, then loads the URL through the visible address bar, which spawns the '
      + 'pane, so a URL is required in that case.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Optional URL to load after opening.' } },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (args.url !== undefined && (typeof args.url !== 'string' || args.url.length === 0)) {
        throw new Error('url must be a non-empty string')
      }
      const result = await withPane(exec, args, args.url, async (session, { pane, opened }) => {
        // A freshly opened pane already loaded args.url through its address bar.
        if (args.url !== undefined && !opened) {
          await session.send('Page.enable').catch(() => {})
          await session.send('Page.navigate', { url: args.url })
          await cdp.sleep(1200)
        }
        const info = await cdp.evaluate(
          session,
          'JSON.stringify({ url: location.href, title: document.title })',
        )
        return { paneId: pane.id, info }
      })
      return `Pane ${result.value.paneId} ${result.value.info} | cookies restored: ${result.restored}, persisted: ${result.persisted}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_attach',
    description: "Report the pane visible in this session's view, without navigating. Attaching is "
      + 'implicit for every other browser tool.',
    parameters: { type: 'object', properties: { targetId: targetIdParameter }, additionalProperties: false },
    async execute(args, exec) {
      const result = await withPane(exec, args, undefined, async (session, { pane }) => {
        const info = await cdp.evaluate(session, 'JSON.stringify({ url: location.href, title: document.title })')
        return `${pane.id} ${info}`
      })
      return `Attached to ${result.value}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_navigate',
    description: "Navigate the browser pane visible in this session's view to a URL. When that view "
      + 'has no pane yet, opens one by loading the URL through its visible address bar.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL to load.' }, targetId: targetIdParameter },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (typeof args.url !== 'string' || args.url.length === 0) throw new Error('url is required')
      const result = await withPane(exec, args, args.url, async (session, { opened }) => {
        // The address bar already loaded args.url into a freshly opened pane;
        // navigating again would load it twice.
        let nav = null
        if (!opened) {
          await session.send('Page.enable').catch(() => {})
          nav = await session.send('Page.navigate', { url: args.url })
          await cdp.sleep(1200)
        }
        const errorText = nav?.errorText
        if (typeof errorText === 'string' && errorText.length > 0) {
          // VPN/proxy-only hosts are unreachable from the app's network context.
          await cdp.openInSystemBrowser(args.url)
          return { handedToSystemBrowser: true, errorText }
        }
        const info = await cdp.evaluate(session, 'JSON.stringify({ url: location.href, title: document.title, ready: document.readyState })')
        return { handedToSystemBrowser: false, info }
      })
      if (result.value.handedToSystemBrowser) {
        return `The pane could not reach ${args.url} (${result.value.errorText}); opened it in your own browser instead.`
      }
      return `Navigated ${result.pane.id}: ${result.value.info} | cookies restored: ${result.restored}, persisted: ${result.persisted}`
    },
  }))

  tools.push(textTool({
    name: 'browser_open_external',
    description: 'Open a URL in the user\'s own default browser instead of the DSH pane. Use for hosts the '
      + 'pane cannot reach (VPN/proxy only) or when the user wants their real browser profile. Nothing is '
      + 'automated there afterwards.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL to open.' } },
      required: ['url'],
      additionalProperties: false,
    },
    async execute(args) {
      if (typeof args.url !== 'string' || args.url.length === 0) throw new Error('url is required')
      await cdp.openInSystemBrowser(args.url)
      return `Opened ${args.url} in your default browser.`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_snapshot',
    description: "Read the browser pane visible in this session's view: URL, title, visible text, "
      + 'links and form fields.',
    parameters: { type: 'object', properties: { targetId: targetIdParameter }, additionalProperties: false },
    async execute(args, exec) {
      const result = await withPane(exec, args, undefined, async (session) => cdp.evaluate(session, SNAPSHOT_SCRIPT))
      return result.value
    },
  }))

  tools.push(cdpTool({
    name: 'browser_click',
    description: "Trusted-click the first element matching a CSS selector in the pane visible in "
      + "this session's view: scroll it to center, then dispatch real mouse press/release so "
      + '`isTrusted` handlers fire.',
    parameters: {
      type: 'object',
      properties: { selector: { type: 'string', description: 'CSS selector.' }, targetId: targetIdParameter },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (typeof args.selector !== 'string') throw new Error('selector is required')
      const result = await withPane(exec, args, undefined, async (session) => {
        const point = await resolveElementPoint(session, args.selector)
        if (point.found !== true) return 'not-found'
        await cdp.clickAt(session, point.x, point.y)
        await cdp.sleep(600)
        return 'clicked'
      })
      return `Click ${args.selector}: ${result.value} | cookies persisted: ${result.persisted}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_hover',
    description: "Park a trusted mouse over the first element matching a CSS selector in the pane "
      + "visible in this session's view, so hover styles and mouseover handlers fire.",
    parameters: {
      type: 'object',
      properties: { selector: { type: 'string', description: 'CSS selector.' }, targetId: targetIdParameter },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (typeof args.selector !== 'string') throw new Error('selector is required')
      const result = await withPane(exec, args, undefined, async (session) => {
        const point = await resolveElementPoint(session, args.selector)
        if (point.found !== true) return 'not-found'
        await cdp.hoverAt(session, point.x, point.y)
        return 'hovered'
      })
      return `Hover ${args.selector}: ${result.value} | cookies persisted: ${result.persisted}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_drag',
    description: "Trusted-drag from one element to another in the pane visible in this session's "
      + 'view: press the first element, move in steps, then release on the second.',
    parameters: {
      type: 'object',
      properties: {
        fromSelector: { type: 'string', description: 'CSS selector to press.' },
        toSelector: { type: 'string', description: 'CSS selector to release on.' },
        targetId: targetIdParameter,
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (typeof args.fromSelector !== 'string') throw new Error('fromSelector is required')
      if (typeof args.toSelector !== 'string') throw new Error('toSelector is required')
      const result = await withPane(exec, args, undefined, async (session) => {
        const from = await resolveElementPoint(session, args.fromSelector)
        if (from.found !== true) return 'not-found'
        const to = await resolveElementPoint(session, args.toSelector)
        if (to.found !== true) return 'not-found'
        await cdp.dragAt(session, { x: from.x, y: from.y }, { x: to.x, y: to.y })
        return 'dragged'
      })
      return `Drag ${args.fromSelector} -> ${args.toSelector}: ${result.value} | cookies persisted: ${result.persisted}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_type',
    description: "Enter text into the first element matching a CSS selector in the pane visible in "
      + "this session's view, optionally pressing Enter. insertMode 'fill' (default) sets the value "
      + "directly; 'type' inserts through the trusted input pipeline for rich editors.",
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector.' },
        text: { type: 'string', description: 'Text to enter.' },
        insertMode: { type: 'string', enum: ['fill', 'type'], description: 'fill (default) sets the value; type inserts via trusted input.' },
        submit: { type: 'boolean', description: 'Press Enter after typing.' },
        targetId: targetIdParameter,
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (typeof args.selector !== 'string') throw new Error('selector is required')
      if (args.text !== undefined && typeof args.text !== 'string') throw new Error('text must be a string')
      const insertMode = args.insertMode ?? 'fill'
      if (insertMode !== 'fill' && insertMode !== 'type') {
        throw new Error("insertMode must be 'fill' or 'type'")
      }
      const text = args.text ?? ''
      const result = await withPane(exec, args, undefined, async (session) => {
        const point = await resolveElementPoint(session, args.selector)
        if (point.found !== true) return 'not-found'
        let outcome
        let warning = ''
        if (insertMode === 'type') {
          await cdp.evaluate(
            session,
            `(() => {
               const el = document.querySelector(${JSON.stringify(String(args.selector))})
               if (el) el.focus()
               return 'focus-for-typing'
             })()`,
          )
          await cdp.typeText(session, text)
          outcome = 'typed'
        } else {
          outcome = String(await cdp.evaluate(session, typeScript(args.selector, text)))
          if (outcome === 'typed' && point.isPlainInput !== true) {
            warning = " | warning: fill on a rich editor appends rather than replaces; use insertMode:'type'"
          }
        }
        if (outcome === 'typed' && args.submit === true) {
          await cdp.pressKey(session, { key: 'Enter', code: 'Enter', virtualKeyCode: 13, text: '\r' })
          await cdp.sleep(900)
        }
        return `${outcome}${warning}`
      })
      return `Type ${args.selector}: ${result.value} | cookies persisted: ${result.persisted}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_key',
    description: "Press a trusted key in the pane visible in this session's view, with optional "
      + 'modifiers. Single-character keys also insert their text.',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, a-z, 0-9 or F1-F12.' },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] },
          description: 'Modifiers held during the key press.',
        },
        text: { type: 'string', description: 'Optional text to send with the key instead of the derived one.' },
        targetId: targetIdParameter,
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (typeof args.key !== 'string' || args.key.length === 0) throw new Error('key is required')
      if (args.text !== undefined && typeof args.text !== 'string') throw new Error('text must be a string')
      const stroke = resolveKeyStroke(args.key)
      const modifiers = modifierMask(args.modifiers)
      const held = Array.isArray(args.modifiers) ? args.modifiers : []
      let text = stroke.text
      if (text !== undefined) {
        // A shortcut must not also insert a character; Shift only capitalizes.
        if (held.includes('Control') || held.includes('Meta')) text = undefined
        else if (held.includes('Shift') && /^[a-z]$/.test(text)) text = text.toUpperCase()
      }
      const result = await withPane(exec, args, undefined, async (session) => {
        await cdp.pressKey(session, {
          ...stroke,
          modifiers,
          text: args.text !== undefined ? args.text : text,
        })
        return 'pressed'
      })
      return `Key ${args.key}: pressed | cookies persisted: ${result.persisted}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_evaluate',
    description: "Evaluate a JavaScript expression in the pane visible in this session's view and "
      + 'return its value.',
    parameters: {
      type: 'object',
      properties: { expression: { type: 'string', description: 'Expression to evaluate.' }, targetId: targetIdParameter },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (typeof args.expression !== 'string') throw new Error('expression is required')
      const result = await withPane(exec, args, undefined, async (session) => {
        const value = await cdp.evaluate(session, args.expression)
        if (value === undefined) return 'undefined'
        return typeof value === 'string' ? value : JSON.stringify(value)
      })
      return result.value
    },
  }))

  tools.push(cdpTool({
    name: 'browser_screenshot',
    description: "Capture a PNG of the pane visible in this session's view and save it under "
      + '~/.dsh/browser-state/shots. Fails after 15s with a clear error when that pane is hidden; '
      + 'switch to this session in its DSH window and retry.',
    parameters: {
      type: 'object',
      properties: { filePath: { type: 'string', description: 'Optional absolute output path.' }, targetId: targetIdParameter },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (args.filePath !== undefined && (typeof args.filePath !== 'string' || args.filePath.length === 0)) {
        throw new Error('filePath must be a non-empty string')
      }
      const result = await withPane(exec, args, undefined, async (session) => {
        // A hidden webview produces no frames, so a bare send can hang the whole
        // turn; `withPane`'s finally closes the session and rejects the send.
        const shot = await Promise.race([
          session.send('Page.captureScreenshot', { format: 'png' }),
          cdp.sleep(SCREENSHOT_TIMEOUT_MS).then(() => SCREENSHOT_TIMED_OUT),
        ])
        if (shot === SCREENSHOT_TIMED_OUT) {
          throw new Error(
            'screenshot timed out after 15s; the pane may be hidden — switch to this session in its '
              + 'DSH window and retry',
          )
        }
        const path = typeof args.filePath === 'string'
          ? args.filePath
          : join(homedir(), '.dsh', 'browser-state', 'shots', `shot-${Date.now()}.png`)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, Buffer.from(shot.data, 'base64'))
        return path
      })
      return `Saved ${result.value}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_focus',
    description: "Activate the DSH window hosting the pane visible in this session's view, then "
      + 'report whether that pane has document focus. Use it before trusted keyboard input when '
      + 'the window may be behind another app.',
    parameters: { type: 'object', properties: { targetId: targetIdParameter }, additionalProperties: false },
    async execute(args, exec) {
      await cdp.activateApp()
      await cdp.sleep(600)
      const result = await withPane(exec, args, undefined, async (session) => (
        cdp.evaluate(session, 'document.hasFocus()')
      ))
      return result.value === true
        ? 'Focus: focused'
        : 'Focus: not-focused (window did not activate)'
    },
  }))

  tools.push(cdpTool({
    name: 'browser_clipboard_set',
    description: 'Put text on the system clipboard (through pbcopy), so a later browser_paste can '
      + 'paste it into the pane. The async Clipboard API is unavailable in this build; this sets '
      + 'the OS clipboard directly.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to place on the clipboard.' } },
      required: ['text'],
      additionalProperties: false,
    },
    async execute(args) {
      if (typeof args.text !== 'string') throw new Error('text must be a string')
      await cdp.setClipboard(args.text)
      return `Clipboard set: ${args.text.length} chars`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_paste',
    description: "Paste the system clipboard into the focused element of the pane visible in this "
      + "session's view: activate the DSH window, then send a trusted Cmd+V. Set the clipboard "
      + 'first with browser_clipboard_set.',
    parameters: { type: 'object', properties: { targetId: targetIdParameter }, additionalProperties: false },
    async execute(args, exec) {
      await cdp.activateApp()
      await cdp.sleep(600)
      const result = await withPane(exec, args, undefined, async (session) => {
        const focused = await cdp.evaluate(session, 'document.hasFocus()')
        await cdp.pasteShortcut(session)
        return focused === true
      })
      const head = result.value
        ? 'Paste: sent Cmd+V'
        : 'Paste: sent Cmd+V but window not-focused (paste may not land)'
      return `${head} | cookies persisted: ${result.persisted}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_console',
    description: "Report console messages and log entries buffered for the pane visible in this "
      + "session's view: Runtime.consoleAPICalled plus Log.entryAdded, oldest first. The buffer is "
      + 'kept alive between calls on a per-pane session; pass limit for only the newest entries.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Return only the newest N messages.' },
        targetId: targetIdParameter,
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const limit = normalizeLimit(args.limit)
      const pane = await resolvePaneForInspection(exec, args.targetId)
      const events = getPaneEvents(pane)
      // Never await the connect: a down backend already surfaced as a structured
      // failure from the scope read, and events captured so far are still worth
      // reporting while the persistent session comes up.
      events.ensureConnected().catch(() => {})
      const messages = events.consoleMessages(limit)
      return JSON.stringify({ paneId: pane.id, count: messages.length, messages }, null, 2)
    },
  }))

  tools.push(cdpTool({
    name: 'browser_network',
    description: "Report network requests buffered for the pane visible in this session's view: "
      + 'request, response status/mime type and failures, oldest first. The buffer is kept alive '
      + 'between calls on a per-pane session; pass limit for only the newest entries.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Return only the newest N requests.' },
        targetId: targetIdParameter,
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const limit = normalizeLimit(args.limit)
      const pane = await resolvePaneForInspection(exec, args.targetId)
      const events = getPaneEvents(pane)
      events.ensureConnected().catch(() => {})
      const requests = events.networkRequests(limit)
      return JSON.stringify({ paneId: pane.id, count: requests.length, requests }, null, 2)
    },
  }))

  tools.push(cdpTool({
    name: 'browser_dialog',
    description: "Handle a JavaScript dialog (alert/confirm/prompt/beforeunload) opened by the pane "
      + "visible in this session's view. With a dialog pending it is accepted (default true) or "
      + 'dismissed and the tool reports it; otherwise it reports no dialog pending.',
    parameters: {
      type: 'object',
      properties: {
        accept: { type: 'boolean', description: 'Accept the dialog (default true); false dismisses it.' },
        promptText: { type: 'string', description: 'Text to enter into a prompt dialog.' },
        targetId: targetIdParameter,
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const accept = args.accept === undefined ? true : args.accept
      if (typeof accept !== 'boolean') throw new Error('accept must be a boolean')
      if (args.promptText !== undefined && typeof args.promptText !== 'string') {
        throw new Error('promptText must be a string')
      }
      const pane = await resolvePaneForInspection(exec, args.targetId)
      const events = getPaneEvents(pane)
      if (events.pendingDialog() === null) {
        events.ensureConnected().catch(() => {})
        return `Dialog: no dialog pending on pane ${pane.id}`
      }
      await events.ensureConnected()
      const handled = await events.handleDialog(accept, args.promptText)
      if (handled === null) return `Dialog: no dialog pending on pane ${pane.id}`
      const message = handled.message.length > 0 ? ` "${handled.message}"` : ''
      return `Dialog: ${accept ? 'accepted' : 'dismissed'} ${handled.type}${message} | pane ${pane.id}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_wait',
    description: "Wait in the pane visible in this session's view until a CSS selector exists or the "
      + 'body text contains a string, then report which condition matched. Throws a page-level error '
      + 'after the timeout (default 10000ms). At least one of selector or text is required.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector to wait for.' },
        text: { type: 'string', description: 'Text the body must contain.' },
        timeoutMs: { type: 'number', description: 'How long to wait (default 10000).' },
        targetId: targetIdParameter,
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (args.selector !== undefined && typeof args.selector !== 'string') {
        throw new Error('selector must be a string')
      }
      if (args.text !== undefined && typeof args.text !== 'string') throw new Error('text must be a string')
      if ((args.selector ?? '').length === 0 && (args.text ?? '').length === 0) {
        throw new Error('at least one of selector or text is required')
      }
      if (args.timeoutMs !== undefined && (!Number.isFinite(Number(args.timeoutMs)) || Number(args.timeoutMs) <= 0)) {
        throw new Error('timeoutMs must be a positive number')
      }
      const result = await withPane(exec, args, undefined, async (session) => waitForPageCondition(session, {
        selector: args.selector,
        text: args.text,
        timeoutMs: args.timeoutMs,
        deps: { evaluate: cdp.evaluate, sleep: cdp.sleep },
      }))
      return `Wait: ${result.value.matchedBy} ready | cookies persisted: ${result.persisted}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_upload',
    description: "Set local files on the file input matching a CSS selector in the pane visible in "
      + "this session's view, through DOM.setFileInputFiles. `paths` are absolute local file paths; "
      + 'their contents are never read. The matched element must be an INPUT.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector for the file input.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute local file paths to attach to the input.',
        },
        targetId: targetIdParameter,
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      if (typeof args.selector !== 'string' || args.selector.length === 0) {
        throw new Error('selector is required')
      }
      const files = normalizeUploadPaths(args.paths)
      const result = await withPane(exec, args, undefined, async (session) => {
        const document = await session.send('DOM.getDocument')
        const found = await session.send('DOM.querySelector', {
          nodeId: document.root.nodeId,
          selector: args.selector,
        })
        const nodeId = found?.nodeId
        if (typeof nodeId !== 'number' || nodeId === 0) {
          throw new Error(`no element matches selector "${args.selector}" in the pane`)
        }
        const described = await session.send('DOM.describeNode', { nodeId })
        const nodeName = described?.node?.nodeName
        if (nodeName !== 'INPUT') {
          throw new Error(
            `selector "${args.selector}" matched ${nodeName ?? 'an unknown node'}, not an INPUT`,
          )
        }
        await session.send('DOM.setFileInputFiles', { files, nodeId })
        return files.length
      })
      const count = result.value
      return `Upload ${args.selector}: ${count} file${count === 1 ? '' : 's'} | cookies persisted: ${result.persisted}`
    },
  }))

  tools.push(cdpTool({
    name: 'browser_close',
    description: "Close the browser pane visible in this session's view and report the closed "
      + "target id. Only this session's own resolved pane is closed; an ambiguous or missing pane "
      + 'is an error, never a guess at another webview.',
    parameters: { type: 'object', properties: { targetId: targetIdParameter }, additionalProperties: false },
    async execute(args, exec) {
      const pane = await resolvePaneForInspection(exec, args.targetId)
      const session = await cdp.connect(pane)
      try {
        await session.send('Page.close')
      } finally {
        session.close()
        try {
          // The pane's persistent event session must not outlive the closed pane,
          // even when Page.close rejects because the webview died before the reply.
          getPaneEvents(pane).dispose()
        } catch {
          /* disposal must not fail the close */
        }
      }
      return `Closed pane ${pane.id}`
    },
  }))

  tools.push(textTool({
    name: 'browser_host_probe',
    description: "Diagnose whether this plugin can reach Electron's internal webContents.debugger "
      + 'to drive the DSH browser pane without a network CDP port. Reports the electron import '
      + 'result, host-process diagnostics (process.type, actual electron export keys), the '
      + 'webContents inventory and a read-only debugger probe (attach, Runtime.evaluate '
      + '1+1, detach). Never touches the network CDP path and never throws; failures are in the report.',
    async execute() {
      return JSON.stringify(await buildHostProbeReport(importElectron), null, 2)
    },
  }))

  return tools
}

/**
 * Fire-and-forget host probe receipt for plugin activation. Writes the report
 * JSON under ~/.dsh when DSH_HOST_PROBE=1. Every failure is caught (a failed
 * probe still writes an `{ error }` receipt when possible) so it can never
 * throw or fail apply.
 */
function writeHostProbeReceipt({
  importElectron = () => import('electron'),
  probeReportPath = join(homedir(), '.dsh', 'browser-state', 'host-probe.json'),
  writeFile: write = writeFile,
} = {}) {
  const writeReport = async (body) => {
    await mkdir(dirname(probeReportPath), { recursive: true })
    await write(probeReportPath, JSON.stringify(body, null, 2))
  }
  return buildHostProbeReport(importElectron)
    .then(writeReport)
    .catch(async (error) => {
      try {
        await writeReport({ error: errorMessage(error) })
      } catch {
        /* the receipt is best-effort; activation must survive a failed write */
      }
    })
}

/**
 * Register the workspace-browser tools.
 * @param ctx - plugin registration scope.
 * @param config - optional `{ cdpEndpoint }` from the bundle patch; when absent
 *   the endpoint comes from `DSH_CDP_ENDPOINT` or a scan of ports 9222-9232.
 * @param deps - test seams for the env-gated probe receipt; production passes
 *   nothing and gets electron import plus a real write under ~/.dsh.
 */
export function apply(ctx, config = {}, deps = {}) {
  const configEndpoint = typeof config?.cdpEndpoint === 'string' && config.cdpEndpoint.trim().length > 0
    ? config.cdpEndpoint
    : undefined
  for (const tool of createTools({ ctx, endpoint: () => resolveEndpoint(configEndpoint) })) {
    ctx.tools.register(tool)
  }
  if (process.env.DSH_HOST_PROBE === '1') {
    try {
      writeHostProbeReceipt(deps).catch(() => {})
    } catch {
      /* activation must survive a receipt failure */
    }
  }
}
