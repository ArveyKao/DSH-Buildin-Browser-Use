# Independent review — launcher singleton-race fix (c3 follow-up, tsk_257d4289c62f4ad69bd2bf7dc5ec8fde)

- Reviewed: 2026-12-01, fresh read-only agent context (Agent tool, general-purpose) that did not implement the candidate.
- Candidate: uncommitted diff in worktree `build-in-browser-use.wt/slot-1` on base `8914b2f`. Changed exactly the four owned files: scripts/launch-dsh-cdp.sh, tests/status.test.js, README.md, docs/DETAIL.md.
- Checks: `node --test` → **145 pass, 0 fail**; `bash -n` clean; live `--dry-run` confirms launch → poll → activate order, nothing executed.

## Findings

1. Exactly one real `open -a` (scripts/launch-dsh-cdp.sh:172), inside the verify-loop success branch after identity passes; best-effort `|| true`. Dry-run mention is echo-only. PASS — removes the live-observed SingletonLock race.
2. Dry-run plan text matches the new real order. PASS.
3. Title grep matches raw em dash AND — escape (empirically tested on this macOS; lookalike `xu2014` does not false-positive); dsh-app:// check still first. PASS.
4. Port guard rejects 0/70000 with exit 2 before any probe. PASS.
5. Graceful-quit-only; bounded 15s/30s; loud exit 1; no `kill` anywhere. PASS.
6. Tests purely additive: order assertions, structural guard filtering dry-run echoes, port-range exit-2 + empty-stdout. No weakening. PASS.
7. Docs match new order; no deps/secrets. PASS.

**Nit (non-blocking, out of packet scope):** an all-digit port beyond shell integer range (20+ digits) makes `[ -gt ]` error and slip past validation (line 72).

## Verdict

**ACCEPT.**