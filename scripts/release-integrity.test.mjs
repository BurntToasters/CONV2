import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertBuildCommitRecords,
  assertDraftReleaseShape,
  assertGpgValidSignature,
  downloadDraftAsset,
  requiredDraftAssetNames,
  requiredDraftBuildCommitNames,
  requiredDraftChecksumNames,
  resolveExpectedGpgSigner,
  verifyGpgDetachedSignature,
} from "./verify-release-draft.js";
import {
  buildCommitAssetName,
  buildCommitRecord,
  buildUploadList,
  checksumGroupsForArtifacts,
  clearReleaseStaging,
  expectedPublishedBetaManifestNames,
  isArtifact,
  requiredPublishedBetaManifestNames,
  signFile,
  syncBetaManifestsToLatestStable,
  updaterChannelVariants,
  writeBuildCommitRecords,
} from "./gpg-sign.js";
import {
  currentReleaseIdentity,
  localCargoConfigSha256,
  validateQualityGate,
  validateReleaseSession,
} from "./release-session.js";

const require = createRequire(import.meta.url);
const gpgTools = require("./gpg-tools.cjs");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const primaryFingerprint = "1234567890ABCDEF1234567890ABCDEF12345678";
const validStatus = `[GNUPG:] VALIDSIG ${"B".repeat(40)} 2026-01-01 1 0 4 0 1 10 00 ${primaryFingerprint}`;
const BUILD_COMMIT = "c".repeat(40);
const BUILD_VERSION = "2.0.0-beta.1";
const BUILD_TAG = `v${BUILD_VERSION}`;
const PLATFORM_KEYS = requiredDraftChecksumNames()
  .filter((name) => name.endsWith(".txt"))
  .map((name) => name.slice("SHA256SUMS-".length, -".txt".length));

function buildRecordsFor(keys, commit = BUILD_COMMIT) {
  return new Map(
    keys.map((key) => [
      buildCommitAssetName(`SHA256SUMS-${key}.txt`),
      JSON.stringify({
        commit,
        version: BUILD_VERSION,
        tag: BUILD_TAG,
        platform: key,
      }),
    ]),
  );
}

test("row 1: shared gpg helper detects MSYS gpg and converts paths", () => {
  const gitGpg = "C:\\Program Files\\Git\\usr\\bin\\gpg.exe";
  assert.equal(
    gpgTools.gpgFlavor(gitGpg, {
      platform: "win32",
      probe: () => {
        throw new Error("path match must not probe");
      },
    }),
    "msys",
  );
  assert.equal(
    gpgTools.gpgFlavor("gpg", {
      platform: "win32",
      probe: () => "Home: /home/runneradmin/.gnupg\n",
    }),
    "msys",
  );
  assert.equal(
    gpgTools.gpgFlavor("gpg", {
      platform: "win32",
      probe: () => "Home: C:/Users/runneradmin/AppData/Roaming/gnupg\n",
    }),
    "native",
  );
  assert.equal(
    gpgTools.gpgFlavor("/usr/bin/gpg", {
      platform: "linux",
      probe: () => {
        throw new Error("non-Windows must not probe");
      },
    }),
    "posix",
  );
  assert.equal(
    gpgTools.gpgPath("C:\\Users\\RUNNER~1\\Temp\\a", "win32", "msys"),
    "/c/Users/RUNNER~1/Temp/a",
  );
  assert.equal(
    gpgTools.gpgPath("C:\\Users\\me\\Temp\\a", "win32", "native"),
    "C:/Users/me/Temp/a",
  );
  assert.equal(
    gpgTools.gpgPath("assets\\x.asc", "win32", "msys"),
    "assets/x.asc",
  );
  assert.equal(
    gpgTools.gpgPath("\\\\server\\share\\x.asc", "win32", "msys"),
    "//server/share/x.asc",
  );
  assert.equal(gpgTools.gpgPath("/tmp/a\\b", "darwin"), "/tmp/a\\b");
});

