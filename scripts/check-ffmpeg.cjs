const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { loadFfmpegSource, mentionsVersion } = require("./ffmpeg-source.cjs");

const projectRoot = path.resolve(__dirname, "..");
const checksumsPath = path.join(
  projectRoot,
  "resources",
  "ffmpeg",
  "checksums.json",
);

const REQUIRED_BINARIES = {
  win: {
    x64: {
      ffmpeg: "resources/ffmpeg/win/x64/ffmpeg.exe",
      ffprobe: "resources/ffmpeg/win/x64/ffprobe.exe",
    },
    arm64: {
      ffmpeg: "resources/ffmpeg/win/arm64/ffmpeg.exe",
      ffprobe: "resources/ffmpeg/win/arm64/ffprobe.exe",
    },
  },
  mac: {
    x64: {
      ffmpeg: "resources/ffmpeg/mac/x64/ffmpeg",
      ffprobe: "resources/ffmpeg/mac/x64/ffprobe",
    },
    arm64: {
      ffmpeg: "resources/ffmpeg/mac/arm64/ffmpeg",
      ffprobe: "resources/ffmpeg/mac/arm64/ffprobe",
    },
  },
  linux: {
    x64: {
      ffmpeg: "resources/ffmpeg/linux/x64/ffmpeg",
      ffprobe: "resources/ffmpeg/linux/x64/ffprobe",
    },
    arm64: {
      ffmpeg: "resources/ffmpeg/linux/arm64/ffmpeg",
      ffprobe: "resources/ffmpeg/linux/arm64/ffprobe",
    },
  },
};

const PLATFORM_ALIASES = {
  win32: "win",
  darwin: "mac",
  linux: "linux",
  win: "win",
  mac: "mac",
};

const ARCH_ALIASES = {
  x64: "x64",
  arm64: "arm64",
  aarch64: "arm64",
};

/** Files that name the bundled version, with the text expected before it. */
const VERSION_DOCS = {
  "resources/ffmpeg/NOTICE.txt": "FFmpeg ",
  "resources/ffmpeg/SOURCE_OFFER.txt": "FFmpeg ",
  "resources/ffmpeg/README.md": "",
  "src/licenses.ts": "FFmpeg ",
};

const THIRD_PARTY_NOTICE = "THIRD-PARTY-NOTICES.txt";
/** Platform names the builder writes into its notices. */
const NOTICE_PLATFORM = { win: "win", mac: "macos", linux: "linux" };

function normalizePlatform(value) {
  return PLATFORM_ALIASES[value] || null;
}

function normalizeArch(value) {
  return ARCH_ALIASES[value] || null;
}

function usage() {
  console.error(
    "Usage: node scripts/check-ffmpeg.cjs [--all] [--current] [--target <platform:arch>]... [--generate-checksums] [--require-checksums] [--allow-missing] [--skip-version-docs]\n" +
      "  Checksum mismatches are warnings by default; add --require-checksums to make them fatal.",
  );
  process.exit(1);
}

function allTargets() {
  const targets = [];
  for (const [platform, archMap] of Object.entries(REQUIRED_BINARIES)) {
    for (const arch of Object.keys(archMap)) {
      targets.push({ platform, arch });
    }
  }
  return targets;
}

function parseTarget(rawTarget) {
  const parts = rawTarget.split(":");
  if (parts.length !== 2) {
    return null;
  }

  const platform = normalizePlatform(parts[0]);
  const arch = normalizeArch(parts[1]);
  if (!platform || !arch) {
    return null;
  }
  if (!REQUIRED_BINARIES[platform] || !REQUIRED_BINARIES[platform][arch]) {
    return null;
  }
  return { platform, arch };
}

