# 发布说明模板

每个 GitHub Release 用同一个标签发布完整版和精简版 CLI。按平台成对上架，
不要先挂出一个版本，再补另一个。构建、校验与公开的顺序见
[发布清单](Release-checklist.md)。

## 附件约定

- **完整版**：`obsidian-export-{{Triple}}.{{Ext}}`。保留 `update`。
- **精简版**：`obsidian-export-lite-{{Triple}}.{{Ext}}`。保留导出、链接检查和 JSON 事件；
  不含更新命令和它的网络依赖，升级时重新下载精简包。`lite-` 放在平台标识前，
  避免完整版的更新器把它识别为完整版。
- **桌面端**：NSIS 和 MSI 是同一桌面版的两种安装格式，均附带完整版 CLI 脚本。
  不用另下 CLI 压缩包，也不另发内置 Node 的安装包。

桌面包与两版 CLI 均要求用户自行安装受支持的 Node.js 并加入 `PATH`。
模板中的 Node 大版本须与 `cli-ts/.node-version` 一致。

Windows 使用 `.zip`，Linux 和 macOS 使用 `.tar.xz`。按实际上传的附件保留表格行；
有新附件就加一行。允许分批上线时，以平台为单位补齐两版，并同步说明。校验文件
里的文件名必须与最终附件名一致；若上传 `sha256.sum`，也要包含本次上架的精简包。

## 可复制的 Release 正文

将 `{{VersionChangelog}}` 替换为本版完整的 CHANGELOG 版本段（含版本总结、条目和
所需的引用定义），将 `{{Version}}` 替换为不带 `v` 的版本号。公开前核对「下载与附件」
是否与实际文件逐项对应；如果写体积，使用本次产物的实测值。末两行是
[GitHub 自动生成的标签源码归档](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)，无需手工上传。

```markdown
{{VersionChangelog}}

## 下载与附件

**运行要求**：所有安装包和 CLI 均需要 [Node.js 24.x LTS](https://nodejs.org/en/download)，
且 `node` 必须在 `PATH` 中。请在安装或升级前运行 `node --version`，确认显示 `v24.x.x`。
附件不附带也不下载 Node.js。

在 Windows 上使用图形界面，选 `*-setup.exe`；需要 MSI 部署时选 `.msi`。只用命令行，
请选择对应系统和架构的 CLI 压缩包，解压后运行 `.\obsidian-export.cmd`（Windows）或
`./obsidian-export`（Linux／macOS）。两版的导出和链接检查相同；只有完整版能检查与下载更新。
从旧 CLI 二进制升级时，把旧入口移出 `PATH`，将新包完整解压到同一目录后再加入 `PATH`。

| 附件 | 用途 |
| --- | --- |
| `Obsidian.Export_{{Version}}_x64-setup.exe` | Windows x64 桌面安装包（NSIS），含完整版 CLI 脚本 |
| `Obsidian.Export_{{Version}}_x64_en-US.msi` | Windows x64 桌面安装包（MSI），含完整版 CLI 脚本 |
| `obsidian-export-x86_64-pc-windows-msvc.zip` | Windows x64 完整版 CLI，解压后运行，支持 `update` |
| `obsidian-export-lite-x86_64-pc-windows-msvc.zip` | Windows x64 精简版 CLI，解压后运行，手动升级 |
| `obsidian-export-x86_64-unknown-linux-gnu.tar.xz` | Linux x64（GNU）完整版 CLI |
| `obsidian-export-lite-x86_64-unknown-linux-gnu.tar.xz` | Linux x64（GNU）精简版 CLI |
| `obsidian-export-aarch64-apple-darwin.tar.xz` | macOS Apple Silicon 完整版 CLI |
| `obsidian-export-lite-aarch64-apple-darwin.tar.xz` | macOS Apple Silicon 精简版 CLI |
| `obsidian-export-x86_64-apple-darwin.tar.xz` | macOS Intel 完整版 CLI |
| `obsidian-export-lite-x86_64-apple-darwin.tar.xz` | macOS Intel 精简版 CLI |
| `source.tar.gz` | 本次发布的源码包，用于查看源码或自行构建，不是安装包 |
| `obsidian-export-x86_64-pc-windows-msvc.zip.sha256` | 校验 Windows x64 完整版 CLI 压缩包 |
| `obsidian-export-lite-x86_64-pc-windows-msvc.zip.sha256` | 校验 Windows x64 精简版 CLI 压缩包 |
| `obsidian-export-x86_64-unknown-linux-gnu.tar.xz.sha256` | 校验 Linux x64（GNU）完整版 CLI 压缩包 |
| `obsidian-export-lite-x86_64-unknown-linux-gnu.tar.xz.sha256` | 校验 Linux x64（GNU）精简版 CLI 压缩包 |
| `obsidian-export-aarch64-apple-darwin.tar.xz.sha256` | 校验 macOS Apple Silicon 完整版 CLI 压缩包 |
| `obsidian-export-lite-aarch64-apple-darwin.tar.xz.sha256` | 校验 macOS Apple Silicon 精简版 CLI 压缩包 |
| `obsidian-export-x86_64-apple-darwin.tar.xz.sha256` | 校验 macOS Intel 完整版 CLI 压缩包 |
| `obsidian-export-lite-x86_64-apple-darwin.tar.xz.sha256` | 校验 macOS Intel 精简版 CLI 压缩包 |
| `source.tar.gz.sha256` | 校验本次发布的源码包 |
| `sha256.sum` | CLI 压缩包与源码包的 SHA-256 汇总，适合批量校验 |
| `Source code (zip)` | GitHub 自动生成的标签源码 ZIP |
| `Source code (tar.gz)` | GitHub 自动生成的标签源码 tarball |
```
