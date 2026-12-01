# 4. No key-press or paste capability, and DOM edits silently半生效

**Severity**: high (it produced data damage on a shared document)
**Observed**: 2026-12-01, DSH Desktop 0.2.2-rc.5, CDP connected (`browser_status` → available)
**Where**: tool surface in `index.js` — `browser_type` is the only input primitive

## What the tool surface offers

`browser_click`, `browser_type` (Playwright `fill` + optional Enter), `browser_evaluate`,
`browser_navigate`, `browser_snapshot`, `browser_screenshot`, `browser_status`, `browser_targets`,
`browser_scope_probe`. There is **no key-press tool** (no `Cmd+V`, no `Enter` as a first-class
action) and no clipboard bridge.

## What that means on a real editor (Feishu docs, Slate-based)

1. `browser_type` is `fill`: it appends to the Slate model instead of replacing the block, and it
   cannot create a new block (no paragraph split).
2. `document.execCommand('insertText')` inside `browser_evaluate` **does** reach the model, but
   `insertParagraph`, `insertHTML`, `delete`, `undo` and synthetic `beforeinput` do **not** — so text
   can be inserted but never split, removed, or undone.
3. Synthetic `paste` events with a `DataTransfer` are ignored.
4. `navigator.clipboard.write` is refused with `NotAllowedError: Document is not focused` — the
   pane's `document.hasFocus()` is `false` whenever the DSH window is not the OS-active window
   (e.g. the user drives the session from the Web GUI at `http://127.0.0.1:<port>`).

## Consequence observed

Attempts to append a report left the shared document with:
- a corrupted document title (`存储桶流量分析` + a junk second line),
- a trailing block containing probe strings,
- and **no** useful content, because every path that could have written it cleanly was unavailable.

Several of the intermediate edits looked correct in the DOM and reverted on reload, which made the
damage hard to notice until after the fact.

## Proposal

1. **Add a key-event tool** (`browser_key` with `key`/`modifiers`), or extend `browser_type` with a
   `submit`/`insertMode: 'type' | 'fill'` option that sends real `InsertText` keystrokes. Typing
   character-by-character through CDP is what makes Slate/ProseMirror/Lexical editors behave.
2. **Add a clipboard bridge**: `browser_clipboard_set({html, text})` implemented via CDP
   `Browser.grantPermissions` + `Runtime.evaluate` on a focused document, plus a `browser_paste`
   action that sends `Cmd+V`. A trusted paste is the single most reliable way to move rich content
   into a web editor.
3. **Report persistence separately from insertion.** For editors that echo to a backend, expose a
   way to confirm the document's saved state (e.g. re-read after a short delay) so an agent does not
   report success on a DOM-only change.
4. **Guard destructive paths.** `browser_type` on an element that is *not* a plain input should
   warn that `fill` semantics may append rather than replace — that single sentence would have
   stopped this incident.
