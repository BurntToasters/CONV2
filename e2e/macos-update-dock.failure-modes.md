# macOS updater identity and recovery

The outer app directory and file ID must survive a contents swap. Invalid staged apps must leave the installed contents intact. Failed moves must restore the previous contents or retain the verified backup. Recovery covers empty backup shells and invalid installed paths.

Run `node scripts/e2e-macos-update-dock.mjs` on macOS. Inspect `e2e/artifacts/macos-update-dock-report.json`.

[Executable scenarios](../scripts/e2e-macos-update-dock.mjs)
