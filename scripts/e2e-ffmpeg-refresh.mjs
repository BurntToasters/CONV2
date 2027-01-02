import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import checks from "./check-ffmpeg.cjs";
import ffmpegSource from "./ffmpeg-source.cjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "conv2-ffmpeg-refresh-"));
const live = path.join(scratch, "resources", "ffmpeg");
const reviews = path.join(scratch, "resources", ".ffmpeg-reviews");
const report = { ok: false, checks: [] };
const files = Object.values(checks.REQUIRED_BINARIES).flatMap((arches) =>
  Object.values(arches).flatMap((pair) => Object.values(pair)),
);
const run = (script, args, env = {}) =>
  spawnSync(
    process.execPath,
    [path.join(scratch, "scripts", script), ...args],
    { cwd: scratch, env: { ...process.env, ...env }, encoding: "utf8" },
  );
const stamp = () =>
  files.map((file) => checks.computeSha256(path.join(scratch, file)));

const scriptNames = [
  "check-ffmpeg.cjs",
  "ci-ffmpeg.cjs",
  "ensure-release-ffmpeg.cjs",
  "ffmpeg-source.cjs",
  "get-ffmpeg.cjs",
  "update-ffmpeg.cjs",
];
const REPO_URL = "https://github.com/BurntToasters/ffmpeg_osx-builder";
const THIRD_PARTY = checks.THIRD_PARTY_NOTICE;
const NOTICES = [THIRD_PARTY, "DISTRIBUTION.md", "COPYING.GPLv2"];
const targets = Object.entries(checks.REQUIRED_BINARIES).flatMap(
  ([platform, arches]) =>
    Object.keys(arches).map((arch) => ({ platform, arch })),
);
const archiveName = ({ platform, arch }) =>
  `ffmpeg_${platform === "mac" ? "macOS" : platform}_${arch}.7z`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A notice in the builder's format, bound to the given binary contents. */
function thirdPartyNotice({ platform, arch }, ffmpeg, ffprobe) {
  const suffix = platform === "win" ? ".exe" : "";
  const body = `Notices for ${platform} ${arch}.\n`;
  return [
    "FFmpeg builder source notices v1",
    "Product: ffmpeg",
    `Target: ${platform === "mac" ? "macos" : platform}/${arch}`,
    `SHA256 ${sha256(ffmpeg)}  ffmpeg${suffix}`,
    `SHA256 ${sha256(ffprobe)}  ffprobe${suffix}`,
    `Notice-SHA256: ${sha256(body)}`,
    "",
    body,
  ].join("\n");
}
/** Notices that match the binaries now in `dir`, written by `place`. */
function writeNotices(dir, place) {
  for (const target of targets) {
    const pair = checks.REQUIRED_BINARIES[target.platform][target.arch];
    const [ffmpeg, ffprobe] = [pair.ffmpeg, pair.ffprobe].map((file) =>
      fs.readFileSync(path.join(dir, file)),
    );
    const file = path.join(place(target), THIRD_PARTY);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, thirdPartyNotice(target, ffmpeg, ffprobe));
  }
}

/** Preloaded into child processes: serves fixtures in place of HTTPS and 7z. */
const FAKE_NET = `
const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const fixtures = process.env.FAKE_FFMPEG_FIXTURES;
const log = (line) =>
  fs.appendFileSync(path.join(fixtures, "calls.log"), line + "\\n");
https.get = (url, options, callback) => {
  log("GET " + url.href);
  const request = new EventEmitter();
  request.destroy = () => {};
  process.nextTick(() => {
    const file = path.join(fixtures, path.basename(url.pathname));
    const found = fs.existsSync(file);
    const response = new PassThrough();
    response.statusCode = found ? 200 : 404;
    response.headers = {};
    callback(response);
    response.end(found ? fs.readFileSync(file) : "");
  });
  return request;
};
const execFileSync = childProcess.execFileSync;
childProcess.execFileSync = (file, args, options) => {
  if (/^7zz?$/.test(file)) {
    if (args[0] === "x") {
      log("EXTRACT " + path.basename(args[1]));
      const entries = JSON.parse(fs.readFileSync(args[1], "utf8"));
      for (const [name, text] of Object.entries(entries)) {
        fs.writeFileSync(path.join(args[2].slice(2), name), text);
      }
    }
    return Buffer.from("");
  }
  if (/ffmpeg(\\.exe)?$/.test(file) && args[0] === "-version") {
    return fs.readFileSync(file, "utf8");
  }
  return execFileSync(file, args, options);
};
`;

