// Guarded re-sync used by `npm run b` and `npm run r`.
//
// Failure modes, written before the code:
// - A dirty worktree: refuse before any checkout, reset, or clean.
// - Untracked files that upstream now tracks: refuse and name them.
// - Local commits that are not on the remote branch: keep them on a backup branch.
// - A fetch failure: change nothing.
// - An unknown branch: refuse, so a typo cannot sync the wrong ref.
// - --force: stash tracked and untracked changes instead of refusing.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BRANCHES = new Set(["beta", "main"]);
const REMOTE = "origin";

function git(args) {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    stdio: "pipe",
    shell: false,
    windowsHide: true,
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: result.stdout || "",
    stderr: result.stderr || (result.error ? String(result.error) : ""),
  };
}

function gitOrThrow(args, what) {
  const result = git(args);
  if (!result.ok) {
    throw new Error(`${what} failed: ${result.stderr.trim() || "git error"}`);
  }
  return result.stdout.trim();
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
}

export function parseArgs(argv) {
  const args = argv.slice(2);
  const options = { branch: "", force: false };
  for (const arg of args) {
    if (arg === "--force" || arg === "-f") {
      options.force = true;
    } else if (!options.branch) {
      options.branch = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.branch) {
    throw new Error("Usage: node scripts/sync-branch.js <beta|main> [--force]");
  }
  if (!BRANCHES.has(options.branch)) {
    throw new Error(`Refusing to sync unknown branch "${options.branch}".`);
  }
  return options;
}

export function main(argv = process.argv) {
  const options = parseArgs(argv);
  const branch = options.branch;

  if (!git(["rev-parse", "--git-dir"]).ok) {
    throw new Error("Not inside a git repository.");
  }

  const dirty = gitOrThrow(
    ["status", "--porcelain", "--untracked-files=all"],
    "git status",
  );
  if (dirty && !options.force) {
    throw new Error(
      `Uncommitted or untracked files would be lost:\n${dirty}\n` +
        `Commit or stash them, or run "node scripts/sync-branch.js ${branch} --force" to stash them first.`,
    );
  }

  const current = git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const currentBranch = current.ok ? current.stdout.trim() : "";
  if (!git(["fetch", "--prune", "--tags", REMOTE]).ok) {
    throw new Error(`git fetch ${REMOTE} failed; nothing was changed.`);
  }
  const targetRef = `${REMOTE}/${branch}`;
  if (!git(["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`]).ok) {
    throw new Error(`${targetRef} does not exist; nothing was changed.`);
  }

  if (dirty && options.force) {
    gitOrThrow(
      [
        "stash",
        "push",
        "--include-untracked",
        "--message",
        `sync-branch ${branch}`,
      ],
      "git stash",
    );
    console.log("[sync-branch] Stashed local changes (git stash list).");
  }

  if (currentBranch) {
    const unique = Number.parseInt(
      gitOrThrow(["rev-list", "--count", `${targetRef}..HEAD`], "git rev-list"),
      10,
    );
    if (Number.isFinite(unique) && unique > 0) {
      const backup = `backup/pre-sync-${branch}-${stamp()}`;
      gitOrThrow(["branch", backup, "HEAD"], "creating backup branch");
      console.log(`[sync-branch] Kept ${unique} local commit(s) on ${backup}.`);
    }
  }

  gitOrThrow(["switch", "-C", branch, targetRef], "git switch");
  gitOrThrow(["reset", "--hard", targetRef], "git reset");
  console.log(`[sync-branch] ${branch} now matches ${targetRef}.`);
  return 0;
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(
      `[sync-branch] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
