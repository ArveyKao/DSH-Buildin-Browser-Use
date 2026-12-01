/**
 * Live event buffers for one browser pane.
 *
 * `CdpSession` mainly answers requests; console output, network activity and
 * JavaScript dialogs arrive as id-less CDP events, and every other tool opens a
 * transient session per call (`withPane`), so nothing stays subscribed between
 * calls. This module keeps ONE persistent session per pane target, enables the
 * Runtime/Network/Page/Log domains on it and fills ring buffers, so
 * `browser_console`, `browser_network` and `browser_dialog` can report what
 * happened since the buffer connected. The buffers are keyed by pane target id
 * in a module-level map and survive between tool calls.
 */

import { connect as defaultConnect, evaluate as defaultEvaluate, sleep as defaultSleep } from './cdp.js'

/** Entries kept per buffer; the oldest entry drops first. */
export const BUFFER_CAP = 200

/** Default `browser_wait` timeout. */
export const DEFAULT_WAIT_TIMEOUT_MS = 10000

const WAIT_POLL_MS = 250

/** Domains whose events the buffers consume. */
const DOMAINS = ['Runtime', 'Network', 'Page', 'Log']

/** Pane target id → PaneEvents, so buffers survive between tool calls. */
const PANES = new Map()

/** Convert a CDP `TimeSinceEpoch` (seconds) to milliseconds, or use now. */
function timestampMs(source) {
  const seconds = typeof source?.timestamp === 'number' ? source.timestamp : undefined
  return seconds === undefined ? Date.now() : Math.round(seconds * 1000)
}

/** Flatten `Runtime.consoleAPICalled` arguments into one text line. */
function formatConsoleArgs(args) {
  if (!Array.isArray(args)) return ''
  const parts = []
  for (const arg of args) {
    if (arg === null || typeof arg !== 'object') {
      parts.push(String(arg))
      continue
    }
    if (Object.hasOwn(arg, 'value')) {
      parts.push(typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value))
      continue
    }
    if (typeof arg.description === 'string') {
      parts.push(arg.description)
      continue
    }
    if (typeof arg.unserializableValue === 'string') {
      parts.push(arg.unserializableValue)
      continue
    }
    parts.push(typeof arg.type === 'string' ? `[${arg.type}]` : '')
  }
  return parts.join(' ')
}

/** Last `limit` entries of a buffer as shallow copies, or the whole buffer. */
function tail(buffer, limit) {
  const copy = buffer.map((entry) => ({ ...entry }))
  if (limit === undefined) return copy
  const count = Math.max(0, Math.trunc(Number(limit)))
  return copy.slice(Math.max(0, copy.length - count))
}

/** Persistent per-pane CDP session with console/network/dialog ring buffers. */
export class PaneEvents {
  #connect
  #session = null
  #connecting = null
  #unsubscribe = null
  #console = []
  #network = []
  #networkByRequest = new Map()
  #dialog = null
  #disposed = false

  /**
   * @param paneTarget - webview CDP target of the pane (needs `id`).
   * @param deps - injectable `connect` (tests); production opens a WebSocket.
   */
  constructor(paneTarget, deps = {}) {
    if (paneTarget === null || typeof paneTarget !== 'object' || typeof paneTarget.id !== 'string') {
      throw new Error('PaneEvents needs a pane CDP target with an id')
    }
    this.paneTarget = paneTarget
    this.targetId = paneTarget.id
    this.#connect = deps.connect ?? defaultConnect
  }

  get disposed() {
    return this.#disposed
  }

