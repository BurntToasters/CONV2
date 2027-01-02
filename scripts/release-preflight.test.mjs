import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { expectedReleaseBranch, runPreflight } from "./release-preflight.js";

// Build checks: scripts/release-preflight.failure-modes.md

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HEAD = "a".repeat(40);
const TEAM = "SENTINELTEAM";

const COMMON = {
  TAURI_SIGNING_PRIVATE_KEY: "sentinel-updater-key",
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "sentinel-updater-password",
  GPG_PASSPHRASE: "sentinel-passphrase",
  GPG_KEY_ID: "0xABCDEF0123456789",
};
const AZURE_NAMES = [
  "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_ARTIFACT_SIGNING_ENDPOINT",
  "AZURE_ARTIFACT_SIGNING_ACCOUNT",
  "AZURE_ARTIFACT_SIGNING_PROFILE",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER_DN",
];
const AZURE = Object.fromEntries(
  AZURE_NAMES.map((name, index) => [name, `sentinel-azure-${index}`]),
);
const APPLE = {
  APPLE_TEAM_ID: TEAM,
  APPLE_ID: "sentinel-apple-id",
  APPLE_PASSWORD: "sentinel-apple-password",
};
const keychain = () =>
  `  1) ${"B".repeat(40)} "Developer ID Application: Sentinel (${TEAM})"\n     1 valid identities found\n`;
const stableV1 = () => ({
  tag_name: "v1.6.1",
  draft: false,
  prerelease: false,
});

function preflight({
  env = COMMON,
  platform = "linux",
  build = true,
  release = stableV1,
  legacySourceTag = () => "v1.6.1",
  findIdentities = keychain,
} = {}) {
  const calls = [];
  const lines = [];
  const git = (args) => {
    calls.push(`git ${args.join(" ")}`);
    if (args[0] === "branch") return "beta";
    if (args[0] === "rev-parse") {
      return args.includes("--abbrev-ref") ? "origin/beta" : HEAD;
    }
    return "";
  };
  const github = {
    assertGitHubCliAuthenticated: () => calls.push("gh auth"),
    githubApi: (method, endpoint) => {
      calls.push(`${method} ${endpoint}`);
      return endpoint.includes("/releases/tags/")
        ? release()
        : { check_runs: [] };
    },
  };
  let error = null;
  try {
    runPreflight({
      git,
      github,
      identity: () => ({ commit: HEAD }),
      env,
      log: {
        log: (line) => lines.push(line),
        warn: (line) => lines.push(line),
      },
      platform,
      version: "2.0.0-beta.2",
      assertZstd: () => {},
      build,
      legacySourceTag,
      findIdentities,
    });
  } catch (caught) {
    error = caught.message;
  }
  return {
    error,
    calls,
    output: [error ?? "", ...lines].join("\n"),
    feedReads: calls.filter((call) => call.includes("/releases/tags/")),
  };
}

function without(source, ...names) {
  return Object.fromEntries(
    Object.entries(source).filter(([name]) => !names.includes(name)),
  );
}

test("beta and stable versions still map to their release branches", () => {
  assert.equal(expectedReleaseBranch("2.0.0-beta.4"), "beta");
  assert.equal(expectedReleaseBranch("2.0.0"), "main");
  assert.throws(() => expectedReleaseBranch("2.0.0-rc.1"));
});

test("a build lists every missing variable at once, before git or network", () => {
  const { error, calls } = preflight({ env: {} });
  for (const name of [
    "TAURI_SIGNING_PRIVATE_KEY",
    "GPG_PASSPHRASE",
    "GPG_KEY_ID",
  ]) {
    assert.match(error, new RegExp(name));
  }
  assert.deepEqual(calls, []);
});

test("a complete environment passes and reads the v1 feed release", () => {
  const { error, feedReads } = preflight();
  assert.equal(error, null);
  assert.deepEqual(feedReads, [
    "GET /repos/BurntToasters/CONV2/releases/tags/v1.6.1",
  ]);
});

test("GPG_KEY_ID must be a hexadecimal key ID or fingerprint", () => {
  const hex = (length) => "A1".repeat(40).slice(0, length);
  const accepted = [8, 16, 40, 64].map(hex);
  accepted.push("abcdef01", "0xABCDEF0123456789", "0Xabcdef01");
  for (const GPG_KEY_ID of accepted) {
    assert.equal(preflight({ env: { ...COMMON, GPG_KEY_ID } }).error, null);
  }
  const refused = [7, 17, 39, 41, 63, 65].map(hex);
  refused.push("person@example.invalid", "Sentinel Person", "0x");
  for (const GPG_KEY_ID of refused) {
    const { error } = preflight({ env: { ...COMMON, GPG_KEY_ID } });
    assert.match(error, /GPG_KEY_ID/);
  }
});

