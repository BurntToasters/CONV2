// Fixture media for the E2E gate: FFmpeg resolution and generated source clips.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { REPO_ROOT } from "../../e2e/helpers/profile.js";
import { sha256 } from "../../e2e/helpers/hash.js";
import { which } from "./common.js";

function hostTriple() {
  const result = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  const triple = result.stdout?.match(/^host: (\S+)$/m)?.[1];
  if (!triple) throw new Error("Could not determine the Rust host triple.");
  return triple;
}

/**
 * The bundled FFmpeg sidecar for this host when it is real (not a dev stub).
 * The E2E build copies it next to the debug binary, so the app uses it.
 */
function resolveBundledFfmpeg() {
  const manifestPath = path.join(
    REPO_ROOT,
    "src-tauri",
    "binaries",
    ".sidecar-manifest.json",
  );
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const ext = process.platform === "win32" ? ".exe" : "";
  const name = `conv2-ffmpeg-${hostTriple()}${ext}`;
  if (manifest[name]?.stub !== false) return null;
  const candidate = path.join(REPO_ROOT, "src-tauri", "binaries", name);
  return fs.existsSync(candidate) ? candidate : null;
}

/** A real FFmpeg for fixtures and verification (never the dev stub). */
export function resolveTestFfmpeg() {
  const bundled = resolveBundledFfmpeg();
  if (bundled) return { binary: bundled, source: "bundled" };
  const candidate = process.env.CONV2_E2E_FFMPEG || which("ffmpeg");
  if (!candidate || !fs.existsSync(candidate)) return null;
  const probe = spawnSync(candidate, ["-hide_banner", "-version"], {
    encoding: "utf8",
  });
  if (probe.status !== 0) return null;
  const base = path.basename(candidate).toLowerCase();
  if (base !== "ffmpeg" && base !== "ffmpeg.exe") return null;
  return { binary: candidate, source: "system" };
}

/** ffprobe that pairs with the FFmpeg used for fixtures. */
export function companionFfprobe(ffmpegBinary) {
  const directory = path.dirname(ffmpegBinary);
  const name = path.basename(ffmpegBinary).replace("ffmpeg", "ffprobe");
  const candidate = path.join(directory, name);
  return fs.existsSync(candidate) ? candidate : null;
}

function runFfmpeg(ffmpeg, args, label) {
  const result = spawnSync(
    ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-y", ...args],
    {
      encoding: "utf8",
      windowsHide: true,
    },
  );
  if (result.status !== 0) {
    throw new Error(`Could not build the ${label} fixture: ${result.stderr}`);
  }
}

const TEST_VIDEO = "testsrc=size=320x240:rate=15:duration=2";
const TEST_AUDIO = "sine=frequency=440:duration=2";
const X265_QUIET = "log-level=error";
// Display primaries and luminance of a typical HDR10 master.
const HDR10_PARAMS = [
  X265_QUIET,
  "colorprim=bt2020",
  "transfer=smpte2084",
  "colormatrix=bt2020nc",
  "master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1)",
  "max-cll=1000,400",
].join(":");

