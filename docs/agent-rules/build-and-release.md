# 构建与发布规则

> 本文件从根目录 [AGENTS.md](../../AGENTS.md) 拆出，约束力与 AGENTS.md 相同。生成 Windows 安装包、编译 Android、发版、推送发布标签、汇总版本变更报告、编写版本说明，或判断是否同步发布 Android 前，先读完本文件。

## Windows 安装包编译

- 只有用户明确要求生成或编译安装包时，才执行安装包脚本。日常修改、修复、检查、提交和推送不得自动附带安装包构建，避免重复消耗构建时间。
- 用户只要求“编译”时，按要求构建相关程序或前端，不默认生成安装包；要求仅检查或改代码时不以“交付完整”为由额外打包。
- 用户明确要求 Windows 安装包时执行：

```powershell
.\scripts\build-windows-installer.ps1
```

该脚本必须完整生成：

- `target/release/elves.exe`
- `target/release/elves-manager.exe`
- `target/release/elves-callback.exe`
- `dist/windows/app/elves.exe`、`dist/windows/app/elves-manager.exe`、`dist/windows/app/elves-callback.exe` 及打包载荷 `elves-payload.zst`
- `dist/windows/Elves-<version>-windows-x64-setup.exe`（`<version>` 取自根 `Cargo.toml` 的 `workspace.package.version`；不再生成或发布便携版客户端）

安装包向安装目录释放 `elves.exe`、`elves-manager.exe`、Harness 内部无窗口轻量回调器 `elves-callback.exe` 及卸载程序（不打包 launcher 或面向 Agent 的独立工具 EXE；`elves-unpack.exe` 仅在安装临时目录解压载荷）。后台与固定检索工具内嵌于客户端并按需释放到用户状态目录。桌面只创建“Elves”快捷方式，开始菜单提供“Elves”“Elves 代理管理器”与卸载入口（`elves-callback.exe` 不创建快捷方式）；完成页运行选项指向客户端。升级自动清理旧程序（含历史过渡二进制）及旧快捷方式，卸载保留设置、密钥、授权和登录缓存。

不要改回手工 NSIS 命令作为默认流程。根 `build.ps1` 当前会自动调用 Android 同步构建；普通 Windows 编译使用上述专用入口，不能默认调用根 `build.ps1` 或 `scripts/sync-android-build.ps1`，以免附带构建 Android。需要修改构建流程时，优先更新 `build.ps1` 和 `scripts/build-windows-installer.ps1`。

## Android 显式编译

- 只有用户明确要求编译 Android，或管理端发版按下方规则判定需要同步发布 Android 时，才执行 Android 构建。
- 普通 Windows 编译不因 Android 相关代码变化、成功构建基线缺失或旧 APK 校验失败而自动附加 Android 构建。
- 用户明确要求编译 Android 时，执行 `.\scripts\build-android.ps1 -Configuration Release`，完成正式构建及 lint，生成 `dist/android/Elves-<androidVersion>-android.apk`。`<androidVersion>` 取自 Android 独立版本配置；仅编译不递增版本、不创建发布标签。
- 复用既有正式签名材料；缺少签名配置时明确报告 Android 构建失败，不得创建替代证书或以 Debug APK 交付。Debug 仅用于明确的开发验证或不持有发布密钥的 PR 检查。
- 只有正式 APK 构建及校验成功后才能更新本机 Android 构建基线；失败不得记录为已构建。

## GitHub 发版与 Android 发布验收

