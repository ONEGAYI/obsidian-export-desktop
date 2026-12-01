# 构建指南

本文介绍如何构建 TypeScript CLI、可导入的导出模块和 Tauri 桌面端。根目录的 Rust
库与 CLI 保留给已有 Cargo 调用方和迁移差分测试；常规边车和独立 CLI 产物来自 `cli-ts/`。

## 环境要求

| 工具 | 版本 | 说明 |
|------|------|------|
| Rust | 1.98（以 `rust-toolchain.toml` 固定为准） | rustup 会自动安装指定版本 |
| Node.js | 24.x（见 `cli-ts/.node-version`） | 构建、测试，以及运行桌面和 CLI；必须在 `PATH` 中 |
| pnpm | ≥ 9 | 桌面端前端依赖管理与命令入口 |
| just | 1.53.x | 常用任务入口（见下文 Windows 注意事项） |
| Python | ≥ 3.9 | 生成和验证独立 CLI 发布压缩包 |
| uvx | 可选 | 仅发布 CHANGELOG 时需要（towncrier） |

首次构建时安装 CLI 和桌面依赖：

```bash
npm --prefix cli-ts ci --ignore-scripts
pnpm -C desktop install
```

## CLI 与库

在同一个工作树构建模块和运行契约测试：

```bash
npm --prefix cli-ts run build
npm --prefix cli-ts test
```

同一个模块导出 `exportVault`、`checkVault` 及其选项和事件类型，入口为
`cli-ts/dist/index.js`。构建结果可在 Node 18 及以上运行；其他项目在构建时导入，
不需要启动 CLI。用 `npm pack ./cli-ts` 可生成供本地接入的模块包。

嵌入到使用不同双链规则的宿主时，可用 `ExportRuntime.createWikiTargetResolver`
提供解析函数，普通双链和嵌入共用它。参数是已按库忽略规则筛选的文件路径；
解析结果为 `found`、`missing` 或 `ambiguous`，命中必须返回清单中的原始路径。
不提供时，独立 CLI 和桌面版沿用原有匹配顺序。

### 完整版与精简版

完整版默认启用 `update`，桌面安装包也使用完整版来保留更新检查。精简版只去掉
更新命令及其网络依赖，保留导出、链接检查和 JSON 事件。

```bash
npm --prefix cli-ts run build:cli -- all
```

两版分别输出到 `cli-ts/out/full/` 和 `cli-ts/out/lite/`，都包含
`obsidian-export.cjs` 和第三方声明。可以直接用
`node cli-ts/out/full/obsidian-export.cjs --version` 验证。发布压缩包还包含启动器，
不包含 Node.js。Linux 需要装有适用于本机的 Node 24，不承诺兼容 CentOS 7。
不要把精简版替换到桌面安装包的边车位置，否则桌面端的更新功能无法工作。

`--preserve-mtime` 通过 Node 文件系统接口复制修改时间。若工作流要求 NTFS 的
100ns 刻度或 1970 年以前的 Windows 时间戳也精确一致，仍使用旧 Rust CLI。

要用 Rust CLI 验证同一份输入，以实际旧二进制做对照：

```bash
cargo build --locked --profile dist --bin obsidian-export
npm --prefix cli-ts run build:cli -- full
node cli-ts/scripts/parity.mjs target/dist/obsidian-export cli-ts/out/full/obsidian-export.cjs
```

Windows 将对照二进制路径写作 `target/dist/obsidian-export.exe`。

## 桌面端（Tauri）

桌面端采用「桌面端 + 边车」架构：GUI 不实现任何转换逻辑。Tauri 后端从自身
`PATH` 查找并验证 Node 24，再用它将附带的 CLI 脚本作为子进程启动，消费其
`--progress json` 事件流（契约见 [sidecar-events.md](sidecar-events.md)）。
找不到 Node 或版本不符时，应用仍能打开，但不能执行导出、链接检查和更新。

### 日常开发

```bash
just desktop-dev     # 同步边车脚本并以 dev 模式启动应用
```

`desktop-dev` 会先执行 `desktop-sync-sidecar`：构建完整版 CLI 脚本和第三方声明，
从 `cli-ts/out/full/` 复制到 `desktop/src-tauri/binaries/`，由 Tauri 放进
应用资源的 `sidecar/` 子目录。
**改动 CLI 代码后需重启 dev 会话才会生效**（同步只发生在启动时）。

