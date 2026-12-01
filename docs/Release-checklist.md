# Release process

推送 `vX.Y.Z` 标签会触发 Release 工作流，生成两版 CLI、源码包及校验文件，不自动公开
Release。桌面安装包和独立 CLI 都只附带应用代码，用户自行安装 Node.js。将附件和说明
核对齐全后从草稿发布。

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
- [ ] **构建同一标签的两版 CLI**：用 Node 24 和 Python 3.9+，在标签对应的干净检出中执行
      `npm --prefix cli-ts ci --ignore-scripts`，再执行
      `node cli-ts/scripts/package-release.mjs {{OutDir}} {{Tag}}`（输出目录须为空或不存在）。
      一次生成各平台两版、
      源码包、单文件校验与 `sha256.sum`。Windows ZIP 采用 Deflate，Unix 使用 tar.xz。
      打包前会确认标签指向当前提交、工作树干净。不传标签只生成本地预览，不用于发布。
      完整版的更新命令仍按平台选择完整版，精简版手工替换。旧的一键下载安装脚本不再生成，
      用户直接解压发布压缩包。
- [ ] **核对两版和桌面包**：两版解包后 `--version` 与标签一致，完整版有 `update`，
      精简版没有，两版都能导出和检查链接。从本次产物清单逐项选取附件；
      确认 CLI 压缩包只含脚本、启动器和许可文件，桌面里的完整版边车是
      `sidecar/obsidian-export.cjs`；两者都不含 Node 或旧的单文件 CLI 二进制。
      在对应系统上用 PATH 中的 Node 运行启动器；桌面另验 Node 缺失和版本不兼容的提示。
      从旧版做一次 NSIS 原地升级，确认安装目录不再留有旧的 obsidian-export.exe 边车。
      Linux 取决于用户的 Node 24 是否支持当地系统，不承诺 CentOS 7 兼容。
      使用本次构建的输出目录，避免把旧的内置运行时产物上传。
      桌面包用 `just desktop-build` 本地构建。用
      `pnpm -C desktop run release -- {{Tag}} --dry-run` 核对 NSIS 和 MSI 的版本及文件名；
      草稿就绪后可去掉 `--dry-run` 上传这批已构建的文件，不必通过 `just desktop-release` 再构建一次。
- [ ] **准备 Release 正文**：使用[发布说明模板](Release-notes-template.md)，保留完整版本
      CHANGELOG 及「下载与附件」章节。用 `--notes-file` 传入已写好的正文文件，避免
      `%USERPROFILE%\.cargo\bin` 等路径在 heredoc 中被解释。
- [ ] **两版到齐才公开**：手动路径先核对远端标签，再创建或复用草稿。
      新建草稿用 `gh release create {{Tag}} --verify-tag --draft --notes-file "{{NotesFile}}" -R ONEGAYI/obsidian-export-desktop`，
      只上传本次列出的附件。逐项对照草稿附件与说明：CLI 每个上架的平台都同时有完整版
      和精简版，另有本次声明的桌面安装包、源码及校验文件。确认后再公开草稿
      （`gh release edit {{Tag}} --draft=false -R ONEGAYI/obsidian-export-desktop`）。

> 注意：在本仓库目录下 gh 无默认 repo 时会解析到 upstream，查/传 fork 的
> release 一律带 `-R ONEGAYI/obsidian-export-desktop`。