- 用户要求“发布”“发版”或“推送发布标签”时，必须分别检查桌面和 Android 的交付状态；用户明确限定发布平台时遵守指定范围。推送桌面或 Android 发布标签前，必须先按下方「发布版本说明与变更报告（强制）」生成并提交对应版本说明文件。
- 发布管理端新版本前，以上一个**已公开的桌面正式 Release 对应标签**为起点，以本次待发布的目标提交为终点，检查期间所有会影响 Android 的改动。不得用未提交差异、上次本机构建或 Actions 构建代替此版本区间；Android 独立 Release、草稿和预发布不作为桌面比较基线。
- Android 影响检查必须覆盖：
  - `apps/elves-android/` 下的原生源码、资源、独立版本、依赖和构建配置。
  - APK 内置的 WebView 网页代码及资源。以 `apps/elves-android/app/build.gradle` 的 `prepareBundledWebAssets` 和 `bundledWebResources` 为准，检查源目录 `assets/harness/`（包括 `app.js`、`recovery-store.js`、页面样式、Markdown、附件及平台适配代码），以及构建出 `assets/harness/app/` 的工作区前端源码 `apps/elves-workspace/`、`packages/elves-ui/`（`assets/harness/app/` 本身被 Git 忽略，版本区间 diff 只能从源码看出变化）；这些内容会进入 APK 内置网页包。即使 Android 原生目录没有变化，内置网页代码变化也必须判定为影响 Android。
  - Android 构建、签名、资源打包和发布相关脚本及工作流；共享脚本或远程接口、资源更新协议的改动，也须核对是否改变 Android 的运行或更新行为。
  - 排除构建产物、工具链、缓存和本机私有配置；不影响上述内容的管理器专属界面或普通文档改动，不触发 Android 发布。
- 决定跳过 Android 前，还须以上一次**已公开且 APK、更新清单校验有效的 Android Release**为基线核对 Android 相关输入，防止遗漏此前尚未发布的 Android 改动。尚无有效 Android Release、存在未发布改动，或远端附件缺失、校验失败时，按需要同步发布处理。
- 缺少上一个桌面发布基线时，检查全部 Android 相关输入；仍无法确认是否影响 Android 时，报告缺失证据及 `失败/受阻` 状态，不得直接宣告跳过或完成。

| 管理端发版检查结果 | Android 处理 |
| --- | --- |
| 改动影响 Android，或存在上述未完成的 Android 交付 | 递增 Android 独立版本，正式构建及 lint 后同步发布 Android 安装包 |
| 改动不影响 Android，且既有 Android Release 及附件校验有效 | 跳过 Android 发布，说明桌面比较基线、检查范围和跳过依据 |

- 需要同步发布 Android 时，首次准备本次发布须将 `versionName` 的修订号增加 `1`，即递增 `0.0.1`，例如 `0.0.1` → `0.0.2`；不得改成管理端版本号。同时将 `versionCode` 设置为“当前值与已公开 Android 版本最大值中的较大值加 `1`”，保证可覆盖升级。失败重试时复用本次已经确定的目标版本，不重复递增。
- 按下表区分构建和发布，不得因 Actions 总体成功或桌面 Release 已发布就认定 Android 已发布：

| 触发方式 | Android 实际交付 | 可报告状态 |
| --- | --- | --- |
| 推送桌面版本标签，如 `v<desktopVersion>` | 触发桌面发布，不触发 Android 独立发布 | 单独核对 Android 状态 |
| 手动运行 Android Release，`tag` 留空 | 仅上传 Actions Artifacts | 已构建未发布 |
| 推送 `android-v<versionName>`，或手动运行 Release 并填写该标签 | 正式构建后执行独立 Android 发布任务 | 完成下述验收后才可报告已发布 |

普通 `main` 分支推送不再自动触发 `android-apk.yml`（用户要求 2026-12-22），避免日常代码提交频繁占用 runner。

