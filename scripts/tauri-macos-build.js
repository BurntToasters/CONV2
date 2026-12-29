#!/usr/bin/env node
// Wrapper for macOS Tauri builds that normalizes legacy .env signing variables
// and validates keychain identity and notarization credentials before compiling.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertStableReleaseOverridesAllowed } from "./release-policy.cjs";
import { isDirectExecutionOf } from "./direct-execution.mjs";
import {
  normalizeMacosSigningEnv,
  notarizationArgs,
  resolveMacosSigningIdentity,
} from "./macos-signing-env.mjs";

export function prepareMacosBuildEnv(
  rawArgs,
  rawEnv = process.env,
  { platform = process.platform, findIdentities } = {},
) {
  const noSign = rawArgs.includes("--no-sign");
  const noNotarize = rawArgs.includes("--no-notarize");
  const args = rawArgs.filter((arg) => arg !== "--no-notarize");
  const { env: normalized, aliasesUsed } = normalizeMacosSigningEnv(rawEnv);

  if (noSign) {
    return { args, env: normalized, aliasesUsed, identity: "" };
  }

  const resolved = resolveMacosSigningIdentity(normalized, {
    platform,
    findIdentities,
  });

  if (!noNotarize && !notarizationArgs(resolved.env)) {
    throw new Error(
      "Missing macOS notarization credentials. Set APPLE_ID, APPLE_PASSWORD (or legacy APPLE_APP_SPECIFIC_PASSWORD), and APPLE_TEAM_ID, or set APPLE_API_KEY (or legacy APPLE_API_KEY_ID), APPLE_API_ISSUER, and APPLE_API_KEY_PATH.",
    );
  }

  if (
    !args.includes("--no-bundle") &&
    !resolved.env.TAURI_SIGNING_PRIVATE_KEY?.trim()
  ) {
    throw new Error(
      "Missing required env var for signed macOS release builds: TAURI_SIGNING_PRIVATE_KEY",
    );
  }

  return {
    args,
    env: resolved.env,
    aliasesUsed: resolved.aliasesUsed,
    identity: resolved.identity,
    autoResolvedFromTeamId: resolved.autoResolvedFromTeamId,
  };
}

function main() {
  assertStableReleaseOverridesAllowed();
  const prepared = prepareMacosBuildEnv(process.argv.slice(2), process.env);
  for (const { legacy, canonical } of prepared.aliasesUsed) {
    console.log(`[tauri-macos-build] Using legacy ${legacy} as ${canonical}.`);
  }
  if (prepared.autoResolvedFromTeamId) {
    console.log(
      "[tauri-macos-build] Auto-resolved APPLE_SIGNING_IDENTITY from unique APPLE_TEAM_ID certificate.",
    );
  }
  const tauriCli = fileURLToPath(
    new URL("../node_modules/@tauri-apps/cli/tauri.js", import.meta.url),
  );
  execFileSync(
    process.execPath,
    [
      tauriCli,
      "build",
      "--config",
      "src-tauri/tauri.notices.conf.json",
      ...prepared.args,
      "--",
      "--locked",
    ],
    { stdio: "inherit", env: prepared.env },
  );
}

if (isDirectExecutionOf(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(
      `[tauri-macos-build] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
