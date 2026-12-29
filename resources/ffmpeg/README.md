# FFmpeg Binaries

The FFmpeg binaries are not included in the repository due to size constraints.

## Build Source

All bundled binaries are built by BurntToasters:

- **Repository:** https://github.com/BurntToasters/ffmpeg-static-builds
- **FFmpeg 9.0.2 source release:** https://github.com/BurntToasters/ffmpeg-static-builds/releases/tag/ffmpeg-v9.0.2
- **Build scripts, configure flags, dependency pins:** https://github.com/BurntToasters/ffmpeg_osx-builder (exact commits are in `SOURCE_OFFER.txt`)

## Current Versions

| Platform | Version |
|----------|---------|
| Windows x64 / arm64 | 9.0.2 |
| Linux x64 / arm64 | 9.0.2 |
| macOS x64 / arm64 | 9.0.2 |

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
│   │   └── ffprobe.exe
│   └── arm64/
│       ├── ffmpeg.exe
│       └── ffprobe.exe
├── mac/
│   ├── x64/
│   │   ├── ffmpeg
│   │   └── ffprobe
│   └── arm64/
│       ├── ffmpeg
│       └── ffprobe
└── linux/
    ├── x64/
    │   ├── ffmpeg
    │   └── ffprobe
    └── arm64/
        ├── ffmpeg
        └── ffprobe
```

## Notes

- Use **GPL builds** (not LGPL) for x264/x265 support
- Use builds that compile their third-party libraries in. The Linux binaries still link glibc, libgcc_s and libstdc++ from the system.
- `NOTICE.txt` lists every linked library with its license and notice text. Update it and `SOURCE_OFFER.txt` with every FFmpeg bump.
- Ensure binaries have execute permissions on macOS/Linux (`chmod +x`)
- License text and GPLv2 written source offer ship with the app at `ffmpeg/LICENSE.txt` and `ffmpeg/SOURCE_OFFER.txt`