- 本次发布已获用户授权且 Android 需要发布时，必须完成 Android **Release** 构建、lint、既有正式签名及 APK 校验，并创建、推送对应的 `android-v<versionName>` 标签，或对已存在的正确标签触发 Release 工作流，同步发布 Android 安装包和更新清单。不得只生成本地 APK 或 Actions Artifacts 后报告已发布，也不得移动已发布标签或覆盖不同内容的已发布 APK。具体步骤遵循 `docs/android-release.md`。
- 等待 Android 工作流结束，单独确认 `Publish independent Android Release` 任务成功；该任务为 `skipped`、失败或仍在运行时，不得报告发布完成。
- 发布后确认对应 Android Release 已公开，包含 `Elves-<versionName>-android.apk` 和 `android-update.json`；下载两项附件，核对版本、`versionCode`、APK 大小和 SHA-256 与更新清单及本次正式构建一致，并确认桌面 Latest 标记和 `latest.json` 未被 Android 发布覆盖。
- 最终分别报告桌面和 Android 状态：`已发布`、`已构建未发布`、`进行中`、`失败/受阻` 或 `跳过（附依据）`，并提供对应运行记录、Release 或产物位置。只要求检查、诊断或本地编译时，不得擅自创建、推送发布标签或触发远程发布；发现未发布应明确列为待完成项。

## 发布版本说明与变更报告（强制）

本节适用于两类产出：**对外版本说明文件（`.github/release-notes/*.md`）**与**内部版本变更报告（发版前汇总、向负责人汇报）**。唯一准则是基于实际提交证据按「功能、修复、优化、体验」四维度归类输出，不得凭标题猜测、混入未提交或已回滚改动，也不得把内部实现术语泄露到对外说明。

### 1. 强制前提与文件契约

- 推送桌面（`v<version>`）或 Android（`android-v<versionName>`）正式/预发布标签前，MUST 先编写并提交对应简体中文版本说明文件，确保目标标签指向的提交已包含该文件。
- 存放路径与命名必须与发布脚本读取路径完全一致：
  - 桌面版本：`.github/release-notes/<version>.md`（去除 `v`/`V` 前缀，如 `v0.1.3` 对应 `0.1.3.md`），由 `scripts/generate-release-notes.mjs` 优先读取，并由 `latest-json` 同步写入 `latest.json` 的 `body`。
  - Android 独立版本（本次同步发布 Android 时）：`.github/release-notes/android-<versionName>.md`（如 `android-v0.1.3` 对应 `android-0.1.3.md`），由 `scripts/publish-android-release.ps1` 优先读取。
- 修订已公开 Release 说明时，先更新仓库中对应 `.github/release-notes/*.md` 文件，再同步更新 GitHub Release 说明（桌面端更新后同步核对 `latest.json` 与 Release 说明一致）。

### 2. 证据核对流程

按顺序执行以下核对，未完成前不得起草报告或版本说明：

1. **确定基线与区间**：默认以“上一个已公开的同平台正式 Release 标签”为起点、本次待发布目标提交（或 `HEAD`）为终点；用户指定区间时以指定为准。同步核对桌面与 Android 标签关系（如是否指向同一提交）。
2. **读取完整提交与规模**：拉取区间内提交数、改动文件数/增删行及完整提交正文（`%B`），同时检查当前版本号（桌面看根 `Cargo.toml`，Android 看 `apps/elves-android/version.properties`）。
3. **核查回滚与部分保留**：检索区间内的 `revert` / `回滚` / 覆盖式提交，对照 diff 剔除已被回滚的内容；同一提交中仅部分回滚时（如回滚某交互但保留重构），只统计实际保留的改动。
4. **隔离工作区未提交改动**：执行 `git status --short`；工作区未提交修改不得计入已提交统计，也不得写入对外版本说明。

### 3. 四维度分类规则

统一按「功能、修复、优化、体验」四维度归类；每条变更只归入最主要的一个维度，避免重复计数：

