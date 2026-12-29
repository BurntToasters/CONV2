import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "conv2-notices-"));
const report = {
  staleRejected: false,
  missingRejected: false,
  verified: false,
};
try {
  const reference = path.join(scratch, "public");
  const packed = path.join(scratch, "payload", "notices");
  const extracted = path.join(scratch, "extracted");
  const script = path.join(scratch, "scripts", "verify-renderer-notices.cjs");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.copyFileSync(
    path.join(root, "scripts", "verify-renderer-notices.cjs"),
    script,
  );
  fs.copyFileSync(
    path.join(root, "package-lock.json"),
    path.join(scratch, "package-lock.json"),
  );
  const lock = JSON.parse(
    fs.readFileSync(path.join(root, "package-lock.json"), "utf8"),
  );
  fs.mkdirSync(path.join(scratch, "src-tauri"));
  fs.copyFileSync(
    path.join(root, "src-tauri", "tauri.notices.conf.json"),
    path.join(scratch, "src-tauri", "tauri.notices.conf.json"),
  );
  const mapping = JSON.parse(
    fs.readFileSync(
      path.join(root, "src-tauri", "tauri.notices.conf.json"),
      "utf8",
    ),
  ).bundle.resources;
  const noticeFiles = Object.values(mapping).map((name) =>
    name.slice("notices/".length),
  );
  assert.equal(noticeFiles.length, 8);
  for (const name of noticeFiles) {
    const dest = path.join(reference, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const required = Object.entries(lock.packages)
      .filter(([, pkg]) => !pkg.dev && !pkg.optional)
      .map(([key, pkg]) => [
        (pkg.name || key.split("node_modules/").at(-1)) + "@" + pkg.version,
        {},
      ]);
    const text =
      name === "licenses.json"
        ? JSON.stringify(Object.fromEntries(required))
        : name.endsWith(".json")
          ? "{}"
          : name;
    fs.writeFileSync(dest, text);
  }
  fs.cpSync(reference, packed, { recursive: true });
  const archive = path.join(scratch, "payload.tar");
  const run = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" });
  function packAndCheck() {
    fs.rmSync(extracted, { recursive: true, force: true });
    fs.mkdirSync(extracted);
    assert.equal(
      run("tar", ["-cf", archive, "-C", path.dirname(packed), "notices"])
        .status,
      0,
    );
    assert.equal(run("tar", ["-xf", archive, "-C", extracted]).status, 0);
    return run(process.execPath, [script, path.join(extracted, "notices")]);
  }
  assert.equal(packAndCheck().status, 0);
  report.verified = true;
  fs.writeFileSync(path.join(packed, "ffmpeg-notice.txt"), "stale");
  assert.match(packAndCheck().stderr, /differs from its release input/);
  report.staleRejected = true;
  fs.copyFileSync(
    path.join(reference, "ffmpeg-notice.txt"),
    path.join(packed, "ffmpeg-notice.txt"),
  );
  fs.unlinkSync(path.join(packed, "fonts", "OFL.txt"));
  assert.match(packAndCheck().stderr, /OFL.txt/);
  report.missingRejected = true;
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
  const output = path.join(root, "e2e", "artifacts", "packaged-notices.json");
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(output);
}
