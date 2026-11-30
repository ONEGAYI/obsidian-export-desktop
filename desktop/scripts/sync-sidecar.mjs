// Build the CLI and copy it to the Tauri sidecar location
// (desktop/src-tauri/binaries/obsidian-export-<target-triple>[.exe]).
//
// Runs through plain Node on the host (no POSIX shell involved), so it works
// the same from PowerShell, cmd, or any terminal where cargo is on PATH.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..", "..");
const exe = process.platform === "win32" ? ".exe" : "";

const rustcVv = execFileSync("rustc", ["-vV"], { cwd: root, encoding: "utf-8" });
const triple = rustcVv
  .split("\n")
  .find((line) => line.startsWith("host:"))
  ?.slice("host:".length)
  .trim();
if (!triple) {
  throw new Error(`could not read host triple from rustc -vV:\n${rustcVv}`);
}

execFileSync(process.execPath, ["cli-ts/scripts/build-cli.mjs", "--binary", "full"], {
  cwd: root,
  stdio: "inherit",
});

const destDir = resolve(root, "desktop", "src-tauri", "binaries");
mkdirSync(destDir, { recursive: true });
const dest = resolve(destDir, `obsidian-export-${triple}${exe}`);
copyFileSync(resolve(root, "cli-ts", "out", "full", `obsidian-export${exe}`), dest);
copyFileSync(
  resolve(root, "cli-ts", "out", "full", "THIRD_PARTY_NOTICES.txt"),
  resolve(destDir, "THIRD_PARTY_NOTICES.txt"),
);

console.log(`Sidecar synced -> desktop/src-tauri/binaries/obsidian-export-${triple}${exe}`);
