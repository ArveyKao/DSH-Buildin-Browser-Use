# DSH-buildin-browser-use

A DSH Desktop (DeepSeek Harness) plugin bundle that, once armed, gives the agent
tools to drive DSH's built-in browser pane over the Chrome DevTools Protocol (CDP).

DSH keeps one browser pane **per session view**. The plugin drives the pane that
is VISIBLE in the calling Session's own view: it matches the window's visible
address-bar URL against that window's webview targets, and when several show the
same URL only the one whose frame capture completes is chosen (hidden panes never
complete). `browser_open` / `browser_navigate` load the URL through that visible
bar. Other sessions' webviews (alive but hidden) are never driven. A view restored from a previous
process shows a "Restore page" screen with a stale bar and no pane of its own;
the plugin restores it before loading. Cookie snapshot files stay per workspace.

## Why CDP

DSH's built-in browser is a main-process `WebContentsView` (`webviewTag: false`,
no Host→Client RPC), unreachable from in-process code. Launching DSH with
`--remote-debugging-port=9222` publishes its web contents as CDP targets, which
the plugin attaches to. The installed app is not modified.

The plugin is a native Host cordis bundle (`index.js` + `lib/`), not an MCP
server: only a Host tool sees the calling Session (`exec.agent.session`) and can
therefore map it to the pane visible in its own view.

## Per-session-view pane model

- **Every view has its own pane.** DSH mounts a pane UI per session view; the
  view the user is looking at shows its address bar at full width, hidden views'
  bars report `width` 0. All pane webviews parent to the same window page target.
- **Selection is by the visible address bar.** Each window's shell page stores
  the displayed Session id in `localStorage['dsh.sessions.current']`; the plugin
  reads that (one evaluate per window) together with the visible address bar's
  value and whether a "Restore page" affordance is mounted. The caller's window
  decides which view belongs to the caller, and the bar URL is normalized and
  matched against every webview in that window. There is no first-webview
  fallback: an unmatched bar means no visible pane yet. When 2+ webviews match,
  each is probed in parallel with a 1×1 `Page.captureScreenshot` bounded at
  ~2.5s, and only the one whose capture completes is the rendered pane.
  Window-title matching is only a fallback when no window yields a session id.
- **Restore screens report no pane.** A view whose pane was loaded in a previous
  DSH process reopens on a "Previously opened / <title> / Restore page" screen:
  its address bar is mounted and pre-filled with the OLD URL, but the view has
  no webview target yet. That stale bar identifies no live pane of this view, so
  it is never matched to another view's webview — not even when both URLs are
  identical. `browser_open` / `browser_navigate` trusted-click "Restore page"
  first, wait for this view's own pane, then load the requested URL through the
  now-live bar.
- **Switching sessions switches the visible pane.** There is no handover of one
  shared page: the newly displayed view's own bar and webview become the target,
  and the previous view's webview is left alone.
- **Pane spawn rule.** DSH creates a pane's `webview` target only after an
  HTTP(S) URL loads in its address bar (a restored view spawns its pane when
  "Restore page" is clicked). So a view with no pane must first call
  `browser_open` or `browser_navigate` *with* a URL, which types into the visible
  bar and spawns the webview; every other tool needs an already-open visible pane
  and fails fast otherwise. After opening, the plugin returns the webview with a
  fresh target id (the visible view's spawned pane, including a restore-spawned
  one), or, when no new target appears, an existing view whose URL the bar
  changed. A hidden view that already showed that URL is never taken.
- **Explicit `targetId` must be the caller's own pane.** An unknown id, a non-pane
  target, or another webview (even in the same window) is refused.
