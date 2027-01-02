import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { currentReleaseIdentity } from "./release-session.js";
import githubCli from "./github-cli.cjs";
import {
  isIgnorableReleaseDirtyPath,
  porcelainPaths,
} from "./release-session.js";
import {
  normalizeMacosSigningEnv,
  notarizationArgs,
  resolveMacosSigningIdentity,
} from "./macos-signing-env.mjs";
import {
  assertLegacySourceRelease,
  readLegacyFeedConfig,
} from "./legacy-v1-feed.js";

const require = createRequire(import.meta.url);
const {
  REQUIRED_CHECK_APP_ID,
  repositoryTarget,
} = require("./release-branch-protection.cjs");
const { assertStableReleaseOverridesAllowed } = require("./release-policy.cjs");

const CI_GATE_CHECK = "ci-gate";
const RELEASE_PROOF_EVENTS = new Set(["push", "workflow_dispatch"]);
const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
// Same forms as resolveExpectedGpgSigner in verify-release-draft.js.
const GPG_KEY_ID_FORMAT =
  /^(?:0x)?(?:[0-9a-f]{8,16}|[0-9a-f]{40}|[0-9a-f]{64})$/i;
const WINDOWS_SIGNING_VARIABLES = [
  "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_ARTIFACT_SIGNING_ENDPOINT",
  "AZURE_ARTIFACT_SIGNING_ACCOUNT",
  "AZURE_ARTIFACT_SIGNING_PROFILE",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER_DN",
];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");
const packageJson = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);

function expectedReleaseBranch(version) {
  const numeric = "(?:0|[1-9]\\d*)";
  if (
    new RegExp(`^${numeric}\\.${numeric}\\.${numeric}-beta\\.${numeric}$`).test(
      version,
    )
  ) {
    return "beta";
  }
  if (new RegExp(`^${numeric}\\.${numeric}\\.${numeric}$`).test(version)) {
    return "main";
  }
  throw new Error(
    `Unsupported release version '${version}'; CONV2 releases use beta or stable only.`,
  );
}

