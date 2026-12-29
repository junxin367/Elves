# Elves 项目工作规则

## 适用范围

本文件适用于整个仓库，覆盖协议代理、Elves 工作区与独立 Harness、安装包构建、GitHub 发版及发布验收。

本文件须控制在 22,000 字节以内：Antigravity（`agy`）每个规则文件只读前 24,000 字节，Codex 默认只读项目说明前 32 KiB，超出部分会被静默截掉。只在特定任务用到的长规则放进 `docs/agent-rules/`，约束力与本文件相同；本文件只保留硬性约束和“何时必须先读”的指引。

诊断、规划、写提示词与验收须遵守[实证思考规则](.agents/rules/empirical-thinking.md)及对应技能（本仓取值见[工作流适配](docs/agent-rules/agent-workflow-profile.md)）；若本地存在 `.agents/memory/MEMORY.md`，开工前先读该索引按需查阅历史记忆，经用户纠偏或沉淀新经验后同步更新。

## 核心原则

保留 Elves 项目命名、本地代理及 Elves 工作区与独立 Harness。Harness 只负责会话执行与工作区；代理设置、本地代理状态/日志和自定义上下文压缩由独立代理管理器提供。

## WSL 中的工具调用（强制）

开发者可能在 Windows 或 WSL 中工作，同一仓库在 WSL 中的路径为 `/mnt/<盘符>/...`。本文件及项目文档中的命令统一按 Windows 写法书写。

- 默认工具：运行项目代码、脚本、构建、测试、依赖安装、服务启动和 Git 操作（含提交前核对作者与提交者身份）时，一律使用 Windows 宿主机上安装的工具。只有用户在当前对话中明确要求，或本文件明确要求在目标 WSL 内执行时（如下文 Claude、Antigravity 的 WSL 实例测试与官方信息获取），才使用 WSL 中的 Linux 工具。
- 例外：为查看、搜索、文本处理和路径转换执行的命令（如 `ls`、`rg`、`sed`、`find`、`wslpath`）可直接使用当前 shell 自带的命令。
- 写法：WSL 中（环境变量 `WSL_DISTRO_NAME` 非空）程序用 `cmd.exe /c <命令>`；参数含 `&`、`|`、`<`、`>`、`^`、`%` 时，改为直接调用 `.exe` 完整路径，路径用 `cmd.exe /c where <命令>` 查出后经 `wslpath -u` 转换。`.ps1` 脚本在脚本所在目录执行 `powershell.exe -NoProfile -File <脚本>`。仓库内文件用相对路径和 `/`，给 Windows 程序传绝对路径时用 `wslpath -w` 转换。
- 防挂起（非交互调用）：调用 Windows `git.exe` 一律带 `--no-pager`（或 `-c core.pager=cat`）并重定向 `< /dev/null`，其他非交互 Windows `.exe` / `cmd.exe` / `powershell.exe` 同样附加 `< /dev/null`，防止在 WSL PTY 下拉起分页器或阻塞等待标准输入。不得将多条命令用 `&&` 拼进单次 `cmd.exe /c "..."`；Git 查询、状态核对与提交等短命令必须设置超时提醒，超时无输出立即终止排查，不得长时间空等。
- 仓库位置：WSL 下仓库必须位于 `/mnt/<盘符>/` 下；位于 `~/` 等 WSL 文件系统时，`cmd.exe` 的工作目录会退回 `C:\Windows`，此时停止并向用户确认。
- 禁止：不擅自安装 Linux 版工具链，不擅自修改 `/etc/wsl.conf` 和 `.wslconfig`。宿主机工具不可用或执行失败时，如实报告缺失的工具和实际报错，不改用 WSL 中的同名工具。

## 后台命令默认无窗口启动（强制）

