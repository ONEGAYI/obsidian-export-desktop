// Stage just the Full CLI script and its notices for Tauri's bundle.resources.
// The installed application finds Node on PATH; there is no binary to embed.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..", "..");

execFileSync(process.execPath, ["cli-ts/scripts/build-cli.mjs", "full"], {
  cwd: root,
  stdio: "inherit",
});

const destDir = resolve(root, "desktop", "src-tauri", "binaries");
mkdirSync(destDir, { recursive: true });
for (const name of ["obsidian-export.cjs", "THIRD_PARTY_NOTICES.txt"]) {
  copyFileSync(resolve(root, "cli-ts", "out", "full", name), resolve(destDir, name));
}
console.log(`Sidecar synced -> ${resolve(destDir, "obsidian-export.cjs")}`);
