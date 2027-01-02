// CI package-smoke helper: provision the host's pinned FFmpeg payload so jobs
// test the real bundled binaries. Release VMs use the release scripts instead.
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { parseTarget } = require("./check-ffmpeg.cjs");
const { targetIsPresent } = require("./get-ffmpeg.cjs");

const projectRoot = path.resolve(__dirname, "..");

/** The universal macOS sidecar needs both architectures. */
function hostTargets(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") return ["mac:x64", "mac:arm64"];
  const os = platform === "win32" ? "win" : "linux";
  return [`${os}:${arch === "arm64" ? "arm64" : "x64"}`];
}

function requestedTargets(args) {
  if (args.length === 0) return hostTargets();
  const targets = [];
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] !== "--target" || !parseTarget(args[i + 1] || "")) {
      throw new Error("Usage: ci-ffmpeg.cjs [--target <platform:arch>]...");
    }
    targets.push(args[i + 1]);
  }
  return targets;
}

// Checksums only: stale version text must not block payload setup.
function payloadValid(targets) {
  return targets.every((target) => targetIsPresent(parseTarget(target)));
}

function run(args = process.argv.slice(2)) {
  const targets = requestedTargets(args);
  if (payloadValid(targets)) {
    console.log(
      "[ci-ffmpeg] bundled payload already present; skipping download.",
    );
    return;
  }

  execFileSync(
    process.execPath,
    [
      "scripts/get-ffmpeg.cjs",
      ...targets.flatMap((target) => ["--target", target]),
    ],
    { cwd: projectRoot, stdio: "inherit" },
  );
  if (!payloadValid(targets)) {
    throw new Error(`Payload verification failed for ${targets.join(", ")}`);
  }
  console.log(`[ci-ffmpeg] verified ${targets.join(", ")}.`);
}

if (require.main === module) {
  try {
    run();
  } catch (error) {
    console.error(
      `[ci-ffmpeg] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

module.exports = { hostTargets, requestedTargets, run };