- 本项目代码、脚本及 Agent 执行非交互命令时，必须默认以无窗口方式启动，不得额外弹出、闪现或激活终端、控制台窗口。此规则覆盖 CLI 探测、版本/模型/额度查询、会话执行、后台服务，以及重试和兜底路径。
- Windows 下的 Rust 子进程必须统一通过 `elves_core::process` 工具模块构造（默认使用 `hidden_command` / `hidden_tokio_command`，持久化脱离作业服务使用 `set_hidden_tokio_breakaway`，仅用户主动触发的可见应用/终端白名单入口允许使用 `visible_interactive_command` / `configure_visible_console`），禁止在其他模块直接调用 `Command::new` 或手写 `.creation_flags(...)`（由根目录 `clippy.toml` 与 `crates/elves-core/tests/command_policy.rs` 双层门禁校验）。Node 脚本统一复用 `scripts/hidden-process.mjs`；PowerShell 使用 `Start-Process` 时须指定 `-WindowStyle Hidden`。
- 隐藏要求覆盖直接启动的程序、`cmd.exe`、PowerShell、`wsl.exe` 等包装进程及其后续子进程；不能只隐藏外层窗口而让实际 CLI 弹窗。
- 不得将重定向标准输入输出、静默参数、最小化窗口或启动后再隐藏，视为满足无窗口启动要求。隐藏必须在进程创建时配置，命令失败仍通过现有日志和界面报告，不得吞错。
- 仅当用户明确要求显示终端，或主动触发“打开终端”“在终端登录”等需要亲自操作的可见交互入口时，才允许创建可见命令行窗口；普通页面点击触发的后台查询不属于例外。
- 新增或修改命令启动逻辑时，检查正常、首次启动、重试及兜底分支，并在 Windows 图形应用调用场景验证无闪窗；仅从已有终端运行成功不能作为无窗口验收依据。未完成实际验证时须如实说明，不能宣称闪窗问题已解决。

## 命令行传参与代码规模约束

- **禁止大段脚本或动态大载荷进命令行参数**：Windows `CreateProcessW` 命令行上限为 32,767 字符（`cmd.exe` 为 8,191 字符）。调用 `wsl.exe`、`python`、`node`、`powershell` 等子进程时，大段内嵌脚本（如 `include_str!` 的多行脚本）和不定长动态数据（JSON、消息正文、长路径列表等）一律通过 `stdin` 管道或受控临时文件传递，命令行只放简短固定参数；进程启动失败时保留底层 OS 错误原因。
- **避免单文件与单函数无限膨胀**：业务代码单文件参考上限为 **4,000 行**、单函数参考上限为 **300 行**（非绝对硬限制，测试代码、纯数据/映射表及大型协议分发可按需放宽）；接近或超出时优先按业务职责拆分子模块或辅助函数，不为凑行数做碎片化拆分。
- **存量超长代码只抽不堆**：修改已有超长文件或函数时，新增逻辑优先抽成独立辅助函数或新模块，避免在原函数内继续追加大段代码；小需求不借机重构无关存量代码，保持改动聚焦。
- 新增函数、组件前先搜索并复用，同职责只留一份；见[重复防控](docs/agent-rules/duplicate-code.md)。
- 改完代码运行 `npm --prefix apps/elves-management run format:changed`，细则见[格式化约束](docs/agent-rules/formatting.md)。

## 需求提交与推送

- 只有用户在当前需求中明确要求提交或推送时，才执行 `git commit` 或 `git push`；未明确要求时保留工作区改动，不主动提交或推送。
- 每次提交只包含对应需求的改动，不将多个需求合并到同一提交；保留用户已有的无关改动。
- 提交前核对当前分支、远端、有效 Git 作者和提交者身份及暂存差异，沿用中文提交规范，不使用 AI 身份或署名。
- 用户明确要求推送时，推送后核对远端分支与本地提交一致；未执行提交或推送时，准确报告已完成步骤和工作区状态。

## 产品规范

