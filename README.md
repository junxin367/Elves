<div align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/harness/icons/elves-logo-light.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/harness/icons/elves-logo.svg">
    <img src="assets/harness/icons/elves-logo.svg" alt="Elves Logo" width="120">
  </picture>
  <h1>Elves</h1>
  <p><strong>把 Codex、Claude 与 Antigravity 装进同一个本地 AI 编程工作区</strong></p>
  <p>在 Windows 与 macOS 上统一管理本机及 WSL 中的多个 AI 编程助手，边对话边浏览文件与代码变更，配套独立多协议本地代理，并可随时通过手机 App、网页或 PWA 远程继续工作。</p>
  <p>
    <a href="https://github.com/junxin367/Elves/releases"><img src="https://img.shields.io/github/v/release/junxin367/Elves?display_name=tag&label=Release" alt="Latest Release"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/release-assets.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/release-assets.yml?label=Desktop%20Release" alt="Desktop Release"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/macos-build.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/macos-build.yml?label=macOS%20Build" alt="macOS Build"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/android-apk.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/android-apk.yml?label=Android%20APK" alt="Android APK"></a>
  </p>
  <p>
    <strong>简体中文</strong> · <a href="README_EN.md">English</a><br>
    <a href="https://github.com/junxin367/Elves/releases">下载安装</a> ·
    <a href="#界面一览">界面一览</a> ·
    <a href="#核心功能">核心功能</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="docs/README.md">文档中心</a> ·
    <a href="https://github.com/junxin367/Elves/issues">问题反馈</a>
  </p>
</div>

---

## Elves 能帮你解决什么

- **一个工作区管齐三大 AI 编程助手**：同时支持 **Codex**、**Claude** 与 **Antigravity**，Windows 本机与多个 WSL 发行版并存并自动以融合图标区分；只安装了其中一两个也能直接使用。
- **边聊边看代码、审变更、查文档**：右侧内置多标签页工作区，可同时打开项目文件、单栏 Git 代码对比、Markdown / HTML / Office / PDF / 音视频预览以及侧边会话，支持划词直接引用进输入框继续追问。
- **离开电脑也能随时接手**：按需开启远程会话，在 **Android App**、手机浏览器或 PWA 上继续对话、一步审批终端命令、查看代码变更；关闭远程完全不影响电脑本机使用。
- **零侵入现有环境，按需聚合多路 API**：不依赖、不注入 Codex App，也不修改任何 CLI 原生配置文件；附带独立的 **Elves 代理管理器**，统一管理多上游渠道、协议互转与本地上下文压缩。

> [!IMPORTANT]
> Elves 独立调用本机或 WSL 内的官方原生 CLI 运行任务，**不依赖也不接管 Codex App**，不改动 `~/.codex/config.toml`、`auth.json` 或 Claude `settings.json`。

---

## 界面一览

### PC 端（4 组核心场景）

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/desktop-workspace-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/desktop-workspace-dark.png">
        <img src="docs/images/desktop-workspace-dark.png" alt="PC 桌面工作区：多引擎会话与右侧代码 Diff 对比" width="100%">
      </picture>
      <br>
      <strong>多引擎工作区 &amp; 右侧 Git 代码对比</strong><br>
      <sub>本机与 WSL 三引擎并存，边聊边在右侧多标签页审阅自动换行 Diff</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/desktop-qa-file-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/desktop-qa-file-dark.png">
        <img src="docs/images/desktop-qa-file-dark.png" alt="PC 桌面工作区：多题问答停靠卡与 Markdown 文档页内查找" width="100%">
      </picture>
      <br>
      <strong>紧凑多题问答 &amp; 文档预览页内查找</strong><br>
      <sub>底部停靠三段式问答卡片不遮挡正文，右侧支持标签页独立查找高亮</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/desktop-remote-access-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/desktop-remote-access-dark.png">
        <img src="docs/images/desktop-remote-access-dark.png" alt="PC 远程会话配置页：网页服务、FRP 公网入口与已授权设备" width="100%">
      </picture>
      <br>
      <strong>一键远程会话 &amp; 设备授权管理</strong><br>
      <sub>按需开启网页服务与 FRP / zrok 公网入口，集中管理已授权手机与平板</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/proxy-manager-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/proxy-manager-dark.png">
        <img src="docs/images/proxy-manager-dark.png" alt="Elves 独立代理管理器：本地多协议代理、模型速率与请求日志" width="100%">
      </picture>
      <br>
      <strong>独立代理管理器 &amp; 本地上下文压缩</strong><br>
      <sub>实时查看模型输出速率、WS 增量传输、跨协议转换与分层压缩日志</sub>
    </td>
  </tr>
