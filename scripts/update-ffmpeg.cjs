// @ts-check
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const {
  REQUIRED_BINARIES,
  THIRD_PARTY_NOTICE,
  computeSha256,
  normalizeArch,
  normalizePlatform,
  thirdPartyNoticeProblem,
} = require("./check-ffmpeg.cjs");
const {
  FILE_NAME,
  loadFfmpegSource,
  reportsVersion,
} = require("./ffmpeg-source.cjs");

const root = path.resolve(__dirname, "..");
const resources = path.join(root, "resources");
const live = path.join(resources, "ffmpeg");
const reviews = path.join(resources, ".ffmpeg-reviews");
const previous = path.join(resources, ".ffmpeg-previous");
const manifestName = "checksums.json";
const versionName = "version.txt";

/** @param {string} directory */
function manifestDigest(directory) {
  return computeSha256(path.join(directory, manifestName));
}

/** @param {string} workspace @param {string} script @param {string[]} args */
function run(workspace, script, args) {
  execFileSync(
    process.execPath,
    [path.join(workspace, "scripts", script), ...args],
    {
      cwd: workspace,
      env: {
        ...process.env,
        FFMPEG_ALLOW_CHECKSUM_GENERATION: "1",
        CONV2_ACK_UNVERIFIED_FFMPEG: "1",
      },
      stdio: "inherit",
    },
  );
}

/** Each target's notice must describe the binaries of this exact set.
 * @param {string} notices @param {any} manifest
 */
function checkNotices(notices, manifest) {
  for (const [platform, arches] of Object.entries(REQUIRED_BINARIES)) {
    for (const arch of Object.keys(arches)) {
      const binaries = manifest[platform + ":" + arch]?.binaries ?? {};
      const problem = thirdPartyNoticeProblem(
        path.join(notices, `${platform}-${arch}`, THIRD_PARTY_NOTICE),
        platform,
        arch,
        { ffmpeg: binaries.ffmpeg?.sha256, ffprobe: binaries.ffprobe?.sha256 },
      );
      if (problem)
        throw new Error(
          `${THIRD_PARTY_NOTICE} for ${platform}:${arch} ${problem}.`,
        );
    }
  }
}

/** The fetched host binary must report the pinned version.
 * @param {string} candidate @param {string} version
 */