- 设计、开发、修改、审查或验收界面布局、视觉样式、控件或交互行为前，先读 [DESIGN.md](DESIGN.md) 和 [Elves 主规范](docs/product-standards/core/product-behavior.md)，再按[产品规范索引](docs/product-standards/README.md)查阅任务对应章节。仅打开索引或主规范不算完成阅读。
- 控件、设置与实例接入查 `core/`，会话和工作区操作查 `sessions/`；逐一核对涉及的 `providers/` 实例差异和 `clients/` 客户端约定。前端实现、复用与资源登记另查 `frontend/`。
- 新增或调整产品约定时，只更新[归属章节](docs/product-standards/README.md#维护规则)并核对实现处的需求注释；其他位置用文件路径和章节锚点引用，不写行号或复制规则。拆分、移动或改名后同步索引并验证引用目标。

## 用户特定要求的代码注释

- 实现或修改用户明确指定的行为、尺寸、布局、能力优先级、兼容或降级边界时，必须在对应代码、样式或配置附近添加简体中文注释，说明用户要求、适用条件和必须保留的约束；不能只在项目文档或提交信息中记录。
- 涉及固定数值、计算公式或多个实现位置联动时，注释必须说明数值含义、计算依据及需要同步核对的位置。例如，过期提示块与完整输入框等高时，须说明输入区、工具栏、内边距、边框和手机断点的关系。
- 重构、迁移或优化相关代码时，须保留这些需求注释并核对原要求；需求经用户调整后，同步更新实现和注释，避免留下过期说明。
- 注释应简短并解释需求意图，不逐行复述代码，不写入密钥、用户消息等敏感内容；交付前检查本次涉及的用户特定要求是否已在对应实现处注明。

## 临时截图与效果稿

- 仅用于调试、效果确认或临时验收的截图、效果图和录屏保留在本机 `temp/`，不纳入 Git 提交或推送；“提交所有代码”也不包含这些临时材料。
- 提交前检查新增图片及录屏，排除临时预览产物。正式产品资源及用户明确要求入库的文档配图按其用途处理。
- 验收文档保留文字结果，不引用未入库的临时图片；已有本地截图不因排除提交而删除。

## 产品与架构命名

- 产品名统一为 `Elves`，仓库为 `https://github.com/junxin367/Elves`。
- Windows 安装 `elves.exe` 和 `elves-manager.exe`；桌面与完成页提供 Elves，开始菜单额外提供 Elves 代理管理器；后台由 `elves.exe --harness-service` 模式承载。
- `Harness` 是独立执行产品，代码位于 `crates/elves-harness/`；远程会话只是它的网页和 Android 访问能力，不得用它称呼 Elves 或整体架构。
- `crates/elves-core/` 提供配置与协议代理，`crates/elves-session-store/` 存储会话与轮次；`apps/elves/` 为原生客户端，`apps/elves-management/` 为独立代理管理器前端，`apps/elves-manager/` 为其 Tauri 壳；`apps/elves-workspace/`（React）与 `packages/elves-ui/` 为工作区前端，构建到 `assets/harness/app/`，与 `assets/harness/` 一同内嵌进客户端。
- Elves 启动必须直接打开本机 Harness，不显示远程地址或配对页，不读取上次远程地址，不自动修改远程会话开关。只有本机初始化失败时显示原因和重试。
- Harness 本机入口默认回环端口 `45223`，本地代理默认 `45221`，网页默认 `45222`。禁止远程监听占用本机或代理端口。远程关闭、只读、换密钥、撤销设备及公网变化不能影响 Elves 本机授权、执行或代理。
- 本地代理由当前已启用供应商的开关控制；开关已开启时可随 Elves / Harness 启动，也可由独立代理管理器启动 `--proxy-service`，不能依赖远程会话或管理器窗口已开启。
- 产品名、Android `applicationId`（`com.junxin367.elves`）、协议字段、设备 Cookie（`elves_device`）、本地存储键及环境变量统一使用 `Elves` / `elves_*` / `ELVES_*` 命名，不保留旧品牌兼容字段；仅保留既有正式 Android 签名证书与历史发布/验收记录。升级清理旧程序和快捷方式，保留设置、历史、授权和缓存。
- Windows 产物为 `target/release/elves.exe`、`target/release/elves-manager.exe`、`dist/windows/app/` 下的安装输入与 `dist/windows/Elves-<version>-windows-x64-setup.exe`（不再生成或向 GitHub 发布便携版客户端）。
- 历史发布与验收记录按当时事实保留，不批量重写历史。

## 产品行为约束

开发和维护时必须保持以下行为：

- Windows 客户端及共享管理库版本号以根 `Cargo.toml` 的 `workspace.package.version` 为准。Android 版本独立维护于 `apps/elves-android/version.properties`，不随 Windows 版本号同步。普通编译不调整 Android 版本；桌面发版需要同步发布 Android 时，按[构建与发布规则](docs/agent-rules/build-and-release.md)递增 Android 独立版本和 `versionCode`，并保持现有正式签名证书。
- Windows 客户端关闭主窗口时收进托盘，再次启动唤回原窗口，并保持上次窗口大小、位置及显示器。
- Elves/Harness 本机主导航固定为会话、远程会话；网页、PWA、Android 仅显示会话入口，不开放代理设置、上下文压缩、远程会话配置、供应商/API 配置、本地代理、请求日志或相应管理接口。代理管理器使用独立窗口和 Tauri 命令桥；导航宽 52px，按钮 36px，左右各 8px，设置固定底部。
- 独立代理管理器固定三页结构（渠道管理、本地代理、上下文压缩），不提供会话管理页；会话删除由 Elves 工作区侧栏直接完成。
- 各端设置与退出入口遵循[产品规范的主导航约定](docs/product-standards/core/product-behavior.md#统一左侧主导航)。
- 快捷入口中文不能乱码；NSIS 编译必须使用 `/INPUTCHARSET UTF8`。
- 产品 logo 以 `assets/harness/icons/elves-logo.svg`（深色主版）与 `assets/harness/icons/elves-logo-light.svg`（浅色配对）为源，网页、桌面界面与文档按当前主题自动切换 SVG；原生单图标（Windows ICO / PWA / Android 桌面图标默认使用深色主版）用 `npm --prefix apps/elves-management run assets:brand` 生成，资源按实际用途命名。项目及 Codex、Claude、Antigravity 实例图标继续使用原有资源。

## 协议代理和模型配置约束

- 本地协议代理（默认回环端口 `45221`）定位为纯 API 聚合与自动协议网关。本地代理与独立代理管理器不得覆写或修改任何 CLI 配置文件（包括 `~/.codex/config.toml`、`auth.json`、`elves-model-catalog.json` 及 Claude `settings.json`）。
- 修改协议代理（`crates/elves-core/` 的网关、协议转换、WebSocket 与上下文压缩）、代理管理器（`apps/elves-management/`、`apps/elves-manager/`）或实例 API 设置（思考深度、上下文大小）前，先读完[协议代理和模型配置约束](docs/agent-rules/protocol-proxy.md)。

## Claude 实例测试规则

- 测试 Claude 实例时，使用 WSL 发行版 `wsl-elves-us`（Linux 用户 `elves-test`），并选择 `gpt 6.1 sol` 模型。
- 使用其他 Claude 实例复现测试时，默认选择 `haiku 5.5` 模型。

## Claude 官方信息获取约束

- 账号状态、订阅、额度、重置时间、限流、模型及能力、Fast 状态和计费等 Claude 官方信息，只能由目标本机或 WSL 实例的原生 Claude CLI 获取。禁止项目代码、脚本或在 WSL 中用 `curl` 等方式直接请求 Claude / Anthropic 官方接口，禁止提取或复用 Cookie、OAuth Token、API Key 等凭据。
- 新增或修改 Claude 官方信息的获取、时区换算、缓存或展示前，先读完[Claude 官方信息获取约束](docs/agent-rules/claude-official-info.md)。

## Antigravity 实例协议约束（强制）

- Antigravity 实例涉及**调用官方运行时与上游在线能力**的场景（包括对话执行与流式输出、模型与思考深度能力发现、会话权限模式切换、审批与提问交互、会话创建/恢复/中断，以及官方订阅/额度查询与隔离命名调用等），必须通过目标本机或所属 WSL 实例的官方 `agy` CLI 公开接口（`agy acp` 协议，以及官方无状态查询命令 `agy usage --json`、`agy models` 等）处理；禁止绕过官方 CLI 提取或复用凭据、直连非官方内部端口、抓取网页或直接请求 Google / Antigravity 私有上游接口。
- Antigravity 官方 CLI 的更新只经官方 `agy update` 完成：Elves 启动的所有 `agy` 进程必须带 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（值必须是 `true`，`1` 仍会自更新；自带更新会无隐藏窗口地拉起子进程弹窗），禁用自更新不等于不更新，Elves 在启动后及空闲时经 `agy update` 主动更新（只更新用户启用的实例，成功后 24 小时内不再检查，失败按 1～12 小时退避），且只在该实例没有会话进程在运行并安静一段时间后执行，不强杀运行中的会话。用户要求：更新对用户完全无感，不得向界面输出任何更新提示（含更新中、成功、失败），只写诊断日志；启动会话任何情况下都不能被更新拖住，更新不得持有锁或让会话等待。新增启动 `agy` 的代码路径时必须同时设置该变量并登记进程（`antigravity/agy_update.rs` 的 `lease` / `lease_helper`），不得手写绕过。
- 本地非敏感状态与用户配置文件（如 `~/.gemini/google_accounts.json` 登录展示邮箱记录、`~/.gemini/GEMINI.md`、`~/.gemini/config/mcp_config.json`、`~/.gemini/config/hooks.json`、`~/.gemini/config/skills/`、`~/.gemini/antigravity/skills/` 及 Elves 实例偏好文件）和本地已落盘会话转录读取/清理不涉及调用 Google 上游能力，允许按本机或所属 WSL 实例直接安全读写（绝不读取 `oauth_creds.json` 等凭据文件），读写时须校验路径范围、保留原文件无关内容并防范并发覆盖。
- 涉及官方 CLI 或 ACP 暂不支持的能力（如原生会话分支、手动 `/compact`、工作区文件回退等），明确告知用户缺失的能力、原因及影响范围，不得绕过官方 CLI 偷偷补齐。

## 远程会话发送与显示约束

- 普通消息只有在明确确认当前会话正在执行时才允许入队；空闲、未知状态或仅有旧队列残留时应走直接发送。异步准备后再次核对真实执行状态，不能把本次发送自身的启动占位误认为另一条正在执行的任务。
- 发送中、引导中以及仅确认入队的消息不得提前插入会话正文；正文展示必须来自成功回执或同一原生消息的已接收证据。结果未知时保留原回执，不展示假成功，也不自动重发。
- 已确认并展示的消息不得因空队列、迟到快照或历史暂未同步而消失。原生消息到达后按稳定消息身份接替并去重；只有明确的编辑回退、会话删除、核实没有生效的引导退回排队区等操作可以移除对应内容。
- PC 网页和 Elves Windows 客户端 的文件、变更在右侧可调宽的多标签面板打开，不能覆盖或禁用聊天。列表与各详情可同时保留，重复目标复用标签；按会话/新建项目分别保留标签内容、选中项、显隐、宽度及阅读位置，切换时隐藏并在切回时恢复，不重载侧边 iframe。更换授权或关闭页面时释放全部标签与请求，后台读取不得借用当前会话身份。手机和 Android 容器沿用原整页导航。

## 构建约定

### Harness、管理器与网页资源更新

Harness 与工作区资源内嵌于 Elves 客户端，代理管理器单独编译为 `elves-manager.exe`。更新采用新的 Windows 安装包，升级会短暂关闭 Elves 及其拥有的后台，并同步替换管理器。仅编译或改源码时不安装、不切换正式服务。

工作区资源变更后递增 `assets/harness/resource-revision.txt`。工作区前端变更后先执行 `npm run workspace:build`，再构建客户端；核对程序内嵌资源与当前源码相同。代理管理器页面不内嵌进 Harness。远程网页入口更新与 Elves 本机入口分别验收，不能将网页可用当作本机客户端可用。

### 安装包、客户端、Android 与发版

- 只有用户明确要求时才生成 Windows 安装包；只有用户明确要求，或发版判定需要同步发布 Android 时，才构建 Android。日常修改、修复、检查、提交和推送不附带这两项构建；普通 Windows 编译不调用根 `build.ps1` 或 `scripts/sync-android-build.ps1`，它们会附带 Android 构建。
- 用户只要求编译 Elves 客户端时，执行 `.\scripts\build-windows-client.ps1`。
- 生成 Windows 安装包、编译 Android、发版、推送发布标签、编写版本说明，或判断是否同步发布 Android 前，先读完[构建与发布规则](docs/agent-rules/build-and-release.md)。
- 修改 Elves Windows 客户端（`apps/elves/`），或修改与它配合的网页功能（应用顶栏配色、任务栏角标、添加文件夹、本机授权恢复、内置网页包缓存）前，先读完[Elves Windows 客户端约束](docs/agent-rules/windows-client.md)。

## 代理管理器前端检查入口

在仓库根目录执行代理管理器前端检查时，使用 `npm --prefix apps/elves-management run check`；构建使用 `npm --prefix apps/elves-management run build:manager`，输出为 `apps/elves-management/dist/manager/`，由 `apps/elves-manager/` 的 Tauri 壳提供。

## 会话体验防退化约定

修跳动、闪烁、掉帧时，先加一条修复前会失败的回放，否则不算修好。

## 临时约定：会话体验修复期间的文件占用

2026-12-26 用户确认：会话体验修复的阶段 1～3.5 完成前，`apps/elves-workspace/src/engines/`、`src/workspace/WorkspaceRootApp.tsx`、`src/workspace/useWorkspaceRootAux.ts`、`src/workspace/runtime/eventsBridge.ts`、`src/workspace/conversation/MainTranscriptKeepAlivePool.tsx` 只由执行该修复的会话修改。其他会话的需求必须改到这些文件时，停下告诉用户，由用户决定先后。执行该修复的会话在上下文压缩后，先重读本机的 `docs/待跟进/2026-12-26-会话体验修复-执行提示词.md` 第 0 节列出的文件和 `temp/experience-progress.md` 再继续。阶段 3.5 验收后删除本节。