test("empty values fail; the updater key password is optional", () => {
  for (const name of ["TAURI_SIGNING_PRIVATE_KEY", "GPG_PASSPHRASE"]) {
    const { error } = preflight({ env: { ...COMMON, [name]: "" } });
    assert.match(error, new RegExp(name));
  }
  const empty = { ...COMMON, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" };
  assert.equal(preflight({ env: empty }).error, null);
  const unset = preflight({
    env: without(COMMON, "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"),
  });
  assert.equal(unset.error, null);
  assert.match(unset.output, /TAURI_SIGNING_PRIVATE_KEY_PASSWORD/);
});

test("Windows needs every Azure variable unless SKIP_WIN_CODESIGN is 1", () => {
  const platform = "win32";
  assert.equal(
    preflight({ platform, env: { ...COMMON, ...AZURE } }).error,
    null,
  );
  for (const SKIP_WIN_CODESIGN of [undefined, "0", "true"]) {
    const env = { ...COMMON, SKIP_WIN_CODESIGN, AZURE_CLIENT_ID: "  " };
    const { error } = preflight({ platform, env });
    for (const name of AZURE_NAMES) assert.match(error, new RegExp(name));
  }
  for (const SKIP_WIN_CODESIGN of ["1", " 1 "]) {
    const env = { ...COMMON, SKIP_WIN_CODESIGN };
    assert.equal(preflight({ platform, env }).error, null);
  }
});

test("macOS accepts both credential sets and the legacy names", () => {
  const platform = "darwin";
  const apiKey = {
    APPLE_SIGNING_IDENTITY: "B".repeat(40),
    APPLE_API_KEY: "sentinel-api-key",
    APPLE_API_ISSUER: "sentinel-issuer",
    APPLE_API_KEY_PATH: "sentinel-path",
  };
  const legacy = {
    CSC_NAME: `Developer ID Application: Sentinel (${TEAM})`,
    APPLE_ID: "sentinel-apple-id",
    APPLE_APP_SPECIFIC_PASSWORD: "sentinel-app-password",
    APPLE_TEAM_ID: TEAM,
  };
  for (const apple of [APPLE, apiKey, legacy]) {
    const { error } = preflight({ platform, env: { ...COMMON, ...apple } });
    assert.equal(error, null);
  }
});

test("macOS refuses a missing identity or incomplete notarization", () => {
  const platform = "darwin";
  const none = preflight({ platform });
  assert.match(none.error, /APPLE_SIGNING_IDENTITY/);
  assert.match(none.error, /APPLE_API_KEY_PATH/);
  assert.deepEqual(none.calls, []);

  const split = preflight({
    platform,
    env: {
      ...COMMON,
      ...without(APPLE, "APPLE_PASSWORD"),
      APPLE_API_KEY: "sentinel-api-key",
    },
  });
  assert.match(split.error, /notarization/);

  const absent = preflight({
    platform,
    env: { ...COMMON, ...APPLE },
    findIdentities: () => "     0 valid identities found\n",
  });
  assert.match(absent.error, /APPLE_SIGNING_IDENTITY/);

  const otherTeam = preflight({
    platform,
    env: { ...COMMON, ...APPLE, APPLE_TEAM_ID: "SENTINELOTHER" },
  });
  assert.match(otherTeam.error, /APPLE_TEAM_ID/);
  assert.doesNotMatch(otherTeam.output, /SENTINEL/i);
});

test("no signing value or part of one is ever printed", () => {
  const values = {
    ...COMMON,
    ...AZURE,
    ...APPLE,
    GPG_KEY_ID: "sentinel@example.invalid",
    TAURI_SIGNING_PRIVATE_KEY: "",
  };
  for (const platform of ["linux", "win32", "darwin"]) {
    const { error, output } = preflight({
      platform,
      env: values,
      findIdentities: () => {
        throw new Error(`keychain failed for ${TEAM}`);
      },
    });
    assert.match(error, /GPG_KEY_ID/);
    assert.doesNotMatch(output, /sentinel/i);
  }
});

test("a non-build run needs no signing variables and skips the v1 feed", () => {
  for (const platform of ["linux", "win32", "darwin"]) {
    const { error, feedReads } = preflight({
      build: false,
      platform,
      env: {},
      legacySourceTag: () => {
        throw new Error("must not be read");
      },
    });
    assert.equal(error, null);
    assert.deepEqual(feedReads, []);
  }
});

test("a bad legacy-v1-feed.json is listed with the signing problems", () => {
  const { error, calls } = preflight({
    env: without(COMMON, "GPG_PASSPHRASE"),
    legacySourceTag: () => {
      throw new Error("legacy-v1-feed.json sourceTag must be a v1 tag");
    },
  });
  assert.match(error, /GPG_PASSPHRASE/);
  assert.match(error, /legacy-v1-feed\.json/);
  assert.deepEqual(calls, []);
});

test("the v1 feed source must be a published stable release", () => {
  const releases = [
    () => ({ ...stableV1(), draft: true }),
    () => ({ ...stableV1(), prerelease: true }),
    () => ({ ...stableV1(), tag_name: "v1.6.0" }),
    () => {
      throw new Error("HTTP 404");
    },
  ];
  for (const release of releases) {
    assert.match(preflight({ release }).error, /v1\.6\.1/);
  }
});

test("release builds load .env and pass --build; other runs do not", () => {
  const { scripts } = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  assert.match(
    scripts["prerelease:prepare"],
    /npm run release:preflight:build &&/,
  );
  assert.equal(
    scripts["release:preflight:build"],
    "dotenv -e .env -- node scripts/release-preflight.js --build",
  );
  assert.equal(
    scripts["release:preflight"],
    "node scripts/release-preflight.js",
  );
});

test("a mistyped flag fails instead of skipping the build checks", () => {
  const run = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "release-preflight.js"), "--biuld"],
    { encoding: "utf8", cwd: root },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Unknown argument/);
});
