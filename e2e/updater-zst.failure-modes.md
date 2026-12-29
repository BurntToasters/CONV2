# macOS zstd updater artifacts

Z01 and Z02 cover decoding, signing and installing authenticated archives. Z03 covers updater manifest selection. Z04 covers archive creation, architecture, bundle structure and rejection of invalid or mismatched inputs.

Run `node scripts/e2e-updater-zst.mjs` on a supported macOS builder. The harness records individual scenario results in `e2e/artifacts`.

[Executable scenarios](../scripts/e2e-updater-zst.mjs)
