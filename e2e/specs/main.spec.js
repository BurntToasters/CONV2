import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { browser, $, $$ } from "@wdio/globals";
import { api, helper, waitForAppReady } from "../helpers/app-bridge.js";
import { sha256File } from "../helpers/hash.js";
import {
  THEMES,
  closeSettings,
  openSettings,
  selectAppearance,
  waitForAnimationsToSettle,
} from "../helpers/appearance.js";
import {
  assertReadableAtRestAndHover,
  assertReadableDisabled,
} from "../helpers/contrast.js";
import { configureUpdater, startUpdateFeed } from "../helpers/update-feed.js";
import { createRequire } from "node:module";

const AXE_SOURCE = fs.readFileSync(
  createRequire(import.meta.url).resolve("axe-core/axe.min.js"),
  "utf8",
);

const env = process.env;
const OUTPUT = env.CONV2_E2E_OUTPUT;
const FILES = JSON.parse(env.CONV2_E2E_FIXTURES || "{}");
const RESULTS_PATH = env.CONV2_E2E_RESULTS;
const FFPROBE = env.CONV2_E2E_FFPROBE;
const SCREENSHOT_DIR = env.CONV2_E2E_SCREENSHOTS;
const FFMPEG_SOURCE = env.CONV2_E2E_FFMPEG_SOURCE;
const PACKAGE = JSON.parse(
  fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);

const results = [];

function record(name, details = {}) {
  results.push({ name, status: "passed", ...details });
}

/** ffprobe JSON for `file`; throws when the file is not readable media. */
function probe(file) {
  const run = spawnSync(
    FFPROBE,
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", file],
    { encoding: "utf8", windowsHide: true },
  );
  if (run.status !== 0) {
    throw new Error(`ffprobe failed for ${file}: ${run.stderr}`);
  }
  return JSON.parse(run.stdout);
}

