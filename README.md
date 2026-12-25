<div align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/harness/icons/elves-logo-light.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/harness/icons/elves-logo.svg">
    <img src="assets/harness/icons/elves-logo.svg" alt="Elves Logo" width="104">
  </picture>
  <h1>Elves</h1>
  <p><strong>把 Codex、Claude Code 和 Antigravity 装进一个简洁轻量的本地工作站</strong></p>
  <p>Rust + Tauri 2 原生打造 · 零遥测、零云账号 · 不改写原 CLI 配置 · Windows 与多 WSL 原生支持</p>
  <p>
    <a href="https://github.com/junxin367/Elves/releases"><img src="https://img.shields.io/github/v/release/junxin367/Elves?display_name=tag&label=Release" alt="Latest Release"></a>
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Android-2563eb" alt="Platforms">
    <img src="https://img.shields.io/badge/Engine-Codex%20%C2%B7%20Claude%20%C2%B7%20Antigravity-0f766e" alt="Engines">
    <img src="https://img.shields.io/badge/Built%20with-Rust%20%2B%20Tauri%202-ea580c" alt="Rust + Tauri 2">
  </p>
  <p>
    <strong>简体中文</strong> · <a href="README_EN.md">English</a><br>
    <a href="https://github.com/junxin367/Elves/releases"><strong>立即下载</strong></a> ·
    <a href="#手机端内置内网穿透浏览器离座也能现场验收">手机闭环</a> ·
    <a href="#费用透明缓存过期自动切便宜模型压缩">费用与压缩</a> ·
    <a href="#skills--mcp-跨-windows-与多-wsl-一键同步">跨环境同步</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="docs/README.md">文档中心</a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase-hero-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-hero-dark.png">
    <img src="docs/images/showcase-hero-dark.png" alt="Elves 桌面三引擎工作站与手机端实时审批" width="100%">
  </picture>
</p>

- **简洁顺手，30 秒上手**：自动识别本机和多个 WSL 里的 Codex / Claude / Antigravity 项目与历史，告别黑框终端，也不用装三个重型官方 App。
- **手机端真正好用**：独立 Android App、手机浏览器与 PWA，单手跟手交互与原生推送审批，还**内置内网穿透浏览器**，出门直接访问电脑本机与内网页面。
- **费用透明、压缩省钱**：底栏实时查看速度、本轮与累计美元账单、缓存倒计时和 5h/7d 官方额度；手动压缩在**缓存失效时自动切换便宜模型**，不影响主模型续聊。
- **关窗不断、本地掌控**：任务脱离窗口运行，关窗或升级不中断；纯本地直连原生 CLI，随时带原权限无损切回命令行。

---

## 手机端：内置内网穿透浏览器，离座也能现场验收

不绑云端账号，手机随时新开或接管本机与 WSL 会话，享受输入区跟手折叠、触觉反馈与系统原生推送审批。**Android App 更内置内网穿透浏览器**，复用已连上的远程会话通道将网页请求直接转发到电脑本机与内网，无需额外配置端口映射——离座即可打开电脑上跑着的开发页面现场验收，配合零横向滚动的竖屏自动换行 Diff 和整页文档阅读一步到位。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase-mobile-devloop-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-mobile-devloop-dark.png">
    <img src="docs/images/showcase-mobile-devloop-dark.png" alt="Elves 手机端开发闭环：内置内网穿透浏览器、竖屏自动换行 Diff、整页文档阅读" width="100%">
  </picture>
</p>

<details>
<summary>展开更多手机端画面：多引擎与 WSL 会话切换、原生推送审批、多题问答</summary>
<br>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase-mobile-flow-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-mobile-flow-dark.png">
    <img src="docs/images/showcase-mobile-flow-dark.png" alt="Elves 手机端多引擎会话切换、原生推送一步审批与紧凑多题问答" width="100%">
  </picture>
</p>
</details>

---

## 费用透明，缓存过期自动切便宜模型压缩