/** A throwaway repository with installed, recorded binaries and fake downloads. */
function workspace(
  name,
  { url = REPO_URL, reported = "9.1", notice = thirdPartyNotice } = {},
) {
  const dir = path.join(scratch, name);
  const fixtures = path.join(dir, "fixtures");
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  for (const script of scriptNames) {
    write(
      path.join("scripts", script),
      fs.readFileSync(path.join(root, "scripts", script)),
    );
  }
  write(".ffmpegrc", `version=9.1\nurl=${url}\n`);
  write("preload/fake-net.cjs", FAKE_NET);
  for (const file of files) write(file, "installed " + file);

  const report = { version: "9.1", success: true, targets: {} };
  for (const target of targets) {
    const suffix = target.platform === "win" ? ".exe" : "";
    const line = `ffmpeg version ${reported} Copyright (c) fixture\n`;
    const probe = "ffprobe " + archiveName(target);
    const bytes = JSON.stringify({
      ["ffmpeg" + suffix]: line,
      ["ffprobe" + suffix]: probe,
      ...Object.fromEntries(NOTICES.map((file) => [file, file + " text"])),
      [THIRD_PARTY]: notice(target, line, probe),
    });
    write(path.join("fixtures", archiveName(target)), bytes);
    report.targets[target.platform + "-" + target.arch] = {
      archive: "dist/" + archiveName(target),
      sha256: sha256(bytes),
    };
  }
  const setReport = (value) =>
    write(
      "fixtures/dbuild-report.json",
      typeof value === "string" ? value : JSON.stringify(value),
    );
  setReport(report);

  const preload = path.join(dir, "preload", "fake-net.cjs");
  const node = (script, args = [], env = {}) =>
    spawnSync(process.execPath, [path.join(dir, "scripts", script), ...args], {
      cwd: dir,
      env: {
        ...process.env,
        NODE_OPTIONS: `--require "${preload.replaceAll("\\", "/")}"`,
        FAKE_FFMPEG_FIXTURES: fixtures,
        ...env,
      },
      encoding: "utf8",
    });
  const generated = node(
    "check-ffmpeg.cjs",
    ["--all", "--generate-checksums"],
    { FFMPEG_ALLOW_CHECKSUM_GENERATION: "1" },
  );
  assert.equal(generated.status, 0, generated.stderr);
  return {
    dir,
    node,
    write,
    report,
    setReport,
    // A new version has no recorded hashes yet.
    forgetChecksums: () =>
      fs.rmSync(path.join(dir, "resources", "ffmpeg", "checksums.json")),
    installed: () =>
      files.map((file) => checks.computeSha256(path.join(dir, file))),
    calls: () => {
      const log = path.join(fixtures, "calls.log");
      return fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
    },
    clearCalls: () =>
      fs.rmSync(path.join(fixtures, "calls.log"), { force: true }),
  };
}

const unverified = (space) =>
  space.node(
    "get-ffmpeg.cjs",
    ["--target", "linux:x64", "--allow-unverified"],
    { CONV2_ACK_UNVERIFIED_FFMPEG: "1" },
  );

