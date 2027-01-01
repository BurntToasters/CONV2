// Destructive release-VM sync used by `npm run b` and `npm run r`.
// Discards local edits, untracked files and local commits without asking.
// Ignored files such as .env, FFmpeg binaries and build output stay.
//
// Failure modes, written before the code:
// - Edited, staged or untracked files: discard them, never refuse.
// - Untracked files that the target branch tracks: clean before switching.
// - Local commits or another branch: move to the remote branch anyway.
// - A tag moved on the remote: take the remote tag.
// - A fetch failure or missing remote branch: stop before discarding anything.
// - An unknown branch: refuse, so a typo cannot sync the wrong ref.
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
  if (result.error || result.status !== 0) {
    const detail = result.stderr?.trim() || result.error || "git error";
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
}

export function parseBranch(argv) {
  const [branch, ...extra] = argv.slice(2);
  if (!BRANCHES.has(branch) || extra.length > 0) {
    throw new Error("Usage: node scripts/sync-branch.js <beta|main>");
  }
  return branch;
}

export function main(argv = process.argv) {
  const branch = parseBranch(argv);
  const target = `${REMOTE}/${branch}`;

  git(["fetch", "--prune", "--tags", "--force", REMOTE]);
  git(["rev-parse", "--verify", "--quiet", `${target}^{commit}`]);

  git(["reset", "--hard"]);
  git(["clean", "-fd"]);
  git(["switch", "-C", branch, target]);
  git(["reset", "--hard", target]);
  git(["clean", "-fd"]);
  console.log(`[sync-branch] ${branch} now matches ${target}.`);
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