  /**
   * Connect the persistent session once and enable the capture domains.
   * Repeated calls share one in-flight attempt; a failed attempt is retried by
   * the next call so a transient backend outage does not freeze the buffer.
   * A closed session is dropped and replaced so the buffers resume.
   */
  async ensureConnected() {
    if (this.#disposed) throw new Error(`event buffer for pane ${this.targetId} was disposed`)
    if (this.#session !== null) {
      if (!this.#session.closed) return this.#session
      this.#detachSession()
    }
    if (this.#connecting !== null) return this.#connecting
    const attempt = (async () => {
      const session = await this.#connect(this.paneTarget)
      if (this.#disposed) {
        try {
          session.close()
        } catch {
          /* already closed */
        }
        throw new Error(`event buffer for pane ${this.targetId} was disposed`)
      }
      this.#session = session
      this.#unsubscribe = session.subscribe((message) => this.#record(message))
      for (const domain of DOMAINS) {
        try {
          await session.send(`${domain}.enable`)
        } catch {
          // A domain may be unavailable on this build; the other buffers still work.
        }
      }
      return session
    })()
    this.#connecting = attempt
    try {
      return await attempt
    } finally {
      if (this.#connecting === attempt) this.#connecting = null
    }
  }

  #detachSession() {
    if (this.#unsubscribe !== null) {
      try {
        this.#unsubscribe()
      } catch {
        /* already detached */
      }
      this.#unsubscribe = null
    }
    this.#session = null
  }

  /** Buffered console messages and log entries, oldest first. */
  consoleMessages(limit) {
    return tail(this.#console, limit)
  }

  /** Buffered network requests, oldest first. */
  networkRequests(limit) {
    return tail(this.#network, limit)
  }

  /** The JavaScript dialog currently blocking the page, or null. */
  pendingDialog() {
    return this.#dialog === null ? null : { ...this.#dialog }
  }

  /**
   * Accept or dismiss the pending dialog through the persistent session.
   * @param accept - true accepts (default), false dismisses.
   * @param promptText - text typed into a prompt dialog.
   * @returns the handled dialog, or null when no dialog was pending.
   */
  async handleDialog(accept = true, promptText) {
    const dialog = this.#dialog
    if (dialog === null) return null
    const session = await this.ensureConnected()
    const params = { accept: accept === true }
    if (promptText !== undefined) params.promptText = String(promptText)
    // Cleared before sending: a reply that never arrives must not leave the
    // dialog pending forever, and a newer dialog event may replace it.
    this.#dialog = null
    try {
      await session.send('Page.handleJavaScriptDialog', params)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // A dialog that already went away counts as handled.
      if (/No dialog is showing/i.test(message)) return dialog
      // Restore only if no newer dialog arrived while we awaited the reply;
      // #record re-set #dialog for a newer one and must win.
      if (this.#dialog === null) this.#dialog = dialog
      throw error
    }
    return dialog
  }

  /** Close the persistent session and drop every buffer. */
  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#unsubscribe !== null) {
      try {
        this.#unsubscribe()
      } catch {
        /* already detached */
      }
      this.#unsubscribe = null
    }
    if (this.#session !== null) {
      try {
        this.#session.close()
      } catch {
        /* already closed */
      }
      this.#session = null
    }
    this.#console = []
    this.#network = []
    this.#networkByRequest.clear()
    this.#dialog = null
    if (PANES.get(this.targetId) === this) PANES.delete(this.targetId)
  }

  #record({ method, params }) {
    if (this.#disposed) return
    switch (method) {
      case 'Runtime.consoleAPICalled':
        this.#pushConsole({
          type: typeof params?.type === 'string' ? params.type : 'log',
          text: formatConsoleArgs(params?.args),
          ts: timestampMs(params),
        })
        break
      case 'Log.entryAdded': {
        const entry = params?.entry ?? {}
        this.#pushConsole({
          type: typeof entry.level === 'string' ? entry.level : 'log',
          text: typeof entry.text === 'string' ? entry.text : '',
          ts: timestampMs(entry),
        })
        break
      }
      case 'Network.requestWillBeSent': {
        const request = params?.request ?? {}
        this.#trackRequest({
          requestId: typeof params?.requestId === 'string' ? params.requestId : '',
          method: typeof request.method === 'string' ? request.method : null,
          url: typeof request.url === 'string' ? request.url : '',
          status: null,
          mimeType: null,
          ts: timestampMs(params),
          failed: false,
        })
        break
      }
      case 'Network.responseReceived': {
        const response = params?.response ?? {}
        let entry = this.#entryFor(params?.requestId)
        if (entry === null && typeof response.url === 'string' && response.url.length > 0) {
          // The request started before this buffer connected; keep the response.
          entry = {
            requestId: typeof params?.requestId === 'string' ? params.requestId : '',
            method: null,
            url: response.url,
            status: null,
            mimeType: null,
            ts: timestampMs(params),
            failed: false,
          }
          this.#trackRequest(entry)
        }
        if (entry !== null) {
          if (typeof response.status === 'number') entry.status = response.status
          if (typeof response.mimeType === 'string') entry.mimeType = response.mimeType
        }
        break
      }
      case 'Network.loadingFailed': {
        const entry = this.#entryFor(params?.requestId)
        if (entry !== null) entry.failed = true
        break
      }
      case 'Page.javascriptDialogOpening':
        this.#dialog = {
          type: typeof params?.type === 'string' ? params.type : 'alert',
          message: typeof params?.message === 'string' ? params.message : '',
          url: typeof params?.url === 'string' ? params.url : '',
          ts: Date.now(),
        }
        break
      default:
        break
    }
  }

  #pushConsole(entry) {
    this.#console.push(entry)
    while (this.#console.length > BUFFER_CAP) this.#console.shift()
  }

  #trackRequest(entry) {
    this.#network.push(entry)
    if (entry.requestId.length > 0) this.#networkByRequest.set(entry.requestId, entry)
    while (this.#network.length > BUFFER_CAP) {
      const dropped = this.#network.shift()
      if (dropped.requestId.length > 0 && this.#networkByRequest.get(dropped.requestId) === dropped) {
        this.#networkByRequest.delete(dropped.requestId)
      }
    }
  }

  #entryFor(requestId) {
    if (typeof requestId !== 'string' || requestId.length === 0) return null
    return this.#networkByRequest.get(requestId) ?? null
  }
}

