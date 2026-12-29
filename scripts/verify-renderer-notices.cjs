// Verify the notices Vite shipped against the current strict release inputs.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const root = path.join(__dirname, "..");

function verifyRendererNotices(directory) {
  const read = (file) => fs.readFileSync(path.join(directory, file), "utf8");
  const files = Object.values(
    require("../src-tauri/tauri.notices.conf.json").bundle.resources,
  ).map((dest) => path.posix.relative("notices", dest));
  for (const name of files) {
    const body = read(name);
    if (
      !body.trim() ||
      body !== fs.readFileSync(path.join(root, "public", name), "utf8")
    ) {
      throw new Error(
        "Renderer notice missing or differs from its release input: " + name,
      );
    }
    if (name.endsWith(".json")) {
      for (const local of [root, os.homedir()]) {
        if (
          local.length > 3 &&
          body.includes(JSON.stringify(local).slice(1, -1))
        ) {
          throw new Error("Local build path in renderer notice: " + name);
        }
      }
    }
  }
  const missing = JSON.parse(read("licenses-cargo-unresolved.json"));
  if (Object.keys(missing).length)
    throw new Error("Unresolved Cargo notices in renderer");
  const lock = JSON.parse(
    fs.readFileSync(path.join(root, "package-lock.json"), "utf8"),
  );
  const allowed = new Set(
    Object.entries(lock.packages)
      .filter(([, pkg]) => !pkg.dev)
      .map(
        ([key, pkg]) =>
          (pkg.name || key.split("node_modules/").at(-1)) + "@" + pkg.version,
      ),
  );
  const npm = Object.keys(JSON.parse(read("licenses.json")));
  if (!npm.length || npm.some((name) => !allowed.has(name)))
    throw new Error("Unexpected npm package in renderer notices");
  for (const [key, pkg] of Object.entries(lock.packages)) {
    const name =
      (pkg.name || key.split("node_modules/").at(-1)) + "@" + pkg.version;
    if (!pkg.dev && !pkg.optional && !npm.includes(name))
      throw new Error(
        "Missing production npm package in renderer notices: " + name,
      );
  }
  return files.length;
}

function verifyFlatpakBundle(file) {
  const { execFileSync } = require("node:child_process");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "conv2-flatpak-notices-"));
  try {
    const repo = path.join(work, "repo");
    const checkout = path.join(work, "notices");
    execFileSync("ostree", ["init", "--repo=" + repo, "--mode=archive-z2"]);
    execFileSync("flatpak", ["build-import-bundle", repo, path.resolve(file)]);
    const flatpakArch = process.arch === "arm64" ? "aarch64" : "x86_64";
    execFileSync("ostree", [
      "checkout",
      "--repo=" + repo,
      "--user-mode",
      "--subpath=/files/share/conv2/notices",
      `app/run.rosie.conv2/${flatpakArch}/master`,
      checkout,
    ]);
    return verifyRendererNotices(checkout);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const count =
    process.argv[2] === "--flatpak"
      ? verifyFlatpakBundle(process.argv[3])
      : verifyRendererNotices(path.resolve(process.argv[2] || "dist"));
  console.log("Verified " + count + " renderer notice files");
}
module.exports = { verifyRendererNotices };
