# Native-CDP feasibility probe — goal_d7675426 c1

Run: 2026-12-02, DSH Desktop 0.2.2-rc.5. Receipt: `host-probe-normal-start.json`
(plugin `browser_host_probe` report written at apply time on a NORMAL DSH start with
`DSH_HOST_PROBE=1`, no `--remote-debugging-port`).

## Result: the native webContents.debugger path is INFEASIBLE

```
importElectron: "ok"
host.processType: null              (process.type undefined → plain Node, not Electron)
host.electronKeys: ["default","module.exports"]   (the electron NPM STUB: a path string)
host.hasApp / hasBrowserWindow / hasWebContents / hasIpcMain / hasIpcRenderer: all false
host.pid: 62720                     (a separate process from the Electron main app)
webContents.present: false
```

## Why (architecture, from app.asar /lib/main.js)

DSH spawns the cordis plugin Host as a **separate plain-Node child process**:
`spawn(this.node, ["--expose-internals", ".../dsh-desktop-host/lib/index.js", ...],
{ stdio: ["ignore","pipe","pipe","ipc"] })` (main.js ~11784). `this.node` is the
bundled runtime Node binary, not Electron. Our plugin loads in THAT process via
cordis dynamic `import()`.

Consequences:
- `import('electron')` resolves to the `electron` npm stub (`module.exports` = the
  binary path string), NOT the Electron main-process API. No `app`, `BrowserWindow`,
  `webContents`, or `webContents.debugger`.
- The browser panes (`WebContentsView`) live in the **Electron main process**, which
  the plugin cannot reach directly. `dsh-desktop-host` exposes Host↔main IPC events
  (`plugin-operation`, `platform-session`, `ready`, …) but **no browser-drive / CDP
  proxy** service.
- Therefore the only channel from the plugin's process to the panes is **network CDP**
  (`ws://127.0.0.1:<port>`), which requires the Electron main process to have been
  launched with `--remote-debugging-port`. main.js contains no `appendSwitch` /
  `remote-debugging` — DSH never opens the port itself.

## What this means for "auto CDP on normal DSH start"

The port is architecturally required for an external-plugin design. Eliminating the
manual relaunch needs one of:

1. **App modification** — patch the vendor `app.asar` main process to
   `app.commandLine.appendSwitch('remote-debugging-port', ...)` before app ready.
   Persistent, but modifies the signed vendor app and breaks on every update.
   (Currently a declared non-goal.)
2. **Automatic flagged launch** — make DSH always start with the flag via a wrapper /
   LaunchAgent / replaced Dock shortcut that runs `scripts/launch-dsh-cdp.sh`. No app
   mod; the port still exists but the user never runs the launcher by hand.
3. **Upstream DSH change** — a DSH setting that enables the debug port at startup, or
   a Host↔main browser-drive IPC the plugin could use. Requires the vendor.

The plugin itself (running in the Node Host) cannot open the main process's port nor
attach `webContents.debugger`; c2/c3 as originally framed (native transport) are not
achievable without one of the above.