/**
 * The buffer for one pane target, created on first use and reused afterwards.
 * @param paneTarget - webview CDP target of the pane (needs `id`).
 * @param deps - injectable `connect` (tests).
 */
export function getPaneEvents(paneTarget, deps = {}) {
  const targetId = paneTarget?.id
  if (typeof targetId !== 'string' || targetId.length === 0) {
    throw new Error('getPaneEvents needs a pane CDP target with an id')
  }
  const existing = PANES.get(targetId)
  if (existing !== undefined && !existing.disposed) return existing
  const events = new PaneEvents(paneTarget, deps)
  PANES.set(targetId, events)
  return events
}

/**
 * One page evaluate that reports which wait condition already holds.
 * @param selector - CSS selector that must exist.
 * @param text - substring the body text must contain.
 */
export function waitProbeScript({ selector, text } = {}) {
  const checks = []
  if (typeof selector === 'string' && selector.length > 0) {
    checks.push(`if (document.querySelector(${JSON.stringify(selector)}) !== null) return 'selector'`)
  }
  if (typeof text === 'string' && text.length > 0) {
    checks.push(
      `if (((document.body && document.body.innerText) || '').includes(${JSON.stringify(text)})) return 'text'`,
    )
  }
  return `(() => {\n  ${checks.join('\n  ')}\n  return 'waiting'\n})()`
}

/**
 * Poll the page until `selector` exists or body text contains `text`.
 * @param session - CDP session of the pane.
 * @param options - `{ selector, text, timeoutMs, intervalMs, deps }`; at least
 *   one of `selector`/`text` must be a non-empty string.
 * @returns `{ matchedBy: 'selector' | 'text' }`.
 * @throws a page-level error naming the condition and timeout when none match.
 */
export async function waitForPageCondition(session, options = {}) {
  const { selector, text, timeoutMs, intervalMs, deps = {} } = options
  const wantedSelector = typeof selector === 'string' && selector.length > 0 ? selector : undefined
  const wantedText = typeof text === 'string' && text.length > 0 ? text : undefined
  if (wantedSelector === undefined && wantedText === undefined) {
    throw new Error('browser_wait needs a non-empty selector or text')
  }
  const evaluateFn = deps.evaluate ?? defaultEvaluate
  const sleepFn = deps.sleep ?? defaultSleep
  const timeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_WAIT_TIMEOUT_MS
  const interval = Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0
    ? Math.max(10, Math.trunc(Number(intervalMs)))
    : WAIT_POLL_MS
  const script = waitProbeScript({ selector: wantedSelector, text: wantedText })
  const wanted = [
    wantedSelector === undefined ? null : `selector ${wantedSelector}`,
    wantedText === undefined ? null : `text ${JSON.stringify(wantedText)}`,
  ].filter((part) => part !== null).join(' or ')
  const timeoutError = () => new Error(`waited ${timeout}ms for ${wanted} in the pane but it never appeared`)
  const deadline = Date.now() + timeout
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    // Race the probe against the remaining deadline: a hung evaluate (for
    // example one blocked behind a JavaScript dialog) must not hang the wait.
    let timer
    const outcome = await Promise.race([
      evaluateFn(session, script),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), remaining)
      }),
    ]).finally(() => clearTimeout(timer))
    if (outcome === 'selector' || outcome === 'text') return { matchedBy: outcome }
    await sleepFn(interval)
  }
  throw timeoutError()
}
