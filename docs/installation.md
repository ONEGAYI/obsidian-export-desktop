# Installation

## Download a release

Before installing or upgrading, install [Node.js 24 LTS](https://nodejs.org/en/download) and add it to `PATH`. Open a new terminal and check that `node --version` prints `v24.x.x`. Neither the desktop installer nor the CLI archive includes Node.

Choose an asset from [Releases](https://github.com/ONEGAYI/obsidian-export-desktop/releases):

- **Windows desktop**: use the `*-setup.exe` or `.msi`. Both include the full CLI script, so no separate CLI download is needed. If Node is missing or unsupported, install the supported version, check `PATH`, and reopen the app.
- **CLI**: extract the entire archive and run `.\obsidian-export.cmd --version` from PowerShell or `./obsidian-export --version` on Linux and macOS. Keep the launcher beside `obsidian-export.cjs`. To invoke the command from anywhere, add the extracted directory to `PATH`.

## Building from source

See the [build guide](docs/BUILD.md) for the TypeScript CLI and desktop app. If you need the original Rust CLI, you can still build it with [Cargo]:

1. Install the Rust toolchain from <https://www.rust-lang.org/tools/install>
2. Clone this repository
3. Run `cargo install --path .` from the repository root

> It is expected that you successfully configured the PATH variable correctly while installing the Rust toolchain, as described under _"Configuring the PATH environment variable"_ on <https://www.rust-lang.org/tools/install>.

## Upgrading from earlier versions

The full CLI can fetch the archive with `obsidian-export update --download`; for Lite, download the new archive from Releases. Extract the entire archive. When migrating from the old standalone binary, remove the old executable from `PATH` so it does not take precedence over the new launcher.

If you built from source, upgrade by pulling the latest changes and running `cargo install --path .` again.

[Cargo]: https://doc.rust-lang.org/cargo/