</table>

### 手机 App 端（Android / 移动网页 / PWA · 6 组高频场景）

<table>
  <tr>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-sidebar-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-sidebar-dark.png">
        <img src="docs/images/mobile-sidebar-dark.png" alt="手机 App 端：多引擎与 WSL 会话列表" width="100%">
      </picture>
      <br>
      <strong>多引擎 &amp; WSL 会话列表</strong><br>
      <sub>本机与 WSL 融合标识清晰区分，底部独立设置与退出</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-chat-code-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-chat-code-dark.png">
        <img src="docs/images/mobile-chat-code-dark.png" alt="手机 App 端：多轮对话、代码高亮与文件修改摘要" width="100%">
      </picture>
      <br>
      <strong>清爽对话 &amp; 代码高亮</strong><br>
      <sub>文件引用胶囊、语法高亮代码与模型 / 思考深度一键切换</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-chat-approval-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-chat-approval-dark.png">
        <img src="docs/images/mobile-chat-approval-dark.png" alt="手机 App 端：一步处理终端命令权限审批" width="100%">
      </picture>
      <br>
      <strong>随时一步权限审批</strong><br>
      <sub>外出收到通知后直接允许或拒绝，同时可继续排队发送消息</sub>
    </td>
  </tr>
  <tr>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-qa-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-qa-dark.png">
        <img src="docs/images/mobile-qa-dark.png" alt="手机 App 端：紧凑三段式多题问答交互" width="100%">
      </picture>
      <br>
      <strong>紧凑多题问答交互</strong><br>
      <sub>分段进度条与推荐项直达，动动手指完成多轮方案确认</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-file-preview-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-file-preview-dark.png">
        <img src="docs/images/mobile-file-preview-dark.png" alt="手机 App 端：整页 Markdown 预览与页内查找高亮" width="100%">
      </picture>
      <br>
      <strong>文档预览 &amp; 页内查找</strong><br>
      <sub>整页渲染 Markdown 表格与代码，支持查找高亮与源码切换</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-diff-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-diff-dark.png">
        <img src="docs/images/mobile-diff-dark.png" alt="手机 App 端：整页单栏自动换行代码变更对比" width="100%">
      </picture>
      <br>
      <strong>单栏自动换行代码 Diff</strong><br>
      <sub>小屏竖屏同样清晰审阅每行增删差异，无需反复横向拖动</sub>
    </td>
  </tr>
</table>

---

## 核心功能

### 1. 多引擎统一工作区

- **跨引擎与跨环境**：同一工作区并存 **Codex**、**Claude**、**Antigravity** 的 Windows 本机、macOS 本机与多个 WSL 实例，WSL 会话使用企鹅融合图标清晰标识；未安装 Codex 时也能独立使用 Claude 与 Antigravity。
- **自动识别项目与账号管理**：自动发现并去重各实例的本机项目；可在设置中一站式配置模型可见性、默认模型与思考深度、查看额度与轮次统计，支持终端一键登录（登录成功自动关窗）与直接退出账号。
- **统一扩展管理**：内置 **Skills**、**MCP**、**Hooks** 与自定义指令管理，支持本机外部技能自动同步。

### 2. 右侧多标签页、文件阅读与代码对比

- **多标签页并行浏览**：在同一窗口右侧同时保留目录树、源码、Git 变更对比、侧边会话与子智能体，不遮挡主对话，也支持把任意会话或文件弹成独立窗口并记住位置与大小。
- **标签页独立页内查找**：每个标签页均可按快捷键唤起独立搜索栏（记住各自的关键词与区分大小写 / 全字匹配 / 正则选项），支持源码、Diff、Markdown、HTML 预览、目录、CSV/XLSX 跨表查找及后台任务输出。
- **清晰的 Git 变更对比与多格式预览**：单栏语法高亮 Diff 支持自动换行、直接划词引用到输入框；文件变动后自动静默刷新并保持阅读位置；内置预览涵盖代码与超大文本（随滚动按需加载）、Markdown 排版与内嵌图片、HTML 实时预览与同页切源码、图片、音视频、PDF、Office 文档（`docx` / `xlsx` / `pptx`）及 ZIP 目录。
- **顺手的外部打开方式**：支持在 **VS Code**、**Visual Studio**、**IntelliJ IDEA**、**Rider**、**Sublime Text**、**Winc**、**GitHub Desktop**、文件管理器（资源管理器 / Finder）、终端（PowerShell / Git Bash / Cmder / iTerm / Terminal）、WSL 或对应实例 CLI 中一键打开目录、文件或当前会话。