| 维度 | 判定标准 | 典型归属 |
| --- | --- | --- |
| **功能** | 新增或显式扩展用户可感知的能力、入口、模式或平台支持 | 新功能、新菜单项、新协议能力、旧模式替换为新模式 |
| **修复** | 修正错误行为、白屏/崩溃、安全漏洞、状态串扰或流程故障 | 缺陷修复、安全边界收口、白屏/错误边界与回归门禁、启动/发送/排队故障 |
| **优化** | 不改变既有功能语义，但明显改善速度、资源开销、结构或工程效率 | 耗时缩短、慢同步解耦、架构棘轮清零、构建/CI 产物收敛、测试与文档 |
| **体验** | 改进交互手感、动画、布局间距、视觉对齐、图标质感、文案降噪或操作顺序 | 滑动跟手、防跳动/防闪烁、间距统一、图标抗锯齿、状态提示精简、右键菜单顺序 |

### 4. 输出契约（按场景区分）

| 要素 | 内部版本变更报告（对话汇报 / 盘点） | 对外版本说明（`.github/release-notes/*.md`） |
| --- | --- | --- |
| **开头结构** | 写明起止标签/短哈希/日期、提交数、文件数与增删行、当前版本号，以及 1～2 句核心结论 | 版本标题 + 1 段用户视角更新概述（说明比较起点、核心主题及是否同步发布 Android） |
| **正文分组** | 固定按 `功能`、`修复`、`优化`、`体验` 四节组织；修复项较多时可按子主题（如稳定性、安全边界、执行状态）归组，每条附短哈希便于追溯 | 按 `功能`、`修复`、`优化`、`体验` 四节组织（某维度确无用户可感知改动时省略空节），同类项合并表述 |
| **技术细节边界** | 可简明包含关键架构棘轮、门禁、CI/打包、测试与文档变更 | 保持纯用户视角；过滤纯内部重构、测试断言、CI 脚本、源码模块/函数/文件名、内部方案编号及实现术语 |
| **特殊状态段** | 必含「额外留意状态」：单列 **已回滚改动** 与 **工作区未提交改动**（明确未计入统计）；均无时显式写「无」 | 不写未提交内容与已回滚的中间尝试；涉及升级兼容或入口移除等影响用户行为的变化须明确提示 |
| **结尾必备** | 给出下一步决策建议（如发版前需处理项、是否可直接压成对外 Release Notes） | 升级与兼容性说明（仅列当次实际构建的产物，如 Windows x64 安装包、当次构建的 macOS 合并 `.dmg`、Android APK 与 `versionCode`/签名覆盖说明）+ 准确 GitHub compare 链接（`https://github.com/junxin367/Elves/compare/<prevTag>...<newTag>`；首个版本改用对应提交记录链接） |

### 5. 禁止事项

- 禁止只读 `git log --oneline` 标题直接成稿，因为会漏掉提交正文里的影响范围与边界，也无法识别部分回滚。
- 禁止将已回滚改动写进已完成的功能、修复、优化或体验条目，因为会导致版本报告失真、误导升级决策。
- 禁止将工作区未提交改动混入已提交统计或对外 `.github/release-notes/*.md`，因为会导致说明与发布标签代码不一致。
- 禁止在对外版本说明中照搬原始 commit 流水账、内部编号（如 `LP-xxxx`）、代码路径或未实际构建的产物（如已移除的便携版或本次未产出的平台包），因为会降低可读性并做出虚假交付承诺。
- 禁止在缺少对应 `.github/release-notes/*.md` 文件时直接推送发布标签，因为会触发工作流回退到机械拼接日志或默认一句话模板。
- 禁止编造未经命令核实的版本号、提交数、改动行数、性能数值或修复结果。

### 6. 交付前核对清单

输出内部版本报告或提交 `.github/release-notes/*.md` 前，逐项确认：

- [ ] 起止标签/提交哈希、当前版本号、提交数与增删行均来自实际 Git 输出。
- [ ] 已读取提交正文并完成回滚/部分保留核对，已剔除被回滚项。
- [ ] 已将工作区未提交改动与已提交历史彻底隔离。
- [ ] 已按「功能 / 修复 / 优化 / 体验」四维度归类且无重复条目。
- [ ] 若为对外版本说明：路径符合脚本约定、无内部术语与源码细节、仅列实际产物、GitHub compare 链接准确。
