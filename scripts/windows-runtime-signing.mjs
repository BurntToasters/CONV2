import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";

export function sha256File(filePath) {
  const hash = createHash("sha256");
  const descriptor = openSync(filePath, "r");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead;
    do {
      bytesRead = readSync(descriptor, chunk, 0, chunk.length, null);
      if (bytesRead > 0) hash.update(chunk.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

export function signBuiltWindowsRuntime(directory, expected, sign) {
  const runtime = path.join(directory, "conv2.exe");
  if (!lstatSync(runtime).isFile())
    throw new Error("Missing built CONV2 executable");
  const stage = mkdtempSync(path.join(directory, ".conv2-sign-"));
  try {
    const input = path.join(stage, "conv2.exe");
    copyFileSync(runtime, input);
    if (sha256File(input) !== expected)
      throw new Error("Windows build output changed before signing");
    sign(input, expected);
    if (sha256File(runtime) !== expected)
      throw new Error("Windows build output changed during signing");
    renameSync(input, runtime);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
