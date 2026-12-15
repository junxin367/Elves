<div align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/harness/icons/elves-logo-light.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/harness/icons/elves-logo.svg">
    <img src="assets/harness/icons/elves-logo.svg" alt="Elves Logo" width="120">
  </picture>
  <h1>Elves</h1>
  <p><strong>A Windows-native multi-engine AI coding workspace and local multi-protocol API gateway</strong></p>
  <p>Use Codex, Claude, and Antigravity (Windows native &amp; WSL) in one workspace, paired with an independent proxy manager, scheduled tasks, and optional Web / PWA / Android remote sessions.</p>
  <p>
    <a href="https://github.com/junxin367/Elves/releases"><img src="https://img.shields.io/github/v/release/junxin367/Elves?display_name=tag&label=Release" alt="Latest Release"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/release-assets.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/release-assets.yml?label=Windows%20Release" alt="Windows Release"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/android-apk.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/android-apk.yml?label=Android%20APK" alt="Android APK"></a>
  </p>
  <p>
    <a href="README.md">简体中文</a> · <strong>English</strong><br>
    <a href="https://github.com/junxin367/Elves/releases">Releases</a> ·
    <a href="docs/README.md">Documentation</a> ·
    <a href="docs/harness-architecture.md">Architecture</a> ·
    <a href="docs/product-standards/README.md">Product Standards</a> ·
    <a href="https://github.com/junxin367/Elves/issues">Issues</a>
  </p>
</div>

---

## Why Elves

- **Zero-setup local workspace**: Opening `elves.exe` automatically starts the embedded Harness backend and enters the local workspace directly—no remote URL or access key required.
- **Three native engines across Windows & WSL**: Connects natively to **Codex** (isolated `app-server`), **Claude** (native CLI `stream-json`), and **Antigravity** (official `agy acp`), supporting Windows host and multiple WSL distributions side by side.
- **Decoupled multi-protocol local proxy manager**: Ships with an independent **Elves Proxy Manager (`elves-manager.exe`)** providing multi-protocol ingress, unified IR cross-protocol translation, upstream WebSocket incremental pooling, and optional local context compaction—without ever overwriting CLI config files.
- **Optional remote access from anywhere**: Enable remote sessions when needed to access the same Harness workspace from desktop browsers, PWAs, or the native Android app, while keeping desktop execution and local proxying completely isolated.

> [!IMPORTANT]
> Elves runs independently of any third-party desktop app. It **does not depend on Codex App** and provides no page injection, CDP takeover, or desktop execution bridge; every session runs through the target host or WSL native CLI.

---

## Core Capabilities

### 1. Multi-Engine Coding Workspace (`elves.exe`)

- **Unified conversation workflow**: Organize conversations by project, instance, and priority; switch models and reasoning depth; manage queued messages and mid-turn steering, docked approval & multi-question cards, history editing, branching (Fork), and permanent deletion.
- **Workspace tools & extensions**: Right-hand tabbed panel for repository files, Git diffs, subagents, and side sessions; rich file previews; native `Open in` app launching; unified `~/.agents/skills`, MCP, Hooks, and custom instructions management.
- **Native desktop polish & auto-update**: Theme-synced 36px Win32 top bar, system tray lifecycle, deduplicated taskbar unread badge, and an in-nav zero-popup auto-updater (version badge, in-place circular download progress ring, SHA-256 & PE header verification, automatic installer launch, and cached installer reuse).

### 2. Local Scheduled Tasks

- Create, filter, pause, test-run, and manage automated recurring or one-shot tasks right inside the desktop workspace with six schedule modes (**once, interval, daily, weekdays, weekly multi-select, and custom Cron**) plus live preview of the next 3 trigger times.
- Bind each task to an enabled instance, model, reasoning effort, and project directory; executions spawn and dispatch new conversations concurrently with recent run history.

### 3. Independent Proxy Manager & Local Gateway (`elves-manager.exe`)

- **Three-page standalone app**: **Channels**, **Local Proxy**, and **Context Compaction**, backed by a Tauri command bridge and completely decoupled from CLI configs (`~/.codex/config.toml`, `auth.json`, Claude `settings.json`).
- **Multi-protocol gateway (default port `45221`)**: Accepts OpenAI `/v1/responses` (HTTP & WebSocket), `/v1/chat/completions`, Anthropic `/v1/messages`, and `/v1/models` on one endpoint; derives OpenAI, Anthropic, and Gemini upstream URLs automatically; passes same-protocol traffic through losslessly, translates cross-protocol calls via a unified IR, and supports Failover, sticky-session, round-robin, and weighted routing.
- **Decoupled dual-stage WebSocket & local compaction**: Downstream WS caches recent turns for unified gateway replay while upstream Responses streaming reuses pooled WS connections with incremental `previous_response_id` diffs; optional local context compaction supports custom prompts, per-family compaction models, and recent-turn token retention.

