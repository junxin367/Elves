# Windows 本机工作区

Elves 是 Windows x64 桌面程序，需要 Microsoft Edge WebView2 Runtime。安装包只部署一个 `elves.exe` 及卸载程序，桌面和开始菜单只提供“Elves”。同一程序内置 Harness 后台，不需要单独安装管理器、启动器或工具程序。

## 启动与本机工作区

启动 Elves 后，客户端自动启动本机 Harness，并直接打开工作区。客户端不读取或恢复远程地址，不显示连接页，不要求访问密钥，也不自动开启远程会话。只有本机初始化失败时才显示实际原因和“重试”。

Harness 本机工作区默认只监听 `127.0.0.1:45223`，与网页远程入口的默认端口 `45222` 分开。客户端通过本机私有管理接口取得 30 秒有效的一次性证明，原生端完成授权并写入仅供本机使用的 HttpOnly Cookie；证明和 Cookie 不进入 URL 或网页脚本。该身份不加入远程设备列表，远程会话关闭、只读、换密钥、登录锁定和撤销设备均不影响 Elves。

当前已启用供应商打开“启用本地代理”且“随 Elves 启动”开关开启后，Elves 启动独立的 `--proxy-service` 子进程，默认监听 `45221`；代理管理器也可以单独启动同一服务。关闭该开关时不自动拉起代理，但不改变供应商是否走代理。Harness 只负责本机工作区和会话执行，不持有代理监视器；管理器或 Harness 退出也不回收已运行的代理。保存启动或供应商开关后运行中的代理会同步状态；远程会话开关不控制代理。启动失败在代理管理器的本地代理页显示原因。固定工具内嵌客户端，按 SHA-256 校验后释放到用户状态目录，安装目录不另放工具程序。

## 工作区与设置

