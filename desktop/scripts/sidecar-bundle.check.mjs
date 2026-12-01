import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const config = new URL("../src-tauri/tauri.conf.json", import.meta.url);

test("the desktop bundle stages only the CLI script and notices", async () => {
  const { bundle } = JSON.parse(await readFile(config, "utf8"));
  assert.deepEqual(bundle.externalBin ?? [], []);
  assert.deepEqual(bundle.resources, {
    "binaries/obsidian-export.cjs": "sidecar/obsidian-export.cjs",
    "binaries/THIRD_PARTY_NOTICES.txt": "sidecar/THIRD_PARTY_NOTICES.txt",
  });
});

test("the in-place NSIS upgrade removes the legacy packaged CLI", async () => {
  const { bundle } = JSON.parse(await readFile(config, "utf8"));
  const hookPath = bundle.windows.nsis.installerHooks;
  assert.ok(hookPath, "NSIS /UPDATE does not run the previous uninstaller");
  const hooks = await readFile(new URL(hookPath, config), "utf8");
  assert.match(hooks, /!macro NSIS_HOOK_POSTINSTALL\s+Delete "\$INSTDIR\\obsidian-export\.exe"\s+!macroend/);
});
