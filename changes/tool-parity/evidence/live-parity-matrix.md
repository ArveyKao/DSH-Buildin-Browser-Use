# Live parity verification matrix — goal_fff1f267 c5

Run: 2026-12-01, against the running DSH Desktop 0.2.2-rc.5 (Chrome/152.0.7977.130),
CDP endpoint `http://127.0.0.1:9222`. Harness: `.agent/scratch/live-primitive-matrix.mjs`
drives the REAL product primitives (`lib/cdp.js`, `lib/ops.js`, `lib/events.js`,
`lib/clipboard.js`) over a live CDP session. Raw receipt: `live-parity-matrix.json`.

## Method and safety

`Target.createTarget` is **not supported** on this DSH build, and at run time the
caller window had **no visible browser pane** (the right sidebar showed a document
preview; all three browser address bars were hidden, width 0). The product
`browser_open` shell path could not reveal a pane in that UI state. To verify
without touching the user's editable Feishu wiki doc, the harness drove the
**public `open.feishu.cn` landing-page webview** (`F7CD0A9E…`): navigated it to a
throwaway local rich-editor test page (`http://127.0.0.1:8765/parity-test-page.html`),
exercised the primitives, then navigated it **back** to `https://open.feishu.cn/`
(`restore.ok: true`). The editable doc pane was never attached or modified.

## Live-proven on the real build

| Capability | Primitive | Live result |
| --- | --- | --- |
| File upload (c4) | `DOM.getDocument` → `DOM.querySelector` → `DOM.setFileInputFiles` | `#fileout` = `files:1` — the change event fired with the attached file |
| Console capture (c3) | `PaneEvents` ring buffer (`Runtime.enable`/`Log.enable`) | buffered `parity-page-loaded` from the page |
| Hover affordance (c1/#5) | `hoverAt` (`Input.dispatchMouseEvent` mouseMoved) | `#hoverbtn` became found **after** hovering `#row` (CSS `:hover` revealed it) |
| Navigation / evaluate | `Page.navigate`, `Runtime.evaluate` | loaded test page, read DOM, restored original URL |
| Focus activation (c2) | `activateApp` (`open -a`) | `document.hasFocus()` true (see also `probe-clipboard-focus.json`) |
| Clipboard write (c2) | `setClipboard` (`pbcopy`) | OS clipboard set (see `capability-probe.md`) |

These confirm the DOM/event/clipboard/focus layers work live on this build, matching
the 222 unit tests that assert the exact CDP calls each tool body issues.

## Limitation found: trusted button/key input needs the genuinely-visible pane

On the backgrounded `open.feishu.cn` webview, trusted **click** (`mousePressed`/
`mouseReleased`), `Input.insertText` and `Input.dispatchKeyEvent` did **not** fire
page handlers (`#hoverout` stayed empty, editor text stayed `seed`, `#logbtn`
produced no console marker, `#delaybtn` never created `#late`), even after
`Target.activateTarget`, `Emulation.setFocusEmulationEnabled`,
`Page.setWebLifecycleState: active`, with `document.visibilityState: visible` and
`document.hasFocus(): true`. Hover (mouseMoved) and DOM commands still worked.

Conclusion: DSH routes trusted button/key input only to the webview its shell is
**actually displaying** in the browser sidebar. CDP `Target.activateTarget` does not
control the DSH sidebar, so a background webview receives hover/DOM/events but not
click/key input. The product tools resolve the caller's **visible** pane precisely
for this reason; the full trusted-input rich-editor scenario (hover→click→edit,
clipboard paste read-back, dialog accept, wait) must run on that visible pane.

## Remaining step for full c5 live proof

Reveal the built-in Browser pane in the DSH window (so a browser address bar is
visible and its webview is the displayed foreground pane), load the test page there,
and re-run the matrix. The product `browser_open` opener currently expects the
`Open right sidebar` / `Browse web pages` shell labels, which do not match a window
whose sidebar is already open on a document-preview tab — revealing the pane in that
state needs either the user switching the sidebar to Browser, or an opener update to
handle the tabbed-sidebar UI (a separate, scoped change).