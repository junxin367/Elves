<div align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/harness/icons/elves-logo-light.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/harness/icons/elves-logo.svg">
    <img src="assets/harness/icons/elves-logo.svg" alt="Elves Logo" width="120">
  </picture>
  <h1>Elves</h1>
  <p><strong>面向 Windows 的多引擎 AI 编程工作区与本地多协议聚合网关</strong></p>
  <p>在一个原生工作区中统一使用 Codex、Claude 与 Antigravity（Windows 本机与 WSL），搭配独立多协议代理管理器、定时任务以及可选的网页 / PWA / Android 远程会话。</p>
  <p>
    <a href="https://github.com/junxin367/Elves/releases"><img src="https://img.shields.io/github/v/release/junxin367/Elves?display_name=tag&label=Release" alt="Latest Release"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/release-assets.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/release-assets.yml?label=Windows%20Release" alt="Windows Release"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/android-apk.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/android-apk.yml?label=Android%20APK" alt="Android APK"></a>
  </p>
  <p>
    <strong>简体中文</strong> · <a href="README_EN.md">English</a><br>
    <a href="https://github.com/junxin367/Elves/releases">版本下载</a> ·
    <a href="docs/README.md">文档中心</a> ·
    <a href="docs/harness-architecture.md">架构说明</a> ·
    <a href="docs/product-standards/README.md">产品规范</a> ·
    <a href="https://github.com/junxin367/Elves/issues">问题反馈</a>
  </p>
</div>

---

## 为什么选择 Elves

- **开箱即用的本机工作区**：启动 `elves.exe` 自动拉起内置 Harness 后台并直接进入本机工作区，无需填写远程地址或访问密钥。
- **三大引擎、跨本机与 WSL 统一协作**：原生直连 **Codex**（独立 `app-server`）、**Claude**（原生 CLI `stream-json`）与 **Antigravity**（官方 `agy acp`），同一工作区并存 Windows 本机与多个 WSL 发行版实例。
- **独立的纯 API 聚合与自动协议网关**：配套独立窗口程序 **Elves 代理管理器（`elves-manager.exe`）**，提供多协议入站、跨协议自动互转、上游 WebSocket 增量连接池与自定义上下文压缩，彻底解耦 CLI 原生配置文件。
- **按需扩展到网页与手机**：启用远程会话后，可通过桌面浏览器、PWA 或原生 Android 客户端接入同一 Harness 工作区；关闭远程会话完全不影响本机工作区与本地代理运行。

> [!IMPORTANT]
> Elves 独立于任何第三方桌面客户端运行，**不依赖 Codex App**，不提供页面注入、CDP 接管或桌面执行桥接；所有会话执行均由目标本机或 WSL 内的原生 CLI 独立完成。

---

## 核心能力

### 1. 多引擎会话工作区（`elves.exe`）

- **统一会话管理**：按项目、实例与优先事项组织主会话，支持实时流式渲染、模型与思考深度切换、消息排队与运行中引导、审批与多题问答停靠卡片、历史编辑、分支（Fork）以及本地永久删除。
- **工作区上下文工具**：内置右侧标签面板（工作区文件树、Git 变更对比、子智能体与独立侧边会话）、多格式文件预览、本机应用 `Open in` 以及 `~/.agents/skills` 统一 Skills / MCP / Hooks / 自定义指令管理。
- **桌面原生体验与自动更新**：36px 跟随主题变色的 Win32 原生顶栏、系统托盘常驻、任务栏去重未读角标；左栏内置无弹窗直触自动更新入口（新版本角标提示、原地圆环下载进度、SHA-256 与 PE 校验、下载完成自动拉起安装并支持复验复用已下载安装包）。

### 2. 本机定时任务

- 在 Elves 主导航直接创建、筛选、暂停、立即试跑并管理定时任务，支持**一次性、按间隔、每天、工作日、每周多选、自定义 Cron** 六种执行计划，并实时预览未来 3 次触发时间。
- 每条任务独立绑定目标会话实例、模型、思考深度与工作区项目，触发后自动并发创建并派发新会话，保留近期运行历史与一键跳转原会话。

### 3. 独立代理管理器与本地协议代理（`elves-manager.exe`）

- **三页独立架构**：固定包含**渠道管理**、**本地代理**与**上下文压缩**，通过 Tauri 命令桥与核心服务通信，不覆写 `~/.codex/config.toml`、`auth.json` 或 Claude `settings.json`。
- **多协议统一网关（默认 `45221`）**：单端口统一承接 OpenAI `/v1/responses`（HTTP 与 WebSocket）、`/v1/chat/completions`、Anthropic `/v1/messages` 与 `/v1/models`，按单一上游地址自动派生 OpenAI / Anthropic / Gemini 协议基址；同协议零损耗透传，异协议经统一 IR 自动互转，支持 Failover、会话粘性轮询、请求轮询与权重轮询。
- **双段解耦 WebSocket 与自定义压缩**：下游 WS 缓存上下文补全并走统一网关管线，上游 Responses 流式请求自动复用 WS 连接池与增量发送；按需开启本地自定义上下文压缩，支持按模型家族配置独立压缩模型、自定义提示词与最近一轮原文 token 保留。