/** Camera, screen-capture and HDR style sources the preset pipeline must survive. */
function addSourceFormatFixtures({ ffmpeg, fixtureDir, add }) {
  const lavfi = (source) => ["-f", "lavfi", "-i", source];
  const x264 = ["-c:v", "libx264", "-preset", "ultrafast"];
  const x265 = ["-c:v", "libx265", "-preset", "ultrafast"];
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      "-c:v",
      "png",
      "-pix_fmt",
      "rgb24",
      add("rgb-png.mkv"),
    ],
    "rgb-png",
  );
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      ...x264,
      "-pix_fmt",
      "yuv444p",
      "-c:a",
      "aac",
      "-shortest",
      add("yuv444.mp4"),
    ],
    "yuv444",
  );
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      ...x265,
      "-x265-params",
      X265_QUIET,
      "-pix_fmt",
      "yuv422p10le",
      "-c:a",
      "aac",
      "-shortest",
      add("yuv422p10.mkv"),
    ],
    "yuv422p10",
  );
  // The transfer and primaries come from x265 params; FFmpeg 9 ignores the
  // -color_trc and -color_primaries output options here.
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      ...x265,
      "-x265-params",
      HDR10_PARAMS,
      "-pix_fmt",
      "yuv420p10le",
      "-c:a",
      "aac",
      "-shortest",
      add("hdr10.mkv"),
    ],
    "hdr10",
  );
  // A phone clip: stored landscape, shown upright through a display matrix.
  const upright = path.join(fixtureDir, "rotated-base.mp4");
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      ...x264,
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      upright,
    ],
    "rotated base",
  );
  runFfmpeg(
    ffmpeg,
    [
      "-display_rotation",
      "90",
      "-i",
      upright,
      "-c",
      "copy",
      add("rotated.mp4"),
    ],
    "rotated",
  );
  fs.rmSync(upright);
  // 5.1.2 is a height layout: the app must map it to something AAC can carry.
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi("anullsrc=channel_layout=5.1.2:sample_rate=48000"),
      ...x264,
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "flac",
      "-t",
      "2",
      add("height-audio.mkv"),
    ],
    "height-audio",
  );
  // 16 channels, beyond FLAC's limit of 8. FFmpeg 6.1 has no 9.1.6 layout.
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi("anullsrc=channel_layout=hexadecagonal:sample_rate=48000"),
      ...x264,
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "pcm_s16le",
      "-t",
      "2",
      add("many-channels.mkv"),
    ],
    "many-channels",
  );
  // A camera MOV with a timecode (tmcd) data stream.
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      ...x264,
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-timecode",
      "01:00:00:00",
      "-shortest",
      add("timecode.mov"),
    ],
    "timecode",
  );
  const srt = path.join(fixtureDir, "mov-text.srt");
  fs.writeFileSync(srt, "1\n00:00:00,000 --> 00:00:01,500\nHello CONV2\n");
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      "-i",
      srt,
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-map",
      "2:s",
      ...x264,
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-c:s",
      "mov_text",
      "-shortest",
      add("mov-text.mp4"),
    ],
    "mov-text",
  );
  fs.rmSync(srt);
  // Old camera style: MPEG-4 Part 2 with B-frames and MP3 audio in AVI.
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      "-c:v",
      "mpeg4",
      "-bf",
      "2",
      "-q:v",
      "4",
      "-c:a",
      "libmp3lame",
      "-shortest",
      add("bframes.avi"),
    ],
    "bframes",
  );
}

/** Broadcast, camera-archive and animated-image containers beyond MP4/MKV. */
function addInputTypeFixtures({ ffmpeg, add }) {
  const lavfi = (source) => ["-f", "lavfi", "-i", source];
  const x264 = [
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
  ];
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      ...x264,
      "-c:a",
      "aac",
      "-shortest",
      "-f",
      "mpegts",
      add("clip.ts"),
    ],
    "clip.ts",
  );
  // M2TS adds a 4-byte timestamp to each 188-byte packet.
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      ...x264,
      "-c:a",
      "ac3",
      "-shortest",
      "-f",
      "mpegts",
      "-mpegts_m2ts_mode",
      "1",
      add("clip.mts"),
    ],
    "clip.mts",
  );
  // MPEG-2 only allows standard frame rates, so this clip runs at 25 fps.
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi("testsrc=size=320x240:rate=25:duration=2"),
      ...lavfi("sine=frequency=440:duration=2:sample_rate=48000"),
      "-c:v",
      "mpeg2video",
      "-pix_fmt",
      "yuv422p",
      "-c:a",
      "pcm_s16le",
      "-ar",
      "48000",
      "-shortest",
      add("clip.mxf"),
    ],
    "clip.mxf",
  );
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi("testsrc=size=160x120:rate=10:duration=2"),
      "-c:v",
      "gif",
      add("clip.gif"),
    ],
    "clip.gif",
  );
  runFfmpeg(
    ffmpeg,
    [
      ...lavfi(TEST_VIDEO),
      ...lavfi(TEST_AUDIO),
      "-c:v",
      "wmv2",
      "-c:a",
      "wmav2",
      "-shortest",
      add("clip.wmv"),
    ],
    "clip.wmv",
  );
}

