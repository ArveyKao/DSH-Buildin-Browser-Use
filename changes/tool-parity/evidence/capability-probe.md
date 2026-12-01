# Live capability probe — tool parity (goal_fff1f267), owner, 2026-12-01

DSH 0.2.2-rc.5, CDP up on 9222 (pid 72444). Probes ran on the SHELL page target
(dsh-app://) only; no user pane was driven. Receipts: probe-capabilities.json,
probe-clipboard-focus.json.

## Confirmed feasible

- **Network/Runtime/Page/DOM domains enable and deliver events.** Observed:
  Runtime.consoleAPICalled, Network.requestWillBeSent / responseReceived /
  dataReceived / loadingFinished / loadingFailed (+ExtraInfo). → c3 console /
  network / dialog capture is feasible via a per-pane session event buffer.
- **Window activation via `open -a "DeepSeek Harness"`**: document.hasFocus()
  flips false→true. → browser_focus uses a spawned `open -a` (the plugin already
  spawns `open` for openInSystemBrowser; same mechanism, no accessibility grant).
- **macOS `pbcopy`/`pbpaste`** round-trip works (/usr/bin). → clipboard bridge
  sets the SYSTEM clipboard via pbcopy, no browser permission needed.

## Confirmed blocked / surprising (design around these)

- **Page.bringToFront does NOT activate the OS window** — returns ok but
  document.hasFocus() stays false. Do not use it for browser_focus.
- **Browser.grantPermissions recognizes ONLY `clipboardReadWrite`** on this build;
  `clipboard-read`, `clipboard-write`, `clipboard-sanitized-write` all return
  "Unknown permission type" (-32602).
- **Async navigator.clipboard.writeText is DENIED even when focused + granted
  clipboardReadWrite** ("Write permission denied"). → do NOT build the bridge on
  the async Clipboard API. Use pbcopy (set) + trusted Cmd+V (paste) instead.

## Design consequences

- c2 browser_focus = spawn `open -a`; clipboard_set = spawn pbcopy; paste =
  trusted Input.dispatchKeyEvent Meta+V on the focused pane (verify render live
  in c5). Rich HTML paste flavor is a stretch; plain-text trusted paste already
  fixes issue #4's data damage (Slate splits blocks on paste).
- c3 CdpSession must gain event subscription (it currently ignores messages
  without a numeric id) + a per-pane ring buffer kept alive between calls.
- c4 DOM.enable works → DOM.setFileInputFiles feasible; Page.enable works →
  javascriptDialogOpening feasible. close path needs live investigation.