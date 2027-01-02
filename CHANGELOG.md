# ⬇️ Downloads

> [!NOTE]
> 🅱️ This is a Beta build.

| <img height="20" src="https://github.com/user-attachments/assets/340d360e-79b1-4c70-bfab-d944085f75df" /> Windows                                                                                                      | <img height="20" src="https://github.com/user-attachments/assets/42d7e887-4616-4e8c-b1d3-e44e01340f8c" /> macOS | <img height="20" src="https://github.com/user-attachments/assets/e0cc4f33-4516-408b-9c5c-be71a3ac316b" /> Linux                                                       |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Setup:** [x64](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-Win-x64-Setup.exe) / [arm64](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-Win-arm64-Setup.exe) | **DMG:** [Universal](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-macOS-universal.dmg) / [arm64](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-macOS-arm64.dmg) / [x64](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-macOS-x64.dmg) | **AppImage:** [x64](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-Linux-x86_64.AppImage)             |
| <div align="center"><!--<a href="#"><img src="https://get.microsoft.com/images/en-us%20light.svg" width="150"/></a>--></div>                                                                                         | **ZIP:** [Universal](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-macOS-universal.zip) / [arm64](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-macOS-arm64.zip) / [x64](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-macOS-x64.zip) | **Flatpak sideload:** [x64](https://github.com/BurntToasters/CONV2/releases/download/v2.0.0-beta.2/CONV2-Linux-x64.flatpak)         |

### ℹ️ Enjoying CONV2? Consider [❤️ Supporting Me! ❤️](https://rosie.run/support)

---

## Changes in `v2.0.0-beta.2:`

- **NEW - Cancel Update Downloads:** The update button changes to `Cancel download` while an update downloads, and shows the percentage.
- **FFMPEG:** Updated the bundled FFmpeg from `9.0.2` to `9.1`.
- **FFMPEG:** The app now includes the complete third-party notices of the FFmpeg build.
- **Files:** The file picker and `Open with` now accept OGA, WMA, AIFF, AIF, ALAC, AC3, EAC3, DTS, AMR, APE and WV audio. Drag and drop already accepted these.
- **File recovery:** The queue now shows a warning when an original was kept instead of moved to the Trash, and when the output drive is low on space. Before, these appeared only with debug output on.
- **File recovery:** Hidden staging folders left by interrupted GIF conversions are now cleaned up.
- **Linux:** In the Flatpak, `Trash Original on Success` now uses the desktop's Trash. Before, originals went to a private folder of the app and did not free space.
- **UI:** Easier to read logs in the Light theme, and red, update and disabled Convert buttons in every theme.
- **UI:** Text no longer keeps the old color after a theme switch.
- **UI:** File cards and status messages no longer appear with a short delay.
- **macOS:** Shortcut hints now show the Command key.
- **CONV2 1:** The CONV2 1 update feed now points at `1.7.1`, which offers the guided upgrade to CONV2 2.
- **Codebase:** FFmpeg is pinned in `.ffmpegrc` and downloaded from the public builder release.
- **Codebase:** Release builds now check signing settings before they start.
- **Testing:** CI now tests the bundled FFmpeg.
- **Beta:** From the next beta on, only fixes, stabilization and optimization are planned.

## Changes in `v2.0.0-beta.1:`

- **NEW - Tauri V2:** CONV2 2 is rebuilt on [Tauri 2](https://tauri.app) with a Rust backend and the system webview. Installers are much smaller and the app uses far less memory.
- **Breaking:** CONV2 2 is a new application with the identifier `run.rosie.conv2`. CONV2 1 cannot auto-update to CONV2 2 through its own updater; the final v1 release offers a guided in-app upgrade, and the first launch of v2 imports your v1 settings automatically.
- **NEW - v1 Data Import:** On first launch, v2 imports v1 settings from the old profile folder, including window state and the GPU encoder probe cache. v1 files are never modified. An interrupted import retries on the next launch.
- **NEW - Updater:** Signed Tauri update manifests with separate stable and beta channels, verified with a Minisign key before install. Update downloads on macOS use compact per-architecture archives.
- **NEW - Sidecars:** The bundled binaries are renamed `conv2-ffmpeg` and `conv2-ffprobe` and are checked against the checksum manifest at build time. Runtime checks use the manifest or the signed macOS bundle identity and cache successful verification.
- **NEW - Compress & Preserve Quality:** H.265 and AV1 presets that shrink large recordings while copying every audio track unchanged into MP4. Sources with audio MP4 cannot hold are refused before encoding.
- **Conversion:** Fixed NVIDIA encoder options, odd frame dimensions, cover-art selection and remux validation across audio tracks. GIF conversion uses a separate palette pass to reduce peak memory.
- **Conversion:** RGB sources such as PNG video no longer fail. CPU H.265, AVI H.265 and GPU encoders always output 4:2:0, and colour tags are kept or set correctly.
- **Conversion:** NVIDIA decoding uses native NVDEC instead of `*_cuvid`, so 4:2:2 and 10-bit sources no longer hang or fail and HDR10 metadata is kept. Rotated phone videos decode in software so they stay upright. AMD systems whose default adapter is not the AMD GPU retry with software decode.
- **Conversion:** Audio with height or other layouts the AAC encoder rejects (such as 7.1.4) is now downmixed to a supported layout instead of failing. AV1 CPU presets are limited to 0-9.
- **Conversion:** Audio presets on a file with no audio track now say so instead of reporting a missing video track.
- **Conversion:** FLAC extraction now works for sources with more than 8 channels by downmixing.
- **Files:** TS, MTS, M2TS, MXF, OGV, VOB, ASF, 3G2 and GIF files can now be picked and dropped.
- **Files:** Drops and picks that mix supported and unsupported files now say how many were skipped.
- **Remux:** MKV remux skips data streams such as camera timecode and converts MP4 subtitles to SRT. AVI sources with B-frames remux to MP4 and MKV without errors or dropped frames.
- **File recovery:** CONV2 verifies the output before trashing an original. It retains changed sources, preserves incomplete recoveries and reports when a selected output folder is unavailable.
- **File recovery:** Abandoned hidden staging folders with partial output are cleaned up before the next batch.
- **Desktop:** Finder opens media during startup or while Settings is open. A failed single-file conversion offers Retry, and keyboard focus stays in the active dialog.
- **Windows:** The NSIS installer is now the only installer. MSI and Portable packages are retired, and the Microsoft Store package is an MSIX bundle under the existing Store product.
- **macOS:** The minimum system version is now macOS 15.
- **macOS:** Builds no longer request the library-validation and unsigned-memory entitlements.
- **Linux:** Public releases ship the x64 AppImage and the x64 Flatpak sideload. arm64 build wiring remains for the future.
- **UI:** The licenses view now also lists every Rust crate used by the backend.
- **Testing:** The end-to-end suite now drives the real app through WebdriverIO against the packaged binaries, including the full preset conversion matrix and accessibility audits.
- **Codebase:** Rust toolchain pinned to `1.100.1` via `rust-toolchain.toml`.

## Changes in `v1.7.1:`

- **NEW - Upgrade to CONV2 2:** CONV2 now offers a guided upgrade once CONV2 2 has a release for your system, after an update check, or from `Help > Upgrade to CONV2 2…` on macOS and Linux. It downloads nothing by itself and needs macOS 15 or later on a Mac.
- **Security:** Updated `js-yaml` to fix a known denial-of-service issue.
- **Tooling:** Releases no longer need a private FFMPEG server, and release VMs set up for CONV2 2 can build CONV2 1.

## Changes in `v1.7.0:`

- **NEW - Animated WebP:** Added four animated WebP presets (`Best Quality`, `Quality`, `Balanced`, `Best Compression`), with their own tuning tab in advanced format settings for frame rate, max size, quality, and loop mode.
- **NEW - Linux GPU Encoding:** Intel and AMD GPUs on Linux now encode through VAAPI instead of falling back to CPU. This needs the VA driver for your GPU (`intel-media-va-driver` or `mesa-va-drivers`) and `libva2`.
- **NEW - Qualcomm GPU Encoding:** Added Qualcomm Media Foundation hardware encoding on Windows on Arm (Snapdragon). Output is 8-bit, so HDR sources are tone-mapped to SDR.
- **UI:** GPU encoders are now checked per codec on your system, and CONV2 falls back to CPU and tells you when one is missing or fails to start.
- **UI:** GIF and WebP presets no longer upscale small sources or duplicate frames. The frame rate is capped at the source's rate and the size only shrinks.
- **UI:** The GIF frame rate is now capped at `50` fps, since browsers misplay GIF frames above that.
- **Codebase:** The default AV1, H.265, and AVI quality tiers now use faster encoder presets. Tiers you never changed are moved to the new defaults automatically; tiers you customized are kept.
- **Codebase:** Updated the default x265 and SVT-AV1 tuning parameters. AVI keeps its previous x265 parameters.
- **Codebase:** H.265 tiers that use the advanced x265 parameters (Best Quality and Best Compression by default) now encode 10-bit output on CPU, even from 8-bit sources.
- **Fix - Audio:** Fixed an issue where surround sources with layouts like `5.1(side)` or `7.1(wide)` failed to encode to Opus.
- **Fix - Audio:** Fixed an issue where only the first audio track got a proper bitrate. Each surround track now gets a bitrate scaled to its channel count.
- **FFMPEG:** Updated the bundled FFMPEG binaries on _ALL_ platforms.
- **Linux:** Moved the Flatpak to the GNOME `51` runtime.
- **Linux:** Flatpak sideload bundles for x64 and arm64 are now published with every release.
- **Linux:** `.deb` and `.rpm` packages are no longer published. Use the AppImage or the Flatpak sideload.
- **Codebase:** Migrated the toolchain to Node.js `26.13.0` LTS and updated the CI actions.
- **Codebase:** Added `npm run get:ffmpeg:update` to pull new FFMPEG builds for all platforms and regenerate the checksum manifest, restoring the previous files if anything fails.
- **Testing:** Added coverage for WebP, VAAPI, Qualcomm, surround audio, and settings-migration paths, including real FFMPEG end-to-end conversions.
- **Testing:** The release E2E gate now blocks a release when CONV2 cannot open a window on macOS, Windows, or Linux with a display. A headless Linux builder with no display still warns and skips.
- **Tooling:** Beta releases accept `--skip-check` without the extra confirmation variable. Stable releases stay protected.

## What is CONV2?

### CONV2 is a quick and simple video converter using ffmpeg on the backend which features:

- In-App Updates
- Windows, macOS, and Linux Support
- Minimalist UI
- Minimal Bloat (built on Tauri 2)
- Quick Video Presets
- Advanced Settings
- Light and Dark Mode
- And More!

---

## ℹ️ Release Info

- **GPG Signed:** My public key is attached to every release to ensure authenticity.
- **GPG Key:** You can get my public GPG key here: [https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc](https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc)
- **Code Signing:** macOS releases are fully signed. Windows releases are fully signed using Azure Artifact Signing. Linux releases are GPG signed.

### This changelog is made using the BCLS Standard: https://github.com/BurntToasters/BCLS
