import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

// Match oven-sh/setup-bun v2.2.0's release URL, key and absolute path.
// Leave ranges and other platforms to setup-bun's own version resolver.
export function executableCache(version, platform, arch, home, avx2) {
  if (!/^\d+\.\d+\.\d+$/u.test(version)) return;
  const os = { linux: "linux", darwin: "darwin", win32: "windows" }[platform];
  if (!os || !["arm64", "x64"].includes(arch)) return;
  if (platform === "win32" && arch !== "x64") return;
  const target = arch === "arm64" ? "aarch64" : arch;
  const baseline = platform === "linux" && arch === "x64" && !avx2 ? "-baseline" : "";
  const url = `https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-${os}-${target}${baseline}.zip`;
  return {
    key: "bun-" + createHash("sha1").update(url).digest("base64"),
    path: join(home, ".bun", "bin", platform === "win32" ? "bun.exe" : "bun"),
    version,
  };
}

function resolveCache() {
  const file = process.env.BUN_VERSION_FILE || "package.json";
  if (basename(file) !== "package.json") return;
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  const version = pkg.packageManager?.split("bun@")[1] ?? pkg.engines?.bun;
  const avx2 = process.platform === "linux" && process.arch === "x64" &&
    readFileSync("/proc/cpuinfo", "utf8").includes("avx2");
  return executableCache(version, process.platform, process.arch, homedir(), avx2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cache = resolveCache();
  if (cache) {
    appendFileSync(process.env.GITHUB_OUTPUT, `key=${cache.key}\npath=${cache.path}\nversion=${cache.version}\n`);
  } else {
    console.log("::notice::No pinned Bun executable cache for this input. Using setup-bun directly.");
  }
}
