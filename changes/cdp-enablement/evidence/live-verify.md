# Live verification — CDP enablement goal (goal_68b51df3, c5)

Date: 2026-12-01 (local 12:30–12:50). DSH 0.2.2-rc.5 on this Mac. Candidates:
`666d164` (endpoint discovery/identity), `1e5200c` (structured failures),
`8914b2f` (browser_status + launcher), `2c08e27` (launcher race fix).
Method: real tool bodies from `index.js` executed against the LIVE environment
via `.agent/scratch/live-backend-matrix.mjs` (only the cordis registration ctx is
mocked; endpoint resolution, fetch and CDP paths are production code), plus a
real DSH session driven over CDP (`send-prompt-input.mjs`) with results read
from the session's own event log — not agent prose.

## Leg 1 — normal launch, CDP down (issue #1 repro)

- DSH pid 41421 launched normally (Dock/Finder); argv has no
  `--remote-debugging-port`; `curl 127.0.0.1:9222/json/version` exit 7.
  Receipt: `live-normal-launch-process.txt`.
- `browser_open`, `browser_targets`, `browser_snapshot` each RESOLVE (not throw)
  with `{ok:false, code:"browser_backend_unavailable", endpoint:null,
  detail:"No DSH Desktop CDP endpoint answered on any probed port: Probed 11
  endpoints …", remedy:"Relaunch DSH Desktop with CDP enabled: osascript … nohup
  … --remote-debugging-port=9222 … curl -s http://127.0.0.1:9222/json/version"}`.
  Receipt: `live-cdp-down.json`.
- `browser_status` (after 8914b2f) resolves `{available:false, endpoint:null,
  code:"browser_backend_unavailable", reason:<resolver detail verbatim>,
  remedy:<relaunch + self-check + "Or run the maintained launcher …
  scripts/launch-dsh-cdp.sh">}`. Receipt: `live-cdp-down-status.json`.

## Leg 2 — foreign Chromium on 9222 refused (issue #2 worst case)

- Headless Google Chrome 158.0.8127.88 launched with
  `--remote-debugging-port=9222` while DSH had no CDP. Its `/json/version`
  answered (receipt `live-foreign-version.json`); `/json/list` page title
  "about:blank" — no DSH target.
- Scan mode (no config/env): resolver probed 9222, rejected it with
  `Browser "Chrome/158.0.8127.88" has no DSH page target (page titles:
  "about:blank")`, continued scanning, and resolved `browser_backend_unavailable`.
  The foreign browser was NEVER acted on. Receipt: `live-foreign-scan.json`.
- Explicit mode (`DSH_CDP_ENDPOINT=http://127.0.0.1:9222`): resolved
  `{ok:false, code:"browser_endpoint_mismatch", endpoint:"http://127.0.0.1:9222",
  detail:"DSH_CDP_ENDPOINT points at … not the DSH Desktop built-in browser …"}`.
  No scan fallback for an explicit candidate. Receipt: `live-foreign-explicit.json`.
- Test Chrome terminated afterwards; 9222 refused again (exit 7).

## Leg 3 — launcher: live-discovered bug, fix, re-verify

- FIRST real run (8914b2f) FAILED LOUDLY as designed: the immediate `open -a`
  after nohup raced the Electron SingletonLock; the flagged nohup instance
  logged `Failed to create SingletonLock: File exists` plus `DevTools listening
  on ws://127.0.0.1:9222/…` and died; the unflagged `open -a` instance survived.
  Receipts: `live-launcher-run.txt` (owner note: the trailing "exit=0" is tee's
  status; the script exited 1), `live-launcher-race-log.txt`.
- Fix `2c08e27`: single nohup launch; `open -a` only AFTER identity verification
  (activates the singleton owner, cannot race). Review: `review-launcher-race-fix.md`.
- Dry-run before the real run: prints the full plan, executes nothing, exit 0;
  DSH pid unchanged, port still down. Receipt: `live-launcher-dryrun.txt`.
- SECOND real run (2c08e27): graceful quit → launch with flag → identity-verified
  `CDP endpoint is up on http://127.0.0.1:9222 (Browser: Chrome/152.0.7977.130)`,
  exit 0. Receipt: `live-launcher-run-fixed.txt`.
- No-restart guard: re-run printed `already running … nothing to do`, exit 0,
  DSH pid 72444 unchanged before/after. Receipt: `live-launcher-no-restart.txt`.

## Leg 4 — tools work after the launcher restore

- Harness against restored DSH: `browser_status` →
  `{available:true, endpoint:"http://127.0.0.1:9222", identity:"Chrome/152.0.7977.130"}`;
  `browser_targets` listed the real window (945BDCC9…, session-83c8dd2e…,
  restore screen, visible pane URL). Page-level guards still throw for the
  harness's mock session ("not attached to a workspace yet") — correct: only
  backend failures are structured. Receipt: `live-cdp-up.json`.
- REAL session leg: prompt sent to session-83c8dd2e over CDP; its event log shows
  `tool-addition browser_status` (plugin reloaded after restart), then
  `tool/call browser_status {}` → `tool/result {"available":true,"endpoint":
  "http://127.0.0.1:9222","identity":"Chrome/152.0.7977.130"}`, isError:false
  (turns 27 and 28; the duplicate prompt came from the first send attempt's
  Enter also queueing — both read-only). Receipt: `live-real-session-status.json`.

## Leg 5 — persistent enablement (c4)

- Normal-launch impossibility confirmed live (Leg 1 process evidence) plus the
  binary/asar scans in `persistence-investigation.md`: no
  ELECTRON_EXTRA_LAUNCH_ARGS in this Electron framework, no port config/env hook
  in app.asar. The maintained launcher is the supported path; no app modification.

## Not run / limits

- Pane-driving tools (open/click/type/screenshot) were not re-exercised from two
  live sessions in THIS goal — unchanged since goal_0171c3c9's live matrix
  (`changes/frame-probe/evidence/live-verify.md`); this goal's scope is backend
  availability, identity and remedy. The harness's mock session cannot drive
  panes by design (workspace guard).
- Reviewer minors left as recorded follow-ups (non-blocking): browser_status
  fetchVersion failure does not clear cachedEndpoint; launcher port validation
  vs >20-digit inputs. See review receipts.