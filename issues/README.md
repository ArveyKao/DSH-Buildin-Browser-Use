# Issues

Field reports against this plugin, written by sessions that were running with it armed.
Each file is self-contained: symptom, reproduction, where it breaks in this codebase, and what
"fixed" would look like.

| # | Issue | Severity | Area |
| --- | --- | --- | --- |
| 1 | [CDP-down: field evidence](2026-11-30-cdp-down-field-evidence.md) — supplement to `changes/cdp-enablement/ISSUE.md` | high | `lib/cdp.js:83-85`, launcher |
| 2 | [Endpoint is hard-coded, no discovery, no identity check](2026-11-30-endpoint-discovery.md) | medium | `index.js:45`, `index.js:532` |
| 3 | [Backend failure surfaces as a thrown string](2026-11-30-structured-failure.md) | medium | tool handlers |
| 4 | [No key-press or paste capability; DOM edits half-persist](2026-12-01-no-key-or-paste-capability.md) | high | tool surface |
| 5 | [No hover tool and no way to focus/activate the pane](2026-12-01-no-hover-no-focus.md) | medium | tool surface |

**Canonical CDP-enablement issue**: [`changes/cdp-enablement/ISSUE.md`](../changes/cdp-enablement/ISSUE.md).
Item 1 here only adds evidence to it (second reporter, launcher staleness, agent-side loop) and does not
restate the diagnosis.

Items 2 and 3 are independent of the DSH root fix: they are fixable inside this plugin today.

## Where these came from

A session in `/Users/mt/code/deploy-gms` spent six days driving three Aliyun OSS buckets — backing up
bucket permissions, closing them, running a three-day post-change observation — and needed to write
results into a Feishu cloud document. Every DSH relaunch without `--remote-debugging-port=9222` turned
that delivery step into "ask the human to restart the app".