/**
 * Source clips for the conversion scenarios. Returns each file's path and
 * SHA-256 so the evidence report pins the exact inputs.
 */
export function buildMediaFixtures({ ffmpeg, fixtureDir }) {
  fs.mkdirSync(fixtureDir, { recursive: true });
  const files = {};
  const add = (name) => {
    files[name] = path.join(fixtureDir, name);
    return files[name];
  };
  const withAudio = add("source.mp4");
  runFfmpeg(
    ffmpeg,
    [
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=15:duration=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      withAudio,
    ],
    "source",
  );
  runFfmpeg(
    ffmpeg,
    [
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=15:duration=2",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      add("video-only.mp4"),
    ],
    "video-only",
  );
  // WebM remux needs VP8, VP9 or AV1 video, so it gets its own source.
  runFfmpeg(
    ffmpeg,
    [
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=15:duration=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=550:duration=2",
      "-c:v",
      "libvpx-vp9",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
      "-c:a",
      "libopus",
      "-shortest",
      add("source-vp9.webm"),
    ],
    "vp9",
  );
  // HEVC with three titled tracks, each a different codec, layout and rate.
  runFfmpeg(
    ffmpeg,
    [
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=15:duration=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2:sample_rate=48000",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:duration=2:sample_rate=44100",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:duration=2:sample_rate=48000",
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-map",
      "2:a",
      "-map",
      "3:a",
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-x265-params",
      "log-level=error",
      "-pix_fmt",
      "yuv420p",
      "-c:a:0",
      "aac",
      "-ac:a:0",
      "2",
      "-c:a:1",
      "flac",
      "-ac:a:1",
      "6",
      "-c:a:2",
      "libmp3lame",
      "-ac:a:2",
      "1",
      "-metadata:s:a:0",
      "language=eng",
      "-metadata:s:a:0",
      "title=Game",
      "-metadata:s:a:1",
      "language=jpn",
      "-metadata:s:a:1",
      "title=Voice Chat",
      "-metadata:s:a:2",
      "language=fra",
      "-metadata:s:a:2",
      "title=Microphone",
      "-shortest",
      add("multi-audio.mkv"),
    ],
    "multi-audio",
  );
  // MP4 has no tag for mu-law, so audio-copy presets must refuse this.
  runFfmpeg(
    ffmpeg,
    [
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=15:duration=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:duration=2:sample_rate=8000",
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-map",
      "2:a",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a:0",
      "aac",
      "-c:a:1",
      "pcm_mulaw",
      "-shortest",
      add("unsupported-audio.mkv"),
    ],
    "unsupported-audio",
  );
  // A long clip so a cancel lands while FFmpeg is still encoding.
  runFfmpeg(
    ffmpeg,
    [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1280x720:rate=30:duration=120",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:duration=120",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      add("long.mp4"),
    ],
    "long",
  );
  addSourceFormatFixtures({ ffmpeg, fixtureDir, add });
  addInputTypeFixtures({ ffmpeg, add });
  // Mixes a non-Latin-1 script with Cyrillic and a Latin-1 accent.
  fs.copyFileSync(withAudio, add("日本語-Привет-café.mp4"));
  fs.copyFileSync(withAudio, add("my clip with spaces.mp4"));
  fs.writeFileSync(
    add("corrupt.mp4"),
    crypto
      .createHash("sha256")
      .update("conv2-e2e-corrupt")
      .digest()
      .toString("hex")
      .repeat(512),
  );
  fs.writeFileSync(add("notes.txt"), "not a video\n");
  const fixtures = Object.fromEntries(
    Object.entries(files).map(([name, file]) => [
      name,
      sha256(fs.readFileSync(file)),
    ]),
  );
  return { fixtures, files };
}
