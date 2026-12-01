/**
 * Built-in browser operations over CDP.
 *
 * The pane is a `webview` target; the window that hosts it is a `page` target.
 * All page work happens on the pane's own CDP session. Opening a pane drives the
 * window's shell UI with trusted input events, because synthetic DOM events are
 * ignored by the app (`isTrusted: false`).
 */

import { spawn } from 'node:child_process'
import { clickAt, connect, evaluate, pressKey, sleep } from './cdp.js'

/**
 * Open a URL in the user's own (system default) browser.
 *
 * The built-in pane shares the app's network context, which may lack a VPN or
 * corporate proxy; hosts reachable only through those must be handed to the
 * user's browser instead. Nothing is automated there — no CDP attach, no driving.
 *
 * Uses the platform opener (`open` on macOS); the workspace-browser target is a
 * macOS DSH Desktop build.
 *
 * @param url - http(s) URL to open.
 */
export function openInSystemBrowser(url) {
  return new Promise((resolve, reject) => {
    const child = spawn('open', [url], { stdio: 'ignore', detached: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

/**
 * Selects the visible browser-pane address bar. DSH keeps a pane UI mounted per
 * workspace view, so after cross-workspace use several inputs share the
 * placeholder; hidden ones have a 0-width rect and must be skipped.
 */
const VISIBLE_ADDRESS_BAR = `[...document.querySelectorAll('input')]
  .filter((el) => /Enter an HTTP\\(S\\) address/i.test(el.placeholder || ''))
  .find((el) => el.getBoundingClientRect().width > 0)`

/** Address-bar placeholder of the DSH browser pane. */
export const ADDRESS_BAR = `(() => {
  const input = ${VISIBLE_ADDRESS_BAR}
  if (!input) return null
  return 'address-bar'
})()`

/**
 * Detect the restore screen of a session view whose pane was loaded in a
 * previous DSH process. Such a view mounts a pre-filled address bar but has no
 * webview target of its own, so typing into that bar navigates ANOTHER view's
 * webview. Only a visible element labelled exactly `Restore page` counts.
 */
export const RESTORE_SCREEN = `(() => {
  const hit = [...document.querySelectorAll('button,a,[role="button"]')].find((el) => {
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
      && (el.textContent || '').trim() === 'Restore page'
  })
  return hit ? 'restoring' : null
})()`

/** Snapshot: URL, title, visible text, links and form fields. */
export const SNAPSHOT_SCRIPT = `(() => {
  const text = document.body ? document.body.innerText : ''
  const links = Array.from(document.querySelectorAll('a[href]')).slice(0, 40)
    .map((a) => '- ' + (a.innerText || '').trim().slice(0, 60) + ' -> ' + a.href)
  const fields = Array.from(document.querySelectorAll('input,textarea,select,button')).slice(0, 60)
    .map((el) => '-' + el.tagName.toLowerCase() + (el.id ? '#' + el.id : '')
      + (el.name ? '[name=' + el.name + ']' : '') + ' "'
      + (el.innerText || el.value || el.placeholder || '').trim().slice(0, 40) + '"')
  return JSON.stringify({
    url: location.href,
    title: document.title,
    text: text.slice(0, 6000),
    links,
    fields,
  })
})()`

/**
 * Set an input value and fire input/change events.
 * @param selector - CSS selector.
 * @param text - value to set.
 */
export const typeScript = (selector, text) => `(() => {
  const el = document.querySelector(${JSON.stringify(String(selector))})
  if (!el) return 'not-found'
  const value = ${JSON.stringify(String(text))}
  el.focus()
  if (el.isContentEditable) {
    el.textContent = value
  } else {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : el instanceof HTMLInputElement ? HTMLInputElement.prototype
      : null
    const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (!setter) return 'unsupported'
    setter.call(el, value)
  }
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return 'typed'
})()`

/**
 * Resolve the first match of a selector to its viewport center plus the facts
 * the trusted-input tools need. Centering it first makes the returned point
 * actionable for `Input.dispatchMouseEvent`. Hidden or zero-size elements have
 * no actionable point, so they report not-found rather than the corner (0,0).
 * @param selector - CSS selector.
 */
export const elementPoint = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(String(selector))})
  if (!el) return JSON.stringify({ found: false })
  el.scrollIntoView({ block: 'center' })
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return JSON.stringify({ found: false })
  const tag = el.tagName ? el.tagName.toLowerCase() : ''
  const editableAttr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null
  const ownContentEditable = editableAttr === '' || editableAttr === 'true'
  const isFormField = tag === 'input' || tag === 'textarea' || tag === 'select'
  const isContentEditable = ownContentEditable || (!isFormField && el.isContentEditable === true)
  const isPlainInput = isFormField && !ownContentEditable
  return JSON.stringify({
    found: true,
    x: Math.round(rect.x + rect.width / 2),
    y: Math.round(rect.y + rect.height / 2),
    tag,
    isContentEditable,
    isPlainInput,
  })
})()`

/**
 * Trusted-click the smallest on-screen element whose label matches a pattern.
 * @param session - CDP session of the window's shell page.
 * @param pattern - regular expression source tested against label/text.
 * @param deps - injectable `evaluate`/`clickAt` (tests); production defaults.
 */
async function clickLabel(session, pattern, deps = {}) {
  const evaluateFn = deps.evaluate ?? evaluate
  const clickAtFn = deps.clickAt ?? clickAt
  const position = await evaluateFn(
    session,
    `(() => {
       const re = new RegExp(${JSON.stringify(pattern)}, 'i')
       const hits = [...document.querySelectorAll('button,[role="button"],[aria-label],div')]
         .map((el) => ({ el, r: el.getBoundingClientRect() }))
         .filter(({ el, r }) =>
           r.width > 0 && r.height > 0
           && r.top >= 0 && r.left >= 0
           && r.bottom <= window.innerHeight && r.right <= window.innerWidth
           && re.test((el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim()))
         .sort((a, b) => {
           const la = (a.el.getAttribute('aria-label') || a.el.getAttribute('title') || a.el.textContent || '').trim().length
           const lb = (b.el.getAttribute('aria-label') || b.el.getAttribute('title') || b.el.textContent || '').trim().length
           return la - lb || a.r.width * a.r.height - b.r.width * b.r.height
         })
       if (hits.length === 0) return null
       const r = hits[0].r
       return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) })
     })()`,
  )
  if (!position) return false
  const { x, y } = JSON.parse(position)
  await clickAtFn(session, x, y)
  return true
}

/**
 * Open the browser pane in a specific window and optionally load a URL.
 *
 * A view restored from a previous process shows a stale address bar plus a
 * "Restore page" screen and has no webview yet; typing into that bar drives
 * another view's webview. The restore affordance is trusted-clicked first so
 * this view spawns its own pane, and the call waits until that view's bar is
 * live before typing.
 *
 * @param windowPage - CDP page target of the window that should host the pane.
 * @param url - optional URL to load.
 * @param timeoutMs - how long to wait for the pane's address bar to appear.
 * @param deps - injectable `connect`/`evaluate`/`clickAt`/`pressKey`/`sleep` (tests).
 */
export async function openPaneInWindow(windowPage, url, timeoutMs = 8000, deps = {}) {
  const connectFn = deps.connect ?? connect
  const evaluateFn = deps.evaluate ?? evaluate
  const clickAtFn = deps.clickAt ?? clickAt
  const pressKeyFn = deps.pressKey ?? pressKey
  const sleepFn = deps.sleep ?? sleep
  const labelDeps = { evaluate: evaluateFn, clickAt: clickAtFn }

  const session = await connectFn(windowPage)
  try {
    let bar = await evaluateFn(session, ADDRESS_BAR)
    if (bar !== 'address-bar') {
      // Reliable path: reveal the right sidebar, then choose its Browser entry.
      await clickLabel(session, '^Open right sidebar$', labelDeps)
      await sleepFn(400)
      await clickLabel(session, 'Browse web pages', labelDeps)
      const deadline = Date.now() + timeoutMs
      while (bar !== 'address-bar' && Date.now() < deadline) {
        await sleepFn(300)
        bar = await evaluateFn(session, ADDRESS_BAR)
      }
    }
    if (bar !== 'address-bar') throw new Error('the window did not reveal a browser pane address bar')

    if ((await evaluateFn(session, RESTORE_SCREEN)) === 'restoring') {
      const clicked = await clickLabel(session, '^Restore page$', labelDeps)
      if (!clicked) throw new Error('the restored browser pane exposes no clickable Restore page button')
      // Poll until this view's own pane replaces the restore screen.
      const deadline = Date.now() + timeoutMs
      let live = false
      while (Date.now() < deadline) {
        await sleepFn(300)
        const stillRestoring = (await evaluateFn(session, RESTORE_SCREEN)) === 'restoring'
        if (!stillRestoring && (await evaluateFn(session, ADDRESS_BAR)) === 'address-bar') {
          live = true
          break
        }
      }
      if (!live) throw new Error('the restored browser pane did not finish restoring')
    }

    if (url) {
      const focused = await evaluateFn(
        session,
        `(() => {
           const input = ${VISIBLE_ADDRESS_BAR}
           if (!input) return null
           input.focus(); input.select(); return 'focused'
         })()`,
      )
      if (focused !== 'focused') throw new Error('the browser pane exposes no address bar')
      await session.send('Input.insertText', { text: url })
      await pressKeyFn(session, { key: 'Enter', code: 'Enter', virtualKeyCode: 13, text: '\r' })
    }
  } finally {
    session.close()
  }

  return { windowTargetId: windowPage.id, url: url ?? null }
}
