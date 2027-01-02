# Roadmap

Deferred and cancelled work, and what betas may still change.

## Beta scope

After 2.0.0-beta.2, betas contain only fixes, stabilization and optimization.

## Mac App Store (cancelled)

No Mac App Store build is planned. CONV2 ships outside the Mac App Store: a
signed, notarized DMG and ZIP, plus the in-app updater. Any existing wiring may
stay but is unused.

## Linux arm64 releases (on hold)

On indefinite hold. The `arm64` release scripts and the arm64 FFmpeg payload
exist, but nothing is published.

**Acceptance.** The arm64 AppImage and Flatpak pass the packaged-artifact QA in
`docs/RELEASE-STABLE.md`.

## Accessibility

The Convert button uses theme-specific text colors. The E2E accessibility check requires zero axe violations across all four themes.
