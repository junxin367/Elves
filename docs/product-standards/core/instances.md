# 会话实例、模型与扩展

[产品规范索引](../README.md)

实例页面沿用[设置布局](settings.md#远程设置分类与实例配置)和[共享设置与同步](settings.md#共享设置与同步)。各实例独有能力见 [Codex](../providers/codex.md)、[Claude](../providers/claude.md)、[Antigravity](../providers/antigravity.md)。

## 实例选择与配置

“会话实例”按真实实例选择目标，保留当前实例名称、Codex 结形标识及 Claude 橙色星芒。“显示此实例”开关由全部客户端共用，不停止任务，也不表示未接入的执行适配器已经可用。原生设置与该开关分开：Codex 提供任务清单（Todo）、记忆、子智能体、目标模式；子智能体总开关同时控制当前 CLI 的 `multi_agent` 与 `multi_agent_v2`，不能关闭 V2 后继续启用旧版。

所有会话实例 Select 的已选项与下拉列表统一显示“品牌图标 + 当前实例名称”，覆盖新建会话、会话实例、会话命名、权限、自定义指令、Skills、MCP、钩子及兼容的 Claude 回顾设置。

Claude 图标固定使用原品牌橙色 `#D97757`；Codex 图标在深色下为纯白，浅色下跟随前景色。品牌图标与当前字号等大，颜色不影响名称、箭头和选中勾号；保留既有名称、省略和禁用状态，失效目标继续保留原实例图标，不改投其他实例。

新建会话入口继续遵循原有无箭头约定；新建会话顶部的创建环境说明随当前所选实例动态切换，本机实例显示“在本机创建会话”，WSL 实例按所属发行版显示“在 WSL（<发行版>）创建会话”（目录尚未补齐发行版名时先回退“在 WSL 创建会话”）。

显示模型、缓存与压缩、思考、常规能力及扩展项合并在“会话实例”页，共用同一个实例选择与配置版本；进入设置页时不再跟随当前选中会话所属实例，而是按授权范围记忆并恢复上一次在设置页选择的实例（首次无记忆或上次记忆实例不可用时回退首个可用实例），扩展页、权限页与自定义指令页沿用同一设置页实例选择。

设置页不再提供“实例默认值（默认模型与默认思考深度）”，新会话的模型与思考深度统一由新建会话输入区按实例记住并多端共享，首次未记忆或记忆失效时沿用引擎原生默认。所有已接入模型目录的会话实例（Codex、Claude、Antigravity）统一在顶部“会话实例”卡片下方提供“显示模型”单行卡片，使用 `240px` 触发器的多选菜单（沿用公共菜单与 `auto` 搜索门槛，底部固定“全部显示”操作；

`760px` 及以下手机端说明移至上方、触发器占满整行宽度，避免窄屏挤压左侧文字），避免长开关列表占用页面；默认显示全部，取消勾选后按实例保存在 Elves 偏好中（不写入原生配置文件），连续勾选保持菜单展开并串行保存，仅过滤该实例后续模型选择列表，新增模型自动显示，已有会话保留当前模型。

所有实例（Codex、Claude、Antigravity）统一在“显示模型”下方展示“缓存与压缩”分组，依次提供“上下文大小”“自动压缩阈值”“缓存时间”“手动压缩模型”“压缩提示词”五项（对应 CLI 支持的项提供设置控件，不支持的项右侧显示只读文字“不支持”，仅在有替代建议或异常原因时附加说明），其余原生常规设置和额外分组排在其后。

所选实例不再可用时保留该目标并停止读取和写入，等待实例目录更新或要求用户明确选择其他实例，不自动改投当前会话或本机实例。项目设置、启动参数和组织策略仍按原生优先级生效。

API 设置保存成功后，若当前会话使用该实例，模型菜单立即更新；否则切回该实例时读取最新目录。新增且未隐藏的模型自动可选，修改显示名无需点击“全部显示”。不得清空隐藏名单；曾隐藏的模型以同一 ID 重新加入时仍保持隐藏。已有会话的当前模型即使被隐藏或移出目录，也只作为不可选的当前值保留，不自动改用其他模型。目录失效规则见[会话缓存规范](../sessions/display-cache-and-recovery.md)。

实例目录检测开始时立即撤销旧读取并禁用原生设置写入，迟到回包不得覆盖检测结果；设置页不提供“重新检测实例”按钮。读取配置期间可切换到另一实例；“显示此实例”不依赖原生配置读取完成，检测或保存期间仍保持目标锁定。

Codex 的持久侧边开关与版本要求见[持久侧边会话开关](../providers/codex.md#持久侧边会话开关)。

## 会话实例页面布局与接入方式

“会话实例”页统一按 8 个区块组织，消除碎片化小卡片，保持三端（Codex、Claude、Antigravity）视觉与顺序一致：

1. **顶部实例栏**（三端统一）：依次展示“会话实例”“显示此实例”“接入方式”。会话实例下拉列表不展示版本号、新版本提示或“选中后查看版本”（版本与升级统一由下方「版本与升级」卡片承载），仅对异常或未安装实例保留状态说明。
   **本机默认三实例**：实例目录对本机环境默认始终提供 `Codex`（`codex:local`）、`Claude`（`claude:local`）、`Antigravity`（`antigravity:local`）三个实例（WSL 实例仍按实际检测到可执行文件展示）；尚未安装的本机实例标为 `installed: false, ready: false`（`status: "未安装"`），在「设置 → 会话实例」下拉列表中仍可选中以便一键安装，但不会出现在新建会话、侧栏筛选、定时任务、会话命名与提示词优化中，权限/自定义指令/扩展页同样禁用未安装项；

   未安装实例的「显示此实例」开关锁定关闭并提示先安装，隐藏「接入方式」行。“接入方式”按当前已安装实例真实配置区分三种形态：账号模式显示默认脱敏邮箱（`@` 前保留前 3 个字符加 `***` 与完整域名）、紧随其后的显隐眼睛按钮及 `20px` 紫色计划标签；在 Elves 本机桌面客户端且非只读会话下，全部已登录实例在账号信息右侧提供「退出登录」按钮（其中本机 Codex 经官方无窗口 `codex logout` 清除本地登录凭据，未接入独立执行适配器的非本机 Codex 不提供写操作；

   Claude 经官方无窗口 `claude auth logout` 清除本地登录凭据；Antigravity 在 CLI 版本确认达到 `1.5.28` 及以上时经官方无窗口 `agy logout` 清除本地 OAuth 凭据），点击经危险二次确认后执行——存在运行中会话时返回 `409` 拦截——随后清理对应运行时与额度/模型缓存、将原账号在 `harness.db` 标记登出并保留同实例其他历史档案、原地切回未登录态（不删除历史会话）；

   远程网页、PWA、Android 及 `< 1.5.28` 旧版 Antigravity 隐藏该按钮且服务端对非本机返回 `403`）；API 模式仅适用于 Codex 与 Claude 实例，优先显示用户设置的名称（悬停提示含 URL），留空时回退显示等宽 API 地址；未登录且未接入 API 时采用**方案 B（左侧状态说明 + 右侧 30px 纯操作按钮组）**，行内全部操作按钮（退出登录、登录/账号登录、API 接入、API 设置及邮箱显隐图标按钮）统一为 `30px` 高度（邮箱显隐 `iconOnly` 为 `30×30px`），与上方「显示此实例」双行左文结构对齐——仅 Elves 本机桌面客户端（且非只读）展示操作按钮：Antigravity 仅提供「登录」（严格禁止 API 接入入口），Codex（非只读适配器）与 Claude 同时提供「API 接入」（直达独立「API 设置」子视图）与「账号登录」，点击登录经 `elves_core::desktop_launch` 打开目标本机或 WSL 登录环境的可见终端执行对应官方登录命令（`codex login` / `claude auth login`；

   Antigravity 在已引导且 CLI `>= 1.5.28` 时优先执行顶层 `agy login` 以原生兼容 SSH/无头粘贴授权码，`< 1.5.28` 或版本未知时回落 `agy acp --login`，并同步注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`）并同步清理探测与认证失败冷却缓存；Antigravity 触发登录时，服务端先只读核对目标实例 `~/.gemini/antigravity-cli/cache/onboarding.json` 的 `onboardingComplete` 状态（本机直读、WSL 优先直读并校验用户 Home 可达，不可达时经无窗口 `wsl.exe` 复核，绝不触碰凭据或绕过 CLI 请求上游），若尚未完成 CLI 首次引导则不直接运行 `agy login` / `agy acp --login`，而是返回 `onboardingRequired: true` 由前端弹出统一确认弹窗说明原因，仅提供「打开终端完成登录与引导」与「取消」（不提供跳过引导入口），用户确认后再携带 `confirmOnboarding: true` 经原生 TTY 终端直启纯 `agy`（不经管道捕获输出、注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 并持有 `agy_update` helper 租约直至终端退出），由用户在终端内一次完成登录与首次引导；

   Antigravity 终端登录进入 5 分钟等待窗口（跳过 60 秒未登录冷却与未登录态 30 秒 TUI 阻塞，普通 `agy login` / `agy acp --login` 以退出码 `0` 结束、或交互式纯 `agy` 引导终端退出时，均通过一次性完成信号优先以终端提取邮箱或 `1.5.28+` 无窗口 `agy login --status` 秒级核验真实登录态与邮箱，再触发目录/订阅刷新，仅在旧版 CLI 仍缺邮箱时兜底拉起后台 TUI），页面按 3 秒静默轮询并在桌面窗口重获焦点时立即补查，先拿到订阅标签而邮箱仍在补齐时在左侧展示轻量“正在读取账号邮箱…”过渡提示直至邮箱就位；

   远程网页、PWA 与 Android 仅展示只读状态与本机接入提示且不开放按钮（服务端 `operation: "login"` 对非本机返回 `403`、对未安装返回 `409`）。
   Antigravity 固定为账号模式，不支持 API 模式接入与自定义 API 设置。仅 Elves 本机桌面客户端（且非只读）在 Codex / Claude 的 API 接入行右侧展示“设置”按钮，点击进入同页内嵌的独立“API 设置”子视图；远程网页、PWA 和 Android 隐藏该按钮，服务端 `/api/settings/instance-api` 对非本机授权一律返回 `403`，对 Antigravity 一律返回 `400` 拒绝，对未安装实例返回 `409` 拒绝。

   Codex、Claude 与 Antigravity 三端的实例接入状态、多账号档案、单实例 API 方案（不含明文 Key，多渠道聚合由独立代理管理器承担）、按方案隔离偏好及多账号额度观测统一持久化存储在 `harness.db`（正式表 `instance_connections`、`account_profiles`、`api_profiles`、`profile_preferences` 与按 `(binding, scope)` 隔离的 `quota_observations`），不写散落 JSON 缓存文件，也不在主代码中保留未发布旧表或过渡文件兼容分支；

   换号或切换至 API 模式时原账号自动降为 `inactive` 完整保留档案、偏好与历史完整额度（不跨账号或向 API 模式泄漏展示，切回原账号即可恢复），仅在明确退出登录或实例配置变化时清除对应账号展示；会话启动、模型目录探测、Codex `account/read` 与额度查询等自然路径获取到新数据时立即触发更新，24 小时未触发自然更新时在保留现有展示的前提下后台定期复核；

   进入设置页或会话等使用入口时，若处于账号登录态且数据为空（且非只读设备），在后台主动触发对应实例的官方 CLI / 运行时补齐，完成后经共享设置事件原地刷新多端界面。
2. **版本与升级**（三端统一）：紧随顶部实例栏展示“当前版本”“程序路径”“禁用自动升级”三行（未安装时仅展示“当前版本”与“程序路径”两行及下方简洁引导提示，不展示空配置卡片），卡片顶部提供 0 占高 2px 扫描进度线承载安装/检查/升级态反馈。
   - **当前版本**：宿主机 CLI 一键安装（`operation: "install"`）与二进制升级（`operation: "upgrade"`）统一收口为 Elves 本机桌面客户端专属（且非只读）；远程网页、PWA 与 Android 仅展示当前版本与本机操作状态徽章（不开放「安装」「升级」「检查并升级」按钮），服务端对非本机授权的 `install` / `upgrade` / `login` / `logout` 一律返回 `403`（远程端仍保留版本信息读取、`checkUpdate`、`resetMemories` 及常规白名单配置 `save`）。
     - **未安装本机实例**：左侧副标题说明对应官方安装脚本来源，Elves 本机桌面可写端右侧展示 `未安装` 与 `28px` 绿色紧凑操作标签「安装」（只读访问显示静态「只读」徽章，远程网页、PWA 与 Android 仅显示静态 `未安装` 徽章）；点击后经无窗口后台进程调用对应官方 Windows PowerShell 脚本安装——Codex 走 `https://chatgpt.com/codex/install.ps1`（`CODEX_NON_INTERACTIVE=1`，安装至 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe` 并已纳入运行时候选无需重启 Elves）、Claude 走 `https://claude.ai/install.ps1`（安装至 `%USERPROFILE%\.local\bin\claude.exe`）、Antigravity 走 `https://antigravity.google/cli/install.ps1`（注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，安装至 `%LOCALAPPDATA%\agy\bin\agy.exe`）。
       安装中展示「安装中…」与顶部扫描线；失败展示错误摘要、「查看详情」输出日志弹窗与红色「重试安装」标签；成功后自动强制重检环境目录、原地切为完整实例设置页并解锁「显示此实例」。
     - **已安装实例**：展示所选实例实际生效 CLI 版本（Codex 复用 `codex_service::selected_runtime` 选路结果；Claude 与 Antigravity 经目标本机或所属 WSL 登录环境原生 `--version` 探测，并分别注入 `DISABLE_AUTOUPDATER=1` 与 `AGY_CLI_DISABLE_AUTO_UPDATE=true` + `lease_helper`），右侧严格保留双元素（版本号 + 单个合并后的 `28px` 紧凑操作标签或 `20px` 静态状态徽章）：在 Elves 本机桌面可写端，Codex 官方安装器与 npm/pnpm 走两步「检查更新 → `↑ 升级 vX.Y.Z`」（自动识别稳定版/alpha 通道，升级前校验活跃会话并在空闲时优雅释放私有 `codex app-server`）；

       Codex App 运行时目录（`%LOCALAPPDATA%\OpenAI\Codex\bin`）或无法确认安装方式的独立路径标为「外部托管」，仅识别版本不强行覆盖；Claude 与 Antigravity 严格通过目标环境原生 CLI 一步执行「检查并升级」（`claude update` 清除 `DISABLE_AUTOUPDATER`；`agy update` 经 `agy_update::run_manual_update` 在无活跃会话时回收空闲 `agy acp` 与额度监控终端后更新，绝不绕过 CLI 直连私有上游接口）；

       Windows 本机存在进行中活跃会话时标为「会话占用」阻断升级，只读访问或未接入适配器标为「只读」，远程网页、PWA 与 Android 标为「仅本机可升级」静态说明且不开放升级按钮；升级失败在副标题提供「查看详情」弹窗展示可复制的完整 CLI 输出并提供「↻ 重试升级」。
   - **程序路径**：左侧说明安装来源与环境位置，右侧采用桌面端双段保尾截断等宽路径（前置目录过长省略、尾部文件名始终可见，划词复制保留完整原始路径）与 `32×32` 复制按钮（手机端完整折行）；`/api/settings/environments` 对远程端将宿主机主目录与可执行程序路径脱敏为稳定不可逆指纹（`redacted:<16hex>`），保持前端实例指纹缓存隔离且不暴露宿主机真实用户目录。
   - **禁用自动升级**：按三端真实底层机制独立持久化并明确说明——Codex 读写 `config.toml` 的 `check_for_update_on_startup = false`；Claude 读写目标本机/WSL `settings.json` 的 `env.DISABLE_AUTOUPDATER = "1"`；Antigravity 存入 Elves 实例偏好并在后台调度中跳过该实例的启动与空闲自动 `agy update`（子进程仍固定带 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 阻止自带弹窗自更新）。开启后均不影响手动升级。
3. **显示模型**（三端统一）：多选菜单按实例管理隐藏名单，底部固定“全部显示”。
4. **缓存与压缩**（紧随显示模型）：三端统一按顺序提供“上下文大小”“自动压缩阈值”“缓存时间”“手动压缩模型”“压缩提示词”，Codex 末尾追加第 6 项“Remote Compaction V2”（开关，开启时将当前自定义 provider 的 `name` 写为 `"OpenAI"`，官方 OpenAI 接入只读默认开启）。
5. **连接与模型推理**（仅 Codex）：依次为“WebSocket”（纯开关；自定义 `model_provider` 直接读写 `supports_websockets` 并同步 Elves 模型目录 `prefer_websockets`，不做上游探测也不限制本地代理地址；官方 OpenAI 接入只读默认开启）、“开放 Ultra 思考深度”“思考摘要”“默认服务档位”。
6. **子智能体与常规设置**：Codex 展示“子智能体”卡片（“子智能体（V2 模式）”开关 + “子智能体并发上限”数字输入，独立写入 `features.multi_agent_v2.enabled` 与 `agents.max_concurrent_threads_per_session`）；Claude 展示“Claude 常规设置”卡片（“离开期间回顾”与“输入建议”）。
7. **记忆**（仅 Codex，对齐 Codex App 交互）：包含“启用记忆功能”（`features.memories`）、“允许从使用工具的聊天中生成记忆”（映射官方 `memories.disable_on_external_context` 反向语义，读取兼容旧键 `no_memories_if_mcp_or_web_search`，写入时清理旧键；上方总开关关闭时自动禁用）、“删除 Codex 记忆”（危险红按钮，经二次确认调用独立 Codex CLI app-server `memory/reset`）。
8. **高级选项**：Codex 包含“任务清单（Todo）”“目标模式”“持久侧边会话”与“压缩本地聊天历史”（开关，写入 `features.local_thread_store_compression`，需当前 Codex 实例特性目录确认支持）；Claude 包含 5 项经目标本机或所属 WSL CLI 核对确认的同步与原生启动选项；Antigravity 包含“持久侧边会话”（与 Codex 共享同一实例偏好键 `persistentSideThreads`，默认关闭，旧版 CLI 未同时宣告 `sessionCapabilities.fork` 与 `_meta.antigravity.systemPrompt.append` 时禁用并说明原因）。

### 本机 API 设置

本机端独立“API 设置”子视图仅面向 Codex 与 Claude 实例开放（Antigravity 不支持 API 模式接入与设置）：进入子视图时，外层设置页顶部主标题原地切换为“API 设置”（桌面端同行右侧显示当前实例品牌图标与名称，760px 及以下窄屏隐藏）并隐藏“按实例管理接入方式、显示模型、缓存压缩、连接推理与高级选项。”说明块；子视图内部不再重复展示标题与副标题，顶部仅保留可返回的面包屑（`← 会话实例 / <实例名> / API 设置`）与底部分割线直接进入表单，返回、保存完成或离开时外层主标题与说明块立即还原。

表单顶部固定提供**名称**（选填）、**API 请求地址**与**API Key**（同行两列等宽，去除两列下方多余说明文字，API Key 带显隐眼睛按钮；Claude 在 API Key 标签右侧提供 `Auth Token` / `API Key` 鉴权方式切换，不提供远端拉取模型按钮）。

下方模型配置区均采用自适应列宽表格且不出现横向滚动条，按后端原生机制区分：**Codex** 展示“模型列表”（拖拽把手与 `Alt+↑/↓` 排序、菜单显示名、实际请求模型内联搜索组合框、上下文窗口、删除图标按钮及“手动添加”按钮，切换实际请求模型时仅在原上下文为空、默认 `1000000` 或等于旧模型已知默认值时自动补填，不覆盖手动值），保存原子写入 `config.toml`、`auth.json`（`OPENAI_API_KEY`）及 `elves-model-catalog.json`；

**Claude** 展示单表合并的“模型映射”（标题下方不显示描述信息；列依次为**模型角色**、**菜单显示名**、**实际请求模型**内联搜索组合框、**支持 1M** 复选框及操作列），前 4 行固定为 `Sonnet`、`Opus`、`Fable`、`Haiku` 原生角色槽位（不可删除，留空自动沿用 `Sonnet` 或首个已填档以确保子 agent 与后台始终可用），右上角“手动添加”可在第 5 行起追加可删除的 `自定义` 行，保存时经目标本机或所属 WSL 用户原子更新 `settings.json` 中的 `env.ANTHROPIC_BASE_URL`、`env.ANTHROPIC_AUTH_TOKEN` 或 `env.ANTHROPIC_API_KEY`（互斥清理另一键）、4 组 `env.ANTHROPIC_DEFAULT_{SONNET,OPUS,FABLE,HAIKU}_MODEL`（勾选 `1M` 时附带 `[1m]` 后缀）与对应 `_NAME`、清理已弃用的 `env.ANTHROPIC_SMALL_FAST_MODEL`，并将全表已填行去重保序写入原生 `modelPicker`（`replaceBuiltInOptions: true`）与 `availableModels`（需 Claude Code v2.1.242+），同时同步去重模型清单至 Elves 实例偏好。

已有的顶层 `model`、`env.ANTHROPIC_MODEL`、`env.ANTHROPIC_DEFAULT_MODEL` 必须与 `modelPicker` 里同一模型的精确 id（含 `[1m]` 后缀）一致：不在新白名单内改为回退模型，仍在白名单内但后缀不一致则对齐到 `modelPicker` 的写法（本地与 WSL 两条写入路径一致）；

否则 Claude CLI 会把不一致的那个当作额外的 Custom 模型再返回一行，“显示模型”里出现同一个模型两次。有未保存改动点击返回或取消时弹出“放弃本次修改？”确认；Codex 与 Claude 保存后均立即失效模型缓存并刷新主页，Claude 另须失效启动会话用的 SDK 目录缓存，保存前已开始的探测与已启动的 CLI 进程目录不得再写回实例共享目录（已在运行的会话进程沿用其启动时的目录，重新启动后使用新配置）。

## 实例模型与压缩

Claude 的离开期间回顾移入该实例的常规配置，继续保留已有回顾；输入建议使用原生设置，CLI 不支持的选项禁用并说明原因。三端实例的“缓存与压缩 → 自动压缩阈值”统一采用百分比输入（范围 `50～98%`，未配置时输入框保持留空并显示 `95%` 占位符，留空时三端均默认按 `95%` 处理），且**输入框左侧不展示任何预览信息**（仅 Antigravity 低版本只读无输入框时右侧展示只读状态）：Codex 按实例保存在 Elves 偏好中，新建/恢复主会话及侧边会话时按所选模型实际上下文窗口结合所设百分比（未填且 `config.toml` 无手写静态 `model_auto_compact_token_limit` 时默认 `95%`）动态换算并传入原生 `model_auto_compact_token_limit`（自动触发压缩而非轮末；

保存或清除时同步移除 `config.toml` 中旧静态 `model_auto_compact_token_limit` 覆盖）；Claude 直接读写所选本机或 WSL 实例原生 `settings.json` 中的 `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`（移除旧 `--autocompact` 窗口参数及旧“自动压缩窗口”设置；

在启动目标本机或所属 WSL Claude CLI 时于环境及用户/项目 `settings(.local).json` 均未显式配置的前提下默认注入 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=95`）；Antigravity 按实例保存在 Elves 偏好中，要求目标实例 `agy` 版本达到 `1.5.15` 及以上（低版本或版本无法核对时禁用并说明原因）：已设置“上下文大小”时按 `floor(上下文大小 × 压缩比例 / 100)`（未填比例默认 `95%`，如 `600,000 × 95% = 570,000`）换算为精确 Token 数并经官方环境变量 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 传入 `agy acp`；

未设置“上下文大小”时经同一环境变量传入百分比（未填默认 `95%`）。保存 Antigravity 的上下文大小或自动压缩阈值后，立即广播更新已打开会话的上下文进度环，并关闭该实例空闲中的 `agy acp` 进程使下一轮按新阈值启动。

“会话实例”页不再提供“实例默认值（默认模型与默认思考深度）”配置，也不再通过实例设置改写原生 `model` / `model_reasoning_effort` 或叠加 Elves 默认模型/深度偏好；新会话模型与思考深度由输入区按实例自动记住并跨端共享，首次未记忆时沿用引擎原生默认。Codex 的 Ultra 默认关闭，只有对应实例显式开启且原生模型支持时才可选择；关闭时同时过滤目录、新会话默认值和显式提交，不能仅隐藏前端选项。该开关是远程服务偏好，不向 Codex 原生配置添加私有键。

“会话实例 → 缓存与压缩”在全部会话实例（Codex、Claude、Antigravity）中统一按顺序提供“上下文大小”“自动压缩阈值”“缓存时间”“手动压缩模型”“压缩提示词”五项，对应 CLI 不支持的项目右侧统一展示只读文字“不支持”（有替代建议或异常原因时附加说明）：

- **上下文大小**：三端均支持配置，输入框右侧展示 `TK` 单位；三端统一只读取各自配置文件/偏好中已设置的合法覆写值并回显在输入框中，未配置时输入框一律留空（仅显示 `原生默认` 占位符），左侧统一展示 `原生默认（随模型）`（不从模型目录猜测单一模型窗口）。
  Codex 直接读写所选实例原生 `config.toml` 的 `model_context_window`（`32,000～10,000,000` Token，留空跟随各模型默认，并与下方百分比自动压缩阈值在运行时按会话所选模型动态联动换算）；Claude 直接读写所选 WSL 实例原生 `settings.json` 的 `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW`（`100,000～10,000,000` Token，留空恢复原生默认，支持兼容解析既有 `k/m` 缩写）；

  Antigravity 按实例保存在 Elves 偏好中（对齐 Claude：`100,000～10,000,000` Token，留空恢复原生默认，要求 `agy >= 1.5.15`），结合下方压缩比例（未填默认 `95%`）换算为精确 Token 数传入 `AGY_CLI_AUTO_COMPACT_OVERRIDE`，并在会话编辑区上下文圆圈及会话指标中按 `min(设置值, 模型原生窗口)` 显示（例如设 `600,000` 时 1M 模型显示 `600k`，200k 模型仍显示 `200k`）。
- **缓存时间**：Claude 直接读写所选 WSL 实例原生 `settings.json` 的 `env.CLAUDE_CODE_PROMPT_CACHE_TTL`（可选“使用原生默认”“5 分钟”“1 小时”，保存与清除时同步清理顶层 `promptCacheTtl` 避免旧值遮蔽）；Codex 与 Antigravity 原生均不支持自定义提示词缓存有效期，展示只读“不支持”。
- **手动压缩模型**：按所选实例保存在 Elves 偏好中，提供独立总开关（默认关闭，避免默认就生效；关闭时禁用模型与策略控件且不切换模型，同时保留已保存的模型与策略），右侧按 `[模型 Select] [策略菜单按钮] [开关]` 排列（手机端开关置于首行右侧，模型与策略占满次行）。
  未设置过时，模型默认“跟随会话模型”、策略默认“缓存失效使用”；可选该实例完整模型目录中的任意模型，策略菜单按顺序提供“缓存失效使用”（无有效缓存时切换，排第一位）与“默认使用”（手动压缩时始终切换）。

  开关、模型和策略三者独立保存，已显式设置过的策略不得因改选“跟随会话模型”或关闭开关而被重置。手动压缩模型仅在总开关开启且用户主动触发手动压缩时生效，执行中自动压缩不干预（执行中点击手动压缩仍按既有队列等待本轮结束后再判定执行）：策略为“默认使用”时每次手动压缩均临时切换手动压缩模型；策略为“缓存失效使用”时复用会话现有缓存倒计时，仅在当前模型缓存已过期、已切换模型或无有效缓存时临时切换手动压缩模型，缓存有效时直接沿用当前模型复用热缓存。

  三端均采用“压缩前切换至手动压缩模型 → 触发原生压缩 → 压缩结束/失败/中断或重连时自动切回原会话模型”的闭环（Codex 通过空闲态 `thread/unsubscribe` 与 `thread/resume` 切换，临时侧边会话不可重载故沿用原模型；Claude 通过 `claude_sdk` `set_model` 切换；Antigravity 通过官方 ACP `session/set_config_option("model", ...)` 与 `/compact` 切换并正式解锁手动压缩能力），切模型期间不覆盖界面显示的原会话模型。
- **压缩提示词**：支持自定义压缩提示词的实例（Codex）点击“压缩提示词”行的“设置”打开弹窗，不在页面内编辑；不支持自定义压缩提示词的实例（Claude、Antigravity）不显示“设置”按钮，右侧改为只读文字“不支持”。弹窗显示该实例已保存的自定义提示词；未自定义时显示服务端返回的默认文本，已有自定义时可展开查看默认文本。“恢复默认”只修改弹窗草稿，“保存”才写入或移除覆盖；取消不写入。提示词限制为 1～20000 个字符，保存核对打开弹窗时的实例及配置版本，失败留在弹窗并保留草稿。

Codex 写入该实例原生 `compact_prompt`；未配置时由独立 Harness 在新建、恢复及侧边会话入口应用旧管理器的默认提示词，唯一源为 `crates/elves-core/assets/default-compaction-prompt.md`。已有原生自定义提示词和提示词文件优先，正在加载的会话不强行重启。Claude 与 Antigravity 均不支持自定义压缩提示词，手动压缩直接执行原生 `/compact` 且不附带自定义提示词。

手动压缩模型按实例独立保存，不借用旧管理器或本地代理的全局压缩模型；未接入执行适配器的只读实例（如未接入的 WSL Codex 实例）仍只读展示。旧 `models` 设置接口保留兼容，主导航不再提供独立“模型与思考”页面。模型目录读取失败时仍展示其他已支持设置，模型写入必须等待同一实例目录恢复。

模型目录相关设置（显示模型、Ultra 开关、默认服务档位）保存确认后同步撤销所选实例的持久目录缓存，并刷新当前实例的目录；关闭设置窗口不取消该刷新，更换授权后不得刷新其他授权的数据。关闭 Ultra 时同时清除尚未提交的 Ultra 选择，其他显式等级及已有会话的原生思考深度保持原值。

所有已接入模型目录的会话实例（Codex、Claude、Antigravity）的“会话实例”页统一提供“显示模型”多选菜单：缺省显示同一实例原生返回的全部模型，可以逐项隐藏并用底部固定“全部显示”恢复。

名单按实际实例保存到 Harness，同一服务的各客户端共用；新出现的模型默认显示。设置页始终保留完整目录，隐藏项仍可重新开启；目录暂不可用时仍允许恢复全部显示，新增隐藏项须属于当前目录。

同一个模型只列一次：Claude 处于 API 模式且已保存 Elves 模型清单时，原生目录里只差 `[1m]` 后缀、对应同一条已保存模型的多行合并为一行（保留 modelPicker 对应的原生 id，被合并的 id 记入 `equivalentModels`，仍以裸 id 运行的已有会话据此对应该行；发送时的精确校验仍使用原生目录）；账号登录模式下 `Sonnet` 与 `Sonnet[1m]` 是不同选择，不合并。

隐藏只影响会话输入区、会话命名及定时任务的选择列表。已有会话、已记住的新会话选择及已有命名任务继续保留当前模型；已隐藏的当前模型在选择器中标为只读。完整目录与模型能力继续用于判断当前模型及思考深度，隐藏不能清除能力或改写原生模型配置。展示标记随完整目录缓存，偏好保存和跨端通知后撤销旧目录缓存，迟到响应不能恢复旧的可选模型。

### Gemini 思考深度

代理及实例能力表共用 Gemini 思考深度能力表。Gemini 4 Neon、Hydrogen（含供应商前缀、快照及 `-xhigh` 后缀）提供 `low`、`medium`、`high`、`xhigh`，选择 `xhigh` 后出站请求必须保留 `xhigh`，不能降成 `high`。Gemini 4 Carbon、Argon 及未确认支持 `xhigh` 的型号仍最高为 `high`；Gemini 3 系列沿用各自能力。Gemini 4 不展示 `minimal`，历史请求中的过低或过高等级按目标模型支持范围处理。

## 实例额外配置

“会话实例”页已废弃“原生配置诊断”区块（移除旧 `js_repl`、旧 `personality` 及 Claude 逐模型 `effortLevel` 只读诊断项），并移除 Codex 的 Chronicle 实验功能与实验性上下文管理；保留“压缩本地聊天历史”（`features.local_thread_store_compression`）置于 Codex“高级选项”，保留“子智能体并发上限”置于“子智能体”卡片，Codex 的“思考摘要”及“默认服务档位”归入“连接与模型推理”卡片；默认服务档位与当前会话输入区的 Fast 选择分别按实例默认值、会话实际配置解释。

服务档位只有标准、优先（Fast）和 Flex 三种展示；已有原生 `fast` 兼容值按优先档位显示，读取或保存其他设置时不自动改写该值，避免同一优先档位出现两个设置口径。

Claude 的“会话实例 → 高级选项”提供同步 Claude.ai Skills、同步 Claude.ai 插件、禁用内置 Skills、跳过绕过权限确认及跟随模型参数切换。跳过确认只调整原生启动提示，不更改默认权限模式。字段是否可写必须由所属发行版、用户和可执行文件的 CLI 配置校验确认，不根据其他实例或固定版本号开放。

额外项由服务端固定登记的原生键、类型、范围及可选值生成，不提供任意 TOML、JSON、环境变量或命令编辑器。Codex“压缩本地聊天历史”先读取所选实例独立原生引擎的特性目录；已移除、已弃用、未知或读取失败时禁用写入，服务端同样拒绝提交。Claude 使用同一 WSL 用户 Home 登录环境下 CLI 的 `doctor` 和临时命令行设置覆盖核对字段类型，不生成模型请求、不修改用户配置，也不向网页返回诊断原文。

布尔项及枚举项提供“使用原生默认”（其中 Codex 开关类项按确认稿采用拨动开关）；数字项留空恢复原生默认，仅接受定义范围内的安全整数。浏览器把非法数字表现为空输入时不能清除已有配置。删除覆盖只移除对应键。数字输入复用既有 PC 100px、手机 82px 的容器，不增加导航层级或改变页面断点。

所有新增写入沿用原配置版本、设备写权限和 WSL 原子保存检查；更新事件通知同一 Harness的各客户端。控件同时绑定编辑时的实例与配置记录，切换实例、重新读取或控件移除后，迟到的选择及数字失焦不能借用新实例或新版本保存。

## 钩子、Skills 与 MCP

Codex 的 Skills、钩子列表经独立 app-server 获取；Claude 的 Skills 经所属实例原生配置与 CLI 获取，钩子列表读取该实例的用户级原生配置，均不依赖 Codex App。

Codex 支持原生 Skill 单项启停及钩子总开关；Claude 支持通过所属实例用户级 `settings.json` 的 `skillOverrides` 管理原生 Skill 的单项开关及钩子总开关。

Claude Skill 的“关闭”写入对应名称的 `"off"` 覆盖项；“开启”删除该覆盖项，恢复原生缺省 `"on"`，不写入多余的显式 `"on"`。读取时保留原生的 `"on"`、`"name-only"`、`"user-invocable-only"` 和 `"off"` 四种状态，界面二态开关只把 `"off"` 展示为关闭；插件 Skill 不受 `skillOverrides` 控制，显示为只读并由插件管理。

项目 Skill、组织策略和其他原生策略保持原生管理，不自动信任新钩子或内容已变化的钩子。扩展列表不向网页传递 MCP 环境变量、Header、原始命令或 Hook 提示词。

### 受管钩子

Elves 统一受管钩子（`elves-*`）遵循以下生命周期与命名约定：内置受管钩子键名统一采用全小写连字符 `kebab-case`（`[a-z0-9-]`），以 `elves-` 开头，**优先使用简短钩子名称**，严禁包含下划线 `_`、大写字母、`harness` 词段与 `agy` 等缩写；**整条钩子名最多只允许 4 个 `-` 连接符**（`1..=4` 个 `-`，禁止空段），且**除 `elves-<codex|claude|antigravity>-`（实例专属）或 `elves-`（跨实例通用）前缀外，功能后缀长度不得超出 20 个字符**（`1..=20`）——实例专属钩子固定为 `elves-<codex|claude|antigravity>-<简短功能名>`（首期为 `elves-antigravity-cmd-timeout`，共 3 个 `-`、后缀 11 字符），跨实例通用钩子固定为 `elves-<简短功能名>`（第二段避开保留实例全称；

该命名同时 100% 原生兼容 Antigravity `hooks.json` 顶层键、Codex `config.toml` `[hooks.state.<key>]` TOML 裸键及 `hooks/list` `key`、Claude `settings.json` 事件规则下的受管脚本文件名）。

受管脚本按 `<实例 Home>/.elves/hooks/<backend>/<hook-name>.<ext>` 自包含落盘，仅经标准输入/输出处理 JSON，不依赖 Elves 后台服务在线或本地回环端口；配置文件中的命令内置存在性短路包装（脚本或二进制缺失时立即输出 `{}` 并以退出码 `0` 放行，避免孤儿 Hook 阻塞外部裸跑 CLI）：WSL 实例落盘 `.py` 并由 `test -f ... && python3 ... || printf '{}'` 执行；

Windows 与 macOS 本机 `antigravity:local` 实例落盘本机受管脚本（Windows 为无双引号 `pushd` 包装的 `.cmd`，macOS 为 `/bin/sh` 包装的 `.sh`），内部统一经 `resolve_callback_executable` 调用原生回调入口（Windows 优先同目录无窗口轻量回调器 `elves-callback.exe`、Debug 版 `elves-callback-debug.exe`、冷启约 `14ms`，缺失回退 `elves.exe`；

macOS 调用 `Elves.app/Contents/MacOS/elves`；双端均零 Python 外部依赖）。**受管脚本与钩子条目只在用户于设置页手动安装后写入**：全部 Antigravity 实例（Windows / macOS 本机与 WSL）由 Elves 派生 `agy acp` 时统一注入官方进程级环境变量 `AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS=90`，v3 起不再默认自动向全局 `~/.gemini/config/hooks.json` 写入钩子（避免 Windows 外部终端独立运行 `agy.exe` 引发控制台闪窗、macOS 未装 Xcode CLT 时触发 `/usr/bin/python3` 系统弹窗，以及 `PreToolUse` 改写参数的提示横幅混入工具输出），并对 v1 / v2 历史自动注入条目执行一次性静默清理、100% 保留用户自有钩子。

受管钩子台账保存于 `<state_dir>/managed-hooks.json`（Debug 版与正式版物理隔离），Windows 宿主机操作真实 WSL UNC 路径时经 `harness-exec` 的 WSL 常驻脚本池在目标 WSL `(distribution, user)` 用户上下文内原子写入（保留原文件 `st_mode & 0o7777`、BOM 与换行风格，避免 UNC 建出 `root` 属主文件）。

首期 `elves-antigravity-cmd-timeout` 在 `PreToolUse` 的非守护 `run_command`（`IsDaemon != true`）未显式提供正数 `NotificationTimeoutSeconds` 时默认注入 `90` 秒超时唤醒（不覆盖显式传参与守护命令）；手动安装后的条目由后续启动继续维护并平滑升级，若原 `hooks.json` 存在 JSON 语法损坏或非对象根结构则严禁覆盖或清空并如实报告解析错误，保留用户既有 `enabled: false` 与其他同名自定义钩子。

「设置 → 扩展 → 钩子」对受管钩子标识「Elves 受管钩子」，已安装态同时提供「卸载」按钮与独立启停开关（「卸载」在左、开关在右），卸载后记录 `userRemoved: true`（后续重启不再自动重装）并保留“未安装 + 「安装」按钮”占位条目供随时重装（只读访问禁用写操作）；手动安装、启停或卸载写盘成功后同步将该实例存量共享宿主标记为 `Draining`（不强杀运行中会话）使新轮次立即加载最新 `hooks.json`。

Windows 安装包覆盖升级保留受管钩子并平滑更新脚本版本，仅在真正卸载（`Elves.nsi` 的 `Section "Uninstall"`）时调用 `"$INSTDIR\elves.exe" --uninstall-managed-hooks`（复用 `ELVES_USER_PROFILE` 还原普通用户台账）自动清理全部已登记受管钩子键（校验 `.elves/hooks/` 归属，不触碰用户自建钩子与 `~/.elves` 数据）及受管脚本目录，离线或已卸载 WSL 发行版仅记录提示不阻塞卸载。

### 扩展搜索与 Skills 管理

Skills 与 MCP 列表顶部均提供本地搜索框，宽度统一为 `240px`，窄屏按可用空间收缩；Skills 按名称、标识和说明筛选，MCP 按服务名、传输类型及（本机端）目标预览筛选。搜索框有内容时持续显示清除按钮，点击后清空条件、恢复完整列表并保持搜索框焦点；按钮悬停使用可点击手势。搜索只过滤当前已读取的列表，不改变实例配置或开关状态。

「设置 → 扩展 → Skills」采用与 MCP 一致的**跨实例统一管理矩阵**（独立端点 `POST /api/settings/skills`，与 `harness.db` 隔离，**以本机 `~/.agents/skills/<id>/` 作为唯一权威源目录**保存全部 Skill 实体，各已安装且 `ready` 实例的用户级 Skills 目录作为活态启停状态、目录修订号与未纳管副本发现的真源，不含未接入的 WSL Codex；

旧版本遗留在 `<state_dir>/skills/` 的副本首次读取时自动无损迁入 `~/.agents/skills/` 且不覆盖同名已有目录）：
- **统一视觉与交互**：与 MCP 页共用 `extension-matrix-model.js` 方案 B+ 固定 `48px` 表头（常驻零文字环境图标分组条、`≤ 3` 宽桌面带名称、`≥ 4` 及窄桌面 `< 680px` / `≤ 960px` 自动切纯图标、手机端 `≤ 760px` 纯图标环境分组胶囊）及零位移固定状态槽（发现角标、目录冲突、远程脱敏与只读提示均 0px 挤压）；
  Skill 与 MCP 列表及导入弹窗中名称右侧标签与名称行高（`18px`）保持严格等高并均衡上下留白，确保带标签与无标签行高度一致。因设置操作完成后按钮、勾选框、计数与列表已即时展示结果，Skills 设置页（单项/批量启停、添加、编辑保存、导入、删除）正常完成时不再弹出信息通知，仅在写入/同步/读取失败或发生外部目录冲突时保留异常通知。
- **单一源目录 + 直读配置启停与软链接同步**：全部 Skill 唯一实体保存在 `~/.agents/skills/<id>/`，各实例无论是否直接读取 `.agents/skills` 均支持独立开关，绝不锁定控件：
  - **原生直读 `~/.agents/skills/` 的实例**：本机 Codex 直接扫描 `~/.agents/skills/` 并通过 `<codex_home>/config.toml` 的 `[[skills.config]]` 独立启停（按官方「最后一条匹配项生效」语义解析 `path`/`name` 与外部链接真实路径，不再向 `<codex_home>/skills/` 建冗余 Junction，关闭时对历史独立副本同步写禁用项而不误删用户文件）；

    本机 Antigravity 直接扫描 `~/.agents/skills/` 并通过 `~/.gemini/config/skills.json` 顶层 `exclude` 数组（按目录名匹配）独立启停（无损保留已有 `entries`/`inherits` 等字段，并同步作用于 Elves 本地 `/` 菜单扫描与共享宿主指纹）；针对 Windows 本机 `antigravity:local` 下 `~/.agents/skills/` 中外部 **NTFS Directory Junction**（精确识别重解析点标签 `IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003`，放过普通目录与标准符号链接 `0xA000000C`，严禁注入 `GODEBUG=winsymlink=0`），通过逐跳 `read_link`（上限 16 跳防环，停在首个非重解析点实体目录且不调用 `canonicalize` 以保留如 `active_version_dir` 的版本切换联接）与独立托管清单 `<state_dir>/antigravity-junction-skills.json`，将已启用的有效外部 Junction 真实父目录按官方标准字段 `entries`（`{"path", "include_only"}`）自动归并桥接到 `skills.json`（不添加私有字段、不重复写入也不接管已覆盖该路径的用户手工条目、完整保留 `inherits`/手工 `entries`/BOM/换行）；

    关闭外部异名联接时同时写入顶层 `exclude` 并移出托管 `entries`，全局删除/外部卸载/断链/目标切换时自动收回且 `include_only` 变空即整条移除；上述同步在 Skill 管理写操作与本机 Antigravity 宿主准备及指纹计算前以幂等快速对账触发（无差异零写盘、对账异常仅记诊断并放行不阻塞会话，只读查询与远程只读访问严格只读）；

    若 WSL 用户的 `~/.agents/skills` 已共享宿主机源目录（如 `~/.agents -> /mnt/c/.../.agents`），WSL Antigravity 同步识别并通过 WSL `~/.gemini/config/skills.json` 顶层 `exclude` 独立启停。新建 Skill 时未勾选上述直读实例会自动写入对应禁用配置。
  - **目录软链接实例**：本机 Claude（`<claude_home>/skills/<id>`）通过纯 Win32 **NTFS Directory Junction**（免管理员权限与开发者模式）链接到 `~/.agents/skills/<id>`，启用时自动清理 `settings.json` `skillOverrides` 残留禁用项，取消勾选仅移除链接（不删除源文件）；
    WSL Claude 与未共享 `.agents` 的独立 WSL Antigravity 共用单一 `wsl_skill_store.py` 在目标 WSL 内创建指向宿主机 `/mnt/<drive>/.../.agents/skills/<id>` 的 Linux 软链接，取消勾选仅 `unlink` 软链接本身。
  - **导入、编辑与删除保护**：外部链接型 Skill（如 `~/.agents/skills/` 中指向外部工具目录的链接）删除时仅移除该链接本身、绝不删外部目标目录；从实例导入未纳管独立副本后自动汇入 `~/.agents/skills/`，对直读实例清理旧副本、对链接实例收敛为软链接；编辑只更新 `~/.agents/skills/<id>/SKILL.md` 即跨端实时生效；
    删除 Skill 时同步清理各实例链接及 `config.toml` / `skills.json` 残留禁用项。写入完成后失效后端技能缓存并广播独立 `remote/settingsChanged(kind:"skills")` 刷新输入区 `/` Skill 目录，不触发无关模型重探。
- **跨实例并发启停与多实例同步**：单格开关切换按实例独立调度——不同实例（含本机与各 WSL）完全并发执行、互不等待，同一实例内按序衔接最新目录修订号避免假冲突；行级更多菜单「在全部实例开启」/「从全部实例关闭」经 `POST /api/settings/skills` `action: "toggleBatch"` 在单次请求内跨实例并发写入并只触发一次缓存补丁与目录刷新；
  新建/编辑（`upsert`）、删除（`delete`）与从实例导入（`import` 导出及按实例收敛）的多实例同步均跨实例并发执行；后端以源目录读写锁（`upsert`/`import`/`delete` 持写锁，`toggle`/`toggleBatch` 持读锁）+ 实例级互斥锁保障并发安全，并以单调递增 `snapshotSeq` 防止迟到响应回滚最新状态。
- **本机与远程安全边界**：Elves 本机可写端（`capabilities.desktopSkillsManagement: true`）开放新建、编辑（无损保留原 frontmatter 未知键与附带文件）、从实例导入并转为软链接、查看唯一源路径/`SKILL.md`/文件清单/各实例链接状态、行级更多菜单一键「在全部实例开启」/「从全部实例关闭」（均仅作用于当前在线且未处于目标状态的实例，全开或全关时对应菜单项置灰）及删除；
  远程网页、PWA 与 Android 经服务端硬脱敏，剥离本机路径、`SKILL.md` 源码与未纳管发现项，仅允许查看已纳管列表与切换开关；只读访问锁定全部写控件；项目、插件与组织策略 Skill 保持原生 CLI 管理。

### MCP 管理

「设置 → 扩展 → MCP」采用**跨实例统一管理矩阵**（独立端点 `POST /api/settings/mcp`，与 `harness.db` 隔离的本机统一仓库 `<state_dir>/mcp-registry.json` 保存规范定义，各已安装且 `ready` 实例的用户级原生配置文件作为活态启停状态、修订号与未纳管发现的唯一真源，不含未接入的 WSL Codex）：
- **固定 `48px` 表头（方案 B+）**：顶层环境图标分组条（Windows / Ubuntu / Debian / 通用 WSL 企鹅图形，**零文字**，不出现“本机”“Ubuntu”等文字；通用 WSL 企鹅优先展示与 Open in 同源的原生 `wsl.exe` 图标并保持中性底色不染蓝，缺省回退中性色企鹅矢量）默认常驻且配组间竖分隔线，骨架屏结构完全同构，确保任意实例数下表头高度恒定 `48px` 不跳动；
  宽桌面且实例数 `≤ 3` 时列头单行展示 `[品牌图标 + 实例名 + 计数]`，`≥ 4` 多实例及窄桌面（卡片宽 `< 680px` / 视口 `≤ 960px`）自动切为纯图标 `[品牌图标 + 计数]`（`58px` 紧凑列宽），手机端（`≤ 760px`）卡片胶囊同样按环境图标分组且仅显示 `[勾选框 + 品牌图标]` 不显示实例名称；完整名称、发行版与路径经 350ms 悬停气泡与无障碍标签提供。
- **零位移状态承载**：严禁在标题与工具栏之间动态插入提示横幅或撑宽按钮；发现未导入项（右上角绝对定位悬浮角标 + 底部状态槽）、外部修改冲突（标题旁静态徽章 + 冲突行圆点 + 底部状态槽紧邻 `重新读取`）、远程脱敏与只读提示均承载于既有固定槽位，切态 0px 挤压。
- **三端同步与无损映射**：所有实例共用统一仓库的唯一一份 MCP 配置，不允许各实例保留独立差异配置。勾选某实例即按目标原生格式同步写入用户级配置（Codex 经 `toml_edit` 写入 `~/.codex/config.toml` `[mcp_servers.<id>]` 并保留注释/CRLF/BOM/未知扩展键；Claude 持 `.claude.json.lock` 目录锁写入 `~/.claude.json` 或 `$CLAUDE_CONFIG_DIR/.claude.json` 顶层 `mcpServers.<id>`；

  Antigravity 写入 `~/.gemini/config/mcp_config.json` `mcpServers.<id>` 并使用原生 `serverUrl` 与保留未知键）；取消勾选从该实例原生配置文件移除并保留在 Elves 统一列表；WSL Claude 与 WSL Antigravity 共用单一用户内原子写入辅助进程保留 Linux 权限。

  编辑已存在项时自动同步更新该项当前已勾选且在线的实例（离线实例跳过并在回执中明示）；跨系统适配由程序自动处理，不要求用户手动填写「WSL 覆盖命令」：投影至 WSL 时自动剥离跨平台 `cmd /c <tool>` 包装并转换盘符路径参数，Windows `.exe` / `.cmd` / `.bat` / `.ps1` 自动经 WSL 互操作（`/mnt/<盘符>/...` 或 `/mnt/c/Windows/System32/cmd.exe /d /c call` / `powershell.exe`）执行并自动补齐 `WSLENV` 转发环境变量与转换 `cwd`；

  反向同步到 Windows 时自动将 `/mnt/<盘符>/...` 与 `cmd.exe /d /c call` 还原为原生 Windows 路径。底栏角标与「从实例导入」弹窗仅发现尚未纳管的新 MCP（已纳管项的跨端差异不再常驻主界面打扰，仅在主动打开「编辑配置」或「查看原生配置映射」时展示差异明细，且原生映射弹窗支持一键同步覆盖全部已开启的在线实例）；
  比对层自动归一 Windows 侧 `cmd /c <可移植工具>` 与裸命令写法并跳过 Codex App `node_repl` 动态管道变量避免伪差异。当未纳管新 MCP 在多个在线实例中存在不同配置或凭据时，导入弹窗提供互斥来源单选（附脱敏凭据版本标识，零明文泄露），导入所选来源后同步覆盖其他已开启该 MCP 的在线实例。
- **跨实例并发启停与多实例同步**：与 Skills 矩阵共用 `extension-matrix-model.js`、`extension-settings-shell.js` 与 `extension-modals-common.js` 并发调度、矩阵外壳与弹窗实现——单格开关跨实例并发执行、同实例内按序衔接最新配置修订号防假 409；行级更多菜单同时提供一键「在全部实例开启」与「从全部实例关闭」（仅作用于当前在线且未处于目标状态的实例，全开或全关时对应菜单项置灰），经 `POST /api/settings/mcp` `action: "toggleBatch"` 单次并发写入并只触发一次缓存补丁与刷新；
  编辑/新建（`upsert`）、删除（`delete`）、导入覆盖（`import` 按实例分组并发）与原生映射一键同步（`sync`）均跨实例并发执行，后端以仓库读写锁 + 实例级互斥锁 + 单调递增 `snapshotSeq` 保障并发安全与状态不回滚。
  与 Skills 设置页一致，因写操作完成后按钮、勾选框、计数与列表已即时反映最新结果，MCP 设置页正常完成（单项/批量启停、添加、编辑保存、导入、同步、删除）不再弹出信息通知，仅在写入/读取失败、部分实例同步失败或发生外部配置冲突时保留异常通知（预览弹窗内手动复制仍保留轻提示）。
- **本机与远程安全边界**：Elves 本机可写端（`capabilities.desktopMcpManagement: true`）开放新增、编辑、从实例导入、查看三端真实 Codec 原生映射、行级一键「在全部实例开启」/「从全部实例关闭」及删除；远程网页、PWA 与 Android 经服务端硬脱敏，绝不传输命令、参数、URL 凭据、`env`、`headers`、原生路径或未纳管发现项，隐藏导入、新增、覆盖提示与操作列，仅允许查看矩阵与切换已纳管实例开关；
  只读访问锁定全部写控件；前端统一 MCP 仅做按授权隔离的内存热缓存，严禁将含凭据的配置写入浏览器持久缓存。

### 原生配置写入边界

原生配置只修改明确支持的字段，并保留其他配置、注释、BOM、换行格式及文件权限。每次保存核对文件版本和设备写权限；WSL JSON 写入在所属用户内原子替换。缺少原生显式开关值时显示继承状态，不能伪装为关闭。保存回执不一致或结果未知时保留已确认值、禁用继续写入并要求重新读取，不自动重发。切换实例、关闭设置或更换授权后，旧读取不得更新当前页面。未接入的 Codex WSL 实例只允许查看原生常规配置，不借用本机实例执行。

## 会话权限菜单

Codex 和 Claude 的会话权限入口只显示权限图标和当前模式，不显示右侧下拉箭头；点击仍打开原权限菜单，其他 Select 控件的箭头保持不变。权限菜单的标题、选项、说明、链接、图标及选中样式遵循[统一菜单组件](components.md#统一菜单组件)。

Codex 的“应如何批准 Codex 操作？”与“了解更多”在顶部同一行显示，底部不再重复出现；窄屏或大字号下不换行，优先完整保留帮助入口，标题过长时省略并保留完整文字提示。

Claude 不显示“模式”标题，权限说明及待生效原因均位于选项列表顶部，底部不重复显示；其他 Select 弹层继续沿用原定位。

Claude 与 Antigravity 仅在存在对应的权限切换记录、该记录仍处于等待状态且原生权限尚未达到目标模式时显示待生效说明。仅凭选择值与原生值不同不显示；原生权限已经等于目标模式时，即使仍有旧等待记录也不显示。

说明分别标明已选择的目标权限和当前原生权限，并保留原生返回的具体等待原因；其他情况只显示常规的“绕过权限”或“无限制模式”支持说明。其中 Antigravity 运行中切入或切出无限制模式（方案 A）不中断当前轮次：桌面端权限入口按钮同行附带 `· 待生效` 后缀（窄屏 `<= 760px` 仍折叠为 `28×36px` 纯图标不挤压同行控件），菜单顶部与悬停/Toast 提示统一以“本轮结束后自动生效。”收尾，本轮结束后自动释放旧宿主并转正生效；空闲切换时立即释放旧连接生效，不标待生效。
