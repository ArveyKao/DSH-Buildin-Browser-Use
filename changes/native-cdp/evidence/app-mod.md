# App-mod: CDP on every normal DSH start

Status: APPLIED and live-verified 2026-12-02 (DSH 0.2.2-rc.5). Receipt:
`normal-start-verify.json`.

## What changed

One line added to the vendor `app.asar` main entry (`lib/main.js`), right after the
top-level imports (before app-ready):

```js
// [workspace-browser patch] Enable CDP on every normal start ...
if (process.env.DSH_DISABLE_CDP !== "1") app.commandLine.appendSwitch("remote-debugging-port", process.env.DSH_CDP_PORT || "9222");
```

`app.commandLine.appendSwitch` before app-ready makes Electron open the CDP port on
every launch, so the browser plugin (an external Node Host process) reaches the panes
over network CDP without any manual relaunch.

## Why this is the only seamless option

The plugin runs in a separate plain-Node Host process (`process.type: null`,
`import('electron')` is the npm path-stub) — see `feasibility-finding.md`. It cannot
use the main process's internal `webContents.debugger`, and DSH exposes no
Host↔main browser-drive IPC. `ELECTRON_EXTRA_LAUNCH_ARGS` is absent from this Electron
build, and DSH's `app.relaunch()` calls pass no debug flag. So the port must be opened
by the main process at startup; patching the main entry is the only way to make that
automatic without a relaunch wrapper.

## Files / backup

- Patched: `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar`
  (+ `app.asar.unpacked`, repacked with all of `dsh/node_modules` unpacked so native
  `.node` modules stay loadable).
- Backup: `~/.dsh/app-asar-backup/app.asar.0.2.2-rc.5.orig` (+ `app.asar.unpacked.orig`)
  and a generic `app.asar.orig`.

## Re-apply after a DSH update

Updates replace `app.asar`, removing the patch. Re-run:

```bash
scripts/patch-dsh-cdp.sh           # backup, extract, patch, repack, swap, relaunch, verify
scripts/patch-dsh-cdp.sh --dry-run # show what it would do
scripts/patch-dsh-cdp.sh --port N  # use a different port (also set plugin cdpEndpoint)
```

The script is idempotent (detects an existing patch) and fails loudly if the import
anchor changed (DSH layout change) rather than guessing.

## Restore (undo)

```bash
scripts/patch-dsh-cdp.sh --restore
```

Puts the original `app.asar` (+ unpacked) back and relaunches DSH. CDP then requires
the manual launcher (`scripts/launch-dsh-cdp.sh`) again.

## Risks / notes

- Modifies the signed vendor app bundle. On this install it launched fine (no
  Gatekeeper block); a future macOS/DSH change could reject a modified bundle — use
  `--restore` if so.
- `DSH_DISABLE_CDP=1` in the environment skips the patch at launch (port stays closed).
- `DSH_CDP_PORT=N` overrides the port; the plugin's `cdpEndpoint` / scan must match.
- This is a local workaround; the clean upstream fix is a DSH setting that enables the
  debug port at startup, or a Host↔main browser-drive IPC.