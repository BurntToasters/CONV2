// @ts-check
"use strict";

/**
 * get-ffmpeg.cjs
 *
 * Downloads the ffmpeg/ffprobe release pinned in .ffmpegrc, extracts it to a
 * staging directory, verifies it against resources/ffmpeg/checksums.json, and
 * only then installs it into resources/ffmpeg/. A failed verification leaves
 * the existing binaries intact. New versions (--allow-unverified) also match
 * each archive against the release's build report before extraction.
 *
 * Usage:
 *   node scripts/get-ffmpeg.cjs               # current OS (x64 and arm64)
 *   node scripts/get-ffmpeg.cjs --all          # all 6 platform/arch combos
 *   node scripts/get-ffmpeg.cjs --missing-only # only targets whose binaries are absent
 *   node scripts/get-ffmpeg.cjs --target mac:arm64 --target win:x64
 *   node scripts/get-ffmpeg.cjs --all --allow-unverified   # new FFmpeg version
 *   node scripts/get-ffmpeg.cjs --all --keep-notices <dir> # save license texts
 *
 * Requires: 7z or 7zz installed and on PATH
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const { execFileSync } = require("child_process");
const {
  REQUIRED_BINARIES,
  THIRD_PARTY_NOTICE,
  computeSha256,
  getExpectedChecksums,
} = require("./check-ffmpeg.cjs");
const {
  REPORT_NAME,
  loadFfmpegSource,
  notFoundHint,
  parseBuildReport,
} = require("./ffmpeg-source.cjs");

/** Set by --allow-unverified: permits installing a payload with no recorded hashes. */
let allowUnverified = false;

/** Set by --keep-notices: where each archive's license texts are copied. */
let noticesDir = null;

const NOTICE_FILES = [
  THIRD_PARTY_NOTICE,
  "DISTRIBUTION.md",
  "COPYING.GPLv2",
];

const projectRoot = path.resolve(__dirname, "..");

// ─── Platform / arch maps ────────────────────────────────────────────────────

/** Maps process.platform / user-facing aliases → internal dir name
 * @type {Record<string, string>}
 */
const PLATFORM_DIR = {
  win32: "win",
  darwin: "mac",
  linux: "linux",
  win: "win",
  mac: "mac",
};

/** Maps internal dir name → server filename segment
 * @type {Record<string, string>}
 */
const PLATFORM_URL_SEGMENT = {
  win: "win",
  mac: "macOS",
  linux: "linux",
};

/** @type {Record<string, string>} */
const ARCH_ALIASES = {
  x64: "x64",
  arm64: "arm64",
  aarch64: "arm64",
};

