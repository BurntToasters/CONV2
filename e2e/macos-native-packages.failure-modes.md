# macOS package routing

The harness checks native and universal architectures, filenames, bundle versions, updater target selection, required assets and checksums. The real-build mode also verifies produced bundles, DMGs and signatures.

Run `npm run test:e2e:macos-native-packages -- --require-real-builds` on the release builder. Inspect `e2e/artifacts/macos-native-packages-report.json`.

[Executable scenarios](../scripts/e2e-macos-native-packages.mjs)
