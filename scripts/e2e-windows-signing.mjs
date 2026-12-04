import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  sha256File,
  signBuiltWindowsRuntime,
} from "./windows-runtime-signing.mjs";

const scratch = fs.mkdtempSync(
  path.join(os.tmpdir(), "conv2-recording-signer-"),
);
const runtime = path.join(scratch, "conv2.exe");
const extra = path.join(scratch, "leftover.exe");
const report = { ok: false, calls: [], changedInputRefused: false };
try {
  fs.writeFileSync(runtime, "inert build output");
  fs.writeFileSync(extra, "unrelated");
  const expected = sha256File(runtime);
  const record = (input, digest) => {
    assert.equal(path.basename(input), "conv2.exe");
    assert.notEqual(input, runtime);
    assert.equal(sha256File(input), digest);
    report.calls.push({ name: path.basename(input), digest });
    fs.appendFileSync(input, " recorded");
  };
  fs.appendFileSync(runtime, " changed");
  assert.throws(
    () => signBuiltWindowsRuntime(scratch, expected, record),
    /changed/,
  );
  report.changedInputRefused = true;
  assert.deepEqual(report.calls, []);
  fs.writeFileSync(runtime, "inert build output");
  signBuiltWindowsRuntime(scratch, expected, record);
  assert.equal(report.calls.length, 1);
  assert.equal(fs.readFileSync(runtime, "utf8"), "inert build output recorded");
  assert.equal(fs.readFileSync(extra, "utf8"), "unrelated");
  report.ok = true;
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
  const output = fileURLToPath(
    new URL("../e2e/artifacts/windows-recording-signer.json", import.meta.url),
  );
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(output);
}
