# Live parity verification matrix — goal_fff1f267 c5

Run: 2026-12-01, against the running DSH Desktop 0.2.2-rc.5 (Chrome/152.0.7977.130),
CDP endpoint `http://127.0.0.1:9222`. Harness `.agent/scratch/live-parity-matrix.mjs`
runs the REAL product tool bodies (`createTools` from `index.js`); only the cordis
registration ctx is mocked, so endpoint resolution, scope/pane selection, cookie
persistence and every CDP call are production paths. Raw receipt:
`live-parity-full.json`.

## Getting a visible pane (the precondition)

Trusted button/key input routes only to the webview DSH is **actually displaying**.
`Target.createTarget` is unsupported on this build, and the caller window's right
sidebar was on a document-preview tab with no visible browser pane. The pane was
revealed by trusted-clicking the sidebar's visible **"Browser / Browse web pages"**
button (`.agent/scratch/click-browser-entry.mjs`), which exposed a visible address
bar; `browser_open` then loaded the throwaway local rich-editor test page
(`http://127.0.0.1:8765/parity-test-page.html`) into a fresh pane
(`D62690679F448B1D0A2DD94D0CF74EDD`). The user's editable Feishu wiki doc was never
attached or modified. `browser_close` closed exactly that test pane.

## Full matrix — live-proven on the visible pane

| Capability | Tool | Live result |
| --- | --- | --- |
| Open + wait | `browser_open`, `browser_wait` | test page loaded; `Wait: selector ready` |
| Hover affordance (#5) | `browser_hover` + `browser_click` | `#hoverout` = **`hover-clicked`** (hover revealed the hidden button, click fired it) |
| Rich-editor typing (#4) | `browser_type` insertMode `type` | editor `seed` → **`seed typed`**; `input` event fired (`input:seed typed`) |
| Trusted key | `browser_key` | `z` inserted (`seed typedz`) |
| Fill mode | `browser_type` insertMode `fill` | plain input value = **`filled`** |
| Drag | `browser_drag` | `#dragout` = **`dropped`** (HTML5 DnD fired on the visible pane) |
| File upload (c4) | `browser_upload` | `#fileout` = **`files:1`** |
| Console capture (c3) | `browser_console` | buffered `parity-page-loaded`, `parity-console-marker`, and the 404 resource error |
| Network capture (c3) | `browser_network` | `GET /parity-fetch-marker` status 404 captured |
| Wait (c3) | `browser_wait` | `#late` appeared → `late-marker`, `Wait: selector ready` |
| Dialog detect (c3) | `browser_dialog` | detected `confirm "parity-confirm"` |
| Caller-scoped close (c4) | `browser_close` | `Closed pane D62690679F448B1D0A2DD94D0CF74EDD` (the test pane, never another) |
| Focus (c2) | `browser_focus` | `Focus: focused` (`open -a`) |
| Clipboard write (c2) | `browser_clipboard_set` | OS clipboard set; `pbpaste` reads it back |

Cookie persistence reported `persisted: 26` on every pane call (production path).

## Two findings (live-confirmed)

1. **Paste needs the CDP `paste` command — FIXED and live-verified.** A trusted
   Cmd+V keyDown *without* `commands` did not insert into the focused editor
   (clipboard set, `pbpaste` confirmed, but editor unchanged). Adding
   `commands: ['paste']` to the keyDown made it land
   (`.agent/scratch/paste-hypothesis.mjs`: `seed` → `seedXY`). The fix shipped:
   `pressKey` forwards an optional `commands` array (keyDown only);
   `pasteShortcut` passes `['paste']`. Re-verified through the product
   `browser_paste` tool: editor `seedAB` → `seedABCD` / `seedABMCD` with the `input`
   event firing (`live-paste-fixed.json`). 224 unit tests green.

2. **DSH auto-dismisses JavaScript dialogs.** Accepting on the
   `Page.javascriptDialogOpening` event still returns `No dialog is showing
   (-32602)` and the page records `dismissed`
   (`.agent/scratch/dialog-hypothesis.mjs`). The app dismisses the dialog before CDP
   can handle it, so `browser_dialog` detects/reports dialogs but cannot override the
   app's auto-dismiss. Documented as a build limitation; the existing
   "No dialog is showing → handled" path covers it gracefully.

## Background-pane contrast (earlier attempt)

On a backgrounded webview (`open.feishu.cn`, restored afterward), hover/DOM/events
worked but trusted click/key/insertText did not fire handlers even with
`Target.activateTarget` + `Emulation.setFocusEmulationEnabled` +
`Page.setWebLifecycleState: active` (`live-parity-matrix.json`). This is why the
product tools resolve the caller's genuinely-visible pane.