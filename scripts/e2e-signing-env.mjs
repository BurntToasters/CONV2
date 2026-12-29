#!/usr/bin/env node
// Repeatable E2E check for legacy macOS signing env aliases, keychain script
// safety, Azure Artifact Signing variable invariance, and dual-arch Windows
// Authenticode attestation. Writes e2e/artifacts/signing-env-report.json.
// Failure modes: e2e/signing-env.failure-modes.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeMacosSigningEnv,
  notarizationArgs,
  resolveMacosSigningIdentity,
} from "./macos-signing-env.mjs";
import { validateWindowsAuthenticodeAttestation } from "./verify-release-draft.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reportPath = path.join(
  root,
  "e2e",
  "artifacts",
  "signing-env-report.json",
);

const AZURE_VARS = [
  "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID",
  "AZURE_SUBSCRIPTION_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_ARTIFACT_SIGNING_ENDPOINT",
  "AZURE_ARTIFACT_SIGNING_ACCOUNT",
  "AZURE_ARTIFACT_SIGNING_PROFILE",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER_DN",
  "SKIP_WIN_CODESIGN",
  "AZURE_ARTIFACT_SIGNING_SIGNTOOL_PATH",
  "AZURE_ARTIFACT_SIGNING_DLIB_PATH",
];

const report = { ok: false, checks: [] };

function pass(name) {
  report.checks.push({ name, ok: true });
}