- **Identical URLs are disambiguated by capture completion.** Two or more views
  showing the exact same URL match the bar equally, so each candidate gets a 1×1 PNG
  `Page.captureScreenshot` probe bounded at ~2.5s, run in parallel. A hidden pane
  never completes a capture; the rendered pane does once its DSH window is in
  front/active. Exactly one completer is driven. Zero completers (for example,
  the window is not in front) or several leave the visible pane unidentified and
  the call fails with a clear "bring this session's DSH window to the front and
  retry" message — never a first-match guess. A sole URL match is used unprobed.
  Restore screens are the exception: their stale bar never identifies a live
  pane and is never probed. Open-path polling skips the probe (`probe: false`)
  because it identifies the spawned webview by target events, so the ~2.5s cost
  applies to pane reads and clicks in the ambiguous case, not to every open poll.
- **Not displayed, no pane.** A Session shown in no open window gets a clear
  error: switch to it in a DSH window first.
- **Screenshots are bounded.** `Page.captureScreenshot` never completes on a
  hidden webview — the same property selection relies on — so `browser_screenshot`
  fails after 15s with an explicit "pane may be hidden" error instead of hanging
  the turn.

## Cookie persistence

The browser's cookie jar is in memory and shared by the app (DSH behavior), so
logins end at every restart. After each successful call the plugin snapshots the
jar (`Network.getAllCookies`) to `~/.dsh/browser-state/<workspace-hash>.json`
(mode `0600`) for the **calling** workspace, and re-injects that workspace's
cookies (`Network.setCookies`) on the first call after a restart. Files stay per
workspace and are never merged; each captures the app-wide jar's state at that
workspace's calls. Restore happens once per workspace per process; a failed
restore is retried on the next call.

The HTTP cache stays in memory and does not survive restarts — cookies only.

## Tools

| Tool | Purpose |
|---|---|
| `browser_status` | Report backend availability, endpoint and `Browser` identity, or a structured failure (`code`, `reason`, `remedy`); read-only — never restores cookies, opens a pane or navigates |
| `browser_targets` | List windows, the Session each shows, each window's visible pane URL and webview count, and every CDP target |
| `browser_scope_probe` | Same mapping plus the pane visible in the caller's view and why it was chosen |
| `browser_open` | Open the pane visible in this session's view, optionally loading a URL (the URL is required when no visible pane exists yet); a restore screen is restored first |
| `browser_attach` | Report the pane visible in this session's view, without navigating |
| `browser_navigate` | Load a URL in the visible pane; hands an unreachable host to your default browser |
| `browser_open_external` | Open a URL in your own default browser; nothing is automated there |
| `browser_snapshot` | Read URL, title, visible text, links and form fields |
| `browser_click` | Trusted-click the first element matching a CSS selector: scroll it to center, then dispatch real mouse press/release so `isTrusted` handlers fire (not a synthetic `el.click()`) |
| `browser_hover` | Park a trusted mouse over the first element matching a CSS selector, so hover styles and `mouseover` handlers render their affordances |
| `browser_drag` | Trusted-drag from `fromSelector` to `toSelector`: press the first element, move in steps, then release on the second |
| `browser_type` | Enter text into the first element matching a CSS selector, optionally pressing Enter. `insertMode` `fill` (default) sets the value directly; `type` inserts through the trusted input pipeline (`Input.insertText`) for rich editors. Fill on a non-plain input warns that it may append rather than replace |
| `browser_key` | Press a trusted key, optionally with modifiers. Key names: Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, a-z, 0-9, F1–F12; modifiers Alt/Control/Meta/Shift. Single characters insert their text unless a shortcut modifier is held; optional `text` overrides it |
| `browser_evaluate` | Evaluate JavaScript in the page and return its value |
| `browser_screenshot` | Save a PNG under `~/.dsh/browser-state/shots` (or an absolute `filePath`); times out after 15s if the pane is hidden |
| `browser_focus` | Activate the DSH window hosting the visible pane through the platform opener, then report whether that pane has document focus |
| `browser_clipboard_set` | Put text on the system clipboard through `pbcopy` for a later `browser_paste`; the async Clipboard API is unavailable in this build |
| `browser_paste` | Activate the DSH window, then send a trusted Cmd+V into the pane's focused element; the keyDown also carries the CDP `paste` command, which is what actually runs the browser's paste pipeline (a bare Cmd+V does not); reports when the window did not focus, so the paste may not land |
| `browser_console` | Report console messages and log entries buffered for the pane, oldest first; optional `limit` returns only the newest entries |
| `browser_network` | Report network requests buffered for the pane with status, MIME type and failures, oldest first; optional `limit` returns only the newest entries |
| `browser_dialog` | Accept (default) or dismiss a pending JavaScript dialog (alert/confirm/prompt/beforeunload), with optional `promptText`; reports when none is pending |
| `browser_wait` | Wait until a CSS selector exists or the body text contains a string, then report which condition matched; throws after `timeoutMs` (default 10000) |
| `browser_upload` | Attach absolute local file paths to the file INPUT matching a selector through `DOM.setFileInputFiles`; file contents are never read |
| `browser_close` | Close only the pane visible in the caller's view and report the closed target id; an ambiguous, missing or foreign pane is refused, never guessed |

