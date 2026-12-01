# Independent review — endpoint discovery + identity (tsk_3847cdf0)

Date: 2026-12-01. Reviewer: fresh read-only general-purpose agent context (did not implement).
Dispatch review path still broken in this orchestrator (tsk_f61c6282 queued, 0 attempts after 90s; cancelled with reason).

## Verdict: ACCEPT

`node --test` in worktree slot-1: 131 pass, 0 fail. `node --check` clean. Only the three intended
files changed (`index.js`, `lib/endpoint.js`, `tests/endpoint.test.js`); `lib/cdp.js` and
`tests/cdp.test.js` untouched; no new deps; no secrets; loopback-only URLs.

Spec checklist (issues/2026-11-30-endpoint-discovery.md + packet): all 8 points verified —
resolution order, identity signals (both), foreign-never-returned with call-exclusivity test,
enumerable typed-error fields, remedy with literal relaunch + curl self-check, bounded
per-request timeout with timer cleanup and no unhandled rejection, per-process cache with
transport-failure invalidation, behavioral tests.

## Findings (non-blocking)

1. nit — `lib/endpoint.js:184`: an UNREACHABLE explicit endpoint also gets
   `browser_endpoint_mismatch` with "which is not the DSH Desktop" wording; spec defines
   mismatch for identity failure. Defensible, message slightly overclaims. → fold into
   task 2 (structured failures), which owns `lib/endpoint.js`.
2. nit — scan test picks DSH on 9224 vs packet's 9223; behaviorally equivalent.
3. nit — `index.js:53-60`: concurrent first calls can double-resolve (no in-flight dedupe);
   harmless.

## Owner note

`dispatch verify` reported out_of_scope [index.js, lib/endpoint.js, tests/endpoint.test.js] —
FALSE POSITIVE: the submit `--owns` comma-string was recorded as one literal path by the updated
CLI (expects repeated flags). All changed files are in the intended owned set. Future submits
use repeated `--owns`.