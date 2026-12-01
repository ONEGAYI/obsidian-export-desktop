# 安装

## 下载发布版本

安装或升级前，先安装 [Node.js 24 LTS](https://nodejs.org/en/download) 并加入 `PATH`。新开一个终端，确认 `node --version` 输出 `v24.x.x`。桌面安装包和 CLI 压缩包都不附带 Node。

在 [Releases](https://github.com/ONEGAYI/obsidian-export-desktop/releases) 选择附件：

- **Windows 桌面端**：使用 `*-setup.exe` 或 `.msi`。两者都带有完整版 CLI 脚本，无需再单独下载 CLI。如果应用提示找不到 Node 或版本不支持，安装所需版本、检查 `PATH`，再重开应用。
- **CLI**：完整解压，在 PowerShell 运行 `.\obsidian-export.cmd --version`，或在 Linux、macOS 运行 `./obsidian-export --version`。启动器和 `obsidian-export.cjs` 要放在一起；将解压后的目录加入 `PATH` 即可从任意目录使用。

## 从源码构建

构建 TypeScript CLI 或桌面端，见[构建指南](docs/BUILD.md)。若需要原有的 Rust CLI，仍可用 [Cargo] 从源码构建：

1. 从 <https://www.rust-lang.org/tools/install> 安装 Rust 工具链
2. 克隆本仓库
3. 在仓库根目录运行 `cargo install --path .`

> 安装 Rust 工具链时应按 <https://www.rust-lang.org/tools/install> 上「Configuring the PATH environment variable」一节的说明正确配置 PATH 变量。

## 从旧版本升级

完整版 CLI 可以用 `obsidian-export update --download` 下载新版；精简版从 Releases 手动下载。更新时解压整个压缩包。从旧独立二进制迁移时，把旧可执行文件移出 `PATH`，避免它抢先于新启动器运行。

从源码构建的用户，拉取最新代码后再次运行 `cargo install --path .` 即可。

[Cargo]: https://doc.rust-lang.org/cargo/