Pane tools default to the pane visible in the calling Session's view. Where a
tool takes an optional `targetId`, it must name that same pane; an unknown id, a
non-pane target, or any other webview is rejected with an error.

### Focus and clipboard (live-probed constraints)

On this DSH build (0.2.2-rc.5) the pane cannot wake its own window: `Page.bringToFront`
returns ok but `document.hasFocus()` stays false. It also denies the async
Clipboard API (`navigator.clipboard.write` fails with `NotAllowedError` /
`Write permission denied`, and `Browser.grantPermissions` recognizes only
`clipboardReadWrite`). `browser_focus` therefore raises the window through the
macOS opener (`open -a`) before reporting focus, and the clipboard bridge is
`browser_clipboard_set` (`pbcopy`) plus a trusted Cmd+V from `browser_paste`,
rather than the browser API. The Cmd+V keyDown also carries the CDP
`commands: ['paste']` field, because a bare Meta+V key event does not run the
browser's paste editing command on this build — without it the clipboard is set
(`pbpaste` reads it back) but nothing is inserted. Both are macOS facilities.
Probe details:
[changes/tool-parity/evidence/capability-probe.md](changes/tool-parity/evidence/capability-probe.md).

## Backend status and CDP enablement

`browser_status` reports whether the CDP backend is reachable and
identity-verified, without touching any page. Call it first when a browser tool
fails, to tell an absent backend from a page problem.

- Available: `{ "available": true, "endpoint": "http://127.0.0.1:9222", "identity": "Chrome/…" }`.
- Unavailable: `{ "available": false, "endpoint": …, "code": …, "reason": …, "remedy": … }`.
  `code` is `browser_backend_unavailable` (nothing answered on the probed ports)
  or `browser_endpoint_mismatch` (an explicit endpoint answered but it is
  another app, not DSH Desktop); `reason` is the resolver's detail; `remedy`
  carries the literal relaunch command, the
  `curl -s http://127.0.0.1:9222/json/version` self-check, and a pointer to
  `scripts/launch-dsh-cdp.sh`.

It never restores or persists cookies, opens a pane or navigates.

### Endpoint resolution

The resolver tries, in order: `config.cdpEndpoint` (from the bundle patch), then
the `DSH_CDP_ENDPOINT` environment variable, then a scan of ports 9222–9232.
Every candidate is identity-verified before it is used — `GET /json/version`
must report a Chrome/Electron `Browser`, and `GET /json/list` must contain a page
target DSH owns (a `dsh-app://` URL or a ` — DeepSeek Harness` title). A foreign
Chromium endpoint is never returned.

### The maintained launcher

A normal DSH relaunch drops `--remote-debugging-port`, so the browser tools fail
until it is restarted with the flag. `scripts/launch-dsh-cdp.sh` is the
maintained remedy (macOS builtins only, no dependencies):

