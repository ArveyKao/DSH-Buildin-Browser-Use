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
 * @param text - text to place on the clipboard.
 * @param deps - injectable `spawn` (tests).
 */
export function setClipboard(text, deps = {}) {
  const spawnFn = deps.spawn ?? spawn
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnFn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] })
    } catch (error) {
      reject(new Error(`could not run pbcopy: ${describe(error)}`))
      return
    }
    child.once('error', (error) => reject(new Error(`could not run pbcopy: ${describe(error)}`)))
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(signal ? `pbcopy was terminated by ${signal}` : `pbcopy exited with code ${code}`))
    })
    // A spawn failure surfaces on stdin too; without a listener it would be an
    // unhandled 'error' event and crash the host process.
    child.stdin.on?.('error', () => {})
    child.stdin.write(String(text))
    child.stdin.end()
  })
}

/**
 * Paste the system clipboard into the focused element with a trusted Cmd+V.
 *
 * No `text` field is sent: a text-carrying key event would insert a literal
 * "v" instead of running the browser's paste shortcut.
 *
 * @param session - CDP session of the focused pane.
 */
export async function pasteShortcut(session) {
  await pressKey(session, { key: 'v', code: 'KeyV', virtualKeyCode: 86, modifiers: 4 })
}
