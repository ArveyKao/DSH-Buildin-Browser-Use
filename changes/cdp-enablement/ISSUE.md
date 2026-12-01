# ISSUE: Built-in browser is dead-on-arrival unless DSH is launched via the CDP launcher

Status: **open** (filed by an external consumer session, 2026-11-30)
Reporter: `lead` session in `/Users/mt/code/deploy-adbi` (DSH Desktop `0.2.2-rc.5`, macOS)
Scope: cross-cutting — root fix lives in **DSH Desktop**; this plugin depends on it.

## Problem
Every built-in browser tool (`browser_navigate`, `browser_snapshot`, `browser_scope_probe`, …)
fails on a normally-launched DSH Desktop because the CDP endpoint does not exist:

```
Error: Cannot reach the CDP endpoint at http://127.0.0.1:9222 (fetch failed).
DSH Desktop is running without --remote-debugging-port; launch it through the
"DSH with CDP" launcher so the built-in browser is available.
```
*(generated at `lib/cdp.js:83-85`)*

The only remedy today is to quit DSH and relaunch it with `--remote-debugging-port=9222`
(the hand-made "DSH with CDP" launcher shim). That **interrupts the running agent session**.

## Why it happens (architecture, already understood here)
- DSH renders sidebar browser pages in a main-process `WebContentsView`; no in-process plugin
  can reach them (`lib/cdp.js` header). CDP is the working route.
- Electron must receive `--remote-debugging-port` **on argv before Chromium initializes**; a
  running app can never gain it, and DSH Desktop exposes no config switch for it.
- This repo already treats "DSH launched with `--remote-debugging-port=9222`" as a prerequisite
  (`.agent/PROJECT.md`, Target kind), and "no modification of the installed DSH app" as a non-goal.

## Impact
Any agent task needing the built-in browser (e.g. driving a signed-in web console) is blocked
until the user performs a manual, session-interrupting restart. Recurring friction for
browser-based workflows; the feature is unusable out of the box.

## Suggested fixes
Root fix is **DSH Desktop** (outside this plugin's stated non-goal), any of:
1. Launch DSH Desktop with `--remote-debugging-port` enabled by default (loopback-only bind).
2. Add a persisted settings toggle ("Enable built-in browser / CDP") applied at next launch.
3. On first browser-tool use, offer a one-click relaunch with the flag that preserves the session.

Within **this plugin's** scope (does not modify DSH):
- Surface the CDP-down state earlier / more prominently (e.g. at tool registration or in the
  pane UI), not only when a tool call fails.
- Ship/point to the relaunch helper so the recovery is one step instead of a manual shim.

## Repro
1. Launch DSH Desktop normally (no `--remote-debugging-port`).
2. Call any built-in browser tool → the error above.
3. Relaunch via the CDP launcher → tools work.

## Notes for the owner
- This does not ask the plugin to modify the installed DSH app (respecting the non-goal); it
  flags the dependency so the DSH-side enablement can be prioritized, plus optional plugin-side
  guidance improvements.
- Related consumer-side draft: `/Users/mt/code/deploy-adbi/changes/sentry-aws-to-volcengine-20261130/dsh-cdp-issue.md`.
