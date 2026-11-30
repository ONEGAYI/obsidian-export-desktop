# Release process

Fork 现状要点：**v26.9.0 起 tag 推送已能自动触发 release workflow**（v26.8.x
时代从不触发系当时 tag 模式 `**[0-9]+.[0-9]+.[0-9]+*` 不匹配 `vX.Y.Z`，模式
手改为 `v*.*.*` 并补 `workflow_dispatch` 后已恢复；因此 `dist-workspace.toml`
配了 `allow-dirty = ["ci"]` 放行 cargo-dist 对 release.yml 的漂移检查；
此处取列表，不能写成布尔值。勿在 tag 已触发时再手动 dispatch，会产生
重复 run 需取消其一）。Windows 产物按本地构建路径准备；macOS/Linux 曾长时间排队，
按下方的双版本和分批规则处理。

## 版本与变更登记

- [ ] `changelog.d/` 追加 towncrier 片段（新式命名 `<issue>.<type>.md`；旧式
      `<type>.<issue>.md` **不被识别且静默跳过**，v26.8.4 曾因此漏掉 check-json
      条目；正文首行不要带 `- ` 列表前缀，towncrier 生成时会自己加）
      片段生命周期：PR 合并时登记、下次发布时被 towncrier 消费删除——目录里
      存在上次发布之后登记的片段是**正常待发状态**，不是残留；发布完成后目录
      应只剩 `.gitignore`
- [ ] `just set-version X.Y.Z` 一次对齐六处版本（根 crate 两处 + 桌面端四处）；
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
      只有能收齐两版、并按[发布说明模板](Release-notes-template.md)生成附件章节的
      流程才可以自动公开 Release。若自动流程只收完整版，本次改走手动草稿路径，
      并在推送标签前确认同一标签的自动流程不会抢先公开。已由标签触发的任务不要
      重复 dispatch；确需补跑时，先查 `gh run list --workflow=release.yml -R ONEGAYI/obsidian-export-desktop`，
      再用 `gh workflow run release.yml --ref {{Tag}} -R ONEGAYI/obsidian-export-desktop`。
- [ ] **构建同一标签的两版 CLI**：`cargo dist --version` 须与 `dist-workspace.toml` 的
      `cargo-dist-version` 一致（0.30.0 起 Windows ZIP 使用 Deflate）。完整版按常规运行
      `cargo dist build --tag {{Tag}}`；这一路也生成安装脚本和源码包。
      精简版用同一标签的独立构建副本，仅在副本的 `dist-workspace.toml` 的 `[dist]` 中
      添加 `default-features = false`，运行 `cargo dist build --tag {{Tag}} --artifacts=local --target {{Triple}}`。
      逐个目标收集两个包，按模板重命名精简包及其校验文件，更新校验文件内的文件名
      与 `sha256.sum`。不要把精简包写到完整版的发布输出目录。
- [ ] **核对两版和桌面包**：两版解包后 `--version` 与标签一致，完整版有 `update`，
      精简版没有，两版都能导出和检查链接。从本次产物清单逐项选取附件；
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
