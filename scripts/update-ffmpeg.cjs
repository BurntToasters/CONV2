// @ts-check
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { REQUIRED_BINARIES, computeSha256 } = require("./check-ffmpeg.cjs");

const resources = path.resolve(__dirname, "../resources");
const live = path.join(resources, "ffmpeg");
const reviews = path.join(resources, ".ffmpeg-reviews");
const previous = path.join(resources, ".ffmpeg-previous");
const manifestName = "checksums.json";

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

function preview() {
  const workspace = fs.mkdtempSync(path.join(reviews, ".fetch-"));
  const candidate = path.join(workspace, "resources", "ffmpeg");
  try {
    fs.mkdirSync(path.join(workspace, "scripts"));
    fs.mkdirSync(candidate, { recursive: true });
    for (const script of ["get-ffmpeg.cjs", "check-ffmpeg.cjs"]) {
      fs.copyFileSync(
        path.join(__dirname, script),
        path.join(workspace, "scripts", script),
      );
    }
    run(workspace, "get-ffmpeg.cjs", ["--all", "--allow-unverified"]);
    run(workspace, "check-ffmpeg.cjs", ["--all", "--generate-checksums"]);
    run(workspace, "check-ffmpeg.cjs", ["--all", "--require-checksums"]);
    const digest = manifestDigest(candidate);
    const reviewed = path.join(reviews, digest);
    if (!fs.existsSync(reviewed)) fs.renameSync(candidate, reviewed);
    console.log(fs.readFileSync(path.join(reviewed, manifestName), "utf8"));
    console.log(
      "Compare all twelve hashes with the builder, then apply this exact set:",
    );
    console.log(`npm run get:ffmpeg:update -- --confirm-digests=${digest}`);
    process.exitCode = 1;
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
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
  const managed = new Set([
    "checksums.json",
    ...Object.values(REQUIRED_BINARIES).flatMap((arches) =>
      Object.values(arches).flatMap((pair) =>
        Object.values(pair).map((file) =>
          path.normalize(file.slice("resources/ffmpeg/".length)),
        ),
      ),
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
