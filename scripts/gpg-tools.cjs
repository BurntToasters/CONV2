"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function windowsGitGpgCandidates(env = process.env) {
  const roots = [
    env.ProgramFiles,
    env.ProgramW6432,
    env["ProgramFiles(x86)"],
    "C:\\Program Files",
  ].filter(Boolean);
  return [
    ...new Set(
      roots.map((root) =>
        path.win32.join(root, "Git", "usr", "bin", "gpg.exe"),
      ),
    ),
  ];
}

function normalizeOptions(options) {
  return typeof options === "function" ? { spawn: options } : options || {};
}

function createGpgVersionProbe({ spawn = spawnSync } = {}) {
  return (command) => {
    const probe = spawn(command, ["--version"], { encoding: "utf8" });
    return probe && !probe.error && probe.status === 0
      ? String(probe.stdout || "")
      : "";
  };
}

function gpgVersionText(command, options = {}) {
  return createGpgVersionProbe(normalizeOptions(options))(command);
}

function resolveGpgExecutable(input = {}) {
  const {
    env = process.env,
    platform = process.platform,
    spawn = spawnSync,
    exists = fs.existsSync,
  } = normalizeOptions(input);
  const override = String(env.CONV2_GPG || "").trim();
  if (override) {
    if (!exists(override)) {
      throw new Error(`CONV2_GPG points at a missing file: ${override}`);
    }
    return override;
  }
  const probe = spawn("gpg", ["--version"], { encoding: "utf8" });
  if (probe && !probe.error && probe.status === 0) return "gpg";
  if (platform === "win32") {
    for (const candidate of windowsGitGpgCandidates(env)) {
      if (!exists(candidate)) continue;
      const check = spawn(candidate, ["--version"], { encoding: "utf8" });
      if (check && !check.error && check.status === 0) return candidate;
    }
  }
  throw new Error("gpg not found. Install GnuPG and try again.");
}

function gpgFlavor(gpg, input = {}) {
  const { platform = process.platform, probe, spawn } = normalizeOptions(input);
  if (platform !== "win32") return "posix";
  if (/\/git\/usr\/bin\/gpg(\.exe)?$/i.test(String(gpg).replace(/\\/g, "/"))) {
    return "msys";
  }
  const runProbe =
    probe ?? (spawn ? createGpgVersionProbe({ spawn }) : gpgVersionText);
  const home = String(runProbe(gpg) || "").match(/^Home:\s*(.*)$/m);
  return home && home[1].trim().startsWith("/") ? "msys" : "native";
}

function gpgPath(filePath, platform = process.platform, flavor = "native") {
  if (platform !== "win32") return filePath;
  const slashed = String(filePath).replace(/\\/g, "/");
  if (flavor !== "msys") return slashed;
  const drive = slashed.match(/^([A-Za-z]):(\/?)(.*)$/);
  if (!drive) return slashed;
  return `/${drive[1].toLowerCase()}/${drive[3]}`;
}

function gpgArgPath(filePath, command, input = {}) {
  const {
    platform = process.platform,
    flavor,
    probe,
    spawn,
  } = normalizeOptions(input);
  if (platform !== "win32") return filePath;
  const resolvedFlavor =
    flavor ??
    gpgFlavor(command, {
      platform,
      ...(probe ? { probe } : {}),
      ...(spawn ? { spawn } : {}),
    });
  if (resolvedFlavor !== "msys") return filePath;
  const resolved = path.win32.resolve(filePath).replace(/\\/g, "/");
  const drive = /^([A-Za-z]):\/(.*)$/.exec(resolved);
  return drive ? `/${drive[1].toLowerCase()}/${drive[2]}` : resolved;
}

let cachedRealTools = null;

function gpgToolsFor(input = {}) {
  const {
    spawn = spawnSync,
    gpg,
    platform = process.platform,
    env = process.env,
    exists = fs.existsSync,
    probe,
  } = normalizeOptions(input);
  const real = spawn === spawnSync && gpg === undefined;
  const cacheable =
    real &&
    env === process.env &&
    exists === fs.existsSync &&
    probe === undefined;
  if (cacheable && cachedRealTools?.platform === platform) {
    return cachedRealTools.tools;
  }
  const command =
    gpg ?? (real ? resolveGpgExecutable({ env, platform, exists }) : "gpg");
  const detector =
    probe ??
    (spawn === spawnSync ? gpgVersionText : createGpgVersionProbe({ spawn }));
  let flavor;
  const tools = {
    command,
    get flavor() {
      flavor ??= gpgFlavor(command, { platform, probe: detector });
      return flavor;
    },
    toGpg(filePath) {
      return gpgArgPath(filePath, command, {
        platform,
        flavor: tools.flavor,
      });
    },
  };
  if (cacheable) cachedRealTools = { platform, tools };
  return tools;
}

module.exports = {
  createGpgVersionProbe,
  gpgArgPath,
  gpgFlavor,
  gpgPath,
  gpgToolsFor,
  gpgVersionText,
  resolveGpg: resolveGpgExecutable,
  resolveGpgExecutable,
  windowsGitGpgCandidates,
};