### 测试与打包

```bash
just desktop-test    # 运行桌面端 Rust 单元测试（events 解析、路径解析等）
just desktop-build   # 同步边车并打包正式版安装包（输出见 desktop/src-tauri/target）
```

### 清理

`just clean <范围>` 快捷清理中间产物与依赖，范围可选：

| 范围 | 清理内容 |
|------|----------|
| `target` | 根目录 `target/`（CLI 与库的构建缓存） |
| `desktop` | `desktop/src-tauri/target`、`node_modules`、`dist`、`gen` |
| `sidecar` | `desktop/src-tauri/binaries`（重跑 `desktop-sync-sidecar` 即恢复） |
| `all` | 以上全部 |

清理 `sidecar` 或 `desktop` 后，下次 `just desktop-dev` 会自动重建所需产物。

`desktop/src-tauri` 是独立的 cargo workspace（自持 `[workspace]`），与根
crate 的构建和 CLI 发布流水线互不影响。

### 替换应用图标

准备一张 1024×1024 透明底 PNG，运行：

```bash
pnpm -C desktop tauri icon <图标路径.png>
```

该命令自动生成全套尺寸并覆盖 `desktop/src-tauri/icons/`，下次构建生效。

各产物的图标表现（26.8.2 后的配置）：

- 主程序 exe 与安装后的快捷方式：取 `icons/icon.ico`，正常生效。
- NSIS 安装包（`*-setup.exe`）：由 `tauri.conf.json` 的
  `bundle.windows.nsis.installerIcon` 显式指定为 `icons/icon.ico`——Tauri 2
  该项**无默认值**，不配置时安装包文件显示 NSIS 通用图标。
- MSI 安装包：资源管理器中 `.msi` 文件一律显示**系统通用 MSI 图标**，
  这是 Windows 平台行为（文件级图标不随包内嵌），无法通过 Tauri 配置
  改变；安装后的程序列表与快捷方式图标不受影响，仍为应用图标。

## Windows 注意事项

- **just 版本**：1.53–1.57 在 Windows 存在 shebang 临时文件路径 bug（丢失反斜杠，
  报 exit 127），而 1.58+ 需要 rustc ≥ 1.89。推荐固定 1.53.x，且 Justfile 中的
  桌面端任务已改为单行 recipe 并显式指定 `windows-shell` 为 powershell.exe。
- **PATH 丢失**：若经由 bash 链式调用导致 cargo/rustc 找不到，直接在
  PowerShell 中运行 `just desktop-dev`；同步脚本本身是纯 Node 实现，不经 shell。
- **端口占用**：dev 模式依赖 1420 端口。上一次会话异常退出后若报
  `Port 1420 is already in use`，用 `netstat -ano | findstr :1420` 找到 PID 后
  `taskkill /PID <pid> /F`，再重新启动。

## 发布流程（维护者）

完整清单见 [Release-checklist.md](Release-checklist.md)，要点：

1. `changelog.d/` 下按 towncrier 片段类型追加变更说明；
2. `just set-version <X.Y.Z>` 对齐 Rust、桌面端和 TS CLI 的版本（CalVer `YY.MM.PATCH`）；
3. `uvx towncrier==24.8.0 build --version <版本> --yes` 生成 CHANGELOG；
4. `bash docs/generate.sh` 重新生成 README；
5. 提交并打 tag（`just make-new-release` 在 Git Bash 下不可用，等价分步
   见 Release-checklist；此处引用它仅作流程参考）。

### 上传桌面安装包

推标签只会启动 CLI 产物构建，不会新建或公开 Release。按发布清单建好草稿后，
一条命令可完成桌面安装包的构建、改名和上传：

```powershell
just desktop-release vX.Y.Z
```

等价于 `just desktop-build` + 收集 `bundle/{msi,nsis}/` 产物 + 文件名空格
改点连接 + `gh release upload vX.Y.Z … --clobber -R ONEGAYI/obsidian-export-desktop`。
脚本会先校验每个产物文件名含目标版本号（防止版本错位上传），再改名上传；
只想核对清单不上传时加 `--dry-run`：

```powershell
pnpm -C desktop run release -- vX.Y.Z --dry-run
```

其余发布细节（tag 触发与手动 dispatch、CLI 产物本地构建等）见
[Release-checklist.md](Release-checklist.md)。
