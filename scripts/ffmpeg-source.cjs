// @ts-check
"use strict";

// Reads .ffmpegrc: the pinned FFmpeg version and download location.

const fs = require("node:fs");
const path = require("node:path");

const FILE_NAME = ".ffmpegrc";
const REPORT_NAME = "dbuild-report.json";
const KEYS = ["version", "url"];
const VERSION = /^\d+(?:\.\d+)*$/;
const SEGMENT = /^[A-Za-z0-9._+-]+$/;

/**
 * @typedef {object} FfmpegSource
 * @property {string} version
 * @property {string} url
 * @property {string | null} repository GitHub repository URL
 * @property {string | null} tag GitHub release tag
 * @property {string | null} reportUrl
 * @property {(fileName: string) => string} archiveUrl
 */

/** @param {string} key @param {string} expected */
function invalid(key, expected) {
  return new Error(`${FILE_NAME}: "${key}" ${expected}`);
}

/** @param {string} text @returns {{ version: string, url: string }} */
function parseFfmpegRc(text) {
  /** @type {Map<string, string>} */
  const values = new Map();
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const split = line.indexOf("=");
    const key = (split < 0 ? line : line.slice(0, split)).trim();
    if (split < 0) throw invalid(key, "is not a key=value line");
    if (!KEYS.includes(key)) {
      throw invalid(key, "is unknown; expected only version and url");
    }
    if (values.has(key)) throw invalid(key, "is repeated; expected it once");
    values.set(key, line.slice(split + 1).trim());
  }
  const version = values.get("version");
  const url = values.get("url");
  if (!version || !VERSION.test(version)) {
    throw invalid("version", "must be digits separated by dots, such as 9.1");
  }
  if (!url) throw invalid("url", "is missing; expected an https:// URL");
  return { version, url };
}

/** @param {{ version: string, url: string }} config @returns {FfmpegSource} */
function resolveFfmpegSource({ version, url }) {
  if (!VERSION.test(version)) {
    throw invalid("version", "must be digits separated by dots, such as 9.1");
  }
  const plain =
    "must be an https:// URL without credentials, query or fragment";
  if (!/^https:\/\/[^/]/i.test(url) || /[\s\\?#]/.test(url)) {
    throw invalid("url", plain);
  }
  if (url.slice("https://".length).split("/")[0].includes("@")) {
    throw invalid("url", plain);
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid("url", plain);
  }

  const host = parsed.hostname.replace(/\.$/, "");
  if (host !== "github.com" && host !== "www.github.com") {
    const folder = parsed.href.replace(/\/+$/, "");
    return {
      version,
      url,
      repository: null,
      tag: null,
      reportUrl: null,
      archiveUrl: (fileName) => `${folder}/${fileName}`,
    };
  }

  const expected =
    "must be https://github.com/<owner>/<repo>, optionally followed by " +
    "/releases/tag/<tag> or /releases/download/<tag>";
  const parts = parsed.pathname.slice(1).replace(/\/$/, "").split("/");
  const [owner, name, releases, kind, givenTag] = parts;
  const repoOnly = parts.length === 2;
  const tagged =
    parts.length === 5 &&
    releases === "releases" &&
    (kind === "tag" || kind === "download");
  const repo = repoOnly ? (name || "").replace(/\.git$/, "") : name;
  const tag = repoOnly ? `v${version}` : givenTag;
  if (
    parsed.port ||
    !(repoOnly || tagged) ||
    ![owner, repo, tag].every((part) => SEGMENT.test(part || ""))
  ) {
    throw invalid("url", expected);
  }
  const repository = `https://github.com/${owner}/${repo}`;
  const assets = `${repository}/releases/download/${tag}`;
  return {
    version,
    url,
    repository,
    tag,
    reportUrl: `${assets}/${REPORT_NAME}`,
    archiveUrl: (fileName) => `${assets}/${fileName}`,
  };
}

/** @param {string} [root] @returns {FfmpegSource} */
function loadFfmpegSource(root = path.resolve(__dirname, "..")) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, FILE_NAME), "utf8");
  } catch {
    throw new Error(
      `${FILE_NAME} could not be read in ${root}; expected keys version and url`,
    );
  }
  return resolveFfmpegSource(parseFfmpegRc(text));
}

/** Advice appended to a 404 from a GitHub source. @param {FfmpegSource} source */
function notFoundHint(source) {
  if (!source.repository) return "";
  return (
    `Tried release tag "${source.tag}". If the release uses another tag, set ` +
    `url in ${FILE_NAME} to ${source.repository}/releases/tag/<tag>`
  );
}

/** Archive SHA-256 values from a build report, keyed by archive file name.
 * @param {string} text
 * @param {string} version
 * @returns {Map<string, string>}
 */
function parseBuildReport(text, version) {
  /** @param {string} reason */
  const refuse = (reason) => new Error(`${REPORT_NAME} ${reason}`);
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    throw refuse("is not valid JSON");
  }
  if (report?.success !== true) throw refuse("does not record a success");
  if (report.version !== version) {
    throw refuse(`is for version ${report.version}, expected ${version}`);
  }
  if (!report.targets || typeof report.targets !== "object") {
    throw refuse("has no targets");
  }
  /** @type {Map<string, string>} */
  const hashes = new Map();
  for (const entry of Object.values(report.targets)) {
    const name =
      typeof entry?.archive === "string"
        ? entry.archive.split(/[\\/]/).pop()
        : "";
    if (!name || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
      throw refuse("has a target without an archive name and SHA-256");
    }
    if (hashes.has(name)) throw refuse(`lists ${name} twice`);
    hashes.set(name, entry.sha256.toLowerCase());
  }
  return hashes;
}

/** True when `ffmpeg -version` output reports the pinned version.
 * @param {string} output
 * @param {string} version
 */
function reportsVersion(output, version) {
  const reported = /^ffmpeg version (\S+)/.exec(output)?.[1] ?? "";
  const pinned = version.replace(/\./g, "\\.");
  return new RegExp(`^n?${pinned}(?:[-+_~].*)?$`).test(reported);
}

/** Whole-token search: 9.1 does not match 9.1.1, 19.1 or 1.9.1.
 * @param {string} text
 * @param {string} version
 * @param {string} [prefix]
 */
function mentionsVersion(text, version, prefix = "") {
  const pinned = version.replace(/\./g, "\\.");
  return new RegExp(`${prefix}(?<!\\d|\\d\\.)${pinned}(?!\\d|\\.\\d)`).test(
    text,
  );
}

module.exports = {
  FILE_NAME,
  REPORT_NAME,
  loadFfmpegSource,
  mentionsVersion,
  notFoundHint,
  parseBuildReport,
  parseFfmpegRc,
  reportsVersion,
  resolveFfmpegSource,
};
