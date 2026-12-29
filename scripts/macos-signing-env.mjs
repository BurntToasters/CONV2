// Legacy macOS codesigning/notarization .env compatibility and validation.
// Failure modes: e2e/signing-env.failure-modes.md
import { execFileSync } from "node:child_process";

export const MACOS_LEGACY_ENV_ALIASES = Object.freeze([
  Object.freeze({
    canonical: "APPLE_PASSWORD",
    legacy: "APPLE_APP_SPECIFIC_PASSWORD",
  }),
  Object.freeze({
    canonical: "APPLE_SIGNING_IDENTITY",
    legacy: "CSC_NAME",
  }),
  Object.freeze({
    canonical: "APPLE_API_KEY",
    legacy: "APPLE_API_KEY_ID",
  }),
]);

const TRIMMED_KEYS = [
  "APPLE_SIGNING_IDENTITY",
  "CSC_NAME",
  "APPLE_ID",
  "APPLE_PASSWORD",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_API_KEY_PATH",
];

function nonEmpty(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

export function normalizeMacosSigningEnv(rawEnv = process.env) {
  const env = { ...rawEnv };
  for (const key of TRIMMED_KEYS) {
    if (typeof env[key] === "string") {
      const trimmed = env[key].trim();
      if (trimmed) env[key] = trimmed;
      else delete env[key];
    }
  }
  const aliasesUsed = [];
  for (const { canonical, legacy } of MACOS_LEGACY_ENV_ALIASES) {
    if (!nonEmpty(env[canonical]) && nonEmpty(env[legacy])) {
      env[canonical] = nonEmpty(env[legacy]);
      aliasesUsed.push({ legacy, canonical });
    }
  }
  return { env, aliasesUsed };
}

export function notarizationArgs(rawEnv = process.env) {
  const { env } = normalizeMacosSigningEnv(rawEnv);
  if (env.APPLE_API_KEY && env.APPLE_API_ISSUER && env.APPLE_API_KEY_PATH) {
    return [
      "--key",
      env.APPLE_API_KEY_PATH,
      "--key-id",
      env.APPLE_API_KEY,
      "--issuer",
      env.APPLE_API_ISSUER,
    ];
  }
  if (env.APPLE_ID && env.APPLE_PASSWORD && env.APPLE_TEAM_ID) {
    return [
      "--apple-id",
      env.APPLE_ID,
      "--password",
      env.APPLE_PASSWORD,
      "--team-id",
      env.APPLE_TEAM_ID,
    ];
  }
  return null;
}

export function parseValidCodesigningIdentities(securityOutput) {
  const identities = [];
  for (const rawLine of String(securityOutput || "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (/^\d+\s+valid identities found/i.test(line)) break;
    if (/CSSMERR_/i.test(line) || /\(REVOKED\)/i.test(line)) continue;
    const match = /^\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"$/.exec(line);
    if (!match) continue;
    identities.push({ fingerprint: match[1].toUpperCase(), name: match[2] });
  }
  return identities;
}

function queryKeychainIdentities() {
  try {
    return execFileSync(
      "security",
      ["find-identity", "-v", "-p", "codesigning"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr).trim() : "";
    throw new Error(
      stderr
        ? `Unable to inspect keychain code-signing identities: ${stderr}`
        : "Unable to inspect keychain code-signing identities.",
      { cause: error },
    );
  }
}

export function resolveMacosSigningIdentity(
  rawEnv = process.env,
  {
    platform = process.platform,
    findIdentities = queryKeychainIdentities,
  } = {},
) {
  const { env, aliasesUsed } = normalizeMacosSigningEnv(rawEnv);
  const configured = nonEmpty(env.APPLE_SIGNING_IDENTITY);
  const teamId = nonEmpty(env.APPLE_TEAM_ID);

  if (platform !== "darwin") {
    return {
      identity: configured,
      autoResolvedFromTeamId: false,
      env,
      aliasesUsed,
    };
  }

  if (!configured && !teamId) {
    throw new Error(
      "Missing macOS signing identity. Set APPLE_SIGNING_IDENTITY (or legacy CSC_NAME), or set APPLE_TEAM_ID when a single Developer ID Application certificate is installed.",
    );
  }

  const output = findIdentities();
  const valid = parseValidCodesigningIdentities(output);
  if (valid.length === 0) {
    throw new Error(
      "No valid code-signing identities found in keychain. If this is an SSH session, run `npm run mac:ssh:keychain` first.",
    );
  }

  if (configured) {
    const upper = configured.toUpperCase();
    const matched = valid.some(
      (entry) => entry.name === configured || entry.fingerprint === upper,
    );
    if (!matched) {
      throw new Error(
        "Configured APPLE_SIGNING_IDENTITY (or legacy CSC_NAME) was not found among valid keychain identities.",
      );
    }
    return {
      identity: configured,
      autoResolvedFromTeamId: false,
      env,
      aliasesUsed,
    };
  }

  const escapedTeam = teamId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^Developer ID Application: .*\\(${escapedTeam}\\)$`,
  );
  const matches = valid.filter((entry) => pattern.test(entry.name));
  if (matches.length === 0) {
    throw new Error(
      `No valid Developer ID Application identity matched APPLE_TEAM_ID=${teamId}. Set APPLE_SIGNING_IDENTITY explicitly.`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple valid Developer ID Application identities matched APPLE_TEAM_ID=${teamId}. Set APPLE_SIGNING_IDENTITY explicitly to avoid ambiguity.`,
    );
  }
  env.APPLE_SIGNING_IDENTITY = matches[0].name;
  return {
    identity: matches[0].name,
    autoResolvedFromTeamId: true,
    env,
    aliasesUsed,
  };
}