底栏平时只占一行极简数字，点开即可看清剔除工具等待后的模型速度、本轮与累计美元账单、缓存剩余倒计时以及 5h / 7d 官方额度预测。需要手动压缩长对话时，**若主模型缓存已失效，自动切到便宜模型完成压缩并保留最近一轮原文**，压缩完直接继续用原主模型，省钱且不丢上下文。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/feature-cost-quota-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/feature-cost-quota-dark.png">
    <img src="docs/images/feature-cost-quota-dark.png" alt="Elves 实时美元账单、缓存剩余倒计时与 5h/7d 官方额度预测" width="100%">
  </picture>
</p>

---

## Skills / MCP 跨 Windows 与多 WSL 一键同步

以 `~/.agents/skills/` 和统一 MCP 列表作为单一真源，勾一下复选框，Windows 本机与多个 WSL 发行版下的 Codex、Claude、Antigravity 全部即时同步生效，告别在五六个环境里重复手改配置。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/feature-skills-matrix-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/feature-skills-matrix-dark.png">
    <img src="docs/images/feature-skills-matrix-dark.png" alt="Elves 跨 Windows 与多 WSL 的三引擎统一 Skills 同步矩阵" width="100%">
  </picture>
</p>

---

## 关窗升级不断任务，随时无损切回原生终端

后台脱离窗口独立存活，关闭主窗口收进托盘或覆盖升级都不打断执行。被外部终端占住时点一下**「关闭其他占用」**立刻接管（手机端也能点）；想回命令行时，右上角「打开方式」带原权限无损交接进原生 CLI、WSL 或 IDE。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/feature-handover-openin-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/feature-handover-openin-dark.png">
    <img src="docs/images/feature-handover-openin-dark.png" alt="Elves 外部占用一键接管与 Open in 原生终端和 IDE 无损交接" width="100%">
  </picture>
</p>

---

## 快速开始

