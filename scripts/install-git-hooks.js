import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

if (
  !process.env.CI &&
  existsSync(".git") &&
  existsSync(".githooks/pre-commit")
) {
  const existing = spawnSync("git", ["config", "--get", "core.hooksPath"], {
    stdio: "ignore",
  });
  if (existing.status === 1) {
    execFileSync("git", ["config", "--local", "core.hooksPath", ".githooks"]);
  }
}