- If CDP is already up on the port and identity-valid, it prints "already
  running" and exits 0 — it never restarts a working instance.
- Otherwise it quits DSH gracefully, waits (bounded ~15s) for the process to
  exit, relaunches with `--remote-debugging-port=9222`, then polls
  `/json/version` (bounded ~30s). Only once the endpoint is identity-verified
  does it bring the app forward with `open -a`, which just activates the
  already-running flagged instance (no second instance, no singleton race). It
  fails loudly with the log path if the flag did not take effect and never
  force-kills.
- `--dry-run` prints every action without executing any; `--port N` overrides
  the default 9222 consistently in the launch flag and the checks.

## Arming

1. Link this directory into the DSH desktop profile as
   `@local/dsh-workspace-browser` (for example, a dependency entry in
   `~/.dsh/profiles/desktop/package.json`). Nothing to install — zero npm
   dependencies.
2. The package declares `dsh.bundle.patch` → `cordis.patch.yml`; that patch
   inserts the plugin with id `workspace-browser` and `config.cdpEndpoint`
   (`http://127.0.0.1:9222` by default).
3. (Re)launch DSH with CDP enabled through the maintained launcher,
   `scripts/launch-dsh-cdp.sh` (it refuses to restart a working instance and
   verifies the endpoint), or run the same binary yourself with
   `--remote-debugging-port=9222`:

   ```
   "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --remote-debugging-port=9222
   ```

4. `browser_status` reports the backend and its `Browser` identity; the
   `browser_*` tools then work. Confirm manually with
   `curl -s http://127.0.0.1:9222/json/version`.

Disarm by removing the patch entry and restarting DSH. Full steps, selection
order and failure behavior: [docs/DETAIL.md](docs/DETAIL.md).

## Requirements

- DSH Desktop 0.2.2-rc.5 (tested) with its built-in browser, launched with CDP.
- Node.js >= 22 for the check commands. Plain ESM, zero npm dependencies.

## Limits

- Signing in is your job: no SSO or scan-code automation. Sign in once in the
  pane and cookies persist across restarts.
- The CDP port is loopback-only but exposes every web content to local
  processes — a developer-machine setting, not a shared-host one.
- Each session drives the pane visible in its own view; other views' webviews are
  never touched. Calls within the same view are not locked against each other.
- Two or more views showing the identical URL are told apart by capture
  completion, not by URL: each candidate gets a 1×1 screenshot bounded at ~2.5s,
  so such a call can take ~2.5s. Zero or several completers fail with a clear
  error — keep this session's DSH window in front when two views share a URL. A
  restore screen's stale bar never matches.
- No HTTP-cache persistence and no pane mirroring. The cookie jar itself is
  app-wide; only the snapshot files stay per workspace.
- Pane tools other than `browser_open` / `browser_navigate` need a visible pane.
- `browser_focus`, `browser_clipboard_set` and `browser_paste` rely on macOS
  window activation (`open -a`) and `pbcopy`; they are macOS-only.
- DSH auto-dismisses JavaScript dialogs before CDP can handle them, so
  `browser_dialog` detects and reports a pending dialog but the app has usually
  already dismissed it (live-confirmed: accepting on the opening event still
  returns "No dialog is showing" and the page sees `dismissed`).
- A hidden pane cannot be screenshotted: the capture fails after 15s and asks you
  to switch to that session.

## Development

```
node --check index.js && for f in lib/*.js; do node --check "$f"; done
node --test
```

`node --test` runs the unit tests for per-view pane selection, visible-bar URL
matching, capture-completion disambiguation of identical URLs (probe bounds,
parallelism, session closure, clear pane errors), restore-screen detection (shell
read and opener), the screenshot timeout and cookie state (no browser, no
network), plus `browser_status` (available/unavailable, no cookie or pane side
effects) and `scripts/launch-dsh-cdp.sh` (`bash -n` and `--dry-run`).

## License

MIT — see [LICENSE](LICENSE).