### 3. 高效对话、权限审批与多任务协作

- **三实例统一审批与紧凑问答**：对齐 Codex、Claude、Antigravity 的授权交互，PC 端支持「允许一次 / 本次会话 / 持久生效 / 拒绝」一步操作，手机端改用底部操作菜单；多题问答自动步进，输入与草稿不丢失。
- **灵活的输入、排队与定时发送**：运行中可随时追加排队消息或直接插话引导；粘贴超过 5,000 字长文本自动转为文本附件；支持跨项目 `@file` 文件提及、`$skill` 技能补全与富文本复制保留标签；支持在主会话和持久侧边会话中**定时发送**（可顺带开启上下文压缩）。
- **侧边会话、子智能体与后台任务**：聊天途中随时开启临时侧边会话并可一键转为持久侧边会话保存；实时查看子智能体状态与只读详情；空闲会话也可随时回看后台任务记录与活跃守护命令。
- **长对话导航与优先事项**：桌面端左侧提供固定位置的**用户消息导航条**（悬浮预览文字 / 图片 / 文件附件、书签标记、一键精准跳转）；优先事项默认按「状态优先」排序并支持一键清理分组，主会话右键可直接标记已读 / 未读。

### 4. 桌面原生体验与个性化外观

- **主题与自定义背景**：内置多套配色与背景，支持导入自定义背景图片并跟随浅色 / 深色主题自动切换，表格与代码阅读区在有背景图时自动做轻透适配。
- **开箱即用与静默自动更新**：打开即直接进入本机工作区，无需填写远程地址或密钥；关闭主窗口自动收进托盘并保持任务栏未读角标；左侧内置无弹窗直触自动更新入口（支持版本与同版本补丁更新，校验完整后直接拉起安装）。

### 5. 手机 App 与远程会话

- **按需开启、灵活穿透**：在桌面左侧「远程会话」开启网页服务（默认端口 `45222`），配置访问密钥、设备授权与只读 / 审批权限，内置 **FRP / zrok** 主入口与 **ngrok** 第二线路，局域网与公网均可接入。
- **Android App 专属体验**：独立发布的正式签名 Android 客户端，支持**原生系统通知**（任务完成、等待审批与问答提醒）、手机相册 **HEIC/HEIF 照片自动转码上传**、**内置浏览器预览电脑本机开发服务**、触觉反馈、环境光自动深浅主题、系统 WebView 兼容性提醒与独立应用内更新。

### 6. 独立代理管理器与本地多协议网关

- **独立三页窗口**：包含**渠道管理**、**本地代理**与**上下文压缩**，随时从开始菜单、应用目录或 Elves 托盘打开。
- **单端口多协议聚合（默认 `45221`）**：统一承接 OpenAI Responses（HTTP & WebSocket）、Chat Completions、Anthropic Messages 与 `/v1/models`，自动识别上游支持的协议；同协议零损耗透传，异协议自动互转，支持主备容灾（Failover）、会话粘性轮询、请求轮询与权重轮询，并自动复用上游 WS 增量连接。
- **本地自定义上下文压缩**：按需开启本地压缩，支持按模型家族（GPT / Claude / 其他）指定独立压缩模型、自定义压缩提示词与保留最近一轮原文，节省成本的同时保住关键工作上下文。

---

## 各客户端入口一览

| 端与程序 | 页面与入口 | 适合做什么 |
| --- | --- | --- |
| **Elves 桌面端**（Windows / macOS） | 左侧主导航：**会话** · **远程会话** · 底部 **设置**（有新版时上方显示**更新**） | 日常本地多引擎开发、文件与 Diff 审阅、定时发送、远程访问配置与实例 / 扩展管理 |
| **Elves 代理管理器**（独立窗口） | 三页结构：**渠道管理** · **本地代理** · **上下文压缩** | 管理第三方 API 渠道与聚合容灾、开关本地与局域网代理、看请求日志与配置本地压缩 |
| **Android App / 网页 / PWA** | **会话** · **普通设置** | 手机或异地电脑凭访问密钥远程继续对话、审批命令与问答、查看项目文件与代码变更 |