function checkHostVersion(candidate, version) {
  const platform = normalizePlatform(process.platform);
  const arch = normalizeArch(process.arch);
  if (!platform || !arch || !REQUIRED_BINARIES[platform]?.[arch]) {
    console.warn("This host cannot run the fetched set: version not checked.");
    return;
  }
  const binary = path.join(
    candidate,
    platform,
    arch,
    path.basename(REQUIRED_BINARIES[platform][arch].ffmpeg),
  );
  const output = execFileSync(binary, ["-version"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (!reportsVersion(output, version)) {
    throw new Error(
      `${FILE_NAME} pins FFmpeg ${version}, but the ${platform}:${arch} binary reports: ` +
        output.split(/\r?\n/)[0],
    );
  }
  console.log(`The ${platform}:${arch} binary reports FFmpeg ${version}.`);
}

function preview() {
  const workspace = fs.mkdtempSync(path.join(reviews, ".fetch-"));
  const candidate = path.join(workspace, "resources", "ffmpeg");
  const fetched = path.join(workspace, "notices");
  try {
    fs.mkdirSync(path.join(workspace, "scripts"));
    fs.mkdirSync(candidate, { recursive: true });
    for (const script of [
      "get-ffmpeg.cjs",
      "check-ffmpeg.cjs",
      "ffmpeg-source.cjs",
    ]) {
      fs.copyFileSync(
        path.join(__dirname, script),
        path.join(workspace, "scripts", script),
      );
    }
    fs.copyFileSync(
      path.join(root, FILE_NAME),
      path.join(workspace, FILE_NAME),
    );
    const source = loadFfmpegSource(workspace);
    run(workspace, "get-ffmpeg.cjs", [
      "--all",
      "--allow-unverified",
      "--keep-notices",
      fetched,
    ]);
    run(workspace, "check-ffmpeg.cjs", ["--all", "--generate-checksums"]);
    run(workspace, "check-ffmpeg.cjs", ["--all", "--require-checksums"]);
    checkHostVersion(candidate, source.version);
    checkNotices(
      fetched,
      JSON.parse(fs.readFileSync(path.join(candidate, manifestName), "utf8")),
    );
    const digest = manifestDigest(candidate);
    const reviewed = path.join(reviews, digest);
    if (!fs.existsSync(reviewed)) fs.renameSync(candidate, reviewed);
    const notices = path.join(reviewed, "notices");
    fs.rmSync(notices, { recursive: true, force: true });
    if (fs.existsSync(fetched)) {
      fs.writeFileSync(path.join(fetched, versionName), source.version + "\n");
      fs.renameSync(fetched, notices);
    }
    console.log(fs.readFileSync(path.join(reviewed, manifestName), "utf8"));
    if (fs.existsSync(notices)) {
      console.log(`Read the license notices: ${path.relative(root, notices)}`);
    }
    console.log(
      source.reportUrl
        ? "All archives already matched the release's build report (SHA-256)."
        : "This source has no build report: archives were not checked against one.",
    );
    console.log(
      "Compare all twelve hashes with the builder, then apply this exact set:",
    );
    console.log(`npm run get:ffmpeg:update -- --confirm-digests=${digest}`);
    process.exitCode = 1;
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

/** Notices outlive the consumed review until a maintainer has read them.
 * @param {string} reviewed
 */
function keepNotices(reviewed) {
  const notices = path.join(reviewed, "notices");
  if (!fs.existsSync(notices)) return;
  const version = fs
    .readFileSync(path.join(notices, versionName), "utf8")
    .trim();
  if (!/^\d+(?:\.\d+)*$/.test(version))
    throw new Error(`Unreadable version beside the notices: ${notices}`);
  const kept = path.join(reviews, `notices-${version}`);
  fs.rmSync(kept, { recursive: true, force: true });
  fs.renameSync(notices, kept);
  console.log(`License notices kept at ${path.relative(root, kept)}`);
}

/** @param {string} digest */
function apply(digest) {
  if (!/^[a-f0-9]{64}$/.test(digest))
    throw new Error("Supply the reviewed SHA-256 from the preview.");
  const reviewed = path.join(reviews, digest);
  const bytes = fs.readFileSync(path.join(reviewed, manifestName));
  if (createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error("Reviewed manifest changed.");
  const manifest = JSON.parse(bytes.toString("utf8"));
  const notices = path.join(reviewed, "notices");
  checkNotices(notices, manifest);
  const managed = new Set([
    "checksums.json",
    ...Object.entries(REQUIRED_BINARIES).flatMap(([platform, arches]) =>
      Object.entries(arches).flatMap(([arch, pair]) => [
        path.join(platform, arch, THIRD_PARTY_NOTICE),
        ...Object.values(pair).map((file) =>
          path.normalize(file.slice("resources/ffmpeg/".length)),
        ),
      ]),
    ),
  ]);
  const stage = fs.mkdtempSync(path.join(resources, ".ffmpeg-install-"));
  try {
    fs.cpSync(live, stage, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (file) => !managed.has(path.relative(live, file)),
    });
    for (const [platform, arches] of Object.entries(REQUIRED_BINARIES)) {
      for (const [arch, pair] of Object.entries(arches)) {
        for (const [tool, relative] of Object.entries(pair)) {
          const file = path.join(platform, arch, path.basename(relative));
          const target = path.join(stage, file);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(path.join(reviewed, file), target);
          if (
            computeSha256(target) !==
            manifest[platform + ":" + arch]?.binaries?.[tool]?.sha256
          ) {
            throw new Error(`Reviewed bytes changed: ${file}`);
          }
        }
        fs.copyFileSync(
          path.join(notices, `${platform}-${arch}`, THIRD_PARTY_NOTICE),
          path.join(stage, platform, arch, THIRD_PARTY_NOTICE),
        );
      }
    }
    fs.writeFileSync(path.join(stage, manifestName), bytes);
    fs.renameSync(live, previous);
    try {
      fs.renameSync(stage, live);
    } catch (error) {
      fs.renameSync(previous, live);
      throw error;
    }
    fs.rmSync(previous, { recursive: true });
    keepNotices(reviewed);
    fs.rmSync(reviewed, { recursive: true });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

try {
  fs.mkdirSync(reviews, { recursive: true });
  const [flag, ...rest] = process.argv.slice(2);
  if (!flag) preview();
  else if (flag.startsWith("--confirm-digests=") && !rest.length) {
    const lock = path.join(reviews, ".applying");
    fs.mkdirSync(lock);
    try {
      if (fs.existsSync(previous))
        throw new Error(
          `Inspect retained backup before continuing: ${previous}`,
        );
      apply(flag.slice("--confirm-digests=".length));
    } finally {
      fs.rmdirSync(lock);
    }
  } else
    throw new Error(
      "Run the preview, then supply --confirm-digests=<reviewed SHA-256>.",
    );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