### 4. Remote Sessions (Web / PWA / Android)

- Enable the optional remote web service (default port `45222`) from **Remote Sessions** with access keys, device authorization, read-only/approval policies, and built-in **zrok / FRP** primary plus **ngrok** secondary public tunnel support.
- Web, PWA, and the independently versioned Android app (`com.junxin367.elves`) share the dual-plane transport (`SharedWorker` + Read-Over-WS gzip + HTTP/2) and expose only conversations and ordinary settings—never proxy management, scheduled tasks, or remote-access administration APIs.

---

## Surfaces & Boundaries

| App / Surface | Navigation & Pages | Role |
| --- | --- | --- |
| **Elves Desktop** (`elves.exe`) | Main nav: **Conversations** · **Scheduled Tasks** · **Remote Sessions** · bottom **Settings** (with on-demand **Auto-Update** above) | Local multi-engine coding workspace, scheduling, remote-access setup, and instance/extension settings |
| **Elves Proxy Manager** (`elves-manager.exe`) | Standalone 3-page window: **Channels** · **Local Proxy** · **Context Compaction** | Upstream channels & routing groups, local proxy & LAN toggles, request logs, and custom compaction |
| **Web / PWA / Android** | **Conversations** · **Settings** | Key-authenticated remote conversations, approvals/questions, and workspace file/diff previews |

> [!NOTE]
> Appearance preferences are stored per client; shared settings and session metadata are synchronized by Harness, while drafts, attachments, and scroll positions stay local to each client.

---

## Architecture Overview

![Elves System Architecture](docs/architecture/elves-system-architecture.drawio.png)

Local workspace traffic, remote clients, and the local protocol proxy run on three strictly isolated listeners:

| Listener | Default Address | Auth & Isolation |
| --- | --- | --- |
| **Local Workspace** | `127.0.0.1:45223` | Loopback-only, native one-time proof & local-only HttpOnly Cookie; unaffected by remote state |
| **Remote Web / PWA / Android** | `0.0.0.0:45222` (opt-in) | Access key login, device grants, read-only & tunnel policies; disabling never impacts desktop or proxy |
| **Local Protocol Proxy** | `127.0.0.1:45221` (opt-in) | Standalone `--proxy-service` process controlled by enable & launch-with-Elves toggles; explicit LAN gate |

See [Elves & Harness Architecture](docs/harness-architecture.md) for the dual-plane transport layer, SQLite WAL concurrency model, and native engine details.

---

## Quick Start

### Prerequisites

- **OS**: Windows 10 / 11 x64 with Microsoft Edge WebView2 Runtime.
- **At least one native CLI**: Configured **Codex CLI**, **Claude CLI**, or **Antigravity (`agy`) CLI** on Windows host or WSL.
- **Custom providers (optional)**: Upstream Base URL and API Key if routing through the local protocol proxy.

### Download & Install