function urlRules() {
  const { parseFfmpegRc, resolveFfmpegSource, loadFfmpegSource } = ffmpegSource;
  const resolve = (url) => resolveFfmpegSource({ version: "9.1", url });
  const download = `${REPO_URL}/releases/download`;
  const accepted = [
    [REPO_URL, "v9.1"],
    [REPO_URL + "/", "v9.1"],
    [REPO_URL + ".git", "v9.1"],
    [REPO_URL + ".git/", "v9.1"],
    [REPO_URL + "/releases/tag/v9.0_2", "v9.0_2"],
    [download + "/v9.0_2", "v9.0_2"],
  ];
  for (const [url, tag] of accepted) {
    const source = resolve(url);
    assert.equal(source.version, "9.1");
    assert.equal(source.archiveUrl("a.7z"), `${download}/${tag}/a.7z`, url);
    assert.equal(source.reportUrl, `${download}/${tag}/dbuild-report.json`);
  }
  for (const url of [
    "https://example.com/ffmpeg",
    "https://example.com/ffmpeg/",
  ]) {
    const source = resolve(url);
    assert.equal(source.archiveUrl("a.7z"), "https://example.com/ffmpeg/a.7z");
    assert.equal(source.reportUrl, null);
  }
  const refused = [
    "http://example.com/ffmpeg",
    "file:///tmp/ffmpeg",
    "https:example.com/ffmpeg",
    "https://user:secret@example.com/ffmpeg",
    "https://@example.com/ffmpeg",
    "https://example.com/ffmpeg?token=1",
    "https://example.com/ffmpeg?",
    "https://example.com/ffmpeg#part",
    "https://example.com/ff mpeg",
    "https://example.com\\ffmpeg",
    "https://github.com/owner",
    "https://github.com/owner//repo",
    "https://github.com:8443/owner/repo",
    "https://github.com./owner",
    "https://www.github.com/owner",
    REPO_URL + "/releases",
    REPO_URL + "/releases/latest",
    REPO_URL + "/releases/tag",
    REPO_URL + "/releases/tag/v9.1/extra",
    REPO_URL + "/releases/tag/%2e%2e",
    REPO_URL + "/releases/tag/a%2Fb",
    REPO_URL + "/tree/main",
  ];
  for (const url of refused) {
    assert.throws(() => resolve(url), /\.ffmpegrc: "url" must be/, url);
  }
  const url = `url=${REPO_URL}`;
  assert.deepEqual(
    parseFfmpegRc(`\uFEFF# pin\r\n\r\nversion=9.1\r\n${url}\r\n`),
    { version: "9.1", url: REPO_URL },
  );
  for (const [text, key] of [
    [url, "version"],
    ["version=9.1", "url"],
    [`version=9.1\nversion=9.1\n${url}`, "version"],
    [`version=9.1\n${url}\nurls=x`, "urls"],
    [`version=9.1\n${url}\nstray`, "stray"],
    [`version=9.1\nurl=`, "url"],
    ...["", "v9.1", "9.1-rc1", "9..1", "9.1 # note"].map((version) => [
      `version=${version}\n${url}`,
      "version",
    ]),
  ]) {
    assert.throws(
      () => parseFfmpegRc(text),
      new RegExp(`^Error: \\.ffmpegrc: "${key}" `),
      text,
    );
  }
  assert.ok(loadFfmpegSource().reportUrl);
  assert.throws(() => loadFfmpegSource(scratch), /\.ffmpegrc/);
  for (const name of ["9.1", "n9.1", "9.1-static", "n9.1+git"]) {
    assert.ok(
      ffmpegSource.reportsVersion(`ffmpeg version ${name} x`, "9.1"),
      name,
    );
  }
  for (const name of ["9.1.1", "19.1", "9.10", "9.0.2", "N-123"]) {
    assert.ok(
      !ffmpegSource.reportsVersion(`ffmpeg version ${name} x`, "9.1"),
      name,
    );
  }
  report.checks.push(
    ".ffmpegrc accepts each URL form and refuses malformed files and URLs",
  );
}

function buildReportRefusals() {
  const space = workspace("refusals");
  const before = space.installed();
  const linux = space.report.targets["linux-x64"];
  const withEntry = (change) => ({
    ...space.report,
    targets: { ...space.report.targets, "linux-x64": { ...linux, ...change } },
  });
  const cases = [
    [withEntry({ sha256: "0".repeat(64) }), /does not match dbuild-report/],
    [withEntry({ archive: "dist/other.7z" }), /\(not listed\)/],
    [withEntry({ sha256: "short" }), /without an archive name and SHA-256/],
    [{ ...space.report, version: "9.0" }, /is for version 9\.0, expected 9\.1/],
    [{ ...space.report, success: false }, /does not record a success/],
    ["not json", /is not valid JSON/],
    [null, /HTTP 404[\s\S]*Tried release tag "v9\.1"/],
  ];
  for (const [value, message] of cases) {
    if (value) space.setReport(value);
    else fs.rmSync(path.join(space.dir, "fixtures", "dbuild-report.json"));
    space.clearCalls();
    const result = unverified(space);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, message);
    assert.doesNotMatch(space.calls(), /EXTRACT/);
    assert.deepEqual(space.installed(), before);
  }
  report.checks.push(
    "bad, failed, mismatched or missing build reports are refused before extraction",
  );

  space.setReport(space.report);
  fs.rmSync(path.join(space.dir, "fixtures", "ffmpeg_linux_x64.7z"));
  const missing = unverified(space);
  assert.match(missing.stderr, /Tried release tag "v9\.1"/);
  assert.match(missing.stderr, /\/releases\/tag\/<tag>/);
  assert.deepEqual(space.installed(), before);
  report.checks.push("a 404 names the tried tag and the tag link form");
}

