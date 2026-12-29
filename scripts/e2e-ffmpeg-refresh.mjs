import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import checks from "./check-ffmpeg.cjs";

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

try {
  fs.mkdirSync(path.join(scratch, "scripts"));
  for (const name of ["check-ffmpeg.cjs", "update-ffmpeg.cjs"]) {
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
