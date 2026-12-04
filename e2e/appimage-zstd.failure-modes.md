# AppImage compression

A malformed ELF header, missing SquashFS superblock, incorrect compression, or failed native extraction rejects the artifact. The parser self-test exercises invalid headers and all compression identifiers.

Run `node scripts/check-appimage-compression.js --appimage <file>` on Linux. Inspect `e2e/artifacts/appimage-compression-report.json`.

[Executable scenarios](../scripts/check-appimage-compression.js)
