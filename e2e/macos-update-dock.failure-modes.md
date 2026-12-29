# macOS update keeps the Dock item: failure modes

Bug: after an in-app update and restart, the Dock can show two CONV2 icons. The
pinned one follows the old app; the second is the relaunched one.

Cause 1: replacing the whole installed `CONV2.app` directory changes its inode
(file id), so the pinned Dock tile follows the old directory into the backup.
Fix: keep the outer `CONV2.app` directory and swap only its `Contents`
directory via `renamex_np(RENAME_SWAP)`.

Cause 2: Tauri's `AppHandle::restart()` invokes `/usr/bin/open -n -g` before the
old process exits, creating a second LaunchServices instance and an extra Dock
tile. Fix: the embedded `src-tauri/src/macos-update-relaunch.sh` waits for the
old PID to exit via `kill -0` (bounded to about 30 seconds), then runs
`/usr/bin/open -g "$bundle" --args "$@"` without `-n`. If `open` fails, it
retries every 0.5 seconds, 10 attempts at most.

| #   | Failure mode                                                                            | Required behavior                                                                                                                                                                            |
| --- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The update replaces the outer `.app` directory, so the Dock tile follows the old one    | The outer directory keeps its inode through a successful update, and a file reference URL made before the update resolves to the installed path afterward, not to the backup.               |
| 2   | The staged bundle has no `Contents`, or the wrong identity                              | Install fails before anything in the installed app changes (existing staged checks run first).                                                                                               |
| 3   | Moving the new `Contents` in fails partway (cross-volume copy error)                    | The partial new `Contents` is removed and the old `Contents` is moved back. The outer inode is unchanged and the backup directory is gone.                                                   |
| 4   | The rollback in row 3 also fails                                                        | The backup directory with the old `Contents` is kept for the next recovery pass, and the error says so.                                                                                      |
| 5   | A backup from an earlier interrupted update exists and the installed app is complete    | The validated backup is retired first (existing recovery), then the update proceeds.                                                                                                         |
| 6   | The installed app is incomplete and a complete backup exists (interrupted update)       | Recovery moves the backup's `Contents` into the installed directory instead of renaming the backup over it, so the outer inode survives recovery too. Whole-bundle backups recover the same. |
| 7   | The installed path is missing, a file, or a symlink, and a complete backup exists       | Recovery replaces it with a real directory and moves the backup's `Contents` into it.                                                                                                        |
| 8   | `/Applications` is not user-writable, so the AppleScript admin path runs                | The admin script swaps `Contents` the same way, keeps every identity check, quotes every path, and restores the old `Contents` on failure without nesting it inside a partial `Contents`.    |
| 9   | The staging directory is left behind next to the app                                    | After a successful install the empty staging directory is removed.                                                                                                                           |
| 10  | LaunchServices keeps the old version's metadata                                         | The installed directory is still touched after the swap, as before.                                                                                                                          |
| 11  | Relaunch runs before the old process exits                                              | The relaunch script waits until the old PID is gone (`kill -0` no longer succeeds) before invoking `/usr/bin/open`; no launch is recorded while a live predecessor exists.                   |
| 12  | Relaunch uses `-n` or `--new`, creating a new LaunchServices instance                   | Exactly one normal `/usr/bin/open -g "$bundle" --args "$@"` invocation happens; neither `-n` nor `--new` is passed.                                                                          |
| 13  | The bundle path or arguments break on spaces, quotes, or shell metacharacters           | The exact absolute bundle path and every original app argument (skipping argv0), including empty and shell-sensitive values, reach `open` and the launched fixture unchanged and quoted.     |
| 14  | Relaunch launches zero times or more than once                                          | After the predecessor exits, the script exits successfully and the fixture records exactly one launch; absent or duplicate launches fail the check.                                          |
| 15  | The old process never exits (timeout)                                                   | The relaunch script stops waiting at its bounded timeout (about 30 seconds) rather than hanging forever; the E2E check bounds every wait and releases its own dummy predecessor.             |
| 16  | The check only proves the outer inode survived, not that restart is normal              | The gate runs the actual embedded relaunch script against a live predecessor and observes one normal launch after release.                                                                   |
| 17  | LaunchServices refuses the first `open` because it has not yet dropped the old instance | A failed `open` is retried without `-n`. The fixture still records exactly one launch with the exact arguments.                                                                              |
| 18  | `open` never succeeds                                                                   | The script stops after 10 attempts with a non-zero status instead of retrying forever, and records no launch.                                                                                |

Proof:

- `macos_update_keeps_dock_identity` in `src-tauri/vendor/tauri-plugin-updater/src/updater.rs` verifies rows 1 to 10 and writes measurements when `CONV2_MACOS_DOCK_REPORT=<path>` is set.
- `scripts/e2e-macos-update-dock.mjs` (`npm run test:e2e:macos-update-dock`) runs those tests and then executes `src-tauri/src/macos-update-relaunch.sh` against a live predecessor and disposable fixture bundle for rows 11 to 18, writing `e2e/artifacts/macos-update-dock-report.json`.
