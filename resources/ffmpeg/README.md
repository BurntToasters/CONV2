# FFmpeg Binaries

The FFmpeg binaries are not included in the repository due to size constraints.

## Build Source

All bundled binaries are built by BurntToasters:

- **Repository:** https://github.com/BurntToasters/ffmpeg_osx-builder
- **FFmpeg 9.1 release:** https://github.com/BurntToasters/ffmpeg_osx-builder/releases/tag/v9.1
- **FFmpeg source:** the `ffmpeg_src/` folder at tag `v9.1`
- **Build scripts, configure flags, dependency pins:** `scripts/` at the same tag (exact commits are in `SOURCE_OFFER.txt`)

## Current Versions

| Platform            | Version |
| ------------------- | ------- |
| Windows x64 / arm64 | 9.1     |
| Linux x64 / arm64   | 9.1     |
| macOS x64 / arm64   | 9.1     |

## Updating

The pinned version and download location are in `.ffmpegrc` in the repository root.

1. Edit `.ffmpegrc`.
2. Run `npm run get:ffmpeg:update`. It downloads and checks all targets, then prints the checksums and a confirmation command. Nothing is installed yet.
3. Read the downloaded license notices and compare the checksums with the builder.
4. Run the printed `npm run get:ffmpeg:update -- --confirm-digests=<digest>` command.

## Required Structure

```
resources/ffmpeg/
├── NOTICE.txt
├── SOURCE_OFFER.txt
├── ffmpeg_license.txt
├── README.md
├── win/
│   ├── x64/
│   │   ├── ffmpeg.exe
│   │   ├── ffprobe.exe
│   │   └── THIRD-PARTY-NOTICES.txt
│   └── arm64/
│       ├── ffmpeg.exe
│       ├── ffprobe.exe
│       └── THIRD-PARTY-NOTICES.txt
├── mac/
│   ├── x64/
│   │   ├── ffmpeg
│   │   ├── ffprobe
│   │   └── THIRD-PARTY-NOTICES.txt
│   └── arm64/
│       ├── ffmpeg
│       ├── ffprobe
│       └── THIRD-PARTY-NOTICES.txt
└── linux/
    ├── x64/
    │   ├── ffmpeg
    │   ├── ffprobe
    │   └── THIRD-PARTY-NOTICES.txt
    └── arm64/
        ├── ffmpeg
        ├── ffprobe
        └── THIRD-PARTY-NOTICES.txt
```

## Notes

- Use **GPL builds** (not LGPL) for x264/x265 support
- Use builds that compile their third-party libraries in. The Linux binaries still link glibc, libgcc_s and libstdc++ from the system.
- `NOTICE.txt` lists every linked library with its license and notice text. Update it and `SOURCE_OFFER.txt` with every FFmpeg bump.
- `THIRD-PARTY-NOTICES.txt` comes unchanged from each release archive and is committed. `npm run get:ffmpeg:update` replaces it together with the binaries. It ships as `ffmpeg/THIRD-PARTY-NOTICES-x64.txt` and `-arm64.txt`, and `npm run ffmpeg:check` fails when it does not match `checksums.json`.
- Ensure binaries have execute permissions on macOS/Linux (`chmod +x`)
- License text and GPLv2 written source offer ship with the app at `ffmpeg/LICENSE.txt` and `ffmpeg/SOURCE_OFFER.txt`