### 4. 远程会话与多端接入（网页 / PWA / Android）

- 在 Elves 左侧「远程会话」按需开启网页服务（默认 `45222`），配置访问密钥、设备授权与只读/审批策略，内置 **zrok / FRP** 主入口与 **ngrok** 第二线路支持。
- 网页、PWA 与独立发布的 Android 客户端（`com.junxin367.elves`）共用双平面传输层（`SharedWorker` + Read-Over-WS gzip + HTTP/2），并严格收敛权限：仅开放会话与普通设置，不暴露代理管理、定时任务或远程接入配置接口。

---

## 产品入口与权限边界

| 端与程序 | 入口与页面 | 典型用途 |
| --- | --- | --- |
| **Elves 桌面客户端** (`elves.exe`) | 左侧主导航：**会话** · **定时任务** · **远程会话** · 底部 **设置**（上方按需展示**自动更新**） | 日常本机开发、多实例对话、定时任务调度、远程访问配置与实例/扩展设置 |
| **Elves 代理管理器** (`elves-manager.exe`) | 独立窗口三页：**渠道管理** · **本地代理** · **上下文压缩** | 管理多上游渠道与聚合路由、控制本地代理开关与局域网模式、查看请求日志与配置本地压缩 |
| **网页 / PWA / Android** | **会话** · **普通设置** | 通过访问密钥远程查看与继续会话、处理审批与问答、预览工作区文件与变更 |

> [!NOTE]
> 外观配置按客户端本地独立保存；实例偏好、共享设置与业务记录由同一 Harness 共享，草稿、附件及阅读位置保留在各客户端本地。

---

## 架构概览

![Elves 总体分层架构](docs/architecture/elves-system-architecture.drawio.png)

Elves 将本机工作区、远程会话与本地协议代理严格隔离在三个独立端口与安全边界内：

| 入口 | 默认地址 | 授权与隔离策略 |
| --- | --- | --- |
| **Elves 本机工作区** | `127.0.0.1:45223` | 仅监听本机回环，通过一次性原生证明写入仅供本机的 HttpOnly Cookie，不受远程状态影响 |
| **远程网页 / PWA / Android** | `0.0.0.0:45222`（按需开启） | 访问密钥登录、独立设备授权、可选只读策略与公网隧道，关闭或撤销不影响本机与代理 |
| **本地协议代理** | `127.0.0.1:45221`（按需开启） | 独立 `--proxy-service` 进程，由启用开关与“随 Elves 启动”策略控制，局域网访问独立受控 |

详细的双平面传输、SQLite WAL 读写分离及三大引擎执行机制见 [Elves 与 Harness 架构](docs/harness-architecture.md)。

---

## 快速开始

### 环境要求

- **操作系统**：Windows 10 / 11 x64，已安装 Microsoft Edge WebView2 Runtime。
- **AI CLI（至少其一）**：已在本机或 WSL 中安装并配置好的 **Codex CLI**、**Claude CLI** 或 **Antigravity (`agy`) CLI**。
- **自定义渠道（可选）**：如需使用第三方 API 聚合或跨协议转换，准备对应上游的 Base URL 与 API Key。

### 下载与安装