> [!NOTE]
> 外观主题与背景按客户端本地独立保存；实例偏好、共享设置与会话记录由电脑端 Elves 同步；草稿、未发附件与阅读位置保留在各自设备上，互不覆盖。

---

## 快速开始

### 环境要求

- **桌面端**：Windows 10 / 11 x64（已安装 Microsoft Edge WebView2 Runtime）或 macOS 13.0+（Apple Silicon M 系列芯片）。
- **AI 编程 CLI（至少安装其一）**：已在本机或 WSL 中安装并可用的 **Codex CLI**、**Claude CLI** 或 **Antigravity (`agy`) CLI**。
- **手机端（可选）**：现代手机浏览器，或 Android 8.0+ 设备（建议系统 WebView 99+）。

### 下载与安装

前往 [GitHub Releases](https://github.com/junxin367/Elves/releases) 下载对应平台安装包：

| 发行文件 | 适用平台与说明 |
| --- | --- |
| `Elves-<version>-windows-x64-setup.exe` | **Windows x64 正式安装包**（推荐），同时安装 `Elves` 与 `Elves 代理管理器`，覆盖升级自动保留数据 |
| `Elves-aarch64-apple-darwin.app.zip`<br>`Elves-Proxy-Manager-aarch64-apple-darwin.app.zip` | **macOS（Apple Silicon）应用包**，分别对应主应用与独立代理管理器；当前尚未进行 Apple 公证，首次打开如遇系统提示，请前往「系统设置 → 隐私与安全性」允许打开 |
| `Elves-<androidVersion>-android.apk` | **Android 正式签名客户端**，发布于独立 `android-v<version>` Release，可直接覆盖升级 |

### 四步上手

1. **打开 Elves**：安装后启动 **Elves**，等待初始化完成即可直接进入本地工作区。
2. **启用你的 AI 实例**：打开左下角「设置 → 会话实例」，自动检测本机与 WSL 中的 Codex / Claude / Antigravity 实例，开启需要显示的实例并按需配置默认模型与权限。
3. **开始协作**：回到「会话」，选择项目与实例即可开始或继续对话；点击会话右上角菜单可随时在右侧打开文件、Git 变更对比、侧边会话、子智能体与后台任务。
4. **按需开启手机远程或本地代理**：
   - **手机远程**：进入左侧「远程会话」，开启网页服务并设置访问密钥（需要外网访问时配置 FRP / zrok 或 ngrok），在手机浏览器或 Android App 中输入地址与密钥即可连接。
   - **本地代理**：从系统托盘或应用菜单打开 **Elves 代理管理器**，添加上游渠道并开启本地代理（`http://127.0.0.1:45221`），再在「设置 → 会话实例」中将对应实例 API 指向本地代理。

> [!TIP]
> 关闭桌面主窗口会自动收进系统托盘，保持远程访问与后台任务不断线；需要完全退出或快速打开代理管理器、检查更新时，右键点击系统托盘图标即可。

---

## 常见疑问与数据安全

- **会改动我原本的 CLI 配置吗？**
  不会。Elves 与独立代理管理器均不覆写 `~/.codex/config.toml`、`auth.json` 或 Claude `settings.json`；各引擎的账号凭据和原生对话历史也继续归属各自的本机或 WSL 目录。
- **我的配置与历史存在哪里？卸载会删掉吗？**
  Elves 自身的共享配置、业务索引与本地数据统一存放在 `~/.elves/`（桌面窗口状态与更新包缓存在 `~/.elves/desktop/`）。升级与卸载都会保留 `~/.elves/` 下的用户配置、历史与授权，不会清空数据。
- **远程会话安全吗？关掉远程会影响本机吗？**
  完全隔离。本机工作区（默认 `127.0.0.1:45223`）、远程网页服务（默认 `45222`）与本地协议代理（默认 `45221`）相互独立。远程会话默认关闭，开启后受访问密钥、独立设备授权与可选只读/审批策略保护，且绝不暴露代理管理或远程配置接口；关闭远程、撤销设备或更换密钥均不影响本机工作区与本地代理。

---

## 开发者参考与文档导航

<details>
<summary><strong>从源码构建（Windows / macOS / Android）与仓库结构</strong></summary>

### 工具链要求

- **桌面端**：Node.js 22+ / npm、Rust stable（Windows 需 MSVC 与 C++ Build Tools；打包 Windows 安装包另需 NSIS）。
- **Android（可选）**：JDK 17、Android SDK（`platforms;android-35`、`build-tools;35.0.0`）。

### 常用命令

```powershell
# 1. 安装前端依赖并检查工作区与代理管理器前端
npm ci
npm run workspace:check
npm --prefix apps/elves-management run check

# 2. Rust 格式与工作区编译检查
cargo fmt --all -- --check
cargo check --workspace --locked

# 3. 日常增量编译 Elves 桌面客户端（Windows，release-fast）
.\scripts\build-windows-client.ps1

# 4. 单独编译独立代理管理器（Windows）
.\scripts\build-windows-manager.ps1

# 5. 构建完整 Windows 正式安装包（输出位于 dist/windows/）
.\scripts\build-windows-installer.ps1
```

> 以上 Windows 脚本均**不会**附带 Android 构建；显式构建 Android APK 请运行 `.\scripts\build-android.ps1 -Configuration Release`（或 `-Configuration Debug`）。开发调试如需隔离本机数据，可同时设置绝对路径环境变量 `ELVES_DATA_DIR` 与 `ELVES_STATE_DIR`。

### 仓库结构

| 路径 | 职责 |
| --- | --- |
| `apps/elves/` | 桌面客户端（Tauri 2 原生壳、Windows/macOS 窗口与托盘、自动更新与本机工作区桥接） |
| `apps/elves-workspace/` | 工作区现代前端源码（React 19 + TypeScript + Vite 8 + Tailwind CSS 4，构建输出至 `assets/harness/app/`） |
| `apps/elves-manager/` | 独立代理管理器 Tauri 壳、单实例控制与 `--proxy-service` 启动入口 |
| `apps/elves-management/` | 代理管理器前端（React 19 + TypeScript + Vite 8 + Tailwind CSS 4） |
| `apps/elves-android/` | Android 远程客户端（`com.junxin367.elves`，版本与正式签名独立维护） |
| `packages/elves-ui/` | 工作区与代理管理器共用的基础 UI 组件与图标库（`@elves/ui`） |
| `crates/elves-harness/` | Harness 核心后台、Codex / Claude / Antigravity 执行引擎、SQLite 存储、文件预览与远程会话 |
| `crates/elves-core/` | 核心配置、多协议聚合代理网关、上游 WS 连接池、本地上下文压缩与跨平台执行原语 |
| `crates/elves-session-store/` | 会话、轮次与大输出的 SQLite 存储 |
| `crates/elves-assets/` | 客户端与 Harness 共用的内嵌公开网页资源包 |
| `crates/elves-callback/` | Windows 本机无窗口轻量反向回调器 |
| `crates/elves-protocol-types/` | 核心协议类型定义 |
| `crates/elves-unpack/` | Windows 安装阶段 zstd 载荷流式解压与 SHA-256 校验器 |
| `assets/harness/` | 桌面、网页、PWA 与 Android 共用的工作区运行时资源与品牌图标 |

</details>

### 更多文档

| 主题 | 文档 | 说明 |
| --- | --- | --- |
| 总索引 | [文档中心](docs/README.md) | 全部使用指南、架构专题与 Android 文档入口 |
| 桌面端 | [Windows 本机工作区](docs/product-standards/clients/windows-workspace.md) | 启动、窗口生命周期、自动更新与数据目录 |
| 手机与远程 | [远程会话接入指南](docs/product-standards/sessions/remote-access-guide.md) · [手机连接](docs/product-standards/clients/mobile-web-pwa-android.md) | 网页 / PWA / Android 连接步骤、公网入口与排查 |
| 架构设计 | [Elves 与 Harness 架构](docs/harness-architecture.md) · [架构图存档](docs/architecture/README.md) | 总体分层、双平面传输并发、执行引擎与存储边界 |
| 产品规范 | [产品规范索引](docs/product-standards/README.md) · [DESIGN.md](DESIGN.md) | 产品行为约束、UI 与交互设计规范 |
| Android | [Android 构建与运行](docs/android.md) · [Android 正式发布](docs/android-release.md) | Android 工具链、签名构建与独立发布流程 |
