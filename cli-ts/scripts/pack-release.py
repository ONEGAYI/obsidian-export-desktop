"""Write the CLI script archives and checksums; no runtime or shell installer."""

from hashlib import sha256
from io import BytesIO
from pathlib import Path
import sys
from tarfile import TarInfo, open as open_tar
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "cli-ts"
NODE_MAJOR = (CLI / ".node-version").read_text(encoding="utf-8").strip()
TARGETS = (
    ("x86_64-pc-windows-msvc", "zip"),
    ("x86_64-unknown-linux-gnu", "tar.xz"),
    ("aarch64-apple-darwin", "tar.xz"),
    ("x86_64-apple-darwin", "tar.xz"),
)

WINDOWS_LAUNCHER = """@echo off
setlocal DisableDelayedExpansion
set "OBSIDIAN_EXPORT_NODE="
for %%I in (node.exe) do set "OBSIDIAN_EXPORT_NODE=%%~$PATH:I"
if not defined OBSIDIAN_EXPORT_NODE (
  >&2 echo Error: Node.js @NODE@.x LTS was not found on PATH. Install it and retry.
  exit /b 1
)
"%OBSIDIAN_EXPORT_NODE%" "%~dp0obsidian-export.cjs" %*
exit /b %errorlevel%
"""
UNIX_LAUNCHER = """#!/bin/sh
if ! node_path=$(command -v node); then
  printf '%s\\n' 'Error: Node.js @NODE@.x LTS was not found on PATH. Install it and retry.' >&2
  exit 1
fi
case $0 in
  */*) bundle=${0%/*} ;;
  *) bundle=. ;;
esac
exec "$node_path" "$bundle/obsidian-export.cjs" "$@"
"""


def write_archive(path, files, windows):
    if windows:
        with ZipFile(path, "w", compression=ZIP_DEFLATED, compresslevel=9) as archive:
            for name, data in files.items():
                archive.writestr(name, data)
    else:
        with open_tar(path, "w:xz") as archive:
            for name, data in files.items():
                entry = TarInfo(name)
                entry.size = len(data)
                entry.mode = 0o755 if name == "obsidian-export" else 0o644
                archive.addfile(entry, BytesIO(data))


def main(output):
    base = {name: (ROOT / name).read_bytes() for name in ("CHANGELOG.md", "LICENSE")}
    names = ["source.tar.gz"]
    for flavor, stem in (("full", "obsidian-export"), ("lite", "obsidian-export-lite")):
        for target, suffix in TARGETS:
            name = stem + "-" + target + "." + suffix
            names.append(name)
            windows = suffix == "zip"
            launcher = "obsidian-export.cmd" if windows else "obsidian-export"
            content = WINDOWS_LAUNCHER if windows else UNIX_LAUNCHER
            content = content.replace("@NODE@", NODE_MAJOR)
            if windows:
                content = content.replace("\n", "\r\n")
            cli = flavor == "full"
            readme = (
                "# Obsidian Export — " + ("Full CLI" if cli else "Lite CLI") + "\n\n"
                "Install Node.js " + NODE_MAJOR + ".x LTS and put it on PATH. "
                "This archive does not contain Node.js.\n\n"
                "Extract the entire archive and run " +
                ("`obsidian-export.cmd`" if windows else "`./obsidian-export`") +
                " or `node obsidian-export.cjs` with your usual CLI arguments. "
                "Keep the launcher and the script in the same directory.\n\n" +
                ("Use `update --download` to fetch an upgrade.\n" if cli else
                 "Download a new Lite archive to upgrade; Lite omits `update`.\n")
            )
            files = {
                **base,
                "README.md": readme.encode("utf-8"),
                "THIRD_PARTY_NOTICES.txt": (CLI / "out" / flavor / "THIRD_PARTY_NOTICES.txt").read_bytes(),
                launcher: content.encode("ascii"),
                "obsidian-export.cjs": (CLI / "out" / flavor / "obsidian-export.cjs").read_bytes(),
            }
            write_archive(output / name, files, windows)
    sums = []
    for name in sorted(names):
        digest = sha256((output / name).read_bytes()).hexdigest()
        line = digest + " *" + name + "\n"
        (output / (name + ".sha256")).write_bytes(line.encode("ascii"))
        sums.append(line)
    (output / "sha256.sum").write_bytes("".join(sums).encode("ascii"))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