前往 [GitHub Releases](https://github.com/junxin367/Elves/releases) 下载对应产物（也可参考下文从源码构建）：

| 发行文件 | 说明 |
| --- | --- |
| `Elves-<version>-windows-x64-setup.exe` | Windows 正式安装包，安装 `elves.exe` 与 `elves-manager.exe` 及卸载程序（推荐） |
| `Elves-<version>-windows-x64.exe` | 便携版 Elves 桌面客户端（单可执行文件，不含独立代理管理器） |
| `Elves-<androidVersion>-android.apk` | 正式签名 Android 客户端，位于独立 `android-v<version>` Release |

### 上手步骤

1. **启动 Elves**：运行桌面或开始菜单中的 **Elves**，等待内置 Harness 初始化完成即可直接进入工作区。
2. **检测会话实例**：点击左下角「设置 → 会话实例」，自动发现本机及 WSL 中的 Codex / Claude / Antigravity 实例，按需配置各实例的 API 地址、默认模型、思考深度与权限。
3. **开始会话或定时任务**：返回「会话」选择项目与实例新建或续接对话，或在「定时任务」配置周期执行的自动化会话任务。
4. **按需启用本地代理或远程会话**：
   - 从开始菜单或 Elves 系统托盘打开 **Elves 代理管理器**，配置上游渠道并开启本地代理（`http://127.0.0.1:45221`），再在实例 API 设置中指向本地代理地址。
   - 在 Elves 左侧「远程会话」开启网页服务、设置访问密钥与公网/局域网地址，即可使用浏览器、PWA 或 Android 客户端远程接入。

> [!TIP]
> 关闭 Elves 主窗口会收进系统托盘，再次启动或点击托盘图标可恢复原窗口；在托盘右键菜单可执行**打开代理管理器**、**检查更新**或安全**退出**。

---

## 数据目录与升级

- **统一数据目录**：共享配置、Harness 业务数据库（`harness.db`）与授权位于 `~/.elves/`；桌面端窗口状态、WebView2 缓存与自动更新安装包缓存位于 `~/.elves/desktop/`；CLI Wrapper 位于 `~/.elves/cli/`。
- **原生数据归属不变**：Codex、Claude 与 Antigravity 的原生配置、账号凭据与会话记录继续保留在所属本机或 WSL 实例目录中。
- **自动更新与无损升级**：桌面客户端自动检测 GitHub 正式发行版，校验安装包 SHA-256 与 PE 头后直接拉起安装程序，启动后自动清理 `<= 当前版本` 的旧安装包；升级与卸载均保留 `~/.elves/` 下的用户配置、历史与授权，旧版目录由安装器自动单向迁移。

---

## 开发与构建

### 工具链要求

- **桌面端**：Node.js 22+ / npm、Rust stable（MSVC 工具链）、Windows C++ Build Tools；生成安装包另需 NSIS。
- **Android（可选）**：JDK 17、Android SDK（`platforms;android-35`、`build-tools;35.0.0`）。

### 常用命令

```powershell
# 1. 安装前端依赖并执行 Harness 资源与 TypeScript 检查
npm --prefix apps/elves-management ci
npm --prefix apps/elves-management run check

# 2. Rust 格式与工作区检查
cargo fmt --all -- --check
cargo check --workspace --locked

# 3. 日常增量编译 Elves 桌面客户端与便携副本（release-fast）
.\scripts\build-windows-client.ps1

# 4. 单独编译独立代理管理器（elves-manager.exe）
.\scripts\build-windows-manager.ps1

# 5. 构建完整 Windows 正式安装包（默认 release 完整优化，产出位于 dist/windows/）
.\scripts\build-windows-installer.ps1
```

> [!NOTE]
> 以上 Windows 脚本均**不会**附带 Android 构建；需要显式构建 Android APK 时运行 `.\scripts\build-android.ps1 -Configuration Release`（或 `-Configuration Debug`）。开发调试如需隔离本机数据，可同时设置绝对路径环境变量 `ELVES_DATA_DIR` 与 `ELVES_STATE_DIR`。

### 仓库结构

| 路径 | 职责 |
| --- | --- |
| `apps/elves/` | Elves Windows 客户端（Tauri 壳、36px 原生顶栏、托盘、自动更新与本机工作区桥接） |
| `apps/elves-manager/` | 独立代理管理器 Tauri 壳、单实例控制与 `--proxy-service` 启动入口 |
| `apps/elves-management/` | 代理管理器前端（React 19 + TypeScript + Vite 6 + Tailwind CSS 4） |
| `apps/elves-android/` | Android 远程接入原生容器（`com.junxin367.elves`，版本与正式签名独立维护） |
| `crates/elves-harness/` | Harness 核心后台、Codex/Claude/Antigravity 执行引擎、SQLite WAL 存储、定时任务与远程会话 |
| `crates/elves-core/` | 核心配置、多协议聚合代理网关、统一 IR 转换、上游 WS 连接池与本地上下文压缩 |
| `crates/elves-session-store/` | Harness 会话、轮次与大输出的 SQLite 存储 |
| `crates/elves-assets/` | 客户端与 Harness 共用的内嵌公开网页资源包 |
| `assets/harness/` | 桌面、网页、PWA 与 Android 共用的工作区前端源码与品牌资源 |

---

## 文档导航

| 分类 | 文档 | 说明 |
| --- | --- | --- |
| 总览 | [文档索引](docs/README.md) | 全部使用指南、架构专题与 Android 文档入口 |
| 架构 | [Elves 与 Harness 架构](docs/harness-architecture.md) | 总体分层、双平面传输并发、执行引擎与存储设计 |
| 规范 | [产品规范索引](docs/product-standards/README.md) · [DESIGN.md](DESIGN.md) | 产品行为主规范、UI/交互设计规范与专题约束 |
| 桌面端 | [Windows 本机工作区](docs/product-standards/clients/windows-workspace.md) | 启动、窗口生命周期、自动更新、数据目录与构建入口 |
| 远程接入 | [远程会话接入指南](docs/product-standards/sessions/remote-access-guide.md) · [手机连接](docs/product-standards/clients/mobile-web-pwa-android.md) | 网页/PWA/Android 接入步骤、公网线路与设备授权 |
| Android | [Android 构建与运行](docs/android.md) · [Android 正式发布](docs/android-release.md) | Android 工具链、正式签名构建与独立发版流程 |
| 性能 | [构建性能说明](docs/build-performance.md) | `release-fast` / `release` 配置与前端内容缓存说明 |
