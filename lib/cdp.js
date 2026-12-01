/**
 * Minimal Chrome DevTools Protocol client for the DSH Desktop built-in browser.
 *
 * DSH renders sidebar browser pages in a WebContentsView owned by the Electron
 * main process, so no in-process plugin can reach them; `--remote-debugging-port`
 * publishes them as CDP targets and this module talks to those over WebSocket.
 */

const DEFAULT_TIMEOUT_MS = 20000;
const ENDPOINT_TIMEOUT_MS = 5000;

/** A single CDP WebSocket session bound to one target. */
export class CdpSession {
  #socket;
  #nextId = 1;
  #pending = new Map();
  #subscribers = new Set();
  #closed = false;

  constructor(targetId, socket) {
    this.targetId = targetId;
    this.#socket = socket;
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (typeof message.id !== 'number') {
        if (typeof message.method === 'string') this.#dispatch(message);
        return;
      }
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${message.error.message} (${message.error.code})`));
      else pending.resolve(message.result);
    });
    socket.addEventListener('error', () => {
      this.#failPending(new Error('CDP socket error'));
    });
    socket.addEventListener('close', () => {
      this.#closed = true;
      this.#failPending(new Error('CDP socket closed'));
    });
  }

  /** True once the socket closed or `close()` ran; sends reject afterwards. */
  get closed() {
    return this.#closed;
  }

  #failPending(error) {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }

  #dispatch(message) {
    for (const subscriber of this.#subscribers) {
      // One bad subscriber must not break dispatch to the others or the session.
      try {
        subscriber({ method: message.method, params: message.params ?? {} });
      } catch {
        /* ignore subscriber failures */
      }
    }
  }

  /**
   * Receive CDP events (messages without a numeric id). Returns an unsubscribe
   * function; requests and their replies are unaffected.
   */
  subscribe(handler) {
    if (typeof handler !== 'function') throw new TypeError('subscribe requires a handler function');
    this.#subscribers.add(handler);
    return () => {
      this.#subscribers.delete(handler);
    };
  }

  send(method, params = {}) {
    if (this.#closed) return Promise.reject(new Error('CDP session is closed'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        this.#socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close() {
    this.#closed = true;
    try {
      this.#socket.close();
    } catch {
      /* already closed */
    }
    this.#failPending(new Error('CDP session was closed'));
  }
}

/** Fetch the current CDP target list. */
export async function fetchTargets(endpoint) {
  const base = String(endpoint).replace(/\/+$/, '');
  let response;
  try {
    response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(ENDPOINT_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(
      `Cannot reach the CDP endpoint at ${base} (${error.message}). DSH Desktop is running without --remote-debugging-port; relaunch it with the maintained launcher scripts/launch-dsh-cdp.sh (or pass the flag yourself) so the built-in browser is available.`,
    );
  }
  if (!response.ok) throw new Error(`CDP target list returned HTTP ${response.status} from ${base}`);
  let targets;
  try {
    targets = await response.json();
  } catch (error) {
    throw new Error(`CDP target list from ${base} was not JSON: ${error.message}`);
  }
  if (!Array.isArray(targets)) {
    throw new Error(
      `CDP target list from ${base} was not an array; is ${base} really the DSH CDP endpoint?`,
    );
  }
  return targets;
}

/** Open a WebSocket session to one target. */
export async function connect(target, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const debuggerUrl = target?.webSocketDebuggerUrl;
  if (typeof debuggerUrl !== 'string' || debuggerUrl.length === 0) {
    throw new Error(
      `CDP target ${target?.id ?? '(unknown)'} exposes no webSocketDebuggerUrl; it cannot be driven over CDP`,
    );
  }
  const label = target.url ?? debuggerUrl;
  let socket;
  try {
    socket = new WebSocket(debuggerUrl);
  } catch (error) {
    throw new Error(`Cannot open a CDP socket for ${label}: ${error.message}`);
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      reject(new Error(`Timed out connecting to ${label}`));
    }, timeoutMs);
    timer.unref?.();
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`Failed to open CDP socket for ${label}`)); }, { once: true });
  });
  return new CdpSession(target.id, socket);
}

/** Evaluate an expression in a session and return its value. */
export async function evaluate(session, expression) {
  const result = await session.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result?.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description
      ?? result.exceptionDetails.text
      ?? 'unknown page error';
    throw new Error(`Page evaluation failed: ${detail}`);
  }
  return result?.result?.value;
}

/** Dispatch one trusted mouse click at viewport coordinates. */
export async function clickAt(session, x, y) {
  const base = { x, y, button: 'left', clickCount: 1, pointerType: 'mouse' };
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
  await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, buttons: 1 });
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 });
}

/** Dispatch a trusted mouse move with no button held (parks a hover). */
export async function hoverAt(session, x, y) {
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0, pointerType: 'mouse' });
}

/**
 * Dispatch a trusted left-button drag: press at `from`, interpolated moves, then
 * release at `to`. A plain mouseMoved alone does not start a drag in the page.
 */
export async function dragAt(session, from, to, steps = 8) {
  const count = Math.max(1, Math.trunc(Number(steps) || 8));
  const base = { button: 'left', clickCount: 1, pointerType: 'mouse' };
  await session.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: from.x, y: from.y, ...base, buttons: 1,
  });
  for (let step = 1; step <= count; step += 1) {
    const x = Math.round(from.x + ((to.x - from.x) * step) / count);
    const y = Math.round(from.y + ((to.y - from.y) * step) / count);
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, ...base, buttons: 1 });
  }
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: to.x, y: to.y, ...base, buttons: 0,
  });
}

/**
 * Insert text through the trusted input pipeline. Unlike the value setter this
 * goes through the browser's editing pipeline, so Slate/ProseMirror models see it.
 */
export async function typeText(session, text) {
  await session.send('Input.insertText', { text: String(text) });
}

/**
 * Dispatch a trusted key press; `text` makes Enter actually submit.
 *
 * `commands` (an optional array of editing commands, e.g. `['paste']`) is sent
 * on keyDown only: it is what makes the browser run the matching editing
 * command, which a bare key event does not.
 */
export async function pressKey(session, { key, code, virtualKeyCode, text, modifiers = 0, commands }) {
  const base = { key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers };
  const commandField = Array.isArray(commands) ? { commands } : {};
  await session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}), ...commandField });
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
