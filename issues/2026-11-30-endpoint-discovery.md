# 2. Endpoint is hard-coded, with no discovery and no identity check

**Status (2026-12-01): resolved** — commit `666d164`: config → env → scan 9222–9232 with identity verification; foreign endpoints refused live in both scan and explicit modes (`changes/cdp-enablement/evidence/live-foreign-*.json`).

**Severity**: medium
**Where**: `index.js:45` (`DEFAULT_ENDPOINT`), `index.js:532-533` (config resolution), `lib/cdp.js`

## Problem

`createTools()` defaults to `http://127.0.0.1:9222`. The only override is `config.cdpEndpoint`.
Two consequences:

1. **A different port is invisible.** If DSH is launched with another port (or the launcher is
   customised), the plugin reports "cannot reach" even though the app is perfectly debuggable.
2. **A different app on 9222 is dangerous.** Any Electron/Chromium app on that port would be
   treated as DSH. `browser_run_code_unsafe` and `browser_evaluate` would then execute code in a
   foreign application. That is the worst failure mode this plugin can have, and nothing currently
   prevents it.

## Proposal

Resolve the endpoint in a documented order, and verify identity before using it:

1. explicit `config.cdpEndpoint`
2. `DSH_CDP_ENDPOINT` environment variable
3. scan a small range (9222–9232), validating each candidate
4. otherwise: fail with the list of ports probed and why each was rejected

Identity check — accept only if `/json/version` looks like an Electron/Chrome build **and** the
target list contains a DSH-owned page (e.g. a `dsh-app://` URL). On mismatch, report
`endpoint 9222 belongs to "<title>", not this DSH instance` and refuse to act.

## Done when

- Wrong port configured → tools still find the right app via env/scan.
- Another Chromium app occupies 9222 → tools refuse with an explicit identity error and never touch
  that app's targets.
- Unit tests cover: explicit config wins, env used next, scan picks the valid one, foreign app rejected.
