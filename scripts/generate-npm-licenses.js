#!/usr/bin/env node

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const lock = JSON.parse(
  readFileSync(path.join(root, "package-lock.json"), "utf8"),
);
const licenses = new Map();
for (const [location, locked] of Object.entries(lock.packages)) {
  if (locked.dev) continue;
  const directory = path.resolve(root, location);
  if (path.relative(root, directory).startsWith(".."))
    throw new Error("Unexpected package path: " + location);
  const manifest = path.join(directory, "package.json");
  if (locked.optional && !existsSync(manifest)) continue;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  const expected = locked.name ?? location.split("node_modules/").at(-1);
  if (pkg.name !== expected || pkg.version !== locked.version)
    throw new Error("Installed package differs from lockfile: " + location);
  const texts = readdirSync(directory, { withFileTypes: true })
    .filter(
      (file) =>
        file.isFile() &&
        /^(?:licen[cs]e|copying|notice)(?:$|[._-])/i.test(file.name),
    )
    .map((file) => file.name)
    .sort()
    .map((name) => readFileSync(path.join(directory, name), "utf8").trim())
    .filter(Boolean);
  const id = pkg.name + "@" + pkg.version;
  if (!texts.length || typeof pkg.license !== "string" || !pkg.license.trim())
    throw new Error("Missing npm license metadata or text for " + id);
  const rawUrl =
    typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  const entry = {
    licenses: pkg.license,
    repository: rawUrl?.replace(/^git\+/, "").replace(/\.git$/, "") ?? null,
    licenseText: texts.join("\n\n"),
    packageManager: "npm",
  };
  if (
    licenses.has(id) &&
    JSON.stringify(licenses.get(id)) !== JSON.stringify(entry)
  )
    throw new Error("Conflicting installed license texts for " + id);
  licenses.set(id, entry);
}
const output = path.join(root, "public", "licenses.json");
mkdirSync(path.dirname(output), { recursive: true });
writeFileSync(
  output,
  JSON.stringify(
    Object.fromEntries([...licenses].sort(([a], [b]) => a.localeCompare(b))),
    null,
    2,
  ) + "\n",
);
console.log("[licenses:npm] Wrote " + licenses.size + " entries to " + output);