Download packages from [GitHub Releases](https://github.com/junxin367/Elves/releases) or build from source:

| Artifact | Description |
| --- | --- |
| `Elves-<version>-windows-x64-setup.exe` | Windows installer deploying `elves.exe`, `elves-manager.exe`, shortcuts, and uninstaller (recommended) |
| `Elves-<version>-windows-x64.exe` | Portable Elves desktop client (single executable, without the standalone proxy manager) |
| `Elves-<androidVersion>-android.apk` | Signed Android release APK published under independent `android-v<version>` releases |

### First Run

1. **Launch Elves**: Open **Elves** from the desktop or Start Menu; the embedded Harness initializes and opens your local workspace automatically.
2. **Detect instances**: Open bottom **Settings → Session Instances** to detect host and WSL Codex / Claude / Antigravity instances and configure default models, reasoning effort, API settings, and permissions.
3. **Start coding or scheduling**: Switch to **Conversations** to pick a project and instance, or open **Scheduled Tasks** to configure automated runs.
4. **Optional proxy & remote access**:
   - Launch **Elves Proxy Manager** from the Start Menu or Elves tray menu to configure upstream channels and enable the local proxy (`http://127.0.0.1:45221`), then point desired instance API settings to it.
   - Enable the web service in **Remote Sessions**, save an access key, and connect from a browser, PWA, or Android client.

> [!TIP]
> Closing the Elves main window minimizes it to the system tray. Use the tray menu to restore the window, open the Proxy Manager, check for updates, or cleanly exit owned background services.

---

## Data & Upgrades

- **Unified data directory**: Shared configuration, Harness SQLite database (`harness.db`), and authorizations live in `~/.elves/`; desktop window state, WebView2 cache, and downloaded update installers live in `~/.elves/desktop/`; CLI wrappers live in `~/.elves/cli/`.
- **Native ownership preserved**: Codex, Claude, and Antigravity keep their native configs, credentials, and histories in their own host/WSL directories.
- **Safe auto-updates**: Elves checks official GitHub releases, verifies installer SHA-256 and PE headers before launching setup, automatically removes obsolete `<= current` installers on startup, and preserves user data in `~/.elves/` across upgrades and uninstalls.

---

## Build from Source

### Toolchains

- **Windows**: Node.js 22+ / npm, Rust stable (MSVC), Windows C++ Build Tools, plus NSIS for installers.
- **Android (optional)**: JDK 17 and Android SDK (`platforms;android-35`, `build-tools;35.0.0`).

### Commands

```powershell
# 1. Install frontend dependencies and run Harness asset & TypeScript checks
npm --prefix apps/elves-management ci
npm --prefix apps/elves-management run check

# 2. Check Rust formatting and workspace compilation
cargo fmt --all -- --check
cargo check --workspace --locked

# 3. Incremental build for the Elves desktop client & portable binary (release-fast)
.\scripts\build-windows-client.ps1

# 4. Build the standalone Proxy Manager (elves-manager.exe)
.\scripts\build-windows-manager.ps1

# 5. Build the full optimized Windows installer (outputs under dist/windows/)
.\scripts\build-windows-installer.ps1
```

> [!NOTE]
> The Windows scripts above do **not** trigger Android builds. Build Android explicitly with `.\scripts\build-android.ps1 -Configuration Release` (or `-Configuration Debug`). To isolate data during development, set both `ELVES_DATA_DIR` and `ELVES_STATE_DIR` to absolute paths.

### Repository Layout

| Path | Responsibility |
| --- | --- |
| `apps/elves/` | Elves Windows desktop client (Tauri shell, 36px native top bar, tray, auto-updater, local workspace bridge) |
| `apps/elves-manager/` | Standalone Proxy Manager Tauri shell, single-instance guard, and `--proxy-service` launcher |
| `apps/elves-management/` | Proxy Manager frontend (React 19 + TypeScript + Vite 6 + Tailwind CSS 4) |
| `apps/elves-android/` | Android remote client (`com.junxin367.elves`, independent versioning & signing) |
| `crates/elves-harness/` | Harness backend, Codex/Claude/Antigravity engines, SQLite WAL storage, scheduled tasks, remote sessions |
| `crates/elves-core/` | Settings, multi-protocol proxy gateway, unified IR translation, upstream WS pool, local context compaction |
| `crates/elves-session-store/` | SQLite storage for Harness sessions, turns, and large outputs |
| `crates/elves-assets/` | Embedded public workspace web bundle shared by Elves and Harness |
| `assets/harness/` | Shared workspace UI source and brand assets for desktop, Web, PWA, and Android |

---

## Documentation

| Topic | Document | Notes |
| --- | --- | --- |
| Index | [Documentation Index](docs/README.md) | Complete index of guides, architecture docs, and Android references |
| Architecture | [Elves & Harness Architecture](docs/harness-architecture.md) | Layered architecture, dual-plane transport, engines, and SQLite storage |
| Standards | [Product Standards Index](docs/product-standards/README.md) · [DESIGN.md](DESIGN.md) | Product behavior rules, UI/UX guidelines, and component contracts |
| Desktop | [Windows Local Workspace](docs/product-standards/clients/windows-workspace.md) | Startup, window lifecycle, auto-update, data directories, and builds |
| Remote Access | [Remote Session Guide](docs/product-standards/sessions/remote-access-guide.md) · [Mobile Guide](docs/product-standards/clients/mobile-web-pwa-android.md) | Web/PWA/Android setup, tunnels, and device authorization |
| Android | [Android Build & Run](docs/android.md) · [Android Release](docs/android-release.md) | Android toolchain, release signing, and independent release workflow |
| Build Perf | [Build Performance](docs/build-performance.md) | `release-fast` vs `release` profiles and frontend content caching |
