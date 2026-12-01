# Persistent CDP enablement investigation (goal_68b51df3 c4)

Date: 2026-12-01. Owner investigation, read-only scans of the installed app (no modification).

## Question

Can a normal Dock/Finder launch of DSH Desktop gain `--remote-debugging-port=9222`
without modifying the installed app?

## Findings

1. **Electron env hook absent.** String scan of
   `/Applications/DeepSeek Harness.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework`
   (201,521,216 bytes): `ELECTRON_EXTRA_LAUNCH_ARGS` occurs 0 times. The full
   `ELECTRON_*` env set present in the binary: DEBUG_DRAGGABLE_REGIONS, DEBUG_MSIX_UPDATER,
   DEBUG_NOTIFICATIONS, DISABLE_SANDBOX, DISABLE_SECURITY_WARNINGS, ENABLE_LOGGING,
   ENABLE_SECURITY_WARNINGS, ENABLE_STACK_DUMPING, FORCE_IS_PACKAGED, LOG_ASAR_READS,
   LOG_FILE, NATIVE_WINDOW__, NO_ASAR, PROFILE_INIT_SCRIPTS, RUN_AS_NODE.
   None injects Chromium switches. → `launchctl setenv` cannot carry the flag.
2. **DSH has no port config/env hook.** Scan of `Contents/Resources/app.asar`
   (210,072,818 bytes) for `remote-debugging-port`, `DSH_CDP*`, `CDP_PORT`,
   `DEBUG_PORT`, `debuggingPort`: 0 matches. The app never appends the switch
   itself and reads no setting for it.
3. **Architecture constraint (already established):** Electron must receive the
   flag on argv before Chromium initializes; a running app can never gain it
   (`changes/cdp-enablement/ISSUE.md`).

## Conclusion

Persistent enablement on a normal launch is **impossible without modifying the
installed app** (a stated non-goal) or a DSH-side feature (root fix, outside this
plugin). The maintained path is the repo-versioned, self-verifying launcher
`scripts/launch-dsh-cdp.sh` (task 3): it never restarts a working instance,
relaunches with the flag when needed, verifies `/json/version`, and fails loudly.
Users who want CDP at every launch start DSH through the launcher (or a wrapper
app generated from it); the hand-made `~/Applications/DSH with CDP.app` shim is
superseded because the script is versioned and regenerable.

## Live confirmation still owed (c5)

- Launcher dry-run and real relaunch from the current CDP-down state.
- Normal-launch (no flag) state reports structured unavailable via browser_status.