/** All supported targets */
const ALL_TARGETS = [
  { platform: "win", arch: "x64" },
  { platform: "win", arch: "arm64" },
  { platform: "mac", arch: "x64" },
  { platform: "mac", arch: "arm64" },
  { platform: "linux", arch: "x64" },
  { platform: "linux", arch: "arm64" },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * @param {string} value
 */
function normalizePlatform(value) {
  return PLATFORM_DIR[value] || null;
}

/**
 * @param {string} value
 */
function normalizeArch(value) {
  return ARCH_ALIASES[value] || null;
}

function usage() {
  console.error(
    "Usage: node scripts/get-ffmpeg.cjs [--all] [--missing-only] [--target <platform:arch>]... [--allow-unverified] [--keep-notices <dir>]\n" +
      "  Platforms: win, mac, linux\n" +
      "  Architectures: x64, arm64\n" +
      "  Default: current OS (x64 and arm64)\n" +
      "\n" +
      "  Downloads are extracted to a staging dir and verified against\n" +
      "  resources/ffmpeg/checksums.json before being installed.\n" +
      "  --missing-only skips targets whose binaries are already present.\n" +
      "  --allow-unverified permits a payload with no recorded hashes (new versions).\n" +
      "  --keep-notices copies each archive's license texts into <dir>.\n" +
      "\n" +
      "  The version and download location are set in .ffmpegrc.",
  );
  process.exit(1);
}

/**
 * @param {string[]} args
 */
function parseArgs(args) {
  let explicitAll = false;
  const targets = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--all") {
      explicitAll = true;
      continue;
    }
    if (arg === "--allow-unverified") {
      allowUnverified = true;
      continue;
    }
    if (arg === "--keep-notices") {
      const value = args[i + 1];
      if (!value) usage();
      noticesDir = path.resolve(value);
      i++;
      continue;
    }
    if (arg === "--target") {
      const value = args[i + 1];
      if (!value) usage();
      const parts = value.split(":");
      if (parts.length !== 2) {
        console.error(
          `Invalid target format "${value}". Expected <platform:arch>, e.g. mac:arm64`,
        );
        process.exit(1);
      }
      const platform = normalizePlatform(parts[0]);
      const arch = normalizeArch(parts[1]);
      if (!platform || !arch) {
        console.error(
          `Invalid target "${value}". Valid platforms: win, mac, linux. Valid arches: x64, arm64.`,
        );
        process.exit(1);
      }
      targets.push({ platform, arch });
      i++;
      continue;
    }
    console.error(`Unknown argument: ${arg}`);
    usage();
  }

  if (explicitAll) {
    return ALL_TARGETS;
  }

  if (targets.length > 0) {
    // Deduplicate
    const seen = new Set();
    return targets.filter(({ platform, arch }) => {
      const key = `${platform}:${arch}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // Default: current OS, both x64 and arm64 architectures
  const platform = normalizePlatform(process.platform);
  if (!platform) {
    console.error(`Unsupported current platform: ${process.platform}`);
    process.exit(1);
  }
  return [
    { platform, arch: "x64" },
    { platform, arch: "arm64" },
  ];
}

const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** Download an HTTPS URL to a local file path, following safe redirects.
 * @param {string} url
 * @param {string} destPath
 * @returns {Promise<void>}
 */
function download(url, destPath) {
  const payloadName = path.basename(destPath);
  return new Promise((resolve, reject) => {
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      fs.rm(destPath, { force: true }, () => reject(error));
    };

    const requestFailure = (err) =>
      new Error(
        `Download request failed for ${payloadName}: ${err?.message || err}`,
      );

    /** @param {string} requestUrl @param {number} redirectCount */
    function doRequest(requestUrl, redirectCount) {
      let parsed;
      try {
        parsed = new URL(requestUrl);
      } catch {
        fail(new Error(`Invalid download URL for ${payloadName}`));
        return;
      }

      if (parsed.protocol !== "https:") {
        fail(
          new Error(
            `Refusing non-HTTPS FFmpeg download URL for ${payloadName}`,
          ),
        );
        return;
      }
      if (redirectCount > MAX_REDIRECTS) {
        fail(new Error(`Too many redirects while downloading ${payloadName}`));
        return;
      }

      let request;
      try {
        request = https.get(
          parsed,
          {
            timeout: DOWNLOAD_TIMEOUT_MS,
            headers: { "User-Agent": "CONV2-get-ffmpeg" },
          },
          (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
              const location = res.headers.location;
              res.resume();
              if (!location) {
                fail(
                  new Error(
                    `Redirect with no Location header while downloading ${payloadName}`,
                  ),
                );
                return;
              }
              let redirectUrl;
              try {
                if (typeof location !== "string") throw new Error();
                redirectUrl = new URL(location, parsed);
              } catch {
                fail(
                  new Error(
                    `Invalid redirect Location while downloading ${payloadName}`,
                  ),
                );
                return;
              }
              doRequest(redirectUrl.href, redirectCount + 1);
              return;
            }

            if (res.statusCode !== 200) {
              res.resume();
              const error = new Error(`HTTP ${res.statusCode} for ${url}`);
              fail(Object.assign(error, { statusCode: res.statusCode }));
              return;
            }

            const file = fs.createWriteStream(destPath);
            let receivedBytes = 0;
            const totalBytes = parseInt(
              res.headers["content-length"] || "0",
              10,
            );
            let lastLoggedPercent = -1;

            res.on("data", (chunk) => {
              receivedBytes += chunk.length;
              if (totalBytes > 0) {
                const pct = Math.floor((receivedBytes / totalBytes) * 100);
                if (pct !== lastLoggedPercent && pct % 10 === 0) {
                  process.stdout.write(`  ${pct}%\r`);
                  lastLoggedPercent = pct;
                }
              }
            });
            res.on("error", (err) => fail(requestFailure(err)));
            file.on("error", fail);
            file.on("finish", () => {
              file.close(() => {
                if (settled) return;
                if (receivedBytes === 0) {
                  fail(new Error(`Empty download response for ${payloadName}`));
                  return;
                }
                settled = true;
                resolve();
              });
            });
            res.pipe(file);
          },
        );
      } catch (err) {
        fail(requestFailure(err));
        return;
      }

      request.on("timeout", () => {
        fail(
          new Error(
            `Download timed out after ${DOWNLOAD_TIMEOUT_MS}ms for ${payloadName}`,
          ),
        );
        request.destroy();
      });
      request.on("error", (err) => fail(requestFailure(err)));
    }

    doRequest(url, 0);
  });
}

/** Find the 7z executable: prefer 7zz, then 7z, then default Windows install paths. */
function find7z() {
  for (const bin of ["7zz", "7z"]) {
    try {
      execFileSync(bin, ["i"], { stdio: "ignore" });
      return bin;
    } catch {
      // not found or errored; try next
    }
  }
  if (process.platform === "win32") {
    const candidates = [
      process.env.ProgramFiles &&
        path.join(process.env.ProgramFiles, "7-Zip", "7z.exe"),
      process.env["ProgramFiles(x86)"] &&
        path.join(process.env["ProgramFiles(x86)"], "7-Zip", "7z.exe"),
      "C:\\Program Files\\7-Zip\\7z.exe",
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Extract a .7z archive into a destination directory.
 * @param {string} sevenZipBin
 * @param {string} archivePath
 * @param {string} destDir
 */
function extract7z(sevenZipBin, archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  execFileSync(sevenZipBin, ["x", archivePath, `-o${destDir}`, "-y"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// ─── Verification / installation ─────────────────────────────────────────────

/** Tracked files that live in the destination dirs and must survive a refresh. */
const PRESERVED_DEST_FILES = new Set([
  "PLACE_BINARIES_HERE.txt",
  THIRD_PARTY_NOTICE,
]);

/** Locate an extracted binary by name, tolerating a nested archive root.
 * @param {string} rootDir
 * @param {string} fileName
 * @param {number} [maxDepth]
 * @returns {string | null}
 */
function findExtractedFile(rootDir, fileName, maxDepth = 3) {
  /** @type {Array<{dir: string, depth: number}>} */
  const queue = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next) break;
    const { dir, depth } = next;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === fileName) {
        return fullPath;
      }
      if (entry.isDirectory() && depth < maxDepth) {
        queue.push({ dir: fullPath, depth: depth + 1 });
      }
    }
  }
  return null;
}

/** Verify staged binaries against the tracked checksum manifest.
 *
 * Runs before anything is written to the directory the build consumes, so an
 * unverified or tampered payload never becomes the bundled FFmpeg.
 *
 * @param {string} stagingDir
 * @param {string} platform
 * @param {string} arch
 * @param {{ allowUnverified?: boolean }} options
 * @returns {Record<string, string>} staged binary paths keyed by binary name
 */
function verifyStagedBinaries(stagingDir, platform, arch, options = {}) {
  const allowUnverified = options.allowUnverified === true;
  const required = REQUIRED_BINARIES[platform]?.[arch];
  if (!required) {
    throw new Error(`No known binary layout for ${platform}:${arch}`);
  }

  /** @type {Record<string, string>} */
  const staged = {};
  for (const [binaryName, relativePath] of Object.entries(required)) {
    const fileName = path.basename(relativePath);
    const stagedPath = findExtractedFile(stagingDir, fileName);
    if (!stagedPath) {
      throw new Error(
        `Archive did not contain the expected binary: ${fileName}`,
      );
    }
    staged[binaryName] = stagedPath;
  }

  const expected = getExpectedChecksums(platform, arch);
  if (!expected) {
    if (!allowUnverified) {
      throw new Error(
        `No checksum manifest entry for ${platform}:${arch}.\n` +
          `  Re-run with --allow-unverified only after independently verifying the download,\n` +
          `  then record the new hashes with: npm run get:ffmpeg:all`,
      );
    }
    console.warn(
      `  ! No recorded checksums for ${platform}:${arch}: payload NOT verified.`,
    );
    return staged;
  }

  for (const [binaryName, stagedPath] of Object.entries(staged)) {
    const expectedHash = expected[binaryName];
    if (!expectedHash) {
      if (!allowUnverified) {
        throw new Error(
          `No recorded SHA-256 for ${binaryName} on ${platform}:${arch}. ` +
            `Re-run with --allow-unverified only after independent verification.`,
        );
      }
      console.warn(`  ! No recorded checksum for ${binaryName}: NOT verified.`);
      continue;
    }
    const actual = computeSha256(stagedPath);
    if (actual !== expectedHash) {
      throw new Error(
        `SHA-256 mismatch for ${binaryName} (${platform}:${arch})\n` +
          `  expected: ${expectedHash}\n` +
          `  actual:   ${actual}`,
      );
    }
  }
  console.log(`  ✓ Checksums verified against resources/ffmpeg/checksums.json`);
  return staged;
}

/** @param {Record<string,string>} stagedBinaries @param {string} destDir @param {string} platform */
function installVerifiedBinaries(stagedBinaries, destDir, platform) {
  const parent = path.dirname(destDir);
  fs.mkdirSync(parent, { recursive: true });
  const previous = destDir + ".previous";
  if (fs.existsSync(previous)) {
    if (!fs.existsSync(destDir)) fs.renameSync(previous, destDir);
    else
      throw new Error(
        `Inspect retained FFmpeg backup before retry: ${previous}`,
      );
  }
  const stage = fs.mkdtempSync(path.join(parent, ".pair-"));
  try {
    for (const file of PRESERVED_DEST_FILES) {
      const existing = path.join(destDir, file);
      if (fs.existsSync(existing))
        fs.copyFileSync(existing, path.join(stage, file));
    }
    for (const name of ["ffmpeg", "ffprobe"]) {
      const target = path.join(
        stage,
        name + (platform === "win" ? ".exe" : ""),
      );
      fs.copyFileSync(stagedBinaries[name], target);
      if (platform !== "win") fs.chmodSync(target, 0o755);
    }
    const hadPrevious = fs.existsSync(destDir);
    if (hadPrevious) fs.renameSync(destDir, previous);
    try {
      fs.renameSync(stage, destDir);
    } catch (error) {
      if (hadPrevious && !fs.existsSync(destDir))
        fs.renameSync(previous, destDir);
      throw error;
    }
    if (hadPrevious) fs.rmSync(previous, { recursive: true });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** @param {{ platform: string, arch: string }} target */
function targetIsPresent({ platform, arch }) {
  const expected = getExpectedChecksums(platform, arch);
  if (!expected) return false;
  return ["ffmpeg", "ffprobe"].every((binary) => {
    const file = path.join(
      projectRoot,
      "resources",
      "ffmpeg",
      platform,
      arch,
      binary + (platform === "win" ? ".exe" : ""),
    );
    return fs.existsSync(file) && computeSha256(file) === expected[binary];
  });
}

// ─── Source checks ───────────────────────────────────────────────────────────

/** @param {unknown} error @param {ReturnType<typeof loadFfmpegSource>} source */
function describe(error, source) {
  const message = error instanceof Error ? error.message : String(error);
  const missing = /** @type {any} */ (error)?.statusCode === 404;
  const hint = missing ? notFoundHint(source) : "";
  return hint ? `${message}\n  ${hint}` : message;
}

/** @param {ReturnType<typeof loadFfmpegSource>} source */
async function fetchBuildReport(source) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "conv2-ffmpeg-"));
  try {
    const file = path.join(directory, REPORT_NAME);
    await download(/** @type {string} */ (source.reportUrl), file);
    return parseBuildReport(fs.readFileSync(file, "utf8"), source.version);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** @param {string} stagingDir @param {string} destDir */
function keepNotices(stagingDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of NOTICE_FILES) {
    const file = findExtractedFile(stagingDir, name);
    if (file) fs.copyFileSync(file, path.join(destDir, name));
    else console.warn(`  ! Archive has no ${name}`);
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  if (allowUnverified && process.env.CONV2_ACK_UNVERIFIED_FFMPEG !== "1") {
    console.error(
      "\nError: --allow-unverified installs a payload that does not match the recorded SHA-256 manifest.",
    );
    console.error(
      "Review the extracted binaries, then rerun with CONV2_ACK_UNVERIFIED_FFMPEG=1.",
    );
    process.exit(1);
  }
  // --missing-only: fetch only targets whose ffmpeg/ffprobe are absent. Used
  // by workspace:bootstrap and ffmpeg:ensure so machines self-provision;
  // present binaries are left alone and still verified by ffmpeg:check.
  const rawArgs = process.argv.slice(2);
  const missingOnly = rawArgs.includes("--missing-only");
  let targets = parseArgs(rawArgs.filter((arg) => arg !== "--missing-only"));
  if (missingOnly) {
    targets = targets.filter((target) => !targetIsPresent(target));
    if (targets.length === 0) {
      console.log("ffmpeg binaries already present for the requested targets.");
      return;
    }
  }

  const source = loadFfmpegSource(projectRoot);

  // Validate 7z
  const sevenZipBin = find7z();
  if (!sevenZipBin) {
    console.error("\nError: 7z (or 7zz) not found on PATH.");
    console.error("Install it first:");
    console.error("  macOS:  brew install sevenzip");
    console.error("  Linux:  sudo apt install p7zip-full");
    console.error("  Win:    winget install 7zip.7zip");
    process.exit(1);
  }

  console.log(`\nFFmpeg ${source.version} from ${source.url}`);
  console.log(
    `Downloading ffmpeg binaries for: ${targets.map((t) => `${t.platform}:${t.arch}`).join(", ")}\n`,
  );

  // A new version has no recorded hashes yet: check archives against the report.
  let archiveHashes = null;
  if (allowUnverified) {
    if (source.reportUrl) {
      try {
        archiveHashes = await fetchBuildReport(source);
      } catch (err) {
        console.error(`\nBuild report check failed: ${describe(err, source)}`);
        process.exit(1);
      }
    } else {
      console.warn(
        "  ! This source has no build report: archives are NOT checked against one.",
      );
    }
  }

  for (const { platform, arch } of targets) {
    const urlSegment = PLATFORM_URL_SEGMENT[platform];
    const filename = `ffmpeg_${urlSegment}_${arch}.7z`;
    const url = source.archiveUrl(filename);

    const destDir = path.join(
      projectRoot,
      "resources",
      "ffmpeg",
      platform,
      arch,
    );
    const stagingDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `conv2-ffmpeg-${platform}-${arch}-`),
    );

    const tmpFile = path.join(stagingDir, filename);
    const cleanup = () => {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch {
        /* best-effort */
      }
    };

    console.log(`[${platform}:${arch}] Downloading ${filename} ...`);
    try {
      await download(url, tmpFile);
    } catch (err) {
      console.error(
        `\n[${platform}:${arch}] Download failed: ${describe(err, source)}`,
      );
      cleanup();
      process.exit(1);
    }
    console.log(`[${platform}:${arch}] Download complete.`);

    if (archiveHashes) {
      const expected = archiveHashes.get(filename);
      const actual = computeSha256(tmpFile);
      if (actual !== expected) {
        console.error(
          `\n[${platform}:${arch}] Archive does not match ${REPORT_NAME}: ${filename}\n` +
            `  expected: ${expected ?? "(not listed)"}\n` +
            `  actual:   ${actual}`,
        );
        cleanup();
        process.exit(1);
      }
      console.log(`[${platform}:${arch}] Archive matches the build report.`);
    }

    // Extract into a staging dir first: nothing reaches resources/ffmpeg until
    // the payload has been checked against the tracked checksum manifest.
    console.log(`[${platform}:${arch}] Extracting to staging ...`);
    try {
      extract7z(sevenZipBin, tmpFile, stagingDir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`\n[${platform}:${arch}] Extraction failed: ${msg}`);
      cleanup();
      process.exit(1);
    }

    console.log(`[${platform}:${arch}] Verifying payload ...`);
    let stagedBinaries;
    try {
      stagedBinaries = verifyStagedBinaries(stagingDir, platform, arch, {
        allowUnverified,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`\n[${platform}:${arch}] Verification failed: ${msg}`);
      console.error(
        `[${platform}:${arch}] resources/ffmpeg/${platform}/${arch}/ left untouched.`,
      );
      if (!allowUnverified) {
        console.error(
          "  If .ffmpegrc pins a new version, run: npm run get:ffmpeg:update",
        );
      }
      cleanup();
      process.exit(1);
    }

    if (noticesDir) {
      keepNotices(stagingDir, path.join(noticesDir, `${platform}-${arch}`));
    }

    console.log(
      `[${platform}:${arch}] Installing to resources/ffmpeg/${platform}/${arch}/ ...`,
    );
    try {
      installVerifiedBinaries(stagedBinaries, destDir, platform);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`\n[${platform}:${arch}] Install failed: ${msg}`);
      cleanup();
      process.exit(1);
    }

    cleanup();
    console.log(`[${platform}:${arch}] Done.\n`);
  }

  console.log(
    `✓ ffmpeg binaries ready for: ${targets.map((t) => `${t.platform}:${t.arch}`).join(", ")}`,
  );
  console.log(`  Run 'npm run ffmpeg:check' to verify.\n`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("\nError:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

module.exports = {
  PRESERVED_DEST_FILES,
  findExtractedFile,
  installVerifiedBinaries,
  targetIsPresent,
  verifyStagedBinaries,
};
