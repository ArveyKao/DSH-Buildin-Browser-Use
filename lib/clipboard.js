/**
 * OS-level window activation and clipboard bridge for the DSH built-in pane.
 *
 * The CDP build this plugin drives cannot wake its own window and denies the
 * async Clipboard API even when focused and granted, so both halves go through
 * macOS system facilities: `open -a` activates the app window and `pbcopy`
 * sets the system clipboard. A paste is then a trusted Cmd+V key event in the
 * pane, which the browser turns into its own paste pipeline.
 */

import { spawn } from 'node:child_process'

import { pressKey } from './cdp.js'

/** Human-readable text for a spawn error, which is not always an Error. */
const describe = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Activate the DSH Desktop window so its panes report `document.hasFocus()`.
 *
 * `Page.bringToFront` returns ok without activating the OS window on this
 * build, so the app is raised through the platform opener instead.
 *
 * @param deps - injectable `spawn` (tests).
 */
export function activateApp(deps = {}) {
  const spawnFn = deps.spawn ?? spawn
  return new Promise((resolve, reject) => {
    const child = spawnFn('open', ['-a', 'DeepSeek Harness'], { stdio: 'ignore', detached: true })
    child.once('error', (error) => {
      reject(new Error(`could not activate DeepSeek Harness: ${describe(error)}`))
    })
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

/**
 * Put text on the system clipboard through `pbcopy`.
 *
 * The async Clipboard API is denied on this build even when focused and
 * granted, so the system clipboard is the only writable bridge.
 *
 * A hung `pbcopy` would otherwise wedge the calling tool, so the operation is
 * bounded: past `timeoutMs` the child is killed and the promise rejects.
 *
 * @param text - text to place on the clipboard.
 * @param deps - injectable `spawn` (tests) and `timeoutMs` (default 5000).
 */
export function setClipboard(text, deps = {}) {
  const spawnFn = deps.spawn ?? spawn
  const timeoutMs = deps.timeoutMs ?? 5000
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnFn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] })
    } catch (error) {
      reject(new Error(`could not run pbcopy: ${describe(error)}`))
      return
    }

    let settled = false
    let timer
    // Settle exactly once so a late 'exit' after the timeout cannot double-fire,
    // and clear the timer so a fast child never leaks it.
    const finish = (settle) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settle()
    }

    timer = setTimeout(() => {
      finish(() => {
        try {
          child.kill?.()
        } catch {
          // Ignore: the timeout rejection is the outcome regardless.
        }
        reject(new Error(`pbcopy did not finish within ${timeoutMs}ms`))
      })
    }, timeoutMs)

    child.once('error', (error) => finish(() => {
      reject(new Error(`could not run pbcopy: ${describe(error)}`))
    }))
    child.once('exit', (code, signal) => finish(() => {
      if (code === 0) resolve()
      else reject(new Error(signal ? `pbcopy was terminated by ${signal}` : `pbcopy exited with code ${code}`))
    }))
    // A spawn failure surfaces on stdin too; without a listener it would be an
    // unhandled 'error' event and crash the host process. It must not be taken
    // as the outcome — the child's own 'error'/'exit' settles the promise.
    child.stdin.on?.('error', () => {})
    child.stdin.write(String(text))
    child.stdin.end()
  })
}

/**
 * Paste the system clipboard into the focused element with a trusted Cmd+V.
 *
 * No `text` field is sent: a text-carrying key event would insert a literal
 * "v" instead of running the browser's paste shortcut. The keyDown also carries
 * `commands: ['paste']`: a bare Meta+V key event does not run the browser's
 * paste editing command on this build, so the explicit command is what actually
 * inserts the clipboard (a live probe went seed -> seedXY only once it was set).
 *
 * @param session - CDP session of the focused pane.
 */
export async function pasteShortcut(session) {
  await pressKey(session, { key: 'v', code: 'KeyV', virtualKeyCode: 86, modifiers: 4, commands: ['paste'] })
}