/** A fresh, empty output directory for one scenario. */
function freshOutput(name) {
  const dir = path.join(OUTPUT, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const TERMINAL = new Set(["done", "failed", "cancelled"]);

/**
 * Start a queue and wait for it to finish. Returns the final snapshot and
 * everything the renderer heard while it ran.
 */
async function runQueue(
  { inputs, presetId, outputDirectory, ...rest },
  { timeout = 180_000 } = {},
) {
  await helper("resetCollected");
  await helper("startQueueDetached", {
    inputPaths: inputs.map((name) => FILES[name] ?? name),
    presetId,
    gpu: "cpu",
    outputDirectory,
    ...rest,
  });
  return waitForQueueEnd(timeout);
}

async function waitForQueueEnd(timeout = 180_000) {
  let collected = null;
  await browser.waitUntil(
    async () => {
      collected = await helper("collected");
      // A rejected start never publishes a snapshot; stop waiting for one.
      if (collected.startError) return true;
      const last = collected.snapshots.at(-1);
      // The command's own answer must agree with the last published snapshot.
      return Boolean(
        collected.startResult &&
        last &&
        !last.active &&
        last.items.length > 0 &&
        last.items.every((item) => TERMINAL.has(item.status)),
      );
    },
    {
      timeout,
      interval: 300,
      timeoutMsg: "the conversion queue never reached a terminal state",
    },
  );
  if (collected.startError) {
    throw new Error(
      `the conversion queue failed to start: ${collected.startError}`,
    );
  }
  const final = collected.snapshots.at(-1);
  assert.deepEqual(
    collected.startResult.items.map((item) => item.status),
    final.items.map((item) => item.status),
    "the start command answers with the final queue state",
  );
  return { ...collected, final };
}

function listOutputs(dir) {
  return fs.readdirSync(dir).sort();
}

/** Decoded video frame count; ffprobe reads every frame, so use it on short clips. */
function countVideoFrames(file) {
  const run = spawnSync(
    FFPROBE,
    [
      "-v",
      "error",
      "-count_frames",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=nb_read_frames",
      "-of",
      "default=nokey=1:noprint_wrappers=1",
      file,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (run.status !== 0) {
    throw new Error(`ffprobe failed for ${file}: ${run.stderr}`);
  }
  // A tmcd stream makes ffprobe repeat the value; only the first line counts.
  const first = run.stdout.split(/\r?\n/).find((line) => line.trim() !== "");
  const frames = Number(first);
  if (!Number.isFinite(frames)) {
    throw new Error(
      `no frame count for ${file}: ${JSON.stringify(run.stdout)}`,
    );
  }
  return frames;
}

/** The FFmpeg command line the app logged for the last attempt of a batch. */
function loggedFfmpegCommand(logs) {
  const lines = logs.filter((line) => line.includes("Running command: ffmpeg"));
  assert.ok(lines.length > 0, "the app logged its FFmpeg command");
  return lines.at(-1);
}

/** The value after `flag` in a logged command line, or null. */
function flagValue(command, flag) {
  return new RegExp(String.raw`\s${flag}\s+(\S+)`).exec(command)?.[1] ?? null;
}

const videoOf = (media) =>
  media.streams.find((stream) => stream.codec_type === "video");

/** Width and height a player shows, after the display matrix is applied. */
function displaySize(stream) {
  const matrix = stream.side_data_list?.find(
    (data) => data.side_data_type === "Display Matrix",
  );
  const rotation = Math.abs(
    Number(matrix?.rotation ?? stream.tags?.rotate ?? 0),
  );
  return rotation % 180 === 90
    ? { width: stream.height, height: stream.width, rotation }
    : { width: stream.width, height: stream.height, rotation };
}

/** Side data types on the first video frame of `file`. */
function firstFrameSideData(file) {
  const run = spawnSync(
    FFPROBE,
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_frames",
      "-read_intervals",
      "%+#1",
      "-of",
      "json",
      file,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (run.status !== 0) {
    throw new Error(`ffprobe failed for ${file}: ${run.stderr}`);
  }
  const frame = JSON.parse(run.stdout).frames?.[0];
  return (frame?.side_data_list ?? []).map((data) => data.side_data_type);
}

/** SHA-256 over one audio track's packets; equal hashes mean a bit-exact copy. */
function audioPacketHash(file, track) {
  const run = spawnSync(
    env.CONV2_E2E_FFMPEG,
    [
      "-v",
      "error",
      "-i",
      file,
      "-map",
      `0:a:${track}`,
      "-c",
      "copy",
      "-f",
      "hash",
      "-hash",
      "sha256",
      "-",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (run.status !== 0) {
    throw new Error(`packet hash failed for ${file}: ${run.stderr}`);
  }
  return run.stdout.trim();
}

/** Open the preset's group if needed, then select its card. */
async function selectPreset(group, id) {
  if (!(await $("#presetSearch").isDisplayed())) {
    await $("#presetPanelToggle").click();
  }
  const card = $(`.preset-card[data-preset-id="${id}"]`);
  if (!(await card.isExisting())) {
    for (const parent of await $$(".preset-parent-btn")) {
      if ((await parent.$(".preset-parent-label").getText()) === group) {
        await parent.click();
        // The click re-renders the list, so the other elements are stale.
        break;
      }
    }
  }
  await card.click();
}

const waitForButtonText = (text) =>
  browser.waitUntil(
    async () => (await $("#checkUpdateBtn").getText()) === text,
    { timeout: 30_000, timeoutMsg: `the update button never read ${text}` },
  );

/**
 * Run `body` while Settings offers an update from a loopback feed, then clear
 * the offer so no later scenario sees it.
 */
async function withUpdateOffer(body) {
  const feed = await startUpdateFeed();
  try {
    await configureUpdater(feed, { isPackaged: true });
    await openSettings();
    await $("#checkUpdateBtn").click();
    await waitForButtonText("Update Available!");
    assert.ok(feed.checks > 0, "the loopback feed answered the check");
    await body(feed);
  } finally {
    feed.offer = false;
    await openSettings();
    // A download left running by a failure is cancelled first.
    if ((await $("#checkUpdateBtn").getText()).startsWith("Cancel")) {
      await $("#checkUpdateBtn").click();
      await waitForButtonText("Update Available!");
    }
    await api("checkForUpdates");
    await waitForButtonText("Check Now");
    await configureUpdater(feed, { isPackaged: false });
    await closeSettings();
    await feed.close();
  }
}

/**
 * Empty the selection. Decided by the list itself: isDisplayed() is false while
 * the panel is still fading in, which skipped the click and left files behind.
 */
async function clearSelection() {
  const rows = async () => (await $$(".selected-file-item")).length;
  if ((await rows()) === 0) return;
  await $("#clearSelectedFilesBtn").click();
  await browser.waitUntil(async () => (await rows()) === 0, {
    timeout: 5000,
    timeoutMsg: "the selection never cleared",
  });
}

const DATA_DIR = path.join(env.CONV2_E2E_PROFILE ?? "", "app-data");

const readSettingsFile = () =>
  JSON.parse(fs.readFileSync(path.join(DATA_DIR, "settings.json"), "utf8"));

/** The profile's starting settings, put back after a scenario changes them. */
const E2E_BASELINE = {
  theme: "dark",
  outputDirectory: OUTPUT,
  gpu: "cpu",
  gpuMode: "manual",
  gpuManualVendor: "cpu",
  removeSpacesFromFilenames: false,
  showAdvancedPresets: true,
  useSystemFfmpeg: FFMPEG_SOURCE === "system",
};

// What each preset category must produce for the 2 s source clip. ffprobe
// names the container `format_name`, a comma list for shared demuxers.
const CATEGORY_EXPECTATIONS = {
  av1: { video: ["av1"], audio: ["aac", "opus"] },
  h264: { video: ["h264"], audio: ["aac"] },
  h265: { video: ["hevc"], audio: ["aac"] },
  avi: { video: ["h264", "hevc"], audio: null },
  gif: { video: ["gif"], audio: [] },
  webp: { video: ["webp", "webp_anim"], audio: [] },
  remux: { video: null, audio: null },
  audio: { video: [], audio: null },
};
const FORMAT_BY_EXTENSION = {
  mp4: "mp4",
  mkv: "matroska",
  webm: "webm",
  avi: "avi",
  gif: "gif",
  webp: "webp",
  mp3: "mp3",
  aac: "aac",
  flac: "flac",
};
const AUDIO_CODEC_BY_EXTENSION = { mp3: "mp3", aac: "aac", flac: "flac" };

describe("CONV2 main window", () => {
  before(async () => {
    await waitForAppReady();
  });

  // A failed test must not leave a running queue for the next one.
  afterEach(async () => {
    const snapshot = await api("getQueueSnapshot").catch(() => null);
    if (!snapshot?.active) return;
    await api("cancelConversion", false);
    await browser.waitUntil(
      async () => !(await api("getQueueSnapshot"))?.active,
      {
        timeout: 60_000,
        interval: 300,
        timeoutMsg: "the leftover queue never stopped after a cancel",
      },
    );
    await helper("resetCollected");
  });

  after(() => {
    if (RESULTS_PATH) {
      fs.writeFileSync(RESULTS_PATH, `${JSON.stringify(results, null, 2)}\n`);
    }
  });

  it("starts with the bundled FFmpeg and every preset", async () => {
    assert.equal(await api("getVersion"), PACKAGE.version);
    const ffmpeg = await api("checkFFmpeg");
    assert.equal(ffmpeg.ok, true, `FFmpeg check failed: ${ffmpeg.reason}`);
    assert.equal(ffmpeg.reason, "ok");
    assert.equal(ffmpeg.usingBundled, FFMPEG_SOURCE === "bundled");

    const presets = await api("getPresets");
    assert.equal(presets.length, 30, "the preset list has 30 entries");
    assert.equal(new Set(presets.map((preset) => preset.id)).size, 30);
    for (const preset of presets) {
      assert.match(preset.extension, /^[a-z0-9]+$/, preset.id);
    }

    const settings = await api("getSettings");
    assert.equal(settings.settingsSchemaVersion, 7);
    assert.equal(settings.outputDirectory, OUTPUT);
    assert.equal(settings.setupWizardCompleted, true);
    const platform = await api("getPlatform");
    assert.equal(
      platform,
      { darwin: "darwin", win32: "win32" }[process.platform] ?? "linux",
    );
    assert.equal(await api("getDistributionChannel"), "github");
    record("startup", {
      version: PACKAGE.version,
      presets: presets.length,
      ffmpeg,
    });
  });

  it("labels shortcuts with the platform's modifier key", async () => {
    await browser.waitUntil(
      () =>
        browser.execute(
          () => document.documentElement.dataset.appReady === "true",
        ),
      { timeoutMsg: "the app never finished starting" },
    );
    const keys = JSON.parse(
      await browser.execute(() =>
        JSON.stringify(
          [...document.querySelectorAll("[data-mod-key]")].map((key) => ({
            footer: Boolean(key.closest(".keyboard-hints")),
            text: key.textContent.trim(),
            label:
              key.querySelector('[role="img"]')?.getAttribute("aria-label") ??
              null,
          })),
        ).replace(
          /[\u0080-\uffff]/g,
          (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ),
      ),
    );
    const expected =
      process.platform === "darwin"
        ? { text: "\u2318", label: "Command" }
        : { text: "Ctrl", label: null };
    assert.ok(
      keys.some((key) => key.footer),
      "the footer names a modifier key",
    );
    for (const { text, label } of keys) {
      assert.deepEqual({ text, label }, expected);
    }
    record("shortcut-labels", { keys });
  });

  it("runs a mixed batch and reports each file", async () => {
    const out = freshOutput("batch-queue");
    const { final, progress, snapshots } = await runQueue({
      inputs: ["source.mp4", "corrupt.mp4", "video-only.mp4"],
      presetId: "h264-fast",
      outputDirectory: out,
    });
    assert.deepEqual(
      final.items.map((item) => item.status),
      ["done", "failed", "done"],
    );
    assert.equal(final.total, 3);
    assert.equal(final.presetId, "h264-fast");
    const failed = final.items[1];
    assert.ok(failed.error, "a failed item explains itself");
    assert.ok(!failed.outputPath || !fs.existsSync(failed.outputPath));

    for (const index of [0, 2]) {
      const item = final.items[index];
      assert.ok(item.outputPath && fs.existsSync(item.outputPath));
      const media = probe(item.outputPath);
      const video = media.streams.find(
        (stream) => stream.codec_type === "video",
      );
      assert.equal(video?.codec_name, "h264");
    }
    assert.ok(
      probe(final.items[0].outputPath).streams.some(
        (stream) => stream.codec_type === "audio",
      ),
      "audio survives the h264 preset",
    );
    // Only the two good outputs remain: no partial file for the corrupt input.
    assert.deepEqual(listOutputs(out), [
      "source_converted.mp4",
      "video-only_converted.mp4",
    ]);

    assert.ok(progress.length > 0, "progress events arrived");
    for (const event of progress) {
      assert.ok(event.percent >= 0 && event.percent <= 100, `${event.percent}`);
    }
    assert.ok(snapshots.length >= 4, "the queue publishes each transition");
    record("batch-queue", {
      statuses: final.items.map((item) => item.status),
      progressEvents: progress.length,
      snapshots: snapshots.length,
    });
  });

  it("cancels a running conversion and removes the partial file", async () => {
    const out = freshOutput("cancel");
    await helper("resetCollected");
    await helper("startQueueDetached", {
      inputPaths: [FILES["long.mp4"]],
      presetId: "h264-quality",
      gpu: "cpu",
      outputDirectory: out,
    });
    await browser.waitUntil(
      async () => (await helper("collected")).progress.length > 0,
      {
        timeout: 60_000,
        interval: 250,
        timeoutMsg: "no progress before cancel",
      },
    );
    await api("cancelConversion", false);
    const { final } = await waitForQueueEnd(60_000);
    assert.equal(final.items[0].status, "cancelled");
    assert.equal(final.active, false);
    assert.deepEqual(listOutputs(out), [], "the partial output is removed");
    record("cancel-conversion", { itemStatus: final.items[0].status });
  });

  it("converts the source with every preset and verifies each output", async function () {
    this.timeout(900_000);
    const presets = await api("getPresets");
    const rows = [];
    for (const preset of presets) {
      const out = freshOutput(`matrix-${preset.id}`);
      // A WebM remux needs a WebM-compatible source stream.
      const input =
        preset.id === "remux-webm" ? "source-vp9.webm" : "source.mp4";
      const base = input.replace(/\.[^.]+$/, "");
      const { final } = await runQueue(
        { inputs: [input], presetId: preset.id, outputDirectory: out },
        { timeout: 240_000 },
      );
      const item = final.items[0];
      assert.equal(
        item.status,
        "done",
        `${preset.id} ended ${item.status}: ${item.error ?? ""} ${item.errorDetail ?? ""}`,
      );
      const files = listOutputs(out);
      assert.deepEqual(
        files,
        [`${base}_converted.${preset.extension}`],
        preset.id,
      );
      const media = probe(item.outputPath);
      const video = media.streams.filter(
        (stream) => stream.codec_type === "video",
      );
      const audio = media.streams.filter(
        (stream) => stream.codec_type === "audio",
      );
      const expected = CATEGORY_EXPECTATIONS[preset.category];
      assert.ok(expected, `unexpected preset category ${preset.category}`);
      const format = FORMAT_BY_EXTENSION[preset.extension];
      assert.ok(
        media.format.format_name.includes(format),
        `${preset.id}: container ${media.format.format_name} should include ${format}`,
      );
      if (expected.video) {
        assert.equal(
          video.length > 0,
          expected.video.length > 0,
          `${preset.id} video`,
        );
        if (video.length > 0) {
          assert.ok(
            expected.video.includes(video[0].codec_name),
            `${preset.id}: video ${video[0].codec_name} not in ${expected.video}`,
          );
        }
      } else {
        // Remux copies the source stream, so the codec is unchanged.
        assert.ok(video.length > 0, `${preset.id} keeps video`);
        assert.equal(
          video[0].codec_name,
          preset.extension === "webm" ? "vp9" : "h264",
          preset.id,
        );
      }
      const wantedAudio = AUDIO_CODEC_BY_EXTENSION[preset.extension];
      if (wantedAudio) {
        assert.equal(audio[0]?.codec_name, wantedAudio, preset.id);
      } else if (Array.isArray(expected.audio) && expected.audio.length === 0) {
        assert.equal(audio.length, 0, `${preset.id} has no audio`);
      } else if (expected.audio) {
        assert.ok(
          expected.audio.includes(audio[0]?.codec_name),
          `${preset.id}: audio ${audio[0]?.codec_name}`,
        );
      }
      if (!["webp", "gif"].includes(preset.extension)) {
        const duration = Number(media.format.duration);
        assert.ok(
          Math.abs(duration - 2) < 0.6,
          `${preset.id}: duration ${duration} should be about 2 s`,
        );
      }
      rows.push({
        id: preset.id,
        extension: preset.extension,
        container: media.format.format_name,
        video: video[0]?.codec_name ?? null,
        audio: audio[0]?.codec_name ?? null,
        bytes: fs.statSync(item.outputPath).size,
        sha256: sha256File(item.outputPath),
      });
    }
    assert.equal(rows.length, 30);

    // Failure mode: WebM cannot hold H.264, so the remux refuses up front and
    // leaves nothing behind.
    const refused = freshOutput("matrix-remux-webm-h264");
    const { final } = await runQueue({
      inputs: ["source.mp4"],
      presetId: "remux-webm",
      outputDirectory: refused,
    });
    assert.equal(final.items[0].status, "failed");
    assert.match(final.items[0].error, /WebM/);
    assert.deepEqual(listOutputs(refused), []);
    record("preset-matrix", { presets: rows.length, outputs: rows });
  });

  it("names outputs predictably and never overwrites", async () => {
    const out = freshOutput("naming");
    // Non-Latin, Cyrillic and accented names survive intact.
    const unicode = "日本語-Привет-café.mp4";
    const first = await runQueue({
      inputs: [unicode],
      presetId: "remux-mp4",
      outputDirectory: out,
    });
    assert.equal(first.final.items[0].status, "done");
    assert.deepEqual(
      listOutputs(out).map((name) => name.normalize("NFC")),
      [`${unicode.replace(".mp4", "")}_converted.mp4`.normalize("NFC")],
    );
    // A second run claims the next free name instead of overwriting.
    await runQueue({
      inputs: ["source.mp4"],
      presetId: "remux-mp4",
      outputDirectory: out,
    });
    const before = sha256File(path.join(out, "source_converted.mp4"));
    await runQueue({
      inputs: ["source.mp4"],
      presetId: "remux-mp4",
      outputDirectory: out,
    });
    assert.ok(fs.existsSync(path.join(out, "source_converted_1.mp4")));
    assert.equal(sha256File(path.join(out, "source_converted.mp4")), before);

    const spaced = "my clip with spaces.mp4";
    const keep = freshOutput("naming-spaces-kept");
    await runQueue({
      inputs: [spaced],
      presetId: "remux-mp4",
      outputDirectory: keep,
      removeSpacesFromFilenames: false,
    });
    assert.deepEqual(listOutputs(keep), ["my clip with spaces_converted.mp4"]);
    const stripped = freshOutput("naming-spaces-removed");
    await runQueue({
      inputs: [spaced],
      presetId: "remux-mp4",
      outputDirectory: stripped,
      removeSpacesFromFilenames: true,
    });
    assert.deepEqual(listOutputs(stripped), ["myclipwithspaces_converted.mp4"]);

    const missing = path.join(OUTPUT, "does-not-exist");
    const refused = await runQueue({
      inputs: ["video-only.mp4"],
      presetId: "remux-mp4",
      outputDirectory: missing,
    });
    assert.equal(refused.final.items[0].status, "failed");
    assert.equal(refused.final.items[0].outputPath, undefined);
    assert.ok(!fs.existsSync(missing));
    if (process.platform !== "win32") {
      const siblings = freshOutput("trailing-space-input");
      const normal = path.join(siblings, "sample.mp4");
      fs.writeFileSync(normal, "different file");
      fs.copyFileSync(FILES["source.mp4"], normal + " ");
      const named = await runQueue({
        inputs: [normal + " "],
        presetId: "remux-mp4",
        outputDirectory: out,
      });
      assert.equal(named.final.items[0].status, "done");
      assert.equal(fs.readFileSync(normal, "utf8"), "different file");
    }
    const originals = freshOutput("original-identity");
    const original = path.join(originals, "original.mp4");
    const slice = spawnSync(env.CONV2_E2E_FFMPEG, [
      "-v",
      "error",
      "-i",
      FILES["long.mp4"],
      "-t",
      "8",
      "-c",
      "copy",
      original,
    ]);
    assert.equal(slice.status, 0);
    const admittedHash = sha256File(original);
    const replacement = "replacement bytes";
    const identitySwap = process.platform === "win32" ? "mtime" : "rename";
    let publishedHash;
    await api("saveSettings", { moveOriginalToTrashOnSuccess: true });
    try {
      await helper("resetCollected");
      await helper("startQueueDetached", {
        inputPaths: [original],
        presetId: "h264-quality",
        gpu: "cpu",
        outputDirectory: out,
      });
      await browser.waitUntil(
        async () => (await helper("collected")).progress.length > 0,
        {
          interval: 25,
          timeout: 30000,
          timeoutMsg: "conversion must have opened the original",
        },
      );
      if (identitySwap === "mtime") {
        // Windows forbids renaming an open input; a new mtime still breaks identity.
        const stamp = new Date(fs.statSync(original).mtimeMs + 3_600_000);
        fs.utimesSync(original, stamp, stamp);
      } else {
        fs.renameSync(original, original + ".held");
        fs.writeFileSync(original, replacement);
      }
      const { final } = await waitForQueueEnd();
      assert.equal(final.items[0].status, "done");
      if (identitySwap === "mtime") {
        assert.ok(
          fs.existsSync(original),
          "the changed original is not trashed",
        );
        assert.equal(sha256File(original), admittedHash);
      } else {
        assert.equal(fs.readFileSync(original, "utf8"), replacement);
        assert.equal(sha256File(original + ".held"), admittedHash);
      }
      publishedHash = sha256File(final.items[0].outputPath);
    } finally {
      await api("saveSettings", { moveOriginalToTrashOnSuccess: false });
    }
    record("output-naming", {
      identitySwap,
      admittedSha256: admittedHash,
      replacementSha256: sha256File(original),
      convertedSha256: publishedHash,
      preexistingOutputSha256: before,
    });
  });

  it("keeps an original that changed mid-conversion and says why", async function () {
    this.timeout(300_000);
    // Only this generated copy can ever be a candidate for the Trash.
    const dir = freshOutput("original-retained");
    const original = path.join(dir, "retained.mp4");
    const slice = spawnSync(env.CONV2_E2E_FFMPEG, [
      "-v",
      "error",
      "-i",
      FILES["long.mp4"],
      "-t",
      "20",
      "-c",
      "copy",
      original,
    ]);
    assert.equal(slice.status, 0);
    const admittedHash = sha256File(original);
    let item;
    try {
      await api("saveSettings", { moveOriginalToTrashOnSuccess: true });
      // The queue list is drawn only for a queue the Convert button started.
      await helper("stubInputFiles", [original]);
      await $("#browseFilesBtn").click();
      await $("#convertBtn").waitForEnabled({ timeout: 10_000 });
      await selectPreset("H.264", "h264-quality");
      await helper("resetCollected");
      await $("#convertBtn").click();
      await browser.waitUntil(
        async () => (await helper("collected")).progress.length > 0,
        {
          interval: 25,
          timeout: 60_000,
          timeoutMsg: "conversion must have opened the original",
        },
      );
      const stamp = new Date(fs.statSync(original).mtimeMs + 3_600_000);
      fs.utimesSync(original, stamp, stamp);
      let last;
      await browser.waitUntil(
        async () => {
          last = (await helper("collected")).snapshots.at(-1);
          return Boolean(
            last &&
            !last.active &&
            last.items.every((entry) => TERMINAL.has(entry.status)),
          );
        },
        {
          timeout: 180_000,
          interval: 300,
          timeoutMsg: "the conversion never finished",
        },
      );
      assert.equal(last.items.length, 1);
      [item] = last.items;
      assert.equal(item.status, "done", item.error ?? "");
      assert.match(item.warning ?? "", /original file was kept/i);
      assert.ok(fs.existsSync(original), "the changed original is not trashed");
      assert.equal(sha256File(original), admittedHash);
      assert.ok(fs.existsSync(item.outputPath), "the output was published");

      const row = $(".conversion-queue-warning");
      await row.waitForDisplayed({
        timeoutMsg: "one file with a warning shows no queue row",
      });
      assert.equal((await $$("#conversionQueueList li")).length, 1);
      assert.equal(await row.getText(), item.warning);
      await browser.waitUntil(
        async () =>
          /warning/.test(await $("#statusMessage").getAttribute("class")),
        { timeoutMsg: "the status line never warned" },
      );
      assert.match(
        await $("#statusMessage").getText(),
        /original file was kept/i,
      );
    } finally {
      await api("saveSettings", { moveOriginalToTrashOnSuccess: false });
      await helper("restoreDialogs");
      if (item?.outputPath) fs.rmSync(item.outputPath, { force: true });
      await clearSelection();
    }
    record("original-retained-warning", { warning: item.warning });
  });

  it("sweeps unlocked abandoned stages before a batch", async () => {
    const out = freshOutput("stage-sweep");
    const stale = ".conv2-stage-v2-disposable";
    const crashed = ".conv2-stage-v2-crashed";
    const kept = ".conv2-stage-v2-kept";
    const legacy = ".conv2-stage-2000000000-0";
    const live = `.conv2-stage-${process.pid}-0`;
    const nested = ".conv2-stage-v2-recovery";
    // A GIF encode's palette is the app's own; any other file is not.
    const paletted = ".conv2-stage-v2-palette";
    const unknown = ".conv2-stage-v2-unknown";
    const seeded = [stale, crashed, kept, legacy, live, nested];
    for (const name of [...seeded, paletted, unknown])
      fs.mkdirSync(path.join(out, name));
    for (const name of [paletted, unknown])
      fs.writeFileSync(path.join(out, name, "palette.png"), "palette bytes");
    fs.writeFileSync(path.join(out, unknown, "notes.bin"), "unknown bytes");
    for (const name of [stale, crashed, nested, paletted, unknown])
      fs.writeFileSync(path.join(out, name, "lease"), "CONV2 stage v2\n");
    fs.writeFileSync(path.join(out, kept, "lease"), "");
    for (const name of [legacy, live, nested])
      fs.writeFileSync(path.join(out, name, "x"), "preserve these bytes");
    for (const name of [crashed, kept])
      fs.writeFileSync(path.join(out, name, "output.mp4"), "partial bytes");

    const { final } = await runQueue({
      inputs: ["source.mp4", "video-only.mp4"],
      presetId: "remux-mp4",
      outputDirectory: out,
    });
    assert.deepEqual(
      final.items.map((item) => item.status),
      ["done", "done"],
    );
    assert.ok(!fs.existsSync(path.join(out, stale)), "the dead pid's stage");
    assert.ok(
      !fs.existsSync(path.join(out, crashed)),
      "an unlocked stage holding only output files",
    );
    assert.ok(
      fs.existsSync(path.join(out, kept, "output.mp4")),
      "a stage whose lease does not match",
    );
    assert.ok(fs.existsSync(path.join(out, live, "x")), "a live pid's stage");
    assert.ok(fs.existsSync(path.join(out, nested, "x")), "recoverable output");
    assert.ok(!fs.existsSync(path.join(out, paletted)), "a palette-only stage");
    assert.deepEqual(
      listOutputs(path.join(out, unknown)),
      ["lease", "notes.bin", "palette.png"],
      "a stage holding an unknown file is left whole",
    );
    assert.equal(
      fs.readFileSync(path.join(out, unknown, "notes.bin"), "utf8"),
      "unknown bytes",
    );
    const names = listOutputs(out);
    assert.deepEqual(
      names.filter((name) => name.startsWith(".conv2-stage-")).sort(),
      [kept, legacy, live, nested, unknown].sort(),
      "only the seeded invalid, live, nested and unknown-file folders remain; the app's own are gone",
    );
    assert.deepEqual(
      names.filter((name) => !name.startsWith(".conv2-stage-")),
      ["source_converted.mp4", "video-only_converted.mp4"],
    );
    for (const item of final.items) {
      assert.ok(
        probe(item.outputPath).streams.some(
          (stream) => stream.codec_type === "video",
        ),
        item.outputPath,
      );
    }
    fs.rmSync(path.join(out, kept), { recursive: true, force: true });
    fs.rmSync(path.join(out, live), { recursive: true, force: true });
    fs.rmSync(path.join(out, nested), { recursive: true, force: true });
    fs.rmSync(path.join(out, legacy), { recursive: true, force: true });
    fs.rmSync(path.join(out, unknown), { recursive: true, force: true });
    record("stale-stage-sweep", {
      swept: [stale, crashed, paletted],
      kept: [kept, legacy, live, nested, unknown],
    });
  });

  it("applies the advanced-format tier each preset names", async function () {
    this.timeout(600_000);
    const advanced = (await api("getSettings")).advancedFormatSettings;
    // Each case reads the tier the preset must use from the live settings,
    // so a preset wired to a neighbouring tier shows up as a different value.
    // "key" is the tier field that tells the tiers apart.
    const cases = [
      {
        id: "av1-best-quality",
        format: "av1",
        tier: "bestQuality",
        key: "quality",
      },
      {
        id: "av1-best-compression",
        format: "av1",
        tier: "bestCompression",
        key: "quality",
      },
      {
        id: "h265-best-quality",
        format: "h265",
        tier: "bestQuality",
        key: "quality",
      },
      {
        id: "gif-best-quality",
        format: "gif",
        tier: "bestQuality",
        key: "fps",
      },
      {
        id: "webp-best-quality",
        format: "webp",
        tier: "bestQuality",
        key: "quality",
      },
    ];
    const rows = [];
    for (const { id, format, tier, key } of cases) {
      const tiers = advanced[format].tiers;
      const wanted = tiers[tier];
      const others = Object.entries(tiers)
        .filter(([name]) => name !== tier)
        .map(([, value]) => value[key]);
      assert.ok(
        !others.includes(wanted[key]),
        `${id}: the ${tier} ${key} must differ from the other tiers for this check`,
      );

      const out = freshOutput(`tier-${id}`);
      const { final, logs } = await runQueue({
        inputs: ["source.mp4"],
        presetId: id,
        outputDirectory: out,
        showDebugOutput: true,
      });
      const item = final.items[0];
      assert.equal(item.status, "done", `${id}: ${item.error ?? ""}`);
      const command = loggedFfmpegCommand(logs);
      const media = probe(item.outputPath);
      const video = media.streams.find(
        (stream) => stream.codec_type === "video",
      );
      const facts = { id, tier };

      if (format === "av1" || format === "h265") {
        assert.equal(
          Number(flagValue(command, "-crf")),
          wanted.quality,
          `${id} crf`,
        );
        assert.equal(
          flagValue(command, "-b:a"),
          `${wanted.audioBitrateKbps}k`,
          `${id} audio`,
        );
        const preset = format === "av1" ? wanted.cpuPreset : wanted.preset;
        assert.equal(
          flagValue(command, "-preset"),
          String(preset),
          `${id} preset`,
        );
        facts.crf = wanted.quality;
        facts.preset = preset;
      }
      if (format === "h265") {
        // The advanced x265 parameters also switch the output to 10-bit.
        assert.equal(
          command.includes(" -x265-params "),
          wanted.useAdvancedParams,
          id,
        );
        assert.equal(
          video.pix_fmt,
          wanted.useAdvancedParams ? "yuv420p10le" : "yuv420p",
          `${id} pixel format`,
        );
        facts.pixFmt = video.pix_fmt;
      }
      if (format === "gif" || format === "webp") {
        assert.ok(command.includes(`floor(t*${wanted.fps}`), `${id} fps`);
        assert.ok(
          command.includes(`'min(${wanted.maxDimension},iw)'`),
          `${id} size`,
        );
        // The 320x240 source is never upscaled.
        assert.equal(
          video.width,
          Math.min(wanted.maxDimension, 320),
          `${id} width`,
        );
        facts.fps = wanted.fps;
      }
      if (format === "gif") {
        assert.ok(
          logs.some(
            (line) =>
              line.includes("Running command: ffmpeg") &&
              line.includes(`max_colors=${wanted.maxColors}`),
          ),
          `${id} colors`,
        );
        // The timestamp cap keeps at most one frame per output interval.
        const frames = countVideoFrames(item.outputPath);
        const expected = 2 * Math.min(15, wanted.fps);
        assert.ok(
          Math.abs(frames - expected) <= 2,
          `${id}: ${frames} frames, expected about ${expected}`,
        );
        facts.frames = frames;
      }
      if (format === "webp") {
        assert.equal(
          flagValue(command, "-quality"),
          String(wanted.quality),
          `${id} quality`,
        );
        assert.ok(["webp", "webp_anim"].includes(video.codec_name), id);
        facts.quality = wanted.quality;
      }
      rows.push(facts);
    }
    record("preset-tier-args", { presets: rows });
  });

  it("copies every audio track unchanged with the compress presets", async function () {
    // Failure modes: a track re-encoded, dropped, merged or reordered; an
    // audio filter or bitrate that forces a re-encode; titles or languages
    // lost in MP4; the preset wired to another tier's CRF or speed.
    this.timeout(600_000);
    const advanced = (await api("getSettings")).advancedFormatSettings;
    const input = FILES["multi-audio.mkv"];
    const source = probe(input).streams.filter(
      (stream) => stream.codec_type === "audio",
    );
    assert.equal(source.length, 3, "the fixture has three audio tracks");
    const sourceHashes = source.map((_, index) =>
      audioPacketHash(input, index),
    );
    const cases = [
      { id: "h265-compress-preserve", format: "h265", video: "hevc" },
      { id: "av1-compress-preserve", format: "av1", video: "av1" },
    ];
    const rows = [];
    for (const { id, format, video } of cases) {
      const wanted = advanced[format].tiers.compressPreserve;
      const out = freshOutput(`audio-copy-${id}`);
      const { final, logs } = await runQueue(
        {
          inputs: ["multi-audio.mkv"],
          presetId: id,
          outputDirectory: out,
          showDebugOutput: true,
        },
        { timeout: 300_000 },
      );
      const item = final.items[0];
      assert.equal(item.status, "done", `${id}: ${item.error ?? ""}`);
      assert.deepEqual(listOutputs(out), [path.basename(item.outputPath)]);
      assert.ok(item.outputPath.endsWith(".mp4"), `${id} writes MP4`);

      const command = loggedFfmpegCommand(logs);
      assert.match(command, /\s-c:a\s+copy\s/, `${id} copies audio`);
      assert.doesNotMatch(command, /\s-af\s/, `${id} has no audio filter`);
      assert.doesNotMatch(command, /\s-b:a(:\d+)?\s/, `${id} sets no bitrate`);
      assert.equal(Number(flagValue(command, "-crf")), wanted.quality, id);
      const preset = format === "av1" ? wanted.cpuPreset : wanted.preset;
      assert.equal(flagValue(command, "-preset"), String(preset), id);

      const media = probe(item.outputPath);
      assert.equal(
        media.streams.find((stream) => stream.codec_type === "video")
          ?.codec_name,
        video,
        `${id} video codec`,
      );
      const audio = media.streams.filter(
        (stream) => stream.codec_type === "audio",
      );
      assert.equal(audio.length, source.length, `${id} keeps every track`);
      const tracks = source.map((want, index) => {
        const got = audio[index];
        const label = `${id} track ${index + 1}`;
        // channel_layout is not compared: MKV and MP4 name 5.1 differently.
        for (const key of ["codec_name", "channels", "sample_rate"]) {
          assert.equal(got[key], want[key], `${label} ${key}`);
        }
        assert.equal(got.tags?.language, want.tags?.language, `${label} lang`);
        assert.equal(
          got.tags?.handler_name,
          want.tags?.title,
          `${label} title`,
        );
        const outputPacketSha256 = audioPacketHash(item.outputPath, index);
        assert.equal(
          outputPacketSha256,
          sourceHashes[index],
          `${label} packets are bit-exact`,
        );
        return {
          codec: got.codec_name,
          title: got.tags?.handler_name,
          sourcePacketSha256: sourceHashes[index],
          outputPacketSha256,
        };
      });
      rows.push({
        id,
        crf: wanted.quality,
        preset,
        bytes: fs.statSync(item.outputPath).size,
        sha256: sha256File(item.outputPath),
        tracks,
      });
    }
    record("audio-copy-presets", { input: sha256File(input), presets: rows });
  });

  it("refuses audio the compress presets cannot copy into MP4", async function () {
    // Failure modes: a silent re-encode of the mu-law track; FFmpeg started
    // and left a partial file; a raw muxer error instead of the reason.
    this.timeout(120_000);
    const input = FILES["unsupported-audio.mkv"];
    const rows = [];
    for (const id of ["h265-compress-preserve", "av1-compress-preserve"]) {
      const out = freshOutput(`audio-copy-refusal-${id}`);
      const { final, logs } = await runQueue({
        inputs: ["unsupported-audio.mkv"],
        presetId: id,
        outputDirectory: out,
        showDebugOutput: true,
      });
      const item = final.items[0];
      assert.equal(item.status, "failed", id);
      assert.match(
        item.error ?? "",
        /Audio track 2 is PCM_MULAW, which cannot be copied into an MP4/,
        id,
      );
      assert.deepEqual(listOutputs(out), [], `${id} writes nothing`);
      assert.ok(
        !logs.some((line) => line.includes("Running command: ffmpeg")),
        `${id} never starts FFmpeg`,
      );
      rows.push({ id, error: item.error });
    }
    record("audio-copy-refusal", { input: sha256File(input), presets: rows });
  });

  it("converts RGB, 4:4:4, 4:2:2, height-audio and rotated sources to playable output", async function () {
    // Failure modes: RGB/4:4:4/4:2:2 pixel formats passed through (High 4:4:4,
    // Rext, gbr tags); RGB tagged full range or untagged; a rotated clip
    // shown sideways; 5.1.2 audio dropped or failing the AAC encode.
    this.timeout(1_200_000);
    const presets = [
      "h264-fast",
      "h265-balanced",
      "h265-compress-preserve",
      "av1-compress-preserve",
      "avi-balanced",
    ];
    const pixelInputs = ["rgb-png.mkv", "yuv444.mp4", "yuv422p10.mkv"];
    const runs = presets.map((presetId) => ({
      presetId,
      inputs: pixelInputs,
    }));
    runs.push(
      { presetId: "h264-fast", inputs: ["height-audio.mkv"] },
      { presetId: "h264-fast", inputs: ["rotated.mp4"] },
    );
    const rows = [];
    for (const { presetId, inputs } of runs) {
      const out = freshOutput(`source-formats-${presetId}-${inputs.length}`);
      const { final } = await runQueue(
        { inputs, presetId, outputDirectory: out },
        { timeout: 300_000 },
      );
      assert.equal(final.items.length, inputs.length, presetId);
      for (const [index, name] of inputs.entries()) {
        const item = final.items[index];
        const label = `${presetId} ${name}`;
        assert.equal(item.status, "done", `${label}: ${item.error ?? ""}`);
        const media = probe(item.outputPath);
        const video = videoOf(media);
        assert.ok(
          ["yuv420p", "yuv420p10le"].includes(video.pix_fmt),
          `${label} pix_fmt ${video.pix_fmt}`,
        );
        if (video.codec_name === "hevc") {
          assert.ok(
            ["Main", "Main 10"].includes(video.profile),
            `${label} HEVC profile ${video.profile}`,
          );
        }
        assert.notEqual(video.color_space, "gbr", `${label} color_space`);
        if (name === "rgb-png.mkv") {
          assert.equal(video.color_space, "bt709", `${label} color_space`);
          assert.equal(video.color_range, "tv", `${label} color_range`);
        }
        if (name === "rotated.mp4") {
          const shown = displaySize(video);
          assert.deepEqual(
            [shown.width, shown.height],
            [240, 320],
            `${label} is displayed upright (rotation ${shown.rotation})`,
          );
        }
        if (name === "height-audio.mkv") {
          assert.ok(
            media.streams.some(
              (stream) =>
                stream.codec_type === "audio" && stream.codec_name === "aac",
            ),
            `${label} keeps an AAC track`,
          );
        }
        rows.push({
          preset: presetId,
          input: name,
          codec: video.codec_name,
          profile: video.profile,
          pixFmt: video.pix_fmt,
          colorSpace: video.color_space,
          colorRange: video.color_range,
          display: `${displaySize(video).width}x${displaySize(video).height}`,
        });
      }
    }
    const flacOut = freshOutput("source-formats-audio-flac-many-channels");
    const { final: flacFinal } = await runQueue(
      {
        inputs: ["many-channels.mkv"],
        presetId: "audio-flac",
        outputDirectory: flacOut,
      },
      { timeout: 300_000 },
    );
    const sourceAudio = probe(FILES["many-channels.mkv"]).streams.filter(
      (stream) => stream.codec_type === "audio",
    );
    assert.equal(sourceAudio.length, 1, "many-channels source audio streams");
    assert.equal(sourceAudio[0].channels, 16, "many-channels source channels");
    const flacItem = flacFinal.items[0];
    assert.equal(
      flacItem.status,
      "done",
      `audio-flac many-channels.mkv: ${flacItem.error ?? ""}`,
    );
    const flacAudio = probe(flacItem.outputPath).streams.filter(
      (stream) => stream.codec_type === "audio",
    );
    assert.equal(flacAudio.length, 1, "audio-flac output audio streams");
    assert.equal(flacAudio[0].codec_name, "flac", "audio-flac output codec");
    assert.equal(flacAudio[0].channels, 8, "audio-flac output channels");
    rows.push({
      preset: "audio-flac",
      input: "many-channels.mkv",
      codec: flacAudio[0].codec_name,
      channels: flacAudio[0].channels,
    });
    record("source-formats", { outputs: rows });
  });

  it("remuxes camera sources without losing audio, frames or subtitles", async function () {
    // Failure modes: tmcd data or mov_text subtitles breaking the MKV mux;
    // B-frame AVI timestamps dropping or duplicating frames; audio
    // re-encoded; a subtitle track lost or left as mov_text.
    this.timeout(300_000);
    const cases = [
      { input: "timecode.mov", id: "remux-mkv" },
      { input: "mov-text.mp4", id: "remux-mkv" },
      { input: "bframes.avi", id: "remux-mkv" },
      { input: "bframes.avi", id: "remux-mp4" },
    ];
    const rows = [];
    for (const { input, id } of cases) {
      const out = freshOutput(`remux-camera-${input}-${id}`);
      const { final } = await runQueue({
        inputs: [input],
        presetId: id,
        outputDirectory: out,
      });
      const item = final.items[0];
      const label = `${id} ${input}`;
      assert.equal(item.status, "done", `${label}: ${item.error ?? ""}`);
      assert.equal(
        audioPacketHash(item.outputPath, 0),
        audioPacketHash(FILES[input], 0),
        `${label} audio is bit-exact`,
      );
      const sourceFrames = countVideoFrames(FILES[input]);
      assert.equal(
        countVideoFrames(item.outputPath),
        sourceFrames,
        `${label} keeps every video frame`,
      );
      const media = probe(item.outputPath);
      if (input === "mov-text.mp4") {
        assert.ok(
          media.streams.some(
            (stream) =>
              stream.codec_type === "subtitle" &&
              stream.codec_name === "subrip",
          ),
          `${label} has a subrip subtitle stream`,
        );
      }
      rows.push({
        preset: id,
        input,
        frames: sourceFrames,
        streams: media.streams.map((stream) => stream.codec_name),
      });
    }
    record("remux-camera-sources", { remuxes: rows });
  });

  it("refuses audio extraction from a silent video with the right reason", async function () {
    // Failure modes: the error blames a missing video track; the job reports
    // done or hangs; an empty or partial audio file is left behind.
    this.timeout(300_000);
    const rows = [];
    for (const id of ["audio-mp3", "audio-aac", "audio-flac"]) {
      const out = freshOutput(`silent-audio-${id}`);
      const { final } = await runQueue({
        inputs: ["video-only.mp4"],
        presetId: id,
        outputDirectory: out,
      });
      const item = final.items[0];
      assert.equal(item.status, "failed", `${id} ended ${item.status}`);
      assert.match(item.error ?? "", /no audio track/i, id);
      assert.doesNotMatch(item.error ?? "", /no video track/i, id);
      assert.deepEqual(listOutputs(out), [], `${id} leaves no output`);
      rows.push({ preset: id, error: item.error });
    }
    record("silent-audio-extract", { refusals: rows });
  });

  it("accepts, converts and remuxes transport-stream, MXF and GIF inputs", async function () {
    // Failure modes: the picker or drop refuses the extension; a 4:2:2 or
    // paletted source reaches H.264 unconverted; a TS remux drops frames;
    // a text file slips through the widened filter.
    this.timeout(600_000);
    const newInputs = [
      "clip.ts",
      "clip.mts",
      "clip.mxf",
      "clip.gif",
      "clip.wmv",
    ];
    // The WMV case only counts if the fixture really is ASF with WMV2 and WMA2.
    const wmv = probe(FILES["clip.wmv"]);
    assert.equal(wmv.format.format_name, "asf");
    assert.deepEqual(wmv.streams.map((stream) => stream.codec_name).sort(), [
      "wmav2",
      "wmv2",
    ]);
    const names = async () => {
      const found = [];
      for (const element of await $$(
        ".selected-file-item .selected-file-name",
      )) {
        found.push(await element.getText());
      }
      return found;
    };
    const expectListed = async (label) => {
      await browser
        .waitUntil(async () => (await names()).length === newInputs.length, {
          timeout: 5000,
          interval: 100,
        })
        .catch(() => undefined);
      assert.deepEqual(await names(), newInputs, label);
      assert.doesNotMatch(
        (await $("#statusMessage").getAttribute("class")) ?? "",
        /visible/,
        `${label} hides the refusal`,
      );
    };
    try {
      await clearSelection();
      // Refuse first: later successful picks clear the error status.
      await helper("stubInputFiles", [FILES["notes.txt"]]);
      await $("#browseFilesBtn").click();
      await browser.pause(300);
      assert.match(
        await $("#statusMessage").getText(),
        /Unsupported file type/,
      );
      assert.deepEqual(await names(), [], "notes.txt is not listed");

      await helper(
        "stubInputFiles",
        newInputs.map((name) => FILES[name]),
      );
      await $("#browseFilesBtn").click();
      await expectListed("file picker");
      await clearSelection();

      await browser.execute(
        async (paths) => {
          await window.__TAURI__.core.invoke("e2e_emit_drag_drop", { paths });
        },
        newInputs.map((name) => FILES[name]),
      );
      await expectListed("drag-drop");
      await clearSelection();
    } finally {
      await helper("restoreDialogs");
      await clearSelection();
      // Hiding keeps the error class and text; later tests read them.
      await browser.execute(() => {
        const status = document.getElementById("statusMessage");
        status.className = "status-message";
        status.querySelector(".status-text")?.replaceChildren();
      });
    }

    const converted = [];
    for (const input of newInputs) {
      const out = freshOutput(`input-types-${input}`);
      const { final } = await runQueue({
        inputs: [input],
        presetId: "h264-fast",
        outputDirectory: out,
      });
      const item = final.items[0];
      assert.equal(item.status, "done", `${input}: ${item.error ?? ""}`);
      const media = probe(item.outputPath);
      const video = videoOf(media);
      assert.equal(video?.codec_name, "h264", `${input} codec`);
      if (input === "clip.wmv") {
        assert.ok(
          media.streams.some((stream) => stream.codec_name === "aac"),
          "the WMA track survives",
        );
        const duration = Number(media.format.duration);
        assert.ok(Math.abs(duration - 2) < 0.6, `WMV duration ${duration}`);
      }
      assert.equal(video?.pix_fmt, "yuv420p", `${input} pix_fmt`);
      converted.push({ input, codec: video.codec_name, pixFmt: video.pix_fmt });
    }

    const sourceFrames = countVideoFrames(FILES["clip.ts"]);
    const remuxed = [];
    for (const id of ["remux-mkv", "remux-mp4"]) {
      const out = freshOutput(`input-types-${id}`);
      const { final } = await runQueue({
        inputs: ["clip.ts"],
        presetId: id,
        outputDirectory: out,
      });
      const item = final.items[0];
      assert.equal(item.status, "done", `${id} clip.ts: ${item.error ?? ""}`);
      assert.equal(
        countVideoFrames(item.outputPath),
        sourceFrames,
        `${id} keeps every video frame`,
      );
      remuxed.push({ preset: id, frames: sourceFrames });
    }
    record("input-types", { inputs: newInputs, converted, remuxed });
  });

  it("merges, validates, persists and resets settings", async () => {
    const before = await api("getSettings");
    await api("saveSettings", { theme: "light" });
    const light = await api("getSettings");
    assert.equal(light.theme, "light");
    assert.equal(light.outputDirectory, before.outputDirectory);
    assert.equal(readSettingsFile().theme, "light", "the change reaches disk");

    // Unknown keys are ignored, never persisted.
    await api("saveSettings", { bogusKey: 1, theme: "dark" });
    assert.equal("bogusKey" in (await api("getSettings")), false);
    assert.equal("bogusKey" in readSettingsFile(), false);

    // Nested objects merge one level deeper than a plain overwrite.
    const gifBefore = before.advancedFormatSettings.gif;
    await api("saveSettings", {
      advancedFormatSettings: { gif: { loopMode: "once" } },
    });
    const merged = (await api("getSettings")).advancedFormatSettings.gif;
    assert.equal(merged.loopMode, "once");
    assert.deepEqual(merged.tiers, gifBefore.tiers);
    await api("saveSettings", { uiPanels: { gpuExpanded: true } });
    const panels = (await api("getSettings")).uiPanels;
    assert.equal(panels.gpuExpanded, true);
    assert.equal(typeof panels.presetExpanded, "boolean");

    // A bad value is rejected or normalized, never stored as given.
    await api("saveSettings", { theme: "neon" }).catch(() => undefined);
    assert.ok(
      ["system", "dark", "light", "custom"].includes(
        (await api("getSettings")).theme,
      ),
    );
    await api("saveSettings", { showDebugOutput: "yes" }).catch(
      () => undefined,
    );
    assert.equal(typeof (await api("getSettings")).showDebugOutput, "boolean");

    for (const [requested, effective] of [
      [512, 320],
      [151, 160],
    ]) {
      await api("saveSettings", {
        advancedFormatSettings: {
          avi: {
            tiers: { balanced: { audioBitrateKbps: requested } },
          },
        },
      });
      assert.equal(
        readSettingsFile().advancedFormatSettings.avi.tiers.balanced
          .audioBitrateKbps,
        effective,
      );
    }

    // Reset restores the defaults; the profile baseline is put back after.
    const defaults = await api("getDefaultSettings");
    const reset = await api("resetSettings");
    assert.deepEqual(reset, defaults);
    assert.deepEqual(await api("getSettings"), defaults);

    const settingsPath = path.join(DATA_DIR, "settings.json");
    const settingsBackupPath = path.join(DATA_DIR, "settings.json.e2e-backup");
    const previousChannel = defaults.updateChannel;
    const nextChannel = previousChannel === "beta" ? "stable" : "beta";
    assert.ok(fs.existsSync(settingsPath), "the profile settings file exists");
    assert.ok(
      !fs.existsSync(settingsBackupPath),
      "the settings backup path is unused",
    );
    fs.renameSync(settingsPath, settingsBackupPath);
    try {
      fs.mkdirSync(settingsPath);
      await assert.rejects(api("setUpdateChannel", nextChannel));
      assert.equal(
        (await api("getSettings")).updateChannel,
        previousChannel,
        "a failed channel save leaves the settings cache unchanged",
      );
    } finally {
      fs.rmSync(settingsPath, { recursive: true, force: true });
      fs.renameSync(settingsBackupPath, settingsPath);
    }

    await api("setUpdateChannel", nextChannel);
    assert.equal((await api("getSettings")).updateChannel, nextChannel);
    assert.equal(readSettingsFile().updateChannel, nextChannel);
    await api("setUpdateChannel", previousChannel);
    assert.equal((await api("getSettings")).updateChannel, previousChannel);

    await api("saveSettings", E2E_BASELINE);
    assert.equal((await api("getSettings")).outputDirectory, OUTPUT);
    record("settings-patch");
  });

  it("handles the file picker, selection list and dialogs without surprises", async function () {
    this.timeout(300_000);
    const modes = [];
    const mode = (name) => modes.push(name);
    const names = async () => {
      const found = [];
      for (const element of await $$(
        ".selected-file-item .selected-file-name",
      )) {
        found.push(await element.getText());
      }
      return found;
    };
    const expectNames = async (expected, label) => {
      await browser
        .waitUntil(
          async () =>
            JSON.stringify(
              (await names()).map((name) => name.normalize("NFC")),
            ) === JSON.stringify(expected.map((name) => name.normalize("NFC"))),
          { timeout: 5000, interval: 100 },
        )
        .catch(async () => {
          assert.deepEqual(await names(), expected, label);
        });
    };
    const pick = async (...files) => {
      await helper(
        "stubInputFiles",
        files.map((name) => FILES[name] ?? name),
      );
      await $("#browseFilesBtn").click();
      // The picker resolves asynchronously; give the renderer a turn.
      await browser.pause(300);
    };
    const statusState = async () => ({
      className: await $("#statusMessage").getAttribute("class"),
      text: await $("#statusMessage").getText(),
    });
    await helper("resetCollected");

    // 1. Nothing selected: Convert stays disabled.
    assert.equal(await $("#convertBtn").isEnabled(), false);
    mode("convert-disabled-without-files");
    // 14. The missing-FFmpeg banner stays hidden when FFmpeg works.
    assert.equal(await $("#ffmpegWarning").isDisplayed(), false);
    mode("ffmpeg-warning-hidden");

    // 2. A cancelled dialog changes nothing and raises no error.
    await pick();
    await expectNames([], "empty list");
    assert.doesNotMatch((await statusState()).className ?? "", /error/);
    mode("cancelled-dialog-is-silent");

    // 3. A non-video file is refused with a clear message.
    await pick("notes.txt");
    await expectNames([], "empty list");
    const refused = await statusState();
    assert.match(refused.className, /error/);
    assert.match(refused.text, /Unsupported file type/);
    mode("non-video-refused");

    // 4. A mixed pick keeps only the video.
    await pick("notes.txt", "source.mp4");
    await expectNames(["source.mp4"], "one file");
    mode("mixed-pick-filtered");

    // 5. Picking the same file again does not duplicate it.
    await pick("source.mp4");
    await expectNames(["source.mp4"], "one file");
    mode("duplicates-ignored");

    // 6. Remove drops one entry and keeps the rest in order.
    await pick("video-only.mp4");
    await expectNames(["source.mp4", "video-only.mp4"], "two files");
    const removeButtons = await $$(".selected-file-item button");
    // Each row has Up, Down, Remove; the first row's Remove is the third.
    await removeButtons[2].click();
    await expectNames(["video-only.mp4"], "first file removed");
    mode("remove-one-file");

    // 7. Clear empties the list and disables Convert again.
    await $("#clearSelectedFilesBtn").click();
    await expectNames([], "empty list");
    assert.equal(await $("#convertBtn").isEnabled(), false);
    mode("clear-selection");

    // 8. Non-Latin names render exactly.
    const unicode = "日本語-Привет-café.mp4";
    await pick(unicode);
    await expectNames([unicode], "unicode name");
    await $("#clearSelectedFilesBtn").click();
    mode("unicode-name-listed");

    // 9. A search with no match shows the empty state, and clearing restores.
    if (!(await $("#presetSearch").isDisplayed())) {
      await $("#presetPanelToggle").click();
    }
    await $("#presetSearch").setValue("zzzz-no-such-preset");
    await browser.waitUntil(
      async () => (await $$(".preset-empty-state")).length > 0,
      {
        timeout: 5000,
        timeoutMsg: "no empty state for an unmatched search",
      },
    );
    assert.equal((await $$(".preset-card")).length, 0);
    // Clear the box the way a user does: type, then delete.
    await $("#presetSearch").setValue("x");
    await browser.keys("Backspace");
    await browser.waitUntil(async () => (await $$(".preset-card")).length > 0, {
      timeout: 5000,
      timeoutMsg: "clearing the search did not restore the presets",
    });
    mode("preset-search-empty-state");

    // 10. A corrupt file fails with a friendly status and offers details.
    let openedH264 = false;
    for (const parent of await $$(".preset-parent-btn")) {
      if ((await parent.$(".preset-parent-label").getText()) === "H.264") {
        await parent.click();
        openedH264 = true;
        // The click re-renders the list, so the remaining elements are stale.
        break;
      }
    }
    assert.ok(openedH264, "the H.264 preset group was found and opened");
    await $('.preset-card[data-preset-id="h264-fast"]').click();
    const waitIdle = () =>
      browser.waitUntil(
        async () => (await $("#convertBtn").isEnabled()) === true,
        {
          timeout: 60_000,
          timeoutMsg: "Convert never re-enabled",
        },
      );
    await pick("corrupt.mp4");
    await $("#convertBtn").click();
    await browser.waitUntil(
      async () => /error/.test((await statusState()).className ?? ""),
      { timeout: 60_000, timeoutMsg: "no error status for a corrupt file" },
    );
    await waitIdle();
    assert.match((await statusState()).text, /couldn't read this file/);
    assert.equal(await $("#statusDetailsBtn").isDisplayed(), true);
    assert.equal(await $("#cancelBtn").isDisplayed(), false);
    assert.equal(
      fs.existsSync(path.join(OUTPUT, "corrupt_converted.mp4")),
      false,
      "no partial output for the corrupt file",
    );
    assert.equal(await $("#retryFailedQueueBtn").isDisplayed(), true);
    mode("single-failure-offers-retry");
    mode("corrupt-file-reports-and-recovers");

    // A mixed batch lists every file and offers Retry for the failed one.
    await $("#clearSelectedFilesBtn").click();
    await pick("source.mp4", "corrupt.mp4");
    await $("#convertBtn").click();
    await $("#retryFailedQueueBtn").waitForDisplayed({
      timeout: 60_000,
      timeoutMsg: "no Retry failed button after a failed batch file",
    });
    await waitIdle();
    assert.equal((await $$("#conversionQueueList li")).length, 2);
    assert.ok(fs.existsSync(path.join(OUTPUT, "source_converted.mp4")));
    mode("mixed-batch-offers-retry");

    // 11 and 12. During a long conversion Cancel shows and Convert is locked.
    // Cancel asks first: "No, Continue" keeps going, "Yes, Cancel" stops it.
    await $("#clearSelectedFilesBtn").click();
    await $('.preset-card[data-preset-id="h264-quality"]').click();
    await pick("long.mp4");
    assert.equal(
      await $("#cancelBtn").isDisplayed(),
      false,
      "Cancel hidden when idle",
    );
    await helper("resetCollected");
    await $("#convertBtn").click();
    await browser.waitUntil(
      async () => (await $("#cancelBtn").isDisplayed()) === true,
      {
        timeout: 60_000,
        timeoutMsg: "Cancel never appeared during a conversion",
      },
    );
    mode("cancel-visible-only-while-converting");
    assert.equal(await $("#convertBtn").isEnabled(), false);
    await $("#convertBtn")
      .click()
      .catch(() => undefined);
    await $("#cancelBtn").click();
    await $("#dynamicModal").waitForDisplayed({ timeout: 5000 });
    await $("#modalCancel").click();
    await $("#dynamicModal").waitForDisplayed({ timeout: 5000, reverse: true });
    assert.equal(
      await $("#cancelBtn").isDisplayed(),
      true,
      "No, Continue keeps the conversion running",
    );
    mode("cancel-confirmation-can-be-declined");
    await $("#cancelBtn").click();
    await $("#dynamicModal").waitForDisplayed({ timeout: 5000 });
    await $("#modalConfirm").click();
    await browser.waitUntil(
      async () => (await $("#cancelBtn").isDisplayed()) === false,
      {
        timeout: 60_000,
        timeoutMsg: "Cancel stayed visible after confirming",
      },
    );
    await waitIdle();
    const collected = await helper("collected");
    assert.ok(
      collected.snapshots.some(
        (snapshot) => snapshot.items[0]?.status === "running",
      ),
      "the queue did start",
    );
    assert.equal(
      collected.snapshots.at(-1).items[0].status,
      "cancelled",
      "the confirmed cancel stopped the file",
    );
    assert.equal(
      new Set(collected.snapshots.map((snapshot) => snapshot.items.length))
        .size,
      1,
      "a second click on Convert did not start a second queue",
    );
    assert.deepEqual(
      fs
        .readdirSync(OUTPUT)
        .filter((name) => name.startsWith("long_converted")),
      [],
      "the partial output is removed",
    );
    mode("convert-locked-while-running");
    await $("#clearSelectedFilesBtn").click();
    await helper("restoreDialogs");

    // 13. Settings opens and Escape closes it, returning focus to the button.
    // WebKit does not focus a button on click, so focus it first: the app
    // returns focus to whatever had it when the dialog opened.
    await browser.execute(() => document.getElementById("settingsBtn").focus());
    await $("#settingsBtn").click();
    await $("#settingsModal").waitForDisplayed({ timeout: 5000 });
    await $("#settingsDebugTab").click();
    if (!(await $("#debugOutputCheck").isSelected())) {
      await $("label:has(#debugOutputCheck)").click();
    }
    await helper("deliverMenuAction", {
      action: "open-files",
      payload: { paths: [FILES["source.mp4"]] },
    });
    await expectNames([], "file waits while Settings is active");
    await helper("deliverMenuAction", { action: "show-logs" });
    await $("#logsModal").waitForDisplayed();
    await browser.execute(() => document.getElementById("copyLogsBtn").focus());
    await browser.keys("Tab");
    assert.equal(
      await browser.execute(() => document.activeElement?.id),
      "closeLogs",
    );
    await browser.keys("Escape");
    await $("#logsModal").waitForDisplayed({ reverse: true });
    assert.equal(await $("#settingsModal").isDisplayed(), true);
    mode("nested-logs-traps-focus");
    await browser.keys("Escape");
    await $("#settingsModal").waitForDisplayed({
      timeout: 5000,
      reverse: true,
    });
    const focused = await browser.execute(
      () => document.activeElement?.id ?? "",
    );
    assert.equal(focused, "settingsBtn");
    mode("settings-escape-restores-focus");
    await expectNames(["source.mp4"], "file delivered after closing Settings");
    await $("#clearSelectedFilesBtn").click();
    mode("deferred-open-files");

    assert.equal(modes.length, 19, `modes: ${modes.join(", ")}`);
    record("ui-failure-modes", { modes });
  });

  it("passes axe checks in every theme", async function () {
    this.timeout(180_000);
    // axe skips disabled controls, so check the state users act in: a file is
    // selected and Convert is enabled.
    await helper("stubInputFiles", [FILES["source.mp4"]]);
    await $("#browseFilesBtn").click();
    await $("#convertBtn").waitForEnabled({ timeout: 10_000 });
    // The file probe fills the details line asynchronously; axe must see it.
    await browser.waitUntil(
      async () => ((await $("#fileDetails").getText()) ?? "").trim().length > 0,
      { timeout: 15_000, timeoutMsg: "the file details line never filled in" },
    );
    await waitForAnimationsToSettle();
    await browser.execute(AXE_SOURCE);
    const reports = [];
    for (const theme of THEMES) {
      await selectAppearance({ theme });
      const encoded = await browser.executeAsync((done) => {
        window.axe
          .run(document, {
            runOnly: {
              type: "tag",
              values: ["wcag2a", "wcag2aa", "best-practice"],
            },
          })
          .then((result) =>
            done(
              JSON.stringify({
                violations: result.violations.map((violation) => ({
                  id: violation.id,
                  impact: violation.impact,
                  nodes: violation.nodes.slice(0, 5).map((node) => ({
                    target: node.target.join(" "),
                    data: node.any[0] ? node.any[0].data : null,
                  })),
                })),
                passes: result.passes.length,
              }).replace(
                /[\u0080-\uffff]/g,
                (char) =>
                  `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
              ),
            ),
          );
      });
      const report = JSON.parse(encoded);
      reports.push({
        theme,
        violations: report.violations,
        passes: report.passes,
      });
    }
    const KNOWN = {};
    const found = (report) =>
      report.violations
        .flatMap((violation) =>
          violation.nodes.map((node) => `${violation.id}:${node.target}`),
        )
        .sort();
    const failing = reports
      .filter(
        (report) =>
          JSON.stringify(found(report)) !==
          JSON.stringify((KNOWN[report.theme] ?? []).sort()),
      )
      .map((report) => ({ ...report, expected: KNOWN[report.theme] ?? [] }));
    assert.deepEqual(
      failing,
      [],
      `axe violations: ${JSON.stringify(failing, null, 1)}`,
    );
    await selectAppearance({ theme: "dark" });
    await $("#clearSelectedFilesBtn").click();
    await helper("restoreDialogs");
    record("accessibility-themes", {
      themes: reports.map(({ theme, passes }) => ({ theme, passes })),
      knownFindings: KNOWN,
    });
  });

  it("captures the main window and settings in every theme", async function () {
    this.timeout(120_000);
    assert.ok(SCREENSHOT_DIR, "CONV2_E2E_SCREENSHOTS is set by the gate");
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const shots = [];
    const capture = async (name) => {
      const file = `${name}.png`;
      const target = path.join(SCREENSHOT_DIR, file);
      await browser.saveScreenshot(target);
      assert.ok(fs.statSync(target).size > 2000, `${file} is not blank`);
      shots.push({ name, file, sha256: sha256File(target) });
    };
    for (const theme of THEMES) {
      await selectAppearance({ theme });
      await capture(`main-${theme}`);
      await openSettings();
      await waitForAnimationsToSettle();
      await capture(`settings-${theme}`);
      await closeSettings();
    }
    await selectAppearance({ theme: "dark" });
    record("ui-screenshots", { shots });
  });

  it("keeps the danger and update buttons readable at rest and hovered", async function () {
    this.timeout(240_000);
    const rows = [];
    const disabledConvert = [];
    await clearSelection();
    assert.equal((await $$(".selected-file-item")).length, 0);
    for (const style of ["glass", "flat"]) {
      for (const theme of THEMES) {
        await selectAppearance({ theme, style });
        assert.equal(await $("#settingsModal").isDisplayed(), false);
        const ratio = await assertReadableDisabled(
          "#convertBtn",
          `${style} ${theme} #convertBtn`,
        );
        disabledConvert.push({ style, theme, ratio });
      }
    }
    await selectAppearance({ theme: "dark", style: "glass" });
    await withUpdateOffer(async () => {
      for (const theme of THEMES) {
        await selectAppearance({ theme });
        const update = await assertReadableAtRestAndHover(
          "#checkUpdateBtn.btn-update-available",
          "--accent-hover",
          `${theme} Update Available!`,
        );
        await $("label:has(#moveOriginalToTrashOnSuccessCheck)").click();
        await $("#dynamicModal").waitForDisplayed({ timeout: 5_000 });
        let danger;
        try {
          danger = await assertReadableAtRestAndHover(
            "#modalConfirm.btn-danger",
            "--error",
            `${theme} #modalConfirm`,
          );
        } finally {
          await $("#modalCancel").click();
          await $("#dynamicModal").waitForDisplayed({ reverse: true });
        }
        assert.equal(
          (await api("getSettings")).moveOriginalToTrashOnSuccess,
          false,
        );
        rows.push({ theme, update, danger });
      }
      await selectAppearance({ theme: "dark" });
    });
    record("button-hover-contrast", { ratios: rows, disabledConvert });
  });

  it("cancels an update download and offers it again", async function () {
    this.timeout(180_000);
    const labels = [];
    await withUpdateOffer(async (feed) => {
      const button = $("#checkUpdateBtn");
      const downloading = async (count) => {
        await button.click();
        await browser.waitUntil(
          async () => /^Cancel download \d+%$/.test(await button.getText()),
          { timeout: 30_000, timeoutMsg: "no cancel label with a percentage" },
        );
        assert.equal(feed.downloads.length, count);
        assert.equal(await button.isEnabled(), true);
        labels.push(await button.getText());
      };
      const cancelled = async (download) => {
        await browser.waitUntil(() => download.closed, {
          timeout: 15_000,
          timeoutMsg: "the transfer kept running after the cancel",
        });
        await waitForButtonText("Update Available!");
        assert.equal(await button.isEnabled(), true);
      };

      await downloading(1);
      await browser.execute(AXE_SOURCE);
      const name = await browser.execute(() => {
        window.axe.setup(document.body);
        try {
          return window.axe.commons.text.accessibleText(
            document.getElementById("checkUpdateBtn"),
          );
        } finally {
          window.axe.teardown();
        }
      });
      assert.equal(name, "Cancel download");
      // The second click of a double click is ignored.
      await browser.execute(() =>
        document
          .getElementById("checkUpdateBtn")
          .dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })),
      );
      await browser.pause(1000);
      assert.equal(feed.downloads[0].closed, false, "a double click cancelled");
      assert.match(await button.getText(), /^Cancel download/);

      await button.click();
      await cancelled(feed.downloads[0]);
      await downloading(2);
      await button.click();
      await cancelled(feed.downloads[1]);
    });
    record("update-download-cancel", { labels });
  });

  it("blocks reload shortcuts and the page menu outside text fields", async () => {
    // The guard is an init script of the main window. A reload would drop the
    // renderer's view of a running batch while FFmpeg keeps going.
    const outcome = await browser.execute(() => {
      // A text selection keeps the native menu; start without one.
      window.getSelection()?.removeAllRanges();
      const dispatch = (target, event) => {
        target.dispatchEvent(event);
        return event.defaultPrevented;
      };
      const key = (init) =>
        dispatch(
          document.body,
          new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
      const menu = (target) =>
        dispatch(
          target,
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
        );
      return {
        installed: window.__CONV2_WEBVIEW_GUARD__ === true,
        f5: key({ key: "F5" }),
        ctrlR: key({ key: "r", ctrlKey: true }),
        metaR: key({ key: "R", metaKey: true }),
        ctrlP: key({ key: "p", ctrlKey: true }),
        // Alt changes the meaning of the chord, so the guard leaves it alone.
        ctrlAltR: key({ key: "r", ctrlKey: true, altKey: true }),
        pageMenu: menu(document.getElementById("dropZone")),
        searchMenu: menu(document.getElementById("presetSearch")),
      };
    });
    assert.equal(outcome.installed, true, "the guard script ran");
    assert.equal(outcome.f5, true, "F5 is blocked");
    assert.equal(outcome.ctrlR, true, "Ctrl+R is blocked");
    assert.equal(outcome.metaR, true, "Cmd+R is blocked");
    assert.equal(outcome.ctrlP, true, "Ctrl+P is blocked");
    assert.equal(outcome.ctrlAltR, false, "Ctrl+Alt+R is not a reload chord");
    assert.equal(outcome.pageMenu, true, "the page context menu is blocked");
    assert.equal(
      outcome.searchMenu,
      false,
      "a text field keeps its Cut, Copy and Paste menu",
    );
    record("reload-guard", outcome);
  });

  it("retries a requested GPU encoder on the CPU when it is unavailable", async function () {
    this.timeout(180_000);
    // Requesting a vendor that this machine does not have drives the real
    // support probe and the queue's CPU-retry path. If a real NVIDIA encoder
    // is present, the first attempt succeeds and no fallback is expected.
    const capabilities = await api("getGpuCapabilities", "h264");
    const nvidia = capabilities.matrix.h264?.nvidia;
    const out = freshOutput("gpu-fallback");
    const { final, logs } = await runQueue({
      inputs: ["source.mp4"],
      presetId: "h264-fast",
      outputDirectory: out,
      gpu: "nvidia",
      showDebugOutput: true,
    });
    const item = final.items[0];
    assert.equal(item.status, "done", item.error ?? "");
    assert.ok(item.outputPath && fs.existsSync(item.outputPath));
    const media = probe(item.outputPath);
    assert.equal(
      media.streams.find((stream) => stream.codec_type === "video")?.codec_name,
      "h264",
    );
    if (nvidia?.available) {
      assert.notEqual(
        item.usedCpuFallback,
        true,
        "a real NVENC path needs no retry",
      );
    } else {
      assert.equal(item.usedCpuFallback, true, "the queue retried on the CPU");
      assert.ok(
        logs.some((line) => line.includes("[GPU fallback]")),
        "the fallback is reported in the debug log",
      );
    }
    record("gpu-fallback", {
      nvidiaAvailable: Boolean(nvidia?.available),
      usedCpuFallback: Boolean(item.usedCpuFallback),
    });
  });

  it("encodes RGB, 4:2:2, HDR and rotated sources on NVENC without a CPU retry", async function () {
    // Failure modes: a cuvid decoder forced onto 4:2:2 or RGB input (hang);
    // 4:2:2 or RGB handed to hevc_nvenc; HDR10 flattened to 8-bit or losing
    // its transfer and mastering metadata; rotation lost; a silent CPU retry.
    this.timeout(900_000);
    const capabilities = await api("getGpuCapabilities", "h265");
    const nvidia = capabilities.matrix.h265?.nvidia;
    if (!nvidia?.available) {
      record("gpu-source-formats", { nvidiaAvailable: false });
      return;
    }
    const tenBit = new Set(["yuv422p10.mkv", "hdr10.mkv"]);
    const rows = [];
    for (const name of [
      "rotated.mp4",
      "yuv422p10.mkv",
      "rgb-png.mkv",
      "hdr10.mkv",
    ]) {
      const out = freshOutput(`gpu-source-formats-${name}`);
      const { final, logs } = await runQueue(
        {
          inputs: [name],
          presetId: "h265-compress-preserve",
          outputDirectory: out,
          gpu: "nvidia",
          showDebugOutput: true,
        },
        { timeout: 120_000 },
      );
      const item = final.items[0];
      assert.equal(item.status, "done", `${name}: ${item.error ?? ""}`);
      assert.notEqual(item.usedCpuFallback, true, `${name} needs no CPU retry`);
      const command = loggedFfmpegCommand(logs);
      assert.match(command, /hevc_nvenc/, `${name} encodes with NVENC`);
      assert.doesNotMatch(command, /_cuvid/, `${name} uses no cuvid decoder`);
      const video = videoOf(probe(item.outputPath));
      assert.ok(
        ["yuv420p", "yuv420p10le"].includes(video.pix_fmt),
        `${name} pix_fmt ${video.pix_fmt}`,
      );
      assert.ok(
        ["Main", "Main 10"].includes(video.profile),
        `${name} HEVC profile ${video.profile}`,
      );
      if (tenBit.has(name)) {
        assert.equal(video.pix_fmt, "yuv420p10le", `${name} stays 10-bit`);
        assert.equal(video.profile, "Main 10", `${name} profile`);
      }
      if (name === "rotated.mp4") {
        const shown = displaySize(video);
        assert.deepEqual(
          [shown.width, shown.height],
          [240, 320],
          `${name} is displayed upright (rotation ${shown.rotation})`,
        );
      }
      if (name === "hdr10.mkv") {
        assert.equal(video.color_transfer, "smpte2084", "HDR transfer kept");
        assert.ok(
          firstFrameSideData(item.outputPath).includes(
            "Mastering display metadata",
          ),
          "the first frame keeps its mastering display metadata",
        );
      }
      rows.push({ input: name, profile: video.profile, pixFmt: video.pix_fmt });
    }
    record("gpu-source-formats", { nvidiaAvailable: true, outputs: rows });
  });

  it("accepts a native drag-drop event", async () => {
    await browser.execute(
      async (paths) => {
        await window.__TAURI__.core.invoke("e2e_emit_drag_drop", { paths });
      },
      [FILES["source.mp4"]],
    );
    await browser.waitUntil(
      async () =>
        (await $$(".selected-file-item .selected-file-name")).length === 1,
      {
        timeout: 10_000,
        timeoutMsg: "the dropped file never reached the selection list",
      },
    );
    assert.equal(
      await $(".selected-file-item .selected-file-name").getText(),
      "source.mp4",
    );
    await $("#clearSelectedFilesBtn").click();
    record("drag-drop");
  });

  it("runs the setup tour, switches themes, and fits a narrow window", async function () {
    this.timeout(180_000);
    // Theme and UI style through the real controls, not by setting attributes.
    await browser.execute(() => document.getElementById("settingsBtn").focus());
    await $("#settingsBtn").click();
    await $("#settingsModal").waitForDisplayed();
    await $('.theme-option[data-theme="light"]').click();
    await browser.waitUntil(
      async () => (await api("getSettings")).theme === "light",
      {
        timeout: 10_000,
        timeoutMsg: "the theme change never persisted",
      },
    );
    await $('.theme-option[data-style="flat"]').click();
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () => document.documentElement.dataset.uiStyle,
        )) === "flat",
      { timeout: 10_000, timeoutMsg: "the flat UI style never applied" },
    );

    // Replay the tour and step through every presentation, including spotlight.
    await $("#replaySetupWizardBtn").click();
    await $("#setupWizardModal").waitForDisplayed({ timeout: 10_000 });
    const stepLabel = async () =>
      (await $("#setupWizardStepLabel").getText()).trim();
    const nextStep = async (step) => {
      await $("#setupWizardNextBtn").click();
      await browser.waitUntil(
        async () => (await stepLabel()) === `Step ${step} of 10`,
        {
          timeout: 10_000,
          timeoutMsg: `the tour did not reach step ${step}`,
        },
      );
    };
    // Step 1 theme options must expose the persisted selection.
    assert.equal(
      await $('.wizard-theme-option[data-theme="light"]').getAttribute(
        "aria-checked",
      ),
      "true",
    );
    assert.equal(
      await $('.wizard-style-option[data-style="flat"]').getAttribute(
        "aria-checked",
      ),
      "true",
    );
    await nextStep(2);
    await nextStep(3);
    await nextStep(4);
    await nextStep(5);
    await nextStep(6);
    // Step 7 is a spotlight step over the drop zone.
    await nextStep(7);
    await browser.waitUntil(
      async () =>
        (await browser.execute(() =>
          document
            .getElementById("setupWizardModal")
            .classList.contains("spotlight-mode"),
        )) === true,
      { timeout: 10_000, timeoutMsg: "the tour never entered spotlight mode" },
    );
    await browser.keys("Escape");
    await $("#setupWizardModal").waitForDisplayed({ reverse: true });
    assert.equal((await api("getSettings")).setupWizardCompleted, true);

    // 640x560 is above the configured 600x500 minimum but narrower than the
    // two-column layout threshold; nothing may overflow horizontally.
    await browser.execute(async () => {
      const { getCurrentWindow, LogicalSize } = window.__TAURI__.window;
      await getCurrentWindow().setSize(new LogicalSize(640, 560));
    });
    await browser.pause(400);
    assert.equal(
      await browser.execute(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
      true,
      "the narrow window overflows horizontally",
    );
    assert.equal(await $("#convertBtn").isDisplayed(), true);
    assert.equal(await $("#presetPanelToggle").isDisplayed(), true);
    await browser.execute(async () => {
      const { getCurrentWindow, LogicalSize } = window.__TAURI__.window;
      await getCurrentWindow().setSize(new LogicalSize(960, 640));
    });
    await browser.pause(400);

    // Restore the baseline appearance through the same controls.
    await $("#settingsBtn").click();
    await $("#settingsModal").waitForDisplayed();
    await $('.theme-option[data-theme="dark"]').click();
    await $('.theme-option[data-style="glass"]').click();
    await browser.keys("Escape");
    await $("#settingsModal").waitForDisplayed({ reverse: true });
    record("wizard-theme-resize");
  });

  it("passes axe checks on the settings, tour, dialogs, and both UI styles", async function () {
    this.timeout(300_000);
    await browser.execute(AXE_SOURCE);
    const surfaces = [];
    const runAxe = async (name) => {
      const encoded = await browser.executeAsync((done) => {
        window.axe
          .run(document, {
            runOnly: {
              type: "tag",
              values: [
                "wcag2a",
                "wcag2aa",
                "wcag21aa",
                "wcag22aa",
                "best-practice",
              ],
            },
          })
          .then((result) =>
            done(
              JSON.stringify(
                result.violations.map((violation) => ({
                  id: violation.id,
                  impact: violation.impact,
                  nodes: violation.nodes
                    .slice(0, 5)
                    .map((node) => node.target.join(" ")),
                })),
              ).replace(
                /[\u0080-\uffff]/g,
                (char) =>
                  `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
              ),
            ),
          );
      });
      surfaces.push({ name, violations: JSON.parse(encoded) });
    };
    await helper("stubInputFiles", [FILES["source.mp4"]]);
    await $("#browseFilesBtn").click();
    await $("#convertBtn").waitForEnabled({ timeout: 10_000 });

    for (const style of ["glass", "flat"]) {
      for (const theme of THEMES) {
        await selectAppearance({ theme, style });
        await runAxe(`main/${style}/${theme}`);

        // The full settings sweep runs in dark only; every theme still checks
        // the general panel, where color contrast lives.
        await openSettings();
        await waitForAnimationsToSettle();
        await runAxe(`settings-general/${style}/${theme}`);
        if (theme === "dark") {
          await $("#settingsAdvancedFormatsTab").click();
          await browser.pause(100);
          await runAxe(`settings-gif/${style}/${theme}`);
          for (const tab of [
            "#formatTabAv1",
            "#formatTabH264",
            "#formatTabH265",
            "#formatTabAvi",
            "#formatTabWebp",
          ]) {
            await $(tab).click();
            await browser.pause(100);
            await runAxe(`settings-${tab.slice(1)}/${style}/${theme}`);
          }
          await $("#settingsDebugTab").click();
          await browser.pause(100);
          await runAxe(`settings-debug/${style}/${theme}`);
          if (!(await $("#debugOutputCheck").isSelected())) {
            await $("label:has(#debugOutputCheck)").click();
          }
        }
        // Log text has its own color, so the light theme is checked too.
        if (theme === "dark" || theme === "light") {
          const line = `[e2e] log contrast ${style}/${theme}`;
          await browser.executeAsync((message, done) => {
            window.__TAURI__.event
              .emit("conversion-log", `${message}\n`)
              .then(() => done());
          }, line);
          await helper("deliverMenuAction", { action: "show-logs" });
          await $("#logsModal").waitForDisplayed({ timeout: 5_000 });
          await browser.waitUntil(
            () =>
              browser.execute(
                (text) =>
                  document
                    .getElementById("logsContent")
                    .textContent.includes(text),
                line,
              ),
            { timeoutMsg: "the log line never reached the logs window" },
          );
          await waitForAnimationsToSettle();
          await runAxe(`logs/${style}/${theme}`);
          await browser.keys("Escape");
          await $("#logsModal").waitForDisplayed({ reverse: true });
        }
        if (theme === "dark") {
          await openSettings();
          await $("#viewCreditsBtn").click();
          await $("#creditsModal").waitForDisplayed({ timeout: 5_000 });
          await waitForAnimationsToSettle();
          await runAxe(`credits/${style}/${theme}`);
          await $("#closeCredits").click();
          await $("#creditsModal").waitForDisplayed({ reverse: true });
        }
        await closeSettings();
      }
    }

    // Dynamic confirm dialog (trash-originals prompt) and the tour surfaces.
    await selectAppearance({ theme: "dark", style: "glass" });
    await openSettings();
    await $("label:has(#moveOriginalToTrashOnSuccessCheck)").click();
    await $("#dynamicModal").waitForDisplayed({ timeout: 5_000 });
    await waitForAnimationsToSettle();
    await runAxe("dynamic-modal/glass/dark");
    await $("#modalCancel").click();
    await $("#dynamicModal").waitForDisplayed({ reverse: true });
    await $("#replaySetupWizardBtn").click();
    await $("#setupWizardModal").waitForDisplayed({ timeout: 10_000 });
    await waitForAnimationsToSettle();
    await runAxe("wizard-step-1/glass/dark");
    const stepLabel = async () =>
      (await $("#setupWizardStepLabel").getText()).trim();
    const nextStep = async (step) => {
      await $("#setupWizardNextBtn").click();
      await browser.waitUntil(
        async () => (await stepLabel()) === `Step ${step} of 10`,
        {
          timeout: 10_000,
          timeoutMsg: `the tour did not reach step ${step}`,
        },
      );
    };
    await nextStep(2);
    await waitForAnimationsToSettle();
    await runAxe("wizard-step-2/glass/dark");
    await nextStep(3);
    await nextStep(4);
    await nextStep(5);
    await waitForAnimationsToSettle();
    await runAxe("wizard-step-5/glass/dark");
    await nextStep(6);
    await nextStep(7);
    await browser.waitUntil(
      async () =>
        (await browser.execute(() =>
          document
            .getElementById("setupWizardModal")
            .classList.contains("spotlight-mode"),
        )) === true,
      { timeout: 10_000 },
    );
    await waitForAnimationsToSettle();
    await runAxe("wizard-spotlight/glass/dark");
    await browser.keys("Escape");
    await $("#setupWizardModal").waitForDisplayed({ reverse: true });

    await closeSettings();
    await $("#clearSelectedFilesBtn").click();

    const failing = surfaces.filter((surface) => surface.violations.length > 0);
    assert.deepEqual(
      failing,
      [],
      `axe violations:\n${JSON.stringify(failing, null, 1)}`,
    );
    record("accessibility-surfaces", {
      surfaces: surfaces.map((surface) => ({
        name: surface.name,
        violations: surface.violations.length,
      })),
    });
  });

  it("keeps AVI MP3 bitrate options populated and preserves gpuManualVendor in Auto mode", async () => {
    const aviCounts = await browser.execute(() =>
      [
        "aviBestQualityAudioBitrateKbps",
        "aviBestCompressionAudioBitrateKbps",
        "aviBalancedAudioBitrateKbps",
      ].map((id) => {
        const el = document.getElementById(id);
        return {
          id,
          count: el ? el.options.length : 0,
          first: el && el.options[0] ? el.options[0].value : "",
          last:
            el && el.options.length > 0
              ? el.options[el.options.length - 1].value
              : "",
        };
      }),
    );
    for (const entry of aviCounts) {
      assert.equal(entry.count, 14, `${entry.id} should have 14 MP3 options`);
      assert.equal(entry.first, "32");
      assert.equal(entry.last, "320");
    }

    const before = readSettingsFile();
    await browser.execute(() => {
      document.getElementById("presetPanelToggle")?.click();
    });
    const after = readSettingsFile();
    assert.equal(
      after.gpuManualVendor,
      before.gpuManualVendor,
      "passive preset interaction should not overwrite gpuManualVendor",
    );
    record("avi-options-and-gpu-vendor-guard", { aviCounts });
  });

  it("flushes a pending settings save before the main window closes", async () => {
    const before = readSettingsFile();
    const target = !before.removeSpacesFromFilenames;
    const logFile = path.join(DATA_DIR, "logs", "conv2.log");
    // Only lines written from here on count; earlier closes cannot satisfy this.
    const logStart = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
    const readNewLog = () =>
      fs.existsSync(logFile)
        ? fs.readFileSync(logFile).subarray(logStart).toString("utf8")
        : "";
    // The wdio teardown reads this: after the close there is no webview left
    // to ask for an exit, and on Windows and Linux no WebDriver server either.
    globalThis.conv2MainWindowClosed = true;
    const closeAt = Date.now();
    // The change handler queues its save on the settings save queue; closing in
    // the same turn means the close flow, not the page, has to drain it.
    try {
      await browser.execute((checked) => {
        const box = document.getElementById("removeSpacesCheck");
        box.checked = checked;
        box.dispatchEvent(new Event("change", { bubbles: true }));
        void window.__TAURI__.window.getCurrentWindow().close();
      }, target);
    } catch (error) {
      // Closing the last window can stop the driver before its HTTP reply.
      if (!/ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET/.test(String(error))) {
        throw error;
      }
    }
    await browser.waitUntil(
      () =>
        readNewLog().includes("Settings flushed; closing main window.") &&
        readNewLog().includes("Main window closed."),
      {
        timeout: 20_000,
        interval: 250,
        timeoutMsg: "the close never reported a settings flush",
      },
    );
    const closeMs = Date.now() - closeAt;
    const log = readNewLog();
    assert.doesNotMatch(
      log,
      /Renderer did not confirm its settings flush/,
      "the renderer acknowledged the flush in time",
    );
    assert.equal(
      readSettingsFile().removeSpacesFromFilenames,
      target,
      "the pending setting reached disk before the window closed",
    );
    record("close-settings-flush", {
      flushedSetting: "removeSpacesFromFilenames",
      closeMs,
    });
  });
});
