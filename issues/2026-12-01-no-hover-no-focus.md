# 5. No hover tool and no way to focus/activate the pane

**Severity**: medium
**Where**: tool surface in `index.js`

## Problem 1 — hover

Many editors only reveal affordances on `mouseover` (Feishu: the block handle on the left gutter,
which opens a menu containing 删除/复制/上移). The tool surface has `browser_click` only: it moves the
mouse to an element and clicks it, but there is no way to park the cursor over an element and let
the hover state render.

I tried to synthesise it from the page side — `element.dispatchEvent(new MouseEvent('mouseover'))`
plus `mousemove` — and the React tree did not render the handle (`.menu-trigger` stayed absent). So a
stuck block cannot be removed through the UI from an agent.

**Proposal**: add `browser_hover(selector)` (Playwright `locator.hover()`); it is the natural
companion to `browser_click` and would make menu-driven UIs scriptable.

## Problem 2 — focus / activation

`document.hasFocus()` is `false` whenever the DSH window is not the OS-active window. That is the
normal case when the human drives the session from the Web GUI: the desktop window sits in the
background while the pane keeps its CDP target.

Consequences observed:
- `navigator.clipboard.write` throws `NotAllowedError: Document is not focused`.
- `window.focus()` and `element.focus()` from `browser_evaluate` do not change it (DOM focus ≠
  window activation).

**Proposal**: add `browser_focus()` that activates the DSH window (Electron `BrowserWindow.focus()` /
`webContents.focus()`), or expose a session option that keeps the hosting window active while a
browser tool call is in flight. Document the limitation otherwise — right now the failure looks like
a permissions problem, not a focus problem, which sends an agent down the wrong path.

## Done when

- A block can be deleted through the UI by an agent: `browser_hover` the gutter → `browser_click` the
  handle → `browser_click` 删除.
- Clipboard writes succeed while the human is using the Web GUI: `browser_focus` + clipboard write,
  verified by reading the clipboard back.