从左侧[主导航](../core/product-behavior.md#统一左侧主导航)进入会话、定时任务或远程会话；渠道管理、本地代理与上下文压缩位于独立的“Elves 代理管理器”窗口。底部“设置”直接打开设置页；[设置规范](../core/product-behavior.md#远程设置分类与实例配置)区分本机外观与同一 Harness 共享的设置。

文件、变更和关联会话可在[右侧标签面板](../sessions/workspace-tools-and-side-sessions.md#菜单入口与页面层级)打开；独立会话窗口与文件预览窗口共用主窗口的 WebView2 Environment 和本机授权，关闭窗口只关闭自身。需要启动宿主机应用时使用[本机 Open in](../core/product-behavior.md#open-in-的应用识别与前台显示)。

## 原生窗口与生命周期

原生顶栏高 36 个逻辑像素，随 DPI 缩放，背景、文字及分隔线跟随工作区实际颜色。主窗口、独立会话窗口、独立文件预览窗口及独立代理管理器窗口均支持拖动、缩放、最小化、最大化和还原，窗口恢复规则遵循[Elves Windows 客户端窗口恢复](../core/product-behavior.md#elves-windows-客户端窗口恢复)。主窗口关闭收进托盘，再次启动或点击托盘唤回原窗口。托盘提供打开、打开代理管理器、检查更新和退出，不再提供最小化到托盘、最大化/还原、刷新页面和连接设置。桌面窗口 WebView2 加速键遵循[页面刷新快捷键约定](../core/product-behavior.md#页面刷新快捷键与事件流降级)，统一拦截非纯 `Ctrl+F5` 的 `F5` 刷新并仅开放纯 `Ctrl+F5`。

## 自动更新

Windows 独立客户端自动从 GitHub（`https://github.com/junxin367/Elves/releases/latest`）公开正式发行版检测新版本（排除草稿、预发布与 Android 独立标签，严格校验项目域名白名单、`Elves-<version>-windows-x64-setup.exe` 文件名、体积上限 `256 MiB`、SHA-256 摘要及 PE `MZ` 头）。支持 PC 端按 `(version, build)` 二元组判定同版本热修更新：桌面构建号维护于 `apps/elves/build-number.txt`（随同版本补丁递增，换新 SemVer 归 `1`），发布工作流同步写入 `latest.json`（含 `buildNumber` 与强制绑定的 `installerSha256` 防止发布中途窗口错配）；当 `remote.version == current.version && remote.build > current.build` 时同样触发更新，本地缓存文件按 `Elves-<version>-b<build>-windows-x64-setup.exe` 隔离保存。启动后约 `3s` 自动清理 `~/.elves/desktop/updates/` 下 `(version, build) <= 当前版本` 的旧安装包与临时文件，启动 `5s` 后执行首次静默检查，此后每 `3h` 自动检查一次；顶栏「帮助 → 检查更新」与系统托盘「检查更新」均可随时手动触发。

更新交互全程不弹出页面内更新窗口或浮层，正常状态仅通过左侧 `52px` 主导航「设置」按钮上方 `8px` 处的直触图标按钮（`36×36px`，内置单一持久 `20×20px` 外圆半径 `r=10.2` SVG，与下方设置齿轮视觉体量齐平、全状态 `0px` 跳动平滑过渡）与 `300ms` 悬停提示反馈；顶部轻提示仅保留异常报错（检查失败、缺安装包/缺摘要、下载失败、打开安装包失败），不弹出正常过程提示：

- **显隐策略**：平时无更新或后台静默检查失败时隐藏保持导航极简；仅在发现新版本、下载中、校验中、已下载待安装、拉起安装或下载失败时显示。
- **发现新版本 → 下载 → 自动拉起**：跨版本更新顶部居中展示蓝色版本号微胶囊角标（如 `0.2.0`），同版本热修展示紧凑「`补丁`」角标并在悬停提示中标明 `v<version> (build <n>)`（同时在关于页与帮助菜单附带构建号以区分同版本热修包）；单击直接开始流式下载（15s 连接超时 + 30s 单块空闲读超时），角标平滑淡出并原地切换为同半径进度圆环 + 中心 `0～99` 两位百分比数字；下载中左键点击不取消（防误触）且不弹正常进度轻提示，进度与速率通过圆环和悬停提示展示；满 `100%` 进入校验态切为绿色满环轻脉冲与勾选，校验落盘至 `~/.elves/desktop/updates/`（同步清理更旧待装包，最多保留 1 份）后经统一桌面可见唤醒引擎（`ShellExecuteExW SW_SHOWNORMAL` + 启动前快照与最长 `8s` 前台置前激活）自动拉起并将 Windows 安装向导置前显示，升级关闭与数据保留沿用现有 `Elves.nsi` 流程。
- **已下载包直接复用**：若用户未完成安装或重启后仍存在本地同版本完整包，按钮保持绿色勾选与绿色版本号角标；再次单击经本地快速完整性复验（存在 + 长度 + SHA-256 + `MZ`）通过即直接打开已下载安装包，不重复下载；本地文件失效时自动切回下载进度环重新下载。

托盘的“打开代理管理器”启动与 `elves.exe` 同目录的 `elves-manager.exe`；找不到该程序（如单独运行便携版客户端）或启动失败时，在 Elves 原生提示框说明原因。代理管理器同一时间只运行一个：从托盘、开始菜单等任一入口再次打开时，还原并唤回已有窗口，不新增实例；已有实例权限级别不同、无法代为唤回时（如安装完成页以管理员权限拉起的实例），弹出提示说明代理管理器已经打开。退出 Elves 不关闭代理管理器，`--proxy-service` 代理进程不受单实例限制。

主窗口标题固定为“Elves”；独立会话窗口标题为“<会话标题> · Elves”，文件窗口显示文件名及可选的“变更”。所有窗口和原生顶栏在主界面线程创建，页面不获得窗口控制命令。

任务栏角标按未读主会话 ID 去重，侧边会话、子代理和归档不另计，搜索和折叠不改变总数，超过 99 显示 `99+`。仅主窗口上报数量。

托盘退出安全回收本客户端拥有的 Harness、代理和隧道；原生会话仍沿用既有安全停止规则。安装与升级先请求 Elves 自身安全退出并替换 Elves 程序、清理 Elves 自身历史残留；全程仅管理 Elves 自身，不干扰其他无关应用。卸载保留 `~/.elves/` 中的设置、历史、授权及缓存。

## 数据与资源

共享配置与状态统一位于 `~/.elves/`，桌面客户端数据（主窗口与两类独立窗口状态 `settings.json`、代理管理器窗口状态 `manager-window.json`、WebView2 缓存及公开资源缓存）位于 `~/.elves/desktop/`，CLI Wrapper 目录位于 `~/.elves/cli/`。客户端启动不再直接读写旧版目录；安装包阶段自动识别旧版目录（`~/.codex-session-delete/`、`%LOCALAPPDATA%\com.elves.app\`）并将持久数据单向同步到 `~/.elves/`，跳过运行态锁/端点/套接字，以及已删除功能留下的数据（旧版自动更新安装包 `updates/`、任务看板 WebView2 数据 `task-board-webview2/`、注入皮肤图片 `skin-images/`、旧产品名日志 `codex-plus.log`），且完整保留旧版目录不变。`desktop/settings.json` 与 `desktop/manager-window.json` 只保存窗口状态，不保存服务地址。

`~/.elves/migrations/harness-storage-<UUID>/` 是安装事务的临时恢复目录。条件备份、成功清理、历史副本回收及异常保留范围统一见[安装备份规则](../core/product-behavior.md#elves-安装启动与-harness)；它不属于会话历史或诊断日志。

开发验收可用绝对路径环境变量 `ELVES_DATA_DIR` 隔离客户端数据，用 `ELVES_STATE_DIR` 隔离 Harness 状态。两者须同时设置，不能用隔离客户端目录代替隔离后台设置。

客户端内置完整公开网页包，按 Origin 保存通过清单、大小和 SHA-256 验证的当前及上一版资源。完整更新在下次导航生效，不混换当前页面的资源。API、上传、授权和原生脚本不进入缓存；接管 Service Worker 时不清除 Cookie、外观、草稿或 IndexedDB。

## 构建

```powershell
npm --prefix apps/elves-management run check
npm --prefix apps/elves-management run vite:build
.\scripts\build-windows-installer.ps1
```

安装包产物为 `dist/windows/Elves-<版本>-windows-x64-setup.exe`；仅构建程序可运行 `scripts/build-windows-client.ps1`，不会附带 Android 构建或安装。版本取根 `Cargo.toml`。

日常开发验收与 AI CUA 并行操控可运行 `scripts/build-windows-debug.ps1` 编译独立并存版 `target/release-fast/elves-debug.exe`（`--features debug-edition`，不走安装包）：使用独立单实例标识 `com.elves.app.debug`、窗口/托盘标题 `Elves Debug`、顶栏橙色 `DEBUG` 角标与橙色 `D` 角标图标，默认状态目录 `~/.elves-debug`、本机端口 `46223`、远程端口 `46222`（默认关），禁用自动更新并跳过抢占 `45221` 本地代理（直接复用正式版代理）；首次启动自动从 `~/.elves` 只读拷贝并脱敏配置与 `harness.db` 基线（清空排队与回执表），支持 `elves-debug.exe --reset-debug-state` 一键重同步及 `scripts/elves-devtools.ps1 -DebugEdition` 联合诊断。

源码位于 `apps/elves/`，Harness 位于 `crates/elves-harness/`。项目不再包含 Codex App 注入、CDP、renderer 脚本或桌面执行桥接。