function sources() {
  const tagged = workspace("tagged", {
    url: REPO_URL + "/releases/tag/v9.1_2",
  });
  tagged.forgetChecksums();
  const good = unverified(tagged);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /Archive matches the build report/);
  assert.match(tagged.calls(), /releases\/download\/v9\.1_2\/dbuild-report/);

  const folder = workspace("folder", { url: "https://example.com/ffmpeg" });
  folder.forgetChecksums();
  const loose = unverified(folder);
  assert.equal(loose.status, 0, loose.stderr);
  assert.match(loose.stderr, /NOT checked against one/);
  assert.doesNotMatch(folder.calls(), /dbuild-report/);
  report.checks.push(
    "tag links are used exactly and folder sources warn that no report exists",
  );
}

function previewAndApply() {
  const wrong = workspace("wrong-version", { reported: "9.1.1" });
  const before = wrong.installed();
  const refused = wrong.node("update-ffmpeg.cjs");
  assert.match(refused.stderr, /pins FFmpeg 9\.1, but the .* binary reports/);
  assert.doesNotMatch(refused.stdout, /confirm-digests/);
  assert.deepEqual(wrong.installed(), before);
  report.checks.push("preview refuses a binary that reports another version");

  const space = workspace("preview");
  const preview = space.node("update-ffmpeg.cjs");
  const digest = /--confirm-digests=([a-f0-9]{64})/.exec(preview.stdout)?.[1];
  assert.ok(digest, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /already matched the release's build report/);
  const reviews = path.join(space.dir, "resources", ".ffmpeg-reviews");
  const pending = path.join(reviews, digest, "notices");
  assert.ok(
    preview.stdout.includes(path.relative(space.dir, pending)),
    preview.stdout,
  );
  const apply = () =>
    space.node("update-ffmpeg.cjs", ["--confirm-digests=" + digest]);
  const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");

  const original = space.installed();
  const reviewedNotice = path.join(pending, "linux-x64", THIRD_PARTY);
  const intact = read(reviewedNotice);
  for (const [bytes, reason] of [
    [intact + "edited", /linux:x64 was modified/],
    [intact.replaceAll("\n", "\r\n"), /linux:x64 is for another target/],
    [null, /linux:x64 is missing/],
  ]) {
    if (bytes === null) fs.rmSync(reviewedNotice);
    else fs.writeFileSync(reviewedNotice, bytes);
    assert.match(apply().stderr, reason);
    assert.deepEqual(space.installed(), original);
  }
  fs.writeFileSync(reviewedNotice, intact);

  // An older notice must not outlive its binaries.
  space.write(`resources/ffmpeg/linux/x64/${THIRD_PARTY}`, "old notice");
  const applied = apply();
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(fs.existsSync(path.join(reviews, digest)), false);
  for (const { platform, arch } of targets) {
    const live = path.join(space.dir, "resources", "ffmpeg", platform, arch);
    const kept = path.join(reviews, "notices-9.1", `${platform}-${arch}`);
    for (const notice of NOTICES.filter((name) => name !== THIRD_PARTY)) {
      assert.equal(read(kept, notice), notice + " text");
      assert.equal(fs.existsSync(path.join(live, notice)), false);
    }
    assert.equal(read(live, THIRD_PARTY), read(kept, THIRD_PARTY));
  }
  report.checks.push(
    "preview matches archives to the report; apply installs only matching third-party notices",
  );

  const foreign = workspace("foreign-notice", {
    notice: (target, ffmpeg, ffprobe) =>
      thirdPartyNotice(target, ffmpeg, ffprobe + " of another build"),
  });
  const mismatch = foreign.node("update-ffmpeg.cjs");
  assert.match(mismatch.stderr, /does not match the recorded ffprobe binary/);
  assert.doesNotMatch(mismatch.stdout, /confirm-digests/);
  report.checks.push("preview refuses notices of another build");
}

function staleDocuments() {
  const space = workspace("documents");
  const docs = [
    "resources/ffmpeg/NOTICE.txt",
    "resources/ffmpeg/SOURCE_OFFER.txt",
    "resources/ffmpeg/README.md",
    "src/licenses.ts",
  ];
  const check = (args = []) =>
    space.node("check-ffmpeg.cjs", ["--require-checksums", ...args]);
  assert.equal(check().status, 0, "absent documents are skipped");
  for (const stale of ["9.1.1", "19.1", "1.9.1", "9.0.2"]) {
    for (const doc of docs) space.write(doc, `FFmpeg ${stale} build`);
    const result = check();
    assert.notEqual(result.status, 0, stale);
    for (const doc of docs) assert.ok(result.stderr.includes(doc), doc);
  }
  assert.equal(check(["--skip-version-docs"]).status, 0);

  const ci = space.node("ci-ffmpeg.cjs", ["--target", "linux:x64"]);
  assert.equal(ci.status, 0, ci.stderr);
  assert.match(ci.stdout, /already present/);
  const release = space.node("ensure-release-ffmpeg.cjs", [
    "--target",
    "linux:x64",
  ]);
  assert.notEqual(release.status, 0);
  assert.match(release.stderr, /version text is stale/);
  assert.equal(space.calls(), "", "stale text must not trigger a download");

  // CI replaces an invalid payload even while the documents are stale.
  const binary = "resources/ffmpeg/linux/x64/ffmpeg";
  const recorded = fs.readFileSync(path.join(space.dir, binary));
  space.write(binary, "corrupt");
  const goodArchive = JSON.stringify({
    ffmpeg: recorded.toString(),
    ffprobe: "installed resources/ffmpeg/linux/x64/ffprobe",
  });
  space.write("fixtures/ffmpeg_linux_x64.7z", goodArchive);
  const refreshed = space.node("ci-ffmpeg.cjs", ["--target", "linux:x64"]);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.match(space.calls(), /EXTRACT ffmpeg_linux_x64/);
  assert.doesNotMatch(space.calls(), /dbuild-report|macOS|_win_|arm64/);
  space.write(binary, "corrupt");
  space.write("fixtures/ffmpeg_linux_x64.7z", "{}");
  assert.notEqual(
    space.node("ci-ffmpeg.cjs", ["--target", "linux:x64"]).status,
    0,
  );

  space.write(binary, recorded);
  space.write(docs[0], "FFmpeg 9.1 Binary Distribution Notice.");
  space.write(docs[1], "This product includes FFmpeg 9.1.");
  space.write(docs[2], "| Linux x64 | 9.1 |");
  space.write(docs[3], "note: 'FFmpeg 9.1 GPL binaries'");
  const bare = check();
  assert.notEqual(bare.status, 0);
  for (const { platform, arch } of targets) {
    const file = `resources/ffmpeg/${platform}/${arch}/${THIRD_PARTY}`;
    assert.ok(bare.stderr.includes(`${file} is missing`), file);
  }
  const payload = space.node("ci-ffmpeg.cjs", ["--target", "linux:x64"]);
  assert.equal(payload.status, 0, payload.stderr);

  const installed = ({ platform, arch }) =>
    path.join(space.dir, "resources", "ffmpeg", platform, arch);
  writeNotices(space.dir, installed);
  const current = check();
  assert.equal(current.status, 0, current.stderr);
  const [x64, arm64] = ["x64", "arm64"].map((arch) =>
    path.join(installed({ platform: "linux", arch }), THIRD_PARTY),
  );
  const notice = fs.readFileSync(x64, "utf8");
  space.write(binary, "corrupt");
  space.write("fixtures/ffmpeg_linux_x64.7z", goodArchive);
  space.clearCalls();
  const download = space.node("get-ffmpeg.cjs", ["--target", "linux:x64"]);
  assert.equal(download.status, 0, download.stderr);
  assert.match(space.calls(), /EXTRACT ffmpeg_linux_x64/);
  assert.equal(fs.readFileSync(x64, "utf8"), notice);
  assert.equal(check().status, 0, "a download keeps the committed notice");
  fs.copyFileSync(arm64, x64);
  assert.match(check().stderr, /linux\/x64\/.* is for another target/);
  report.checks.push(
    "stale version text and unusable notices fail without blocking payload setup",
  );
}

try {
  fs.mkdirSync(path.join(scratch, "scripts"));
  for (const name of [
    "check-ffmpeg.cjs",
    "ffmpeg-source.cjs",
    "update-ffmpeg.cjs",
  ]) {
    fs.copyFileSync(
      path.join(root, "scripts", name),
      path.join(scratch, "scripts", name),
    );
  }
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true });
    fs.writeFileSync(path.join(scratch, file), "reviewed " + file);
  }
  const result = run("check-ffmpeg.cjs", ["--all", "--generate-checksums"], {
    FFMPEG_ALLOW_CHECKSUM_GENERATION: "1",
  });
  assert.equal(result.status, 0, result.stderr);
  const manifest = fs.readFileSync(path.join(live, "checksums.json"));
  const digest = createHash("sha256").update(manifest).digest("hex");
  const candidate = path.join(reviews, digest);
  fs.mkdirSync(reviews);
  fs.cpSync(live, candidate, { recursive: true });
  writeNotices(scratch, ({ platform, arch }) =>
    path.join(candidate, "notices", `${platform}-${arch}`),
  );
  fs.writeFileSync(path.join(candidate, "notices", "version.txt"), "9.1\n");
  const expected = stamp();
  for (const file of files)
    fs.writeFileSync(path.join(scratch, file), "old " + file);
  fs.writeFileSync(path.join(live, "checksums.json"), "{}");
  fs.writeFileSync(path.join(live, "NOTICE.txt"), "preserved notice");
  const original = stamp();
  const apply = (hash) =>
    run("update-ffmpeg.cjs", ["--confirm-digests=" + hash]);
  assert.notEqual(apply("0".repeat(64)).status, 0);
  assert.deepEqual(stamp(), original);
  report.checks.push("unknown approval preserves all installed files");
  const edited = path.join(
    candidate,
    path.relative(live, path.join(scratch, files.at(-1))),
  );
  const backup = fs.readFileSync(edited);
  fs.appendFileSync(edited, "modified");
  assert.match(apply(digest).stderr, /Reviewed bytes changed/);
  assert.deepEqual(stamp(), original);
  assert.equal(
    fs.readFileSync(path.join(live, "checksums.json"), "utf8"),
    "{}",
  );
  report.checks.push(
    "altered twelfth binary preserves all installed bytes and manifest",
  );
  fs.writeFileSync(edited, backup);
  const installed = apply(digest);
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(stamp(), expected);
  assert.deepEqual(
    fs.readFileSync(path.join(live, "checksums.json")),
    manifest,
  );
  assert.equal(
    fs.readFileSync(path.join(live, "NOTICE.txt"), "utf8"),
    "preserved notice",
  );
  assert.equal(fs.existsSync(candidate), false);
  report.checks.push(
    "one approval installs twelve reviewed binaries, preserves notices and consumes the candidate",
  );
  const updateSource = fs.readFileSync(
    path.join(scratch, "scripts", "update-ffmpeg.cjs"),
    "utf8",
  );
  assert.match(
    updateSource,
    /CONV2_ACK_UNVERIFIED_FFMPEG\s*:\s*["']1["']/,
    "update-ffmpeg.cjs preview() must pass CONV2_ACK_UNVERIFIED_FFMPEG=1",
  );
  report.checks.push(
    "update-ffmpeg.cjs preview() passes CONV2_ACK_UNVERIFIED_FFMPEG=1",
  );
  urlRules();
  buildReportRefusals();
  sources();
  previewAndApply();
  staleDocuments();
  report.ok = true;
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
  const output = path.join(
    root,
    "e2e",
    "artifacts",
    "ffmpeg-refresh-report.json",
  );
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(path.relative(root, output));
}