test("row 2: injected spawn drives gpg path detection without real probes", () => {
  const calls = [];
  const fakeSpawn = (command, args) => {
    calls.push([command, args]);
    if (args[0] === "--version") {
      return {
        status: 0,
        stdout: "gpg (GnuPG) 2.4.5\nHome: /home/runneradmin/.gnupg\n",
        stderr: "",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.equal(
    gpgTools.gpgArgPath("C:\\Users\\RUNNER~1\\Temp\\foo.asc", "gpg", {
      platform: "win32",
      spawn: fakeSpawn,
    }),
    "/c/Users/RUNNER~1/Temp/foo.asc",
  );
  assert.deepEqual(calls, [["gpg", ["--version"]]]);

  const nativeSpawn = (command, args) => {
    calls.push([command, args]);
    return {
      status: 0,
      stdout: "gpg (GnuPG) 2.4.5\nHome: C:/Users/runneradmin/gnupg\n",
      stderr: "",
    };
  };
  assert.equal(
    gpgTools.gpgArgPath("C:\\Users\\me\\foo.asc", "gpg", {
      platform: "win32",
      spawn: nativeSpawn,
    }),
    "C:\\Users\\me\\foo.asc",
  );
});

test("row 1: CONV2_GPG override and Windows Git fallback resolve with injected spawn", () => {
  assert.equal(
    gpgTools.resolveGpgExecutable({
      env: { CONV2_GPG: "C:\\gpg\\gpg.exe" },
      platform: "win32",
      spawn: () => {
        throw new Error("override must not spawn");
      },
      exists: () => true,
    }),
    "C:\\gpg\\gpg.exe",
  );
  assert.throws(
    () =>
      gpgTools.resolveGpgExecutable({
        env: { CONV2_GPG: "C:\\missing.exe" },
        platform: "win32",
        spawn: () => ({ status: 0 }),
        exists: () => false,
      }),
    /CONV2_GPG/,
  );
  const calls = [];
  const spawn = (command) => {
    calls.push(command);
    if (command === "gpg") return { error: new Error("not found") };
    if (command === "C:\\PF\\Git\\usr\\bin\\gpg.exe") return { status: 0 };
    return { error: new Error("skip") };
  };
  assert.equal(
    gpgTools.resolveGpgExecutable({
      env: { ProgramFiles: "C:\\PF", CONV2_GPG: "" },
      platform: "win32",
      spawn,
      exists: (file) => file === "C:\\PF\\Git\\usr\\bin\\gpg.exe",
    }),
    "C:\\PF\\Git\\usr\\bin\\gpg.exe",
  );
  assert.deepEqual(calls, ["gpg", "C:\\PF\\Git\\usr\\bin\\gpg.exe"]);
  assert.throws(
    () =>
      gpgTools.resolveGpgExecutable({
        env: {},
        platform: "linux",
        spawn: () => ({ error: new Error("missing") }),
        exists: () => false,
      }),
    /gpg not found/,
  );
});

test("row 1+4: gpg-sign and verify-release-draft share command and path conversion", () => {
  const calls = [];
  const gitGpg = "C:\\Program Files\\Git\\usr\\bin\\gpg.exe";
  const fakeSpawn = (command, args) => {
    calls.push({ command, args });
    if (args.includes("--verify")) {
      return { status: 0, stdout: validStatus, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const asc = signFile("C:\\Temp\\a.exe", {
    spawn: fakeSpawn,
    gpg: gitGpg,
    platform: "win32",
  });
  assert.equal(asc, "C:\\Temp\\a.exe.asc");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, gitGpg);
  assert.ok(calls[0].args.includes("/c/Temp/a.exe.asc"));
  assert.ok(calls[0].args.includes("/c/Temp/a.exe"));

  calls.length = 0;
  verifyGpgDetachedSignature({
    signaturePath: "C:\\Temp\\a.asc",
    signedPath: "C:\\Temp\\a",
    expectedFingerprint: primaryFingerprint,
    spawn: fakeSpawn,
    gpg: gitGpg,
    platform: "win32",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, gitGpg);
  assert.ok(calls[0].args.includes("/c/Temp/a.asc"));
  assert.ok(calls[0].args.includes("/c/Temp/a"));

  const keyListing = [
    "pub:u:1:22:ABCDEF1234567890:0:0:::::sc:",
    `fpr:::::::::${primaryFingerprint}:`,
  ].join("\n");
  let signerSpawnCalls = [];
  assert.equal(
    resolveExpectedGpgSigner({
      keyId: "ABCDEF1234567890",
      spawn: (command, args) => {
        signerSpawnCalls.push({ command, args });
        return { status: 0, stdout: keyListing, stderr: "" };
      },
    }),
    primaryFingerprint,
  );
  assert.equal(signerSpawnCalls.length, 1);
  assert.equal(signerSpawnCalls[0].command, "gpg");
});

test("row 5: rejected gpg status keywords fail even beside VALIDSIG", () => {
  assert.doesNotThrow(() =>
    assertGpgValidSignature({
      statusOutput: `${validStatus}\n`,
      expectedFingerprint: primaryFingerprint,
    }),
  );
  for (const keyword of ["EXPKEYSIG", "REVKEYSIG", "EXPSIG", "BADSIG"]) {
    assert.throws(
      () =>
        assertGpgValidSignature({
          statusOutput: `${validStatus}\n[GNUPG:] ${keyword} 1 x\n`,
          expectedFingerprint: primaryFingerprint,
        }),
      new RegExp(keyword),
      keyword,
    );
    assert.throws(
      () =>
        assertGpgValidSignature({
          statusOutput: `[GNUPG:] ${keyword} 1 x\n${validStatus}\n`,
          expectedFingerprint: primaryFingerprint,
        }),
      new RegExp(keyword),
      keyword,
    );
  }
});

test("row 6: stalled draft asset headers and body are aborted by fetchWithTimeout", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "conv2-download-timeout-"),
  );
  try {
    let signalSeen;
    const fetchImpl = async (_url, init) => {
      signalSeen = init.signal;
      const stream = new ReadableStream({
        start(controller) {
          init.signal.addEventListener(
            "abort",
            () =>
              controller.error(
                init.signal.reason ?? new Error("download aborted"),
              ),
            { once: true },
          );
        },
      });
      return new Response(stream, { status: 200 });
    };
    const destination = path.join(directory, "asset.bin");
    await assert.rejects(
      () =>
        downloadDraftAsset(
          "owner",
          "repo",
          { id: 7, name: "asset.bin" },
          destination,
          "token",
          { timeoutMs: 25, fetchImpl },
        ),
      (error) => /abort|timeout/i.test(String(error)),
    );
    assert.ok(signalSeen instanceof AbortSignal);
    assert.equal(fs.existsSync(destination), false);

    await assert.rejects(
      () =>
        downloadDraftAsset(
          "owner",
          "repo",
          { id: 8, name: "header.bin" },
          path.join(directory, "header.bin"),
          "token",
          {
            timeoutMs: 10,
            fetchImpl: async () => {
              const error = new Error("stalled");
              error.name = "TimeoutError";
              throw error;
            },
          },
        ),
      /did not respond within/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("row 7+8: build commit records map from checksum names and reject bad input", () => {
  assert.equal(
    buildCommitAssetName("SHA256SUMS-windows-x86_64.txt"),
    "build-commit-windows-x86_64.json",
  );
  assert.equal(
    buildCommitAssetName("SHA256SUMS-darwin-beta-aarch64.txt"),
    "build-commit-darwin-beta-aarch64.json",
  );
  for (const bad of [
    "latest-windows-x86_64.json",
    "SHA256SUMS-windows-x86_64.txt.asc",
    "SHA256SUMS-.txt",
    "SHA256SUMS-win dows.txt",
  ]) {
    assert.throws(() => buildCommitAssetName(bad), /SHA256SUMS/, bad);
  }
  assert.deepEqual(
    buildCommitRecord({
      commit: BUILD_COMMIT,
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      platform: "linux-x86_64",
    }),
    {
      commit: BUILD_COMMIT,
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      platform: "linux-x86_64",
    },
  );
  for (const commit of ["", "abc", "g".repeat(40), "c".repeat(41)]) {
    assert.throws(
      () =>
        buildCommitRecord({
          commit,
          version: BUILD_VERSION,
          tag: BUILD_TAG,
          platform: "linux-x86_64",
        }),
      /commit/i,
      commit,
    );
  }
  assert.throws(
    () =>
      buildCommitRecord({
        commit: BUILD_COMMIT,
        version: "",
        tag: BUILD_TAG,
        platform: "linux-x86_64",
      }),
    /version, tag, and platform/i,
  );

  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "conv2-build-commit-"),
  );
  try {
    const checksumFiles = [
      "SHA256SUMS-windows-x86_64.txt",
      "SHA256SUMS-linux-x86_64.txt",
    ].map((name) => path.join(directory, name));
    for (const file of checksumFiles) fs.writeFileSync(file, "");
    const written = writeBuildCommitRecords({
      checksumFiles,
      commit: BUILD_COMMIT,
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      directory,
    });
    assert.deepEqual(written.map((file) => path.basename(file)).sort(), [
      "build-commit-linux-x86_64.json",
      "build-commit-windows-x86_64.json",
    ]);
    assert.deepEqual(
      JSON.parse(
        fs.readFileSync(
          path.join(directory, "build-commit-windows-x86_64.json"),
          "utf8",
        ),
      ),
      {
        commit: BUILD_COMMIT,
        version: BUILD_VERSION,
        tag: BUILD_TAG,
        platform: "windows-x86_64",
      },
    );
    assert.throws(
      () =>
        writeBuildCommitRecords({
          checksumFiles: [path.join(directory, "latest-linux-x86_64.json")],
          commit: BUILD_COMMIT,
          version: BUILD_VERSION,
          tag: BUILD_TAG,
          directory,
        }),
      /SHA256SUMS/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("row 8+9: checksum groups exclude build records and keys map to record names", () => {
  const files = [
    "/tmp/CONV2-Win-x64-Setup.exe",
    "/tmp/CONV2-macOS-universal.dmg",
    "/tmp/CONV2-Linux-x86_64.AppImage",
    "/tmp/latest-windows-x86_64.json",
    "/tmp/build-commit-windows-x86_64.json",
    "/tmp/build-commit-windows-x86_64.json.asc",
    "/tmp/SHA256SUMS-windows-x86_64.txt",
  ];
  const groups = checksumGroupsForArtifacts(
    files,
    updaterChannelVariants(false),
  );
  assert.ok(groups.size > 0);
  for (const [key, entries] of groups) {
    assert.match(key, /^[a-z0-9_-]+$/);
    assert.doesNotThrow(() => buildCommitAssetName(`SHA256SUMS-${key}.txt`));
    assert.ok(
      entries.every(
        (entry) => !/build-commit-|SHA256SUMS-/.test(path.basename(entry)),
      ),
    );
  }
  assert.equal(isArtifact("build-commit-windows-x86_64.json"), false);
});

test("row 9: clearReleaseStaging removes stale build commit records and signatures", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "conv2-clear-staging-"),
  );
  try {
    const names = [
      "build-commit-windows-x86_64.json",
      "build-commit-windows-x86_64.json.asc",
      "CONV2-Win-x64-Setup.exe",
      "CONV2-Win-x64-Setup.exe.asc",
      "SHA256SUMS-windows-x86_64.txt",
      "keep.txt",
    ];
    for (const name of names) {
      fs.writeFileSync(path.join(directory, name), "fixture\n");
    }
    clearReleaseStaging(directory);
    for (const name of names.filter((entry) => entry !== "keep.txt")) {
      assert.equal(fs.existsSync(path.join(directory, name)), false, name);
    }
    assert.equal(fs.existsSync(path.join(directory, "keep.txt")), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("row 9: buildUploadList admits staged records and signatures only", () => {
  const stagingDirectory = path.join(os.tmpdir(), "conv2-upload-staging");
  const record = path.join(stagingDirectory, "build-commit-linux-x86_64.json");
  const signature = `${record}.asc`;
  assert.deepEqual(
    buildUploadList({
      artifacts: [],
      checksumFiles: [],
      buildCommitFiles: [record],
      signatureFiles: [signature],
      stagingDirectory,
    }),
    [record, signature],
  );
  assert.throws(
    () =>
      buildUploadList({
        artifacts: [],
        checksumFiles: [],
        buildCommitFiles: [
          path.join(os.tmpdir(), "elsewhere", "build-commit-linux-x86_64.json"),
        ],
        signatureFiles: [],
        stagingDirectory,
      }),
    /Refusing unvetted/,
  );
  assert.throws(
    () =>
      buildUploadList({
        artifacts: [record],
        checksumFiles: [],
        signatureFiles: [],
        stagingDirectory,
      }),
    /Refusing unvetted/,
  );
  assert.throws(
    () =>
      buildUploadList({
        artifacts: [],
        checksumFiles: [],
        buildCommitFiles: [],
        signatureFiles: [signature],
        stagingDirectory,
      }),
    /Refusing unvetted/,
  );
  const attestation = path.join(stagingDirectory, "windows-authenticode.json");
  assert.deepEqual(
    buildUploadList({
      artifacts: [attestation],
      checksumFiles: [],
      buildCommitFiles: [],
      signatureFiles: [`${attestation}.asc`],
      stagingDirectory,
    }),
    [attestation, `${attestation}.asc`],
  );
});

test("row 10: draft assets require every build commit record and signature", () => {
  const expected = PLATFORM_KEYS.map(
    (key) => `build-commit-${key}.json`,
  ).sort();
  assert.deepEqual(requiredDraftBuildCommitNames(), expected);
  const names = new Set(requiredDraftAssetNames());
  for (const name of expected) {
    assert.ok(names.has(name), `${name} must be required`);
    assert.ok(names.has(`${name}.asc`), `${name}.asc must be required`);
  }
  assert.ok(names.has("windows-authenticode.json"));
  assert.ok(names.has("windows-authenticode.json.asc"));
  const dropped = expected[0];
  assert.throws(
    () =>
      assertDraftReleaseShape({
        release: {
          draft: true,
          prerelease: true,
          target_commitish: BUILD_COMMIT,
        },
        assetNames: requiredDraftAssetNames().filter(
          (name) => name !== dropped,
        ),
        version: BUILD_VERSION,
        headCommit: BUILD_COMMIT,
      }),
    (error) => error.message.includes(dropped),
  );
  assert.throws(
    () =>
      assertDraftReleaseShape({
        release: {
          draft: true,
          prerelease: true,
          target_commitish: BUILD_COMMIT,
        },
        assetNames: [...requiredDraftAssetNames(), "unexpected.bin"],
        version: BUILD_VERSION,
        headCommit: BUILD_COMMIT,
      }),
    /unexpected\.bin/,
  );
});

test("row 11: build records must name the draft target commit and file platform", () => {
  const complete = buildRecordsFor(PLATFORM_KEYS);
  assert.doesNotThrow(() =>
    assertBuildCommitRecords({
      targetCommitish: BUILD_COMMIT,
      records: complete,
    }),
  );
  const staleName = buildCommitAssetName(`SHA256SUMS-${PLATFORM_KEYS[0]}.txt`);
  const stale = new Map(complete);
  stale.set(
    staleName,
    JSON.stringify({
      commit: "d".repeat(40),
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      platform: PLATFORM_KEYS[0],
    }),
  );
  assert.throws(
    () =>
      assertBuildCommitRecords({
        targetCommitish: BUILD_COMMIT,
        records: stale,
      }),
    (error) =>
      error.message.includes(staleName) && /commit/i.test(error.message),
  );
  const extra = new Map(complete);
  extra.set(
    "build-commit-generic.json",
    JSON.stringify({
      commit: "d".repeat(40),
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      platform: "generic",
    }),
  );
  assert.throws(
    () =>
      assertBuildCommitRecords({
        targetCommitish: BUILD_COMMIT,
        records: extra,
      }),
    /build-commit-generic\.json/,
  );
  const missing = new Map(complete);
  missing.delete(staleName);
  assert.throws(
    () =>
      assertBuildCommitRecords({
        targetCommitish: BUILD_COMMIT,
        records: missing,
      }),
    (error) => error.message.includes(staleName),
  );
  for (const [label, text] of [
    ["malformed JSON", "{not json"],
    [
      "no commit field",
      JSON.stringify({ version: BUILD_VERSION, platform: PLATFORM_KEYS[0] }),
    ],
    [
      "wrong platform",
      JSON.stringify({
        commit: BUILD_COMMIT,
        version: BUILD_VERSION,
        tag: BUILD_TAG,
        platform: "some-other-key",
      }),
    ],
  ]) {
    const broken = new Map(complete);
    broken.set(staleName, text);
    assert.throws(
      () =>
        assertBuildCommitRecords({
          targetCommitish: BUILD_COMMIT,
          records: broken,
        }),
      (error) => error.message.includes(staleName),
      label,
    );
  }
  for (const target of ["main", "", undefined]) {
    assert.throws(
      () =>
        assertBuildCommitRecords({
          targetCommitish: target,
          records: complete,
        }),
      /target/i,
      String(target),
    );
  }
});

test("row 12+13: beta manifest sync fails loud and syncs a separate stable target", async () => {
  const betaManifest = "latest-windows-beta-x86_64.json";
  const requestCalls = [];
  await assert.rejects(
    () =>
      syncBetaManifestsToLatestStable(["latest-windows-x86_64.json"], 1, {
        request: async () => {
          requestCalls.push("request");
          return {};
        },
      }),
    /No beta manifests to sync/,
  );
  assert.deepEqual(requestCalls, []);

  await assert.rejects(
    () =>
      syncBetaManifestsToLatestStable([betaManifest], 1, {
        request: async () => {
          throw new Error("boom");
        },
      }),
    /Could not load latest stable release/,
  );

  const uploadUrl =
    "https://uploads.github.com/repos/o/r/releases/2/assets{?name,label}";
  const invalidTargets = [
    {},
    { id: 2, draft: false, prerelease: false },
    { id: 2, upload_url: uploadUrl, draft: true, prerelease: false },
    { id: 2, upload_url: uploadUrl, draft: false, prerelease: true },
    { id: 1, upload_url: uploadUrl, draft: false, prerelease: false },
  ];
  for (const target of invalidTargets) {
    await assert.rejects(
      () =>
        syncBetaManifestsToLatestStable([betaManifest], 1, {
          request: async () => target,
        }),
      /separate published stable release/,
    );
  }

  let applied;
  const stable = {
    id: 2,
    upload_url: uploadUrl,
    draft: false,
    prerelease: false,
  };
  await syncBetaManifestsToLatestStable(
    [betaManifest, "latest-windows-x86_64.json"],
    1,
    {
      request: async () => stable,
      log: { log: () => {} },
      apply: async (payload) => {
        applied = payload;
      },
    },
  );
  assert.equal(applied.latestStable.id, 2);
  assert.deepEqual(applied.betaManifests, [betaManifest]);
});

test("row 12: beta manifest sync stays gated to beta versions", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts", "gpg-sign.js"),
    "utf8",
  );
  assert.match(
    source,
    /if \(IS_PRERELEASE\) \{\s*await syncBetaManifestsToLatestStable\(everything, release\.id\);/,
  );
  assert.match(source, /release:sync-beta-manifests is only for beta versions/);
});

test("row 14+15: --available recovery skips only wholly absent platforms", () => {
  const full = requiredPublishedBetaManifestNames();
  const available = full.filter((name) => !name.startsWith("latest-darwin-"));
  assert.deepEqual(expectedPublishedBetaManifestNames(available), full);
  assert.deepEqual(
    expectedPublishedBetaManifestNames(available, { availableOnly: true }),
    available,
  );
  const partial = available.filter(
    (name) => name !== "latest-windows-beta-aarch64-nsis.json",
  );
  assert.deepEqual(
    expectedPublishedBetaManifestNames(partial, { availableOnly: true }),
    available,
  );
  assert.throws(
    () => expectedPublishedBetaManifestNames([], { availableOnly: true }),
    /no beta manifests/i,
  );
  assert.deepEqual(requiredPublishedBetaManifestNames(available), available);
  assert.throws(
    () => requiredPublishedBetaManifestNames([]),
    /no beta manifests/i,
  );
  const source = fs.readFileSync(
    path.join(root, "scripts", "gpg-sign.js"),
    "utf8",
  );
  assert.match(source, /process\.argv\.includes\("--available"\)/);
  assert.match(source, /availableOnly:/);
});

test("row 16: local Cargo config hash is null without configs and tracks changes", () => {
  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "conv2-cargo-config-"),
  );
  const cargoHome = fs.mkdtempSync(path.join(os.tmpdir(), "conv2-cargo-home-"));
  try {
    const env = { CARGO_HOME: cargoHome };
    assert.equal(localCargoConfigSha256(temporaryRoot, env), null);
    const configDirectory = path.join(temporaryRoot, "src-tauri", ".cargo");
    fs.mkdirSync(configDirectory, { recursive: true });
    const configFile = path.join(configDirectory, "config.toml");
    fs.writeFileSync(configFile, "[build]\njobs = 1\n");
    const first = localCargoConfigSha256(temporaryRoot, env);
    assert.match(first, /^[a-f0-9]{64}$/);
    fs.writeFileSync(configFile, "[build]\njobs = 2\n");
    const second = localCargoConfigSha256(temporaryRoot, env);
    assert.notEqual(second, first);
    fs.writeFileSync(
      path.join(cargoHome, "config.toml"),
      "[build]\njobs = 3\n",
    );
    const withCargoHome = localCargoConfigSha256(temporaryRoot, env);
    assert.notEqual(withCargoHome, second);
    fs.writeFileSync(
      path.join(configDirectory, "config"),
      "[build]\njobs = 4\n",
    );
    assert.notEqual(localCargoConfigSha256(temporaryRoot, env), withCargoHome);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
    fs.rmSync(cargoHome, { recursive: true, force: true });
  }
});

test("row 16: an unreadable local Cargo config fails closed", () => {
  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "conv2-cargo-unreadable-"),
  );
  const cargoHome = fs.mkdtempSync(
    path.join(os.tmpdir(), "conv2-cargo-unreadable-home-"),
  );
  try {
    fs.mkdirSync(
      path.join(temporaryRoot, "src-tauri", ".cargo", "config.toml"),
      { recursive: true },
    );
    assert.throws(() =>
      localCargoConfigSha256(temporaryRoot, { CARGO_HOME: cargoHome }),
    );
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
    fs.rmSync(cargoHome, { recursive: true, force: true });
  }
});

test("row 17: currentReleaseIdentity binds proofs and sessions to the local Cargo config", () => {
  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "conv2-identity-cargo-"),
  );
  const cargoHome = fs.mkdtempSync(
    path.join(os.tmpdir(), "conv2-identity-cargo-home-"),
  );
  try {
    fs.writeFileSync(
      path.join(temporaryRoot, "package.json"),
      JSON.stringify({ version: "9.9.9" }),
    );
    fs.mkdirSync(path.join(temporaryRoot, "src-tauri"), { recursive: true });
    fs.writeFileSync(path.join(temporaryRoot, "package-lock.json"), "lock\n");
    fs.writeFileSync(
      path.join(temporaryRoot, "src-tauri", "Cargo.lock"),
      "cargo lock\n",
    );
    const env = { CARGO_HOME: cargoHome };
    const run = (commandName, args) => {
      if (commandName === "git") {
        return args.includes("HEAD^{tree}") ? "b".repeat(40) : "a".repeat(40);
      }
      if (commandName === "rustc") return "rustc 1.99.0 (test)";
      throw new Error(`unexpected command ${commandName}`);
    };
    const noConfig = currentReleaseIdentity(temporaryRoot, env, run);
    assert.equal(noConfig.version, "9.9.9");
    assert.equal(noConfig.localCargoConfigSha256, null);
    const configDirectory = path.join(temporaryRoot, "src-tauri", ".cargo");
    fs.mkdirSync(configDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(configDirectory, "config.toml"),
      "[build]\njobs = 1\n",
    );
    const configured = currentReleaseIdentity(temporaryRoot, env, run);
    assert.equal(
      configured.localCargoConfigSha256,
      localCargoConfigSha256(temporaryRoot, env),
    );
    const now = Date.now();
    const proof = {
      ...configured,
      scope: "build-vm-partial",
      e2e: { status: "skipped" },
      gateStartedAt: now - 4000,
      completedAt: now - 2000,
    };
    assert.doesNotThrow(() => validateQualityGate(proof, configured, { now }));
    assert.throws(
      () =>
        validateQualityGate(
          proof,
          { ...configured, localCargoConfigSha256: "f".repeat(64) },
          { now },
        ),
      /localCargoConfigSha256/,
    );
    assert.throws(
      () =>
        validateQualityGate(
          { ...proof, localCargoConfigSha256: null },
          configured,
          { now },
        ),
      /localCargoConfigSha256/,
    );
    const session = {
      ...configured,
      qualityGateCompletedAt: now - 3000,
      qualityGateScope: "build-vm-partial",
      qualityGateArtifactSha256: "1".repeat(64),
      startedAt: now - 1000,
    };
    assert.doesNotThrow(() =>
      validateReleaseSession(session, configured, { now }),
    );
    assert.throws(
      () =>
        validateReleaseSession(
          session,
          { ...configured, localCargoConfigSha256: null },
          { now },
        ),
      /localCargoConfigSha256/,
    );
    assert.throws(
      () =>
        validateReleaseSession(
          { ...session, localCargoConfigSha256: "e".repeat(64) },
          configured,
          { now },
        ),
      /localCargoConfigSha256/,
    );
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
    fs.rmSync(cargoHome, { recursive: true, force: true });
  }
});

test("row 18: verifyFullE2eEvidence report comparison list stays unchanged", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts", "release-session.js"),
    "utf8",
  );
  const start = source.indexOf("export function verifyFullE2eEvidence");
  const end = source.indexOf("function verifyScreenshotArtifacts", start);
  assert.ok(start >= 0 && end > start);
  assert.doesNotMatch(source.slice(start, end), /localCargoConfigSha256/);
});

test("row 19: hardening keeps Authenticode, legacy feed gate and proof output", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts", "verify-release-draft.js"),
    "utf8",
  );
  assert.match(source, /CONV2_VERIFY_PROOF_FILE/);
  assert.match(source, /validateWindowsAuthenticodeAttestation/);
  assert.match(source, /assertLegacyFeedAssets/);
  const names = new Set(requiredDraftAssetNames());
  assert.ok(names.has("windows-authenticode.json"));
  assert.ok(names.has("windows-authenticode.json.asc"));
});
