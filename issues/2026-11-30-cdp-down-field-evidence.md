# 1. CDP-down field evidence (supplement to `changes/cdp-enablement/ISSUE.md`)

**Status (2026-12-01): plugin-side resolved** — structured unavailable state + `browser_status` + maintained launcher (`scripts/launch-dsh-cdp.sh`), live-verified; see `changes/cdp-enablement/ISSUE.md` Resolution and `evidence/live-verify.md`. DSH-side root fix remains open upstream.

**Canonical issue**: [`changes/cdp-enablement/ISSUE.md`](../changes/cdp-enablement/ISSUE.md) — filed
2026-11-30 by another `lead` session. It already states the problem, the architecture reason, and the
proposed fixes. **Do not duplicate it**; this file only adds evidence it does not contain.

## What this report adds

### 1. A second, independent consumer hit the same wall

Different workspace (`/Users/mt/code/deploy-gms`), different task: driving three Aliyun OSS buckets and
writing the results into a Feishu cloud document. The browser pane worked for several days (DSH launched
with CDP), then a restart dropped the flag and the document write became impossible for the remainder of
the task. The work was complete; only the delivery channel was gone.

That makes it two sessions, two workspaces, one day, same failure. It is a recurring blocker, not a
one-off.

### 2. The hand-made launcher goes stale — the remedy itself is fragile

Next to the working wrapper there is:

```
~/Applications/DSH with CDP.app
~/Applications/DSH with CDP.app.broken-applescript-20261125-142715
```

The `-broken-` copy is dated 2026-11-25, i.e. the shim broke once already and had to be rebuilt by hand.
Any fix that says "launch through the CDP launcher" inherits that fragility: after a DSH update the
wrapper can silently stop passing the flag, and the symptom looks identical to "plugin not armed".

If the launcher stays part of the recommended path, it should (a) ship inside the app bundle or a
maintained script in this repo, and (b) verify its own effect (`curl http://127.0.0.1:9222/json/version`)
and fail loudly when the flag did not take.

### 3. What the failure loop looks like from the agent side

1. Agent needs the pane → calls `browser_open`.
2. Gets `Cannot reach the CDP endpoint ...` (`lib/cdp.js:83-85`).
3. Has no tool that can fix it (quitting/relaunching the host app is not an agent action).
4. Ends up writing a paragraph of instructions for the human — the same paragraph every time.

Step 2 is where the two other reports in this directory come in: a structured
`browser_backend_unavailable` result plus a `browser_status` tool would let the agent detect the state at
task start, tell the user once, and route around it, instead of discovering it mid-delivery.

## Done when (plugin-side, independent of the DSH root fix)

- `browser_status` exists and reports `{ available, endpoint, reason, remedy }` without side effects.
- The remedy string includes the literal relaunch command **and** a self-check the human can run.
- The launcher (or its replacement) is versioned in this repo or the app bundle, not in `~/Applications`.
