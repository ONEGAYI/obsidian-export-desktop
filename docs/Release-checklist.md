# Release process

推送 `vX.Y.Z` 标签会触发 Release 工作流，生成 TS CLI 两版与安装脚本，不自动公开
Release。将附件和说明核对齐全后从草稿发布。`dist-workspace.toml` 的
`allow-dirty = ["ci"]` 保留配对构建流程，不覆盖工作流。

## 版本与变更登记

- [ ] `changelog.d/` 追加 towncrier 片段（新式命名 `<issue>.<type>.md`；旧式
      `<type>.<issue>.md` **不被识别且静默跳过**，v26.8.4 曾因此漏掉 check-json
      条目；正文首行不要带 `- ` 列表前缀，towncrier 生成时会自己加）
      片段生命周期：PR 合并时登记、下次发布时被 towncrier 消费删除——目录里
      存在上次发布之后登记的片段是**正常待发状态**，不是残留；发布完成后目录
      应只剩 `.gitignore`
- [ ] `just set-version X.Y.Z` 一次对齐 Rust、桌面端与 TS CLI 的清单和锁文件；
      CalVer `YY.MM.PATCH` 不得跳月，`just set-version` 拒绝降级。依赖
      cargo-edit（仓库工具链锁 1.98，已高于 0.13.13 要求的 1.92，可直接
      `cargo install cargo-edit --locked`）
- [ ] `uvx towncrier==24.8.0 build --version X.Y.Z --yes` 生成 CHANGELOG；
      条目里的 issue 链接按 issue_format 指向上游，需手工替换为 fork 的 pull
      链接；版本标题与第一个分类之间补 1-2 句版本总结；底部 `<!-- 变更链接 -->`
      处追加 compare 链接
- [ ] `bash docs/generate.sh` 重新生成双语 README（改 README 只改 `docs/` 源）
- [ ] 提交并 `git tag vX.Y.Z`（`just make-new-release` 在 Git Bash 下会因
      `just_executable()` 返回的反斜杠路径被 bash 吞掉而失败，手动分步执行其
      等价步骤：set-version → towncrier → generate.sh → 提交 → tag）

## 发布与产物

- [ ] **先确定唯一发布入口**：推送分支和标签分开操作；标签需指向已核对的发布提交。
      已由标签触发的任务不要
      重复 dispatch；确需补跑时，先查 `gh run list --workflow=release.yml -R ONEGAYI/obsidian-export-desktop`，
      再用 `gh workflow run release.yml --ref {{Tag}} -R ONEGAYI/obsidian-export-desktop`。
- [ ] **构建同一标签的两版 CLI**：`cargo dist --version` 须与 `dist-workspace.toml` 的
      `cargo-dist-version` 一致（0.30.0 起 Windows ZIP 使用 Deflate）。本地构建用与目标
      一致的 Node 24 宿主先跑 `npm --prefix cli-ts ci --ignore-scripts`。完整版按常规运行
      `cargo dist build --tag {{Tag}}`；这一路也生成安装脚本和源码包。
      精简版在同一标签的独立检出设置 `OBSIDIAN_EXPORT_CLI_FLAVOR=lite`，运行
      `cargo dist build --tag {{Tag}} --artifacts=local --target {{Triple}}`。使用
      `node cli-ts/scripts/stage-lite.mjs {{LiteDistrib}} {{FullDistrib}} {{Triple}}`
      收录并改名精简包，最后用 `--aggregate {{FullDistrib}}` 把精简包校验加入 `sha256.sum`。
      CLI 安装器和更新器只选择完整版。
- [ ] **核对两版和桌面包**：两版解包后 `--version` 与标签一致，完整版有 `update`，
      精简版没有，两版都能导出和检查链接。从本次产物清单逐项选取附件；
      确认包内包含 `THIRD_PARTY_NOTICES.txt`，并用目标平台实际运行二进制。
      Linux GNU 需要打包所用 Node 运行时支持的系统，不能宣称支持 CentOS 7。
      macOS Intel 的 Node 24 单文件应用不在上游支持范围；跑通独立可执行文件之前不挂该平台产物。
      `target/distrib/` 可能残留历史版本，不要把整个目录上传。
      安装脚本的下载地址应指向本 fork 的本次标签，而不是上游仓库。
      桌面包用 `just desktop-build` 本地构建，保留完整版边车。用
      `pnpm -C desktop run release -- {{Tag}} --dry-run` 核对 NSIS 和 MSI 的版本及文件名；
      草稿就绪后可去掉 `--dry-run` 上传这批已构建的文件，不必通过 `just desktop-release` 再构建一次。
- [ ] **准备 Release 正文**：使用[发布说明模板](Release-notes-template.md)，保留完整版本
      CHANGELOG 及「下载与附件」章节。用 `--notes-file` 传入已写好的正文文件，避免
      `%USERPROFILE%\.cargo\bin` 等路径在 heredoc 中被解释。
- [ ] **两版到齐才公开**：手动路径先核对远端标签，再创建或复用草稿。
      新建草稿用 `gh release create {{Tag}} --verify-tag --draft --notes-file "{{NotesFile}}" -R ONEGAYI/obsidian-export-desktop`，
      只上传本次列出的附件。逐项对照草稿附件与说明：CLI 每个上架的平台都同时有完整版
      和精简版，另有本次声明的桌面安装包、安装脚本、源码及校验文件。确认后再公开草稿
      （`gh release edit {{Tag}} --draft=false -R ONEGAYI/obsidian-export-desktop`）。
- [ ] **Runner 延迟时按平台补齐**：常规目标为 `dist-workspace.toml` 中的四个平台。
      若确认允许分批且该 Release 可追加资产，首批可先公开已收齐两版的 Windows x64；
      macOS/Linux 可后补；先收齐同一平台的两包，再同批上传并更新附件说明与校验。
      不允许追加的 Release 在草稿中收齐计划内平台后再公开。

> 注意：在本仓库目录下 gh 无默认 repo 时会解析到 upstream，查/传 fork 的
> release 一律带 `-R ONEGAYI/obsidian-export-desktop`。