try {
  // Rows 1-3: APPLE_APP_SPECIFIC_PASSWORD -> APPLE_PASSWORD precedence
  const r1 = normalizeMacosSigningEnv({
    APPLE_APP_SPECIFIC_PASSWORD: "  legacy-secret-value  ",
  });
  assert.equal(r1.env.APPLE_PASSWORD, "legacy-secret-value");
  assert.deepEqual(r1.aliasesUsed, [
    { legacy: "APPLE_APP_SPECIFIC_PASSWORD", canonical: "APPLE_PASSWORD" },
  ]);
  pass("row-1-legacy-apple-password");

  const r2 = normalizeMacosSigningEnv({
    APPLE_PASSWORD: "canonical-value",
    APPLE_APP_SPECIFIC_PASSWORD: "legacy-value",
  });
  assert.equal(r2.env.APPLE_PASSWORD, "canonical-value");
  assert.equal(r2.aliasesUsed.length, 0);
  pass("row-2-canonical-apple-password-wins");

  const r3 = normalizeMacosSigningEnv({
    APPLE_PASSWORD: "   ",
    APPLE_APP_SPECIFIC_PASSWORD: "  fallback-value  ",
  });
  assert.equal(r3.env.APPLE_PASSWORD, "fallback-value");
  pass("row-3-whitespace-canonical-falls-back");

  // Rows 4 & 6: CSC_NAME and APPLE_API_KEY_ID
  const r4 = normalizeMacosSigningEnv({
    CSC_NAME: "Developer ID Application: Test (TEAM123456)",
  });
  assert.equal(
    r4.env.APPLE_SIGNING_IDENTITY,
    "Developer ID Application: Test (TEAM123456)",
  );
  const r4Wins = normalizeMacosSigningEnv({
    APPLE_SIGNING_IDENTITY: "Canonical Identity",
    CSC_NAME: "Legacy Identity",
  });
  assert.equal(r4Wins.env.APPLE_SIGNING_IDENTITY, "Canonical Identity");
  pass("row-4-csc-name-alias");

  const r6 = normalizeMacosSigningEnv({ APPLE_API_KEY_ID: "KEYID123" });
  assert.equal(r6.env.APPLE_API_KEY, "KEYID123");
  const r6Wins = normalizeMacosSigningEnv({
    APPLE_API_KEY: "CANONKEY",
    APPLE_API_KEY_ID: "LEGACYKEY",
  });
  assert.equal(r6Wins.env.APPLE_API_KEY, "CANONKEY");
  pass("row-6-api-key-id-alias");

  // Row 5: APPLE_TEAM_ID auto-resolution on darwin
  const oneMatch = [
    '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Test (TEAM123456)"',
    "     1 valid identities found",
  ].join("\n");
  const resolved = resolveMacosSigningIdentity(
    { APPLE_TEAM_ID: "TEAM123456" },
    { platform: "darwin", findIdentities: () => oneMatch },
  );
  assert.equal(resolved.autoResolvedFromTeamId, true);
  assert.equal(
    resolved.identity,
    "Developer ID Application: Test (TEAM123456)",
  );

  const twoMatches = [
    '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: One (TEAM123456)"',
    '  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Developer ID Application: Two (TEAM123456)"',
    "     2 valid identities found",
  ].join("\n");
  assert.throws(
    () =>
      resolveMacosSigningIdentity(
        { APPLE_TEAM_ID: "TEAM123456" },
        { platform: "darwin", findIdentities: () => twoMatches },
      ),
    /Multiple valid Developer ID Application identities/,
  );

  assert.throws(
    () =>
      resolveMacosSigningIdentity(
        { APPLE_TEAM_ID: "OTHERTEAM0" },
        { platform: "darwin", findIdentities: () => oneMatch },
      ),
    /No valid Developer ID Application identity matched/,
  );
  pass("row-5-team-id-auto-resolve-and-ambiguity-fail-closed");

  // Row 7: Missing/empty keychain identities fail closed
  assert.throws(
    () =>
      resolveMacosSigningIdentity(
        {
          APPLE_SIGNING_IDENTITY:
            "Developer ID Application: Missing (TEAM123456)",
        },
        {
          platform: "darwin",
          findIdentities: () => "     0 valid identities found\n",
        },
      ),
    /mac:ssh:keychain/,
  );
  pass("row-7-missing-keychain-identity-fails-closed");

  // Row 8: Notarization args complete vs incomplete
  assert.deepEqual(
    notarizationArgs({
      APPLE_ID: "dev@example.com",
      APPLE_APP_SPECIFIC_PASSWORD: "secret",
      APPLE_TEAM_ID: "TEAM123456",
    }),
    [
      "--apple-id",
      "dev@example.com",
      "--password",
      "secret",
      "--team-id",
      "TEAM123456",
    ],
  );
  assert.deepEqual(
    notarizationArgs({
      APPLE_API_KEY_ID: "KEY123",
      APPLE_API_ISSUER: "issuer-uuid",
      APPLE_API_KEY_PATH: "/tmp/AuthKey.p8",
    }),
    [
      "--key",
      "/tmp/AuthKey.p8",
      "--key-id",
      "KEY123",
      "--issuer",
      "issuer-uuid",
    ],
  );
  assert.equal(notarizationArgs({ APPLE_ID: "dev@example.com" }), null);
  pass("row-8-notarization-args");

  // Row 9: Secret values never leak in thrown errors
  const secretIdentity = "SECRET-TOKEN-DO-NOT-PRINT-12345";
  let leaked = false;
  try {
    resolveMacosSigningIdentity(
      { APPLE_SIGNING_IDENTITY: secretIdentity },
      { platform: "darwin", findIdentities: () => oneMatch },
    );
  } catch (error) {
    leaked = String(error.message).includes(secretIdentity);
  }
  assert.equal(leaked, false);
  pass("row-9-no-secret-leak-in-errors");

  // Row 10: mac-keychain-ssh.sh contract
  const keychainScript = fs.readFileSync(
    path.join(root, "scripts", "mac-keychain-ssh.sh"),
    "utf8",
  );
  assert.match(keychainScript, /KEYCHAIN_PASSWORD/);
  assert.match(keychainScript, /SSH_USER_PWD/);
  assert.match(keychainScript, /trap\s+restore_keychains\s+EXIT/);
  assert.match(keychainScript, /list-keychains/);
  pass("row-10-mac-keychain-ssh-contract");

  // Row 11: Standardized Azure Artifact Signing variable names invariance
  const envExample = fs.readFileSync(path.join(root, ".env.example"), "utf8");
  const winFiles = [
    "scripts/tauri-windows-build.js",
    "scripts/windows-artifact-sign.ps1",
    "scripts/verify-windows-authenticode.ps1",
    "scripts/artifact-signing-tools.ps1",
    "scripts/setup-windows-artifact-signing.ps1",
  ]
    .map((rel) => fs.readFileSync(path.join(root, rel), "utf8"))
    .join("\n");
  for (const name of AZURE_VARS) {
    assert.ok(envExample.includes(name), `.env.example missing ${name}`);
    if (name !== "AZURE_SUBSCRIPTION_ID") {
      assert.ok(
        winFiles.includes(name),
        `Windows signing scripts missing ${name}`,
      );
    }
  }
  pass("row-11-azure-var-names-invariant");

  // Row 12: Dual-arch windows-authenticode.json validation
  const sha = (ch) => ch.repeat(64);
  const publisher = "BurntToasters";
  const subject = "CN=BurntToasters, O=BurntToasters, C=US";
  const baseAttestation = {
    schema: "conv2-windows-authenticode/v1",
    publisher,
    subject,
    artifacts: [
      {
        assetName: "conv2-x64.exe",
        role: "runtime",
        sha256: sha("1"),
        verified: true,
        publisher,
        subject,
      },
      {
        assetName: "CONV2-Win-x64-Setup.exe",
        role: "installer",
        sha256: sha("2"),
        verified: true,
        publisher,
        subject,
      },
      {
        assetName: "conv2-arm64.exe",
        role: "runtime",
        sha256: sha("3"),
        verified: true,
        publisher,
        subject,
      },
      {
        assetName: "CONV2-Win-arm64-Setup.exe",
        role: "installer",
        sha256: sha("4"),
        verified: true,
        publisher,
        subject,
      },
    ],
  };
  const installerDigests = new Map([
    ["CONV2-Win-x64-Setup.exe", sha("2")],
    ["CONV2-Win-arm64-Setup.exe", sha("4")],
  ]);
  validateWindowsAuthenticodeAttestation({
    attestation: baseAttestation,
    installerDigests,
  });
  assert.throws(
    () =>
      validateWindowsAuthenticodeAttestation({
        attestation: {
          ...baseAttestation,
          artifacts: [
            {
              assetName: "conv2.exe",
              role: "runtime",
              sha256: sha("1"),
              verified: true,
              publisher,
              subject,
            },
            {
              assetName: "conv2.exe",
              role: "runtime",
              sha256: sha("3"),
              verified: true,
              publisher,
              subject,
            },
            baseAttestation.artifacts[1],
            baseAttestation.artifacts[3],
          ],
        },
        installerDigests,
      }),
    /repeats artifact conv2\.exe/,
  );
  pass("row-12-dual-arch-authenticode-attestation");

  report.ok = true;
} finally {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(path.relative(root, reportPath));
}