前往 [GitHub Releases](https://github.com/junxin367/Elves/releases) 下载（本机或 WSL 需至少已安装 **Codex CLI**、**Claude CLI**、**Antigravity (`agy`) CLI** 之一）：

- **Windows x64**：`Elves-<version>-windows-x64-setup.exe`（正式安装包，覆盖升级自动保留设置与历史）
- **macOS（Apple Silicon）**：`Elves-<version>-macos-arm64.dmg`（单个磁盘映像，内含 `Elves.app` 与 `Elves Proxy Manager.app`；当前尚未 Apple 公证，首次打开按系统提示在「系统设置 → 隐私与安全性」允许即可）
- **Android**：独立 `android-v<version>` Release 下的 `Elves-<androidVersion>-android.apk`（正式签名，支持覆盖升级；iOS 可直接用手机浏览器 / PWA）

1. **打开即用**：启动直达本地工作区，无需注册或填写远程地址。
2. **勾选实例**：左下角「设置 → 会话实例」勾选自动发现的本机或 WSL 实例即可开聊。
3. **按需连手机**：左侧「远程会话」开启服务并设好访问密钥（外网可按提示配 FRP / zrok / ngrok），手机端连接即可接手。

> [!TIP]
> 关闭主窗口会收进托盘保持后台与手机在线。Elves 仅保存自身数据于 `~/.elves/`，不改写原 CLI 配置、不注入 Codex App；当前暂未内置自动 Git Worktree 流水线。

---

<details>
<summary><strong>更多细节、隐私隔离与可选独立代理管理器</strong></summary>

- **顺手阅读与多任务**：右侧多标签面板支持代码、自动换行 Diff、Markdown / HTML 实时预览与 Office / PDF / 音视频预览，划词即可引用进输入框；支持独立侧边会话（不污染主上下文）、长对话消息导航条与书签、任意历史消息原位无损编辑、任意轮次分支、定时发送（可叠加自动压缩）以及双主题自定义壁纸。
- **端口与数据隔离**：本机工作区（默认 `127.0.0.1:45223`）与默认关闭的远程服务（默认 `45222`）严格隔离，远程端仅开放会话与普通设置，关闭远程或撤销设备绝不影响电脑本地使用；卸载与升级均保留 `~/.elves/` 用户数据。
- **可选独立代理管理器**：安装包额外附带独立的 `Elves 代理管理器`（按需使用，不干扰日常聊天），用于本地多渠道 API 转发与自定义压缩策略，同样不改写任何原生 CLI 配置文件。

</details>

<details>
<summary><strong>开发者参考：从源码构建与仓库结构</strong></summary>

### 工具链

- **桌面端**：Node.js 22+ / npm、Rust stable（Windows 需 MSVC 与 C++ Build Tools；打包 Windows 安装包另需 NSIS）。
- **Android（可选）**：JDK 17、Android SDK（`platforms;android-35`、`build-tools;35.0.0`）。

### 常用命令

```powershell
# 1. 安装依赖并检查前端
npm ci
npm run workspace:check
npm --prefix apps/elves-management run check

# 2. Rust 格式与工作区编译检查
cargo fmt --all -- --check
cargo check --workspace --locked

# 3. 增量编译 Elves 桌面客户端（Windows）
.\scripts\build-windows-client.ps1

# 4. 构建完整 Windows 正式安装包（输出位于 dist/windows/）
.\scripts\build-windows-installer.ps1
```

> 以上 Windows 脚本均**不会**附带 Android 构建；构建 Android APK 请运行 `.\scripts\build-android.ps1 -Configuration Release`。开发调试如需隔离数据，可设置绝对路径环境变量 `ELVES_DATA_DIR` 与 `ELVES_STATE_DIR`。

### 仓库结构

| 路径 | 职责 |
| --- | --- |
| `apps/elves/` | 桌面客户端（Tauri 2 原生壳、Windows/macOS 窗口与托盘、自动更新与本机桥接） |
| `apps/elves-workspace/` | 工作区前端（React 19 + TypeScript + Vite 8 + Tailwind CSS 4，构建至 `assets/harness/app/`） |
| `apps/elves-manager/` | 可选独立代理管理器 Tauri 壳与 `--proxy-service` 入口 |
| `apps/elves-management/` | 代理管理器前端（React 19 + TypeScript + Vite 8 + Tailwind CSS 4） |
| `apps/elves-android/` | Android 原生客户端（`com.junxin367.elves`，含独立进程受控浏览器与推送通知） |
| `packages/elves-ui/` | 共享基础 UI 组件与图标库（`@elves/ui`） |
| `crates/elves-harness/` | Harness 后台核心、Codex / Claude / Antigravity 引擎、SQLite 存储、文件预览与远程会话 |
| `crates/elves-core/` | 核心配置、协议代理、本地上下文压缩与跨平台无闪窗执行原语 |
| `crates/elves-session-store/` | 会话、轮次与大输出的 SQLite 存储 |
| `crates/elves-assets/` | 内嵌公开网页资源包 |
| `crates/elves-callback/` | Windows 本机无窗口轻量反向回调器 |
| `crates/elves-protocol-types/` | 核心协议类型定义 |
| `crates/elves-unpack/` | Windows 安装阶段 zstd 载荷流式解压与 SHA-256 校验器 |
| `assets/harness/` | 桌面、网页、PWA 与 Android 共用的工作区运行时资源与品牌图标 |

</details>

---

<p align="center">
  <a href="docs/README.md">文档中心</a> ·
  <a href="docs/product-standards/clients/windows-workspace.md">Windows 指南</a> ·
  <a href="docs/product-standards/sessions/remote-access-guide.md">远程与手机连接</a> ·
  <a href="docs/harness-architecture.md">架构说明</a> ·
  <a href="docs/product-standards/README.md">产品规范</a> ·
  <a href="DESIGN.md">UI 设计规范</a> ·
  <a href="docs/android.md">Android 构建</a>
</p>