function git(args) {
  // trimEnd only - see release-session.js command() for porcelain reasons.
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function assertZstdRunnable() {
  try {
    execFileSync("zstd", ["--version"], { stdio: "ignore" });
  } catch {
    throw new Error(
      "zstd was not found or cannot run. Install it with: brew install zstd",
    );
  }
}

function workflowRunOf({ run, owner, repo, api }) {
  const suiteId = Number(run.check_suite?.id);
  if (!Number.isSafeInteger(suiteId) || suiteId <= 0) return null;
  const response = api(
    "GET",
    `/repos/${owner}/${repo}/actions/runs?check_suite_id=${suiteId}&per_page=100`,
  );
  const workflowRuns = (
    Array.isArray(response?.workflow_runs) ? response.workflow_runs : []
  ).filter((entry) => Number(entry?.check_suite_id) === suiteId);
  if (workflowRuns.length !== 1) return null;
  const { event, path: workflowPath, head_sha: headSha } = workflowRuns[0];
  if (typeof event !== "string" || !event) return null;
  return {
    event,
    path: typeof workflowPath === "string" ? workflowPath : "",
    headSha: typeof headSha === "string" ? headSha.toLowerCase() : "",
  };
}

function hostedCiProblem({ sha, owner, repo, api }) {
  const endpoint =
    `/repos/${owner}/${repo}/commits/${sha}/check-runs` +
    `?check_name=${CI_GATE_CHECK}&filter=all&per_page=100`;
  const response = api("GET", endpoint);
  const runs = (Array.isArray(response?.check_runs) ? response.check_runs : [])
    .filter(
      (run) =>
        run?.name === CI_GATE_CHECK &&
        String(run.head_sha || "").toLowerCase() === sha.toLowerCase() &&
        Number(run.app?.id) === REQUIRED_CHECK_APP_ID,
    )
    .sort((left, right) => Number(right.id) - Number(left.id));
  if (runs.length === 0) {
    return `no ${CI_GATE_CHECK} check run from GitHub Actions exists for this commit`;
  }
  let run = null;
  for (const candidate of runs) {
    const workflow = workflowRunOf({ run: candidate, owner, repo, api });
    if (!workflow) {
      return `could not resolve the workflow run of ${CI_GATE_CHECK} run ${candidate.id}`;
    }
    if (
      RELEASE_PROOF_EVENTS.has(workflow.event) &&
      workflow.path === CI_WORKFLOW_PATH &&
      workflow.headSha === sha.toLowerCase()
    ) {
      run = candidate;
      break;
    }
  }
  if (!run) {
    return `no ${CI_GATE_CHECK} run of ${CI_WORKFLOW_PATH} from a push or workflow_dispatch exists for this commit`;
  }
  if (run.status !== "completed") {
    return `${CI_GATE_CHECK} is ${run.status || "not completed"}`;
  }
  if (run.conclusion !== "success") {
    return `${CI_GATE_CHECK} concluded ${run.conclusion || "without a conclusion"}`;
  }
  return null;
}

/**
 * Advisory hosted ci-gate check. Logs a warning on failure and never throws.
 */
function assertHostedCiPassed({ sha, owner, repo, api, log = console }) {
  let problem = null;
  try {
    problem = hostedCiProblem({ sha, owner, repo, api });
  } catch (error) {
    problem = `could not read check runs (${error instanceof Error ? error.message : String(error)})`;
  }
  if (!problem) return { verified: true };
  log.warn(
    `WARNING: hosted ${CI_GATE_CHECK} is not green for ${sha.slice(0, 12)}: ${problem}. ` +
      "Continuing with UNVERIFIED CI; review the ci.yml run on GitHub Actions.",
  );
  return { verified: false };
}

function macSigningProblems(env, findIdentities) {
  const { env: mac } = normalizeMacosSigningEnv(env);
  const identity = "APPLE_SIGNING_IDENTITY (or CSC_NAME) / APPLE_TEAM_ID";
  const problems = [];
  if (!mac.APPLE_SIGNING_IDENTITY && !mac.APPLE_TEAM_ID) {
    problems.push(`${identity}: neither is set`);
  } else {
    try {
      resolveMacosSigningIdentity(mac, { platform: "darwin", findIdentities });
    } catch {
      // The resolver's message can contain the team ID; do not forward it.
      problems.push(
        `${identity}: no single usable code-signing identity in the keychain ` +
          "(over SSH, run npm run mac:ssh:keychain first)",
      );
    }
  }
  if (!notarizationArgs(mac)) {
    problems.push(
      "macOS notarization is incomplete: set APPLE_ID, APPLE_PASSWORD and " +
        "APPLE_TEAM_ID, or APPLE_API_KEY, APPLE_API_ISSUER and APPLE_API_KEY_PATH",
    );
  }
  return problems;
}

/** Every signing problem on this system. Messages name variables, never values. */
function signingProblems({ env, platform, findIdentities }) {
  const blank = (name) => !String(env[name] ?? "").trim();
  const problems = [];
  if (blank("TAURI_SIGNING_PRIVATE_KEY")) {
    problems.push("TAURI_SIGNING_PRIVATE_KEY is not set");
  }
  // gpg-sign.js refuses an empty passphrase and does not trim it.
  if (!env.GPG_PASSPHRASE) problems.push("GPG_PASSPHRASE is not set");
  if (blank("GPG_KEY_ID")) {
    problems.push("GPG_KEY_ID is not set");
  } else if (!GPG_KEY_ID_FORMAT.test(env.GPG_KEY_ID.trim())) {
    problems.push(
      "GPG_KEY_ID must be a hexadecimal key ID or fingerprint (optional 0x, " +
        "then 8 to 16, 40 or 64 digits), not an email or name",
    );
  }
  if (platform === "win32" && env.SKIP_WIN_CODESIGN?.trim() !== "1") {
    for (const name of WINDOWS_SIGNING_VARIABLES.filter(blank)) {
      problems.push(`${name} is not set`);
    }
  }
  if (platform === "darwin") {
    problems.push(...macSigningProblems(env, findIdentities));
  }
  return problems;
}

/** The release named by legacy-v1-feed.json must be published and stable. */
function assertLegacyFeedSource({ sourceTag, owner, repo, api }) {
  try {
    const release = api(
      "GET",
      `/repos/${owner}/${repo}/releases/tags/${sourceTag}`,
    );
    assertLegacySourceRelease(release, sourceTag);
  } catch (error) {
    throw new Error(
      `legacy-v1-feed.json sourceTag ${sourceTag} is not usable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function runPreflight({
  git: runGit = git,
  github = githubCli,
  identity = () => currentReleaseIdentity(root),
  env = process.env,
  log = console,
  platform = process.platform,
  version = String(packageJson.version ?? ""),
  assertZstd = assertZstdRunnable,
  build = false,
  findIdentities,
  legacySourceTag = () => readLegacyFeedConfig(root).sourceTag,
} = {}) {
  // macOS updater archives need the zstd CLI; fail before any mac build starts.
  if (platform === "darwin") {
    assertZstd();
  }
  assertStableReleaseOverridesAllowed(env, version);

  // Local build checks run before any git or network call.
  let sourceTag = "";
  if (build) {
    const problems = signingProblems({ env, platform, findIdentities });
    try {
      sourceTag = legacySourceTag();
    } catch (error) {
      problems.push(
        `legacy-v1-feed.json could not be used: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (problems.length > 0) {
      throw new Error(`fix these before building:\n- ${problems.join("\n- ")}`);
    }
    if (env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined) {
      log.warn(
        "WARNING: TAURI_SIGNING_PRIVATE_KEY_PASSWORD is not set; " +
          "an encrypted updater key needs it.",
      );
    }
  }

  const expectedBranch = expectedReleaseBranch(version);
  const branch = runGit(["branch", "--show-current"]);
  if (branch !== expectedBranch) {
    throw new Error(
      `${version} must be released from ${expectedBranch}, not ${branch || "detached HEAD"}.`,
    );
  }

  const dirty = runGit(["status", "--porcelain=v1", "--untracked-files=all"]);
  if (dirty) {
    const dirtyPaths = porcelainPaths(dirty).filter(
      (filePath) => !isIgnorableReleaseDirtyPath(filePath),
    );
    if (dirtyPaths.length > 0) {
      throw new Error(
        `Working tree is not clean. Commit and push the exact release source first:\n${dirty}`,
      );
    }
  }

  runGit(["fetch", "--quiet", "origin"]);
  const upstream = runGit(["rev-parse", "--abbrev-ref", "@{upstream}"]);
  const expectedUpstream = `origin/${expectedBranch}`;
  if (upstream !== expectedUpstream) {
    throw new Error(
      `${expectedBranch} must track ${expectedUpstream}; current upstream is ${upstream}.`,
    );
  }

  const head = runGit(["rev-parse", "HEAD"]);
  const upstreamHead = runGit(["rev-parse", "@{upstream}"]);
  if (head !== upstreamHead) {
    throw new Error(
      `HEAD ${head.slice(0, 12)} does not match pushed ${expectedUpstream} ${upstreamHead.slice(0, 12)}.`,
    );
  }

  github.assertGitHubCliAuthenticated();
  const releaseIdentity = identity();
  if (releaseIdentity.commit !== head) {
    throw new Error(
      "Local release identity changed while preflight was running.",
    );
  }

  const { owner, repo } = repositoryTarget(env);
  if (build) {
    assertLegacyFeedSource({ sourceTag, owner, repo, api: github.githubApi });
  }
  const ci = assertHostedCiPassed({
    sha: head,
    owner,
    repo,
    api: github.githubApi,
    log,
  });
  if (ci.verified) {
    log.log(
      `release-preflight: ${CI_GATE_CHECK} is green on ${head.slice(0, 12)}`,
    );
  }

  log.log(
    `release-preflight: ok (${version}, ${expectedBranch}@${head.slice(0, 12)}${ci.verified ? "" : ", UNVERIFIED CI"})`,
  );
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
}

if (isDirectExecution()) {
  try {
    const args = process.argv.slice(2);
    if (args.some((arg) => arg !== "--build")) {
      throw new Error("Unknown argument; the only flag is --build.");
    }
    runPreflight({ build: args.includes("--build") });
  } catch (error) {
    console.error(
      `release-preflight: FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

export { assertHostedCiPassed, expectedReleaseBranch, runPreflight };