function dedupeTargets(targets) {
  const seen = new Set();
  const unique = [];
  for (const target of targets) {
    const key = `${target.platform}:${target.arch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(target);
  }
  return unique;
}

function parseArgs(args) {
  let explicitAll = false;
  let includeCurrent = false;
  let generateChecksums = false;
  let requireChecksums = false;
  let allowMissing = false;
  let skipVersionDocs = false;
  const targets = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--all") {
      explicitAll = true;
      continue;
    }
    if (arg === "--current") {
      includeCurrent = true;
      continue;
    }
    if (arg === "--generate-checksums") {
      generateChecksums = true;
      continue;
    }
    if (arg === "--require-checksums") {
      requireChecksums = true;
      continue;
    }
    if (arg === "--allow-missing") {
      allowMissing = true;
      continue;
    }
    if (arg === "--skip-version-docs") {
      skipVersionDocs = true;
      continue;
    }
    if (arg === "--target") {
      const value = args[i + 1];
      if (!value) usage();
      const parsed = parseTarget(value);
      if (!parsed) {
        console.error(
          `Invalid target "${value}". Expected one of: win:x64, win:arm64, mac:x64, mac:arm64, linux:x64, linux:arm64.`,
        );
        process.exit(1);
      }
      targets.push(parsed);
      i += 1;
      continue;
    }
    usage();
  }

  let resolvedTargets;
  if (explicitAll) {
    resolvedTargets = allTargets();
  } else if (includeCurrent) {
    const platform = normalizePlatform(process.platform);
    if (!platform || !REQUIRED_BINARIES[platform]) {
      console.error(
        `Current runtime target is unsupported: ${process.platform}`,
      );
      process.exit(1);
    }
    targets.push({ platform, arch: "x64" });
    targets.push({ platform, arch: "arm64" });
    resolvedTargets = dedupeTargets(targets);
  } else if (targets.length === 0) {
    resolvedTargets = allTargets();
  } else {
    resolvedTargets = dedupeTargets(targets);
  }

  return {
    targets: resolvedTargets,
    generateChecksums,
    requireChecksums,
    allowMissing,
    skipVersionDocs,
  };
}

function computeSha256(filePath) {
  const data = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(data).digest("hex");
}

function loadChecksums() {
  if (!fs.existsSync(checksumsPath)) return null;
  return JSON.parse(fs.readFileSync(checksumsPath, "utf8"));
}

function generateChecksumManifest(targets) {
  const manifest = loadChecksums() || {};
  for (const target of targets) {
    const required = REQUIRED_BINARIES[target.platform][target.arch];
    const key = `${target.platform}:${target.arch}`;
    const binaries = {};

    for (const [binaryName, relativePath] of Object.entries(required)) {
      const absolutePath = path.join(projectRoot, relativePath);
      if (!fs.existsSync(absolutePath)) {
        console.error(
          `Cannot generate checksum: binary missing: ${relativePath}`,
        );
        process.exit(1);
      }
      binaries[binaryName] = {
        path: relativePath,
        sha256: computeSha256(absolutePath),
      };
    }

    manifest[key] = {
      binaries,
    };
  }
  fs.writeFileSync(
    checksumsPath,
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );
  console.log(`Checksums written to resources/ffmpeg/checksums.json`);
}

function validateTargets(
  targets,
  requireChecksums = false,
  allowMissing = false,
) {
  const missing = [];
  const present = [];
  const checksumErrors = [];
  const manifest = loadChecksums();

  if (requireChecksums && !manifest) {
    console.error("\nFFmpeg/ffprobe checksum verification failed.");
    console.error("- resources/ffmpeg/checksums.json is missing");
    console.error(
      "\nGenerate with: node scripts/check-ffmpeg.cjs --all --generate-checksums",
    );
    process.exit(1);
  }

  for (const target of targets) {
    const key = `${target.platform}:${target.arch}`;
    const required = REQUIRED_BINARIES[target.platform][target.arch];
    const entry = manifest?.[key];

    for (const [binaryName, relativePath] of Object.entries(required)) {
      const absolutePath = path.join(projectRoot, relativePath);
      if (!fs.existsSync(absolutePath)) {
        missing.push(`${target.platform}:${target.arch} -> ${relativePath}`);
        continue;
      }

      const stats = fs.statSync(absolutePath);
      if (!stats.isFile()) {
        missing.push(
          `${target.platform}:${target.arch} -> ${relativePath} (not a file)`,
        );
        continue;
      }
      present.push(`${target.platform}:${target.arch} -> ${relativePath}`);

      if (!manifest) {
        continue;
      }

      if (!entry) {
        checksumErrors.push(`${key} -> no checksum entry in manifest`);
        continue;
      }

      const binaryEntry =
        entry.binaries?.[binaryName] ??
        (binaryName === "ffmpeg" && entry.path && entry.sha256
          ? { path: entry.path, sha256: entry.sha256 }
          : null);

      if (!binaryEntry) {
        checksumErrors.push(`${key} -> no checksum entry for ${binaryName}`);
        continue;
      }

      if (binaryEntry.path !== relativePath) {
        checksumErrors.push(
          `${key} -> checksum path mismatch for ${binaryName}\n  expected path: ${relativePath}\n  manifest path: ${binaryEntry.path}`,
        );
        continue;
      }

      const actual = computeSha256(absolutePath);
      if (actual !== binaryEntry.sha256) {
        checksumErrors.push(
          `${key} -> SHA-256 mismatch for ${binaryName}\n  expected: ${binaryEntry.sha256}\n  actual:   ${actual}`,
        );
      }
    }

    if (manifest && entry && entry.binaries) {
      for (const binaryName of Object.keys(entry.binaries)) {
        if (!Object.prototype.hasOwnProperty.call(required, binaryName)) {
          checksumErrors.push(
            `${key} -> unexpected checksum entry for ${binaryName} (remove stale manifest entry)`,
          );
        }
      }
    }
  }

  if (missing.length > 0 && !(allowMissing && present.length === 0)) {
    console.error("\nFFmpeg/ffprobe prebuild check failed.");
    console.error("Missing required binaries for target architectures:");
    for (const item of missing) {
      console.error(`- ${item}`);
    }
    console.error(
      "\nSee resources/ffmpeg/README.md for the required structure.",
    );
    process.exit(1);
  }
  if (missing.length > 0 && allowMissing && present.length === 0) {
    console.warn(
      "[check-ffmpeg] Host binaries absent (--allow-missing); checksums.json validated.",
    );
  }

  if (checksumErrors.length > 0) {
    if (requireChecksums) {
      console.error("\nFFmpeg/ffprobe checksum verification failed.");
      for (const item of checksumErrors) {
        console.error(`- ${item}`);
      }
      console.error(
        "\nRegenerate with: node scripts/check-ffmpeg.cjs --generate-checksums",
      );
      process.exit(1);
    } else {
      console.warn(
        "\nFFmpeg/ffprobe checksum warnings (non-fatal; pass --require-checksums to enforce):",
      );
      for (const item of checksumErrors) {
        console.warn(`- ${item}`);
      }
    }
  }
}

/** Expected SHA-256 values for a target, keyed by binary name.
 * Returns null when the manifest has no entry for the target.
 * @param {string} platform
 * @param {string} arch
 * @returns {Record<string, string> | null}
 */
function getExpectedChecksums(platform, arch) {
  const manifest = loadChecksums();
  const entry = manifest?.[`${platform}:${arch}`];
  if (!entry?.binaries) {
    return null;
  }
  const expected = {};
  for (const [binaryName, binaryEntry] of Object.entries(entry.binaries)) {
    if (binaryEntry?.sha256) {
      expected[binaryName] = binaryEntry.sha256;
    }
  }
  return Object.keys(expected).length > 0 ? expected : null;
}

/** Why a builder notice does not belong to the recorded binaries, or null.
 * The header names the target, both binary hashes and the hash of the body.
 * @param {string} file @param {string} platform @param {string} arch
 * @param {Record<string, string> | null} expected
 * @returns {string | null}
 */
function thirdPartyNoticeProblem(file, platform, arch, expected) {
  if (!fs.existsSync(file)) return "is missing";
  const text = fs.readFileSync(file);
  const split = text.indexOf("\n\n");
  const header = text.subarray(0, Math.max(split, 0)).toString("utf8");
  const lines = header.split("\n");
  if (!lines.includes(`Target: ${NOTICE_PLATFORM[platform]}/${arch}`))
    return "is for another target";
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const suffix = platform === "win" ? ".exe" : "";
    if (
      !expected?.[tool] ||
      !lines.includes(`SHA256 ${expected[tool]}  ${tool}${suffix}`)
    )
      return `does not match the recorded ${tool} binary`;
  }
  const body = crypto
    .createHash("sha256")
    .update(text.subarray(split + 2))
    .digest("hex");
  return lines.includes(`Notice-SHA256: ${body}`) ? null : "was modified";
}

/** Fail when a shipped third-party notice is not the one of its binaries. */
function validateThirdPartyNotices() {
  const problems = allTargets().flatMap(({ platform, arch }) => {
    const relative = `resources/ffmpeg/${platform}/${arch}/${THIRD_PARTY_NOTICE}`;
    const problem = thirdPartyNoticeProblem(
      path.join(projectRoot, relative),
      platform,
      arch,
      getExpectedChecksums(platform, arch),
    );
    return problem ? [`${relative} ${problem}`] : [];
  });
  if (problems.length === 0) return;
  console.error("\nFFmpeg third-party notices are not usable:");
  for (const problem of problems) console.error(`- ${problem}`);
  console.error(
    "\nRestore them from Git, or copy them unchanged from the release archives.",
  );
  process.exit(1);
}

/** Fail when a notice or license text still names another FFmpeg version. */
function validateVersionDocs(docs) {
  let version;
  try {
    ({ version } = loadFfmpegSource(projectRoot));
  } catch (error) {
    console.error(`\n${error.message}`);
    process.exit(1);
  }
  const stale = docs.filter(
    ([file, prefix]) =>
      !mentionsVersion(
        fs.readFileSync(path.join(projectRoot, file), "utf8"),
        version,
        prefix,
      ),
  );
  if (stale.length === 0) return;
  console.error(
    `\nFFmpeg version text is stale: .ffmpegrc pins ${version}, but these files do not name it:`,
  );
  for (const [file] of stale) {
    console.error(`- ${file}`);
  }
  console.error(
    `\nUpdate them to "FFmpeg ${version}" (and matching source links), or correct .ffmpegrc.`,
  );
  process.exit(1);
}

function main() {
  const {
    targets,
    generateChecksums: shouldGenerate,
    requireChecksums,
    allowMissing,
    skipVersionDocs,
  } = parseArgs(process.argv.slice(2));
  if (shouldGenerate) {
    if (process.env.FFMPEG_ALLOW_CHECKSUM_GENERATION !== "1") {
      console.error(
        "\nRefusing to overwrite the FFmpeg checksum manifest without explicit approval.\n" +
          "Review the new binaries against an independent trusted source, then run\n" +
          "FFMPEG_ALLOW_CHECKSUM_GENERATION=1 npm run get:ffmpeg:all.",
      );
      process.exit(1);
    }
    validateTargets(targets, requireChecksums, false);
    generateChecksumManifest(targets);
  } else {
    validateTargets(targets, requireChecksums, allowMissing);
  }
  // Scratch workspaces hold no documents, so neither check applies there.
  const docs = Object.entries(VERSION_DOCS).filter(([file]) =>
    fs.existsSync(path.join(projectRoot, file)),
  );
  if (requireChecksums && !skipVersionDocs && docs.length > 0) {
    validateVersionDocs(docs);
    validateThirdPartyNotices();
  }
  const checksumNote = loadChecksums()
    ? " (checksums verified)"
    : " (no checksum manifest found)";
  console.log(
    `FFmpeg/ffprobe prebuild check passed for: ${targets.map((t) => `${t.platform}:${t.arch}`).join(", ")}${checksumNote}`,
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  REQUIRED_BINARIES,
  THIRD_PARTY_NOTICE,
  computeSha256,
  getExpectedChecksums,
  loadChecksums,
  normalizeArch,
  normalizePlatform,
  parseTarget,
  thirdPartyNoticeProblem,
};
