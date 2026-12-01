# 3. Backend failure surfaces as a thrown string, not a tool result

**Status (2026-12-01): resolved** — commits `1e5200c` + `2c906de`: all 10 CDP tools resolve `{ok:false, code, endpoint, detail, remedy}` on backend failure; page-level errors still throw; detail preserves the original message and names the maintained launcher (`changes/cdp-enablement/evidence/verify-structured.json`, `live-cdp-down.json`).

**Severity**: medium
**Where**: tool handlers in `index.js` (each calls `cdp.fetchTargets(endpoint)`), `lib/cdp.js:83`

## Problem

`fetchTargets` rejects; the rejection propagates out of the tool as an `Error`. From the agent side
this is indistinguishable from a page-level failure — same channel, same shape, no error code. The
agent has to pattern-match English prose to decide whether to retry, switch strategy, or ask a human.

That cost was visible here: across several sessions the same condition ("backend down") had to be
re-diagnosed by reading the message, and one session concluded "the browser is broken" when the app
was simply started with the wrong flag.

## Proposal

Translate transport/backend failures at the tool boundary into a result:

```js
{ ok: false, code: 'browser_backend_unavailable', endpoint, detail, remedy }
```

Keep the `throw` inside `lib/cdp.js` (its tests already assert the message — `tests/cdp.test.js:116-120`),
but wrap it in every tool handler. Suggested codes: `browser_backend_unavailable`,
`browser_endpoint_mismatch`, `browser_target_missing`, `browser_timeout`.

## Done when

- A `fetchTargets` rejection produces a result with `code`, not a thrown error, for every tool.
- Existing message text is preserved inside `detail` so current expectations keep working.
- New unit test: injecting a rejecting `cdp` makes `browser_open` resolve with
  `code: 'browser_backend_unavailable'` rather than reject.
