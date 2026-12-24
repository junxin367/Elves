<div align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/harness/icons/elves-logo-light.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/harness/icons/elves-logo.svg">
    <img src="assets/harness/icons/elves-logo.svg" alt="Elves Logo" width="120">
  </picture>
  <h1>Elves</h1>
  <p><strong>One local AI coding workspace for Codex, Claude, and Antigravity</strong></p>
  <p>Manage native and WSL AI coding assistants side by side on Windows and macOS, inspect files and Git diffs right next to your conversation, route APIs with an independent multi-protocol proxy manager, and continue from your phone via the Android app, Web, or PWA.</p>
  <p>
    <a href="https://github.com/junxin367/Elves/releases"><img src="https://img.shields.io/github/v/release/junxin367/Elves?display_name=tag&label=Release" alt="Latest Release"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/release-assets.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/release-assets.yml?label=Desktop%20Release" alt="Desktop Release"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/macos-build.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/macos-build.yml?label=macOS%20Build" alt="macOS Build"></a>
    <a href="https://github.com/junxin367/Elves/actions/workflows/android-apk.yml"><img src="https://img.shields.io/github/actions/workflow/status/junxin367/Elves/android-apk.yml?label=Android%20APK" alt="Android APK"></a>
  </p>
  <p>
    <a href="README.md">简体中文</a> · <strong>English</strong><br>
    <a href="https://github.com/junxin367/Elves/releases">Releases</a> ·
    <a href="#preview">Preview</a> ·
    <a href="#core-features">Features</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="docs/README.md">Docs</a> ·
    <a href="https://github.com/junxin367/Elves/issues">Issues</a>
  </p>
</div>

---

## What Elves Solves

- **One workspace for all three AI coding assistants**: Run **Codex**, **Claude**, and **Antigravity** across Windows host, macOS, and multiple WSL distributions in a single app—WSL instances are clearly marked with integrated badges, and everything works even if you only have one or two engines installed.
- **Review code and docs without leaving the conversation**: Open repository files, single-column Git diffs, Markdown / HTML / Office / PDF / media previews, and side sessions in a tabbed right-hand pane, and quote any code selection directly into the composer.
- **Stay in flow away from your desk**: Turn on remote sessions whenever you need to approve commands, inspect diffs, or continue conversations from the **Android app**, mobile web, or PWA—turning remote off never affects local desktop work.
- **Non-intrusive setup with an optional local API gateway**: Works independently without Codex App or modifying native CLI configs, paired with a standalone **Elves Proxy Manager** for multi-upstream routing, failover, protocol translation, and local context compaction.

> [!IMPORTANT]
> Elves runs sessions directly through each host or WSL native CLI. It **does not depend on or inject into Codex App**, and never overwrites `~/.codex/config.toml`, `auth.json`, or Claude `settings.json`.

---

## Preview

### Desktop (4 Core Views)

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/desktop-workspace-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/desktop-workspace-dark.png">
        <img src="docs/images/desktop-workspace-dark.png" alt="Desktop Workspace: Multi-engine sessions & live Git diff tabs" width="100%">
      </picture>
      <br>
      <strong>Multi-Engine Workspace &amp; Live Git Diffs</strong><br>
      <sub>Run host &amp; WSL engines side by side and inspect wrapped diffs in right-hand tabs</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/desktop-qa-file-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/desktop-qa-file-dark.png">
        <img src="docs/images/desktop-qa-file-dark.png" alt="Desktop Workspace: Multi-step Q&A dock & Markdown preview with in-tab search" width="100%">
      </picture>
      <br>
      <strong>Docked Multi-Step Q&amp;A &amp; In-Tab Search</strong><br>
      <sub>Answer structured prompts without covering chat while searching rendered docs in tabs</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/desktop-remote-access-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/desktop-remote-access-dark.png">
        <img src="docs/images/desktop-remote-access-dark.png" alt="Desktop Remote Sessions: Web service, FRP tunnel & authorized devices" width="100%">
      </picture>
      <br>
      <strong>Opt-In Remote Access &amp; Device Grants</strong><br>
      <sub>Toggle the remote web service, configure FRP / zrok tunnels, and manage paired devices</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/proxy-manager-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/proxy-manager-dark.png">
        <img src="docs/images/proxy-manager-dark.png" alt="Standalone Proxy Manager: Multi-protocol gateway, throughput & logs" width="100%">
      </picture>
      <br>
      <strong>Standalone Proxy Manager &amp; Compaction</strong><br>
      <sub>Monitor per-model throughput, incremental WS transport, protocol translation &amp; compaction logs</sub>
    </td>
  </tr>
</table>

### Mobile App (Android / Mobile Web / PWA · 6 Everyday Views)

<table>
  <tr>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-sidebar-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-sidebar-dark.png">
        <img src="docs/images/mobile-sidebar-dark.png" alt="Mobile App: Multi-engine & WSL session list" width="100%">
      </picture>
      <br>
      <strong>Multi-Engine &amp; WSL Sessions</strong><br>
      <sub>Clear host/WSL badges across projects with dedicated bottom Settings &amp; Sign Out</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-chat-code-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-chat-code-dark.png">
        <img src="docs/images/mobile-chat-code-dark.png" alt="Mobile App: Clean conversation with syntax-highlighted code" width="100%">
      </picture>
      <br>
      <strong>Clean Chat &amp; Code Highlighting</strong><br>
      <sub>File mention chips, highlighted snippets, edit cards &amp; quick model/effort switching</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-chat-approval-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-chat-approval-dark.png">
        <img src="docs/images/mobile-chat-approval-dark.png" alt="Mobile App: One-tap command approval & follow-up queue" width="100%">
      </picture>
      <br>
      <strong>One-Tap Command Approvals</strong><br>
      <sub>Approve or decline host commands on the go while queueing follow-up messages</sub>
    </td>
  </tr>
  <tr>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-qa-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-qa-dark.png">
        <img src="docs/images/mobile-qa-dark.png" alt="Mobile App: Compact multi-step Q&A card" width="100%">
      </picture>
      <br>
      <strong>Compact Multi-Step Q&amp;A</strong><br>
      <sub>Segmented progress bar and option cards make design decisions effortless on mobile</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-file-preview-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-file-preview-dark.png">
        <img src="docs/images/mobile-file-preview-dark.png" alt="Mobile App: Full-screen Markdown preview with in-page search" width="100%">
      </picture>
      <br>
      <strong>Doc Preview &amp; In-Page Search</strong><br>
      <sub>Rendered Markdown tables &amp; code with match highlighting and source toggle</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mobile-diff-light.png">
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-diff-dark.png">
        <img src="docs/images/mobile-diff-dark.png" alt="Mobile App: Wrapped single-column Git diff review" width="100%">
      </picture>
      <br>
      <strong>Wrapped Single-Column Diffs</strong><br>
      <sub>Read every added and removed line clearly in portrait mode without horizontal scrolling</sub>
    </td>
  </tr>
</table>

---

## Core Features

### 1. Multi-Engine Coding Workspace

- **Cross-engine & cross-environment**: Use **Codex**, **Claude**, and **Antigravity** across native Windows, macOS, and multiple WSL distros in one place; Claude and Antigravity work cleanly even without Codex installed.
- **Automatic project discovery & account tools**: Automatically discovers and deduplicates local projects across engines; manage visible models, default models and reasoning efforts, quotas, usage metrics, one-click terminal sign-in (auto-closes on completion), and account sign-out right in Settings.
- **Unified extensions**: Manage **Skills**, **MCP servers**, **Hooks**, and custom instructions in one place, with automatic local skill sync.

### 2. Tabbed File Reader & Git Diff Review

- **Multi-tab side workspace**: Keep directory trees, source files, Git diffs, side sessions, and subagents open in right-hand tabs without covering the chat, or pop out standalone session and file preview windows that remember size and position.
- **Per-tab in-page search**: Open an independent search bar in any tab (remembering query and case/whole-word/regex toggles) across source code, Git diffs, Markdown, HTML previews, directory listings, CSV/XLSX spreadsheets (including cross-sheet jump), and background task output.
- **Rich multi-format preview**: Single-column syntax-highlighted Git diffs with word wrap and quote-to-composer; silent auto-refresh preserving scroll position when files change; built-in preview for code and huge text files (lazy-loaded on scroll), Markdown with images, live HTML preview with in-tab source toggle, images, audio/video, PDF, Office files (`docx` / `xlsx` / `pptx`), and ZIP archives.
- **Native "Open in" integration**: Jump straight to **VS Code**, **Visual Studio**, **IntelliJ IDEA**, **Rider**, **Sublime Text**, **Winc**, **GitHub Desktop**, File Explorer / Finder, terminals (PowerShell / Git Bash / Cmder / iTerm / Terminal), WSL, or the session's native CLI.

### 3. Smooth Conversations, Approvals & Multitasking

- **Unified approvals & Q&A**: Consistent approval cards across Codex, Claude, and Antigravity—one-click *Allow once / This session / Always / Decline* on desktop and a bottom action sheet on mobile, plus compact multi-step Q&A cards that preserve your input draft.
- **Flexible composer & scheduled send**: Queue follow-ups or steer running turns anytime; long pastes (> 5,000 characters) automatically become text attachments; cross-project `@file` mentions, `$skill` autocomplete, and rich paste preserving inline tags; **scheduled send** in both main and persistent side sessions (optionally combined with context compaction).
- **Side sessions, subagents & background tasks**: Spin up temporary side sessions and promote them to persistent side sessions in one click; inspect subagent runs and view background tasks or active daemon commands even when a session is idle.
- **Long-thread navigation & priorities**: Fixed desktop **user message rail** on the left with hover previews (text, images, and file chips), bookmarks, and jump-to-turn highlighting; priority list sorted by status by default with one-click group cleanup and read/unread toggles.

### 4. Native Desktop Polish & Personalization

- **Themes & custom backgrounds**: Built-in themes and custom background image management with automatic light/dark switching and translucent readability tuning for tables, code, and diffs.
- **Zero-friction desktop lifecycle**: Launches straight into your local workspace without remote setup; closing the main window minimizes to the system tray with deduplicated unread badges; built-in silent auto-updater in the left nav (supporting both releases and same-version patches).

### 5. Mobile App & Remote Sessions

- **Opt-in remote access & tunneling**: Enable the web service (default port `45222`) from **Remote Sessions**, configure access keys, device grants, and read-only/approval rules, with built-in **FRP / zrok** primary tunnels and **ngrok** secondary tunnel support.
- **Native Android App perks**: Independently released signed Android app featuring **system notifications** (completions, approvals, and questions), automatic **HEIC/HEIF photo transcoding**, a **built-in controlled browser** for previewing dev servers running on your PC, haptic feedback, ambient-light theme switching, WebView compatibility warnings, and in-app updates.

### 6. Standalone Proxy Manager & Local Gateway

- **Focused three-page window**: **Channels**, **Local Proxy**, and **Context Compaction**, accessible anytime from the Start Menu, Applications folder, or the Elves tray menu.
- **Single-port multi-protocol gateway (default `45221`)**: Handles OpenAI Responses (HTTP & WebSocket), Chat Completions, Anthropic Messages, and `/v1/models` on one endpoint; passes same-protocol calls through losslessly, translates cross-protocol calls automatically, supports Failover, sticky-session, round-robin, and weighted routing, and pools upstream incremental WebSocket connections.
- **Optional local context compaction**: Configure per-family compaction models (GPT / Claude / Other), custom prompts, and recent-turn retention to keep long conversations fast and cost-effective.

---

## Surfaces & Boundaries

| App / Surface | Navigation & Pages | Best For |
| --- | --- | --- |
| **Elves Desktop** (Windows / macOS) | Main nav: **Conversations** · **Remote Sessions** · bottom **Settings** (**Update** appears above when available) | Everyday local multi-engine coding, file/diff review, scheduled sends, remote-access setup, and instance/extension settings |
| **Elves Proxy Manager** (Standalone) | Three pages: **Channels** · **Local Proxy** · **Context Compaction** | Managing upstream API channels and routing groups, toggling local/LAN proxy, inspecting logs, and configuring local compaction |
| **Android App / Web / PWA** | **Conversations** · **Settings** | Key-authenticated remote conversations, one-tap approvals & Q&A, and project file/diff inspection |

> [!NOTE]
> Appearance preferences and backgrounds are stored per device; shared settings and session metadata stay synced via your desktop Elves host, while drafts, unsent attachments, and scroll positions remain local to each client.

---

## Quick Start

### Requirements

- **Desktop**: Windows 10 / 11 x64 (with Microsoft Edge WebView2 Runtime) or macOS 13.0+ (Apple Silicon).
- **At least one AI CLI**: Installed and signed-in **Codex CLI**, **Claude CLI**, or **Antigravity (`agy`) CLI** on your host OS or WSL.
- **Mobile (optional)**: Modern mobile browser, or Android 8.0+ (WebView 99+ recommended).

### Download & Install

Grab the packages from [GitHub Releases](https://github.com/junxin367/Elves/releases):

| Artifact | Platform & Notes |
| --- | --- |
| `Elves-<version>-windows-x64-setup.exe` | **Windows x64 Installer** (recommended). Installs both `Elves` and `Elves Proxy Manager`; upgrades preserve all user data |
| `Elves-aarch64-apple-darwin.app.zip`<br>`Elves-Proxy-Manager-aarch64-apple-darwin.app.zip` | **macOS (Apple Silicon) App Bundles** for Elves and Proxy Manager. Currently unnotarized—if Gatekeeper prompts on first launch, allow opening via **System Settings → Privacy & Security** |
| `Elves-<androidVersion>-android.apk` | **Signed Android App**, published under independent `android-v<version>` releases for in-place upgrades |

### Get Started in 4 Steps

1. **Launch Elves**: Open **Elves** after installing—it initializes locally and opens straight into your workspace.
2. **Enable your AI instances**: Open bottom **Settings → Session Instances** to detect host and WSL Codex / Claude / Antigravity instances, toggle the ones you use, and set default models and permissions.
3. **Start coding**: Switch to **Conversations**, pick a project and instance, and start chatting. Use the top-right session menu anytime to open files, Git diffs, side sessions, subagents, or background tasks.
4. **Enable mobile remote or local proxy as needed**:
   - **Mobile remote**: Open **Remote Sessions** in the left nav, turn on the web service, save an access key (and optionally configure FRP / zrok or ngrok for public access), then sign in from your browser or Android app.
   - **Local proxy**: Launch **Elves Proxy Manager** from the tray or app launcher, add your upstream channels, enable the local proxy (`http://127.0.0.1:45221`), and point any desired instance API settings to it.

> [!TIP]
> Closing the desktop window minimizes Elves to the system tray so remote connections and background tasks keep running. Right-click the tray icon to open the Proxy Manager, check for updates, or cleanly quit.

---

## FAQ & Data Safety

- **Does Elves modify my existing CLI configs?**
  No. Neither Elves nor the Proxy Manager overwrites `~/.codex/config.toml`, `auth.json`, or Claude `settings.json`. Each CLI's credentials and native histories remain in their original host or WSL locations.
- **Where is my data stored? Will uninstalling erase it?**
  Elves stores its shared configuration and local workspace index under `~/.elves/` (desktop window state and update caches live in `~/.elves/desktop/`). Both upgrades and uninstalls keep `~/.elves/` intact.
- **Is remote access safe? Does disabling it affect desktop use?**
  All three surfaces run on strictly isolated listeners: Local Workspace (`127.0.0.1:45223`), Remote Web (`45222`, off by default), and Local Proxy (`45221`). Remote clients require an access key and device grant, respect read-only/approval policies, and never expose proxy or remote administration endpoints. Disabling remote access or revoking devices never interrupts local desktop work or the local proxy.

---

## Developer Guide & Documentation

<details>
<summary><strong>Build from Source (Windows / macOS / Android) & Repository Layout</strong></summary>

### Toolchains

- **Desktop**: Node.js 22+ / npm, Rust stable (Windows requires MSVC & C++ Build Tools; NSIS is needed for Windows installers).
- **Android (optional)**: JDK 17 and Android SDK (`platforms;android-35`, `build-tools;35.0.0`).

### Common Commands

```powershell
# 1. Install frontend dependencies and typecheck workspace & proxy manager
npm ci
npm run workspace:check
npm --prefix apps/elves-management run check

# 2. Check Rust formatting and workspace compilation
cargo fmt --all -- --check
cargo check --workspace --locked

# 3. Incremental build for the Elves Windows client (release-fast)
.\scripts\build-windows-client.ps1

# 4. Build the standalone Proxy Manager (Windows)
.\scripts\build-windows-manager.ps1

# 5. Build the full optimized Windows installer (outputs under dist/windows/)
.\scripts\build-windows-installer.ps1
```

> None of the Windows scripts trigger Android builds. Build Android explicitly with `.\scripts\build-android.ps1 -Configuration Release` (or `-Configuration Debug`). To isolate data during development, set both `ELVES_DATA_DIR` and `ELVES_STATE_DIR` to absolute paths.

### Repository Layout

| Path | Responsibility |
| --- | --- |
| `apps/elves/` | Desktop client (Tauri 2 shell, Windows/macOS windows & tray, auto-updater, local workspace bridge) |
| `apps/elves-workspace/` | Modern workspace UI source (React 19 + TypeScript + Vite 8 + Tailwind CSS 4, builds into `assets/harness/app/`) |
| `apps/elves-manager/` | Standalone Proxy Manager Tauri shell, single-instance guard, and `--proxy-service` launcher |
| `apps/elves-management/` | Proxy Manager frontend (React 19 + TypeScript + Vite 8 + Tailwind CSS 4) |
| `apps/elves-android/` | Android remote client (`com.junxin367.elves`, independent versioning & signing) |
| `packages/elves-ui/` | Shared UI component and icon library (`@elves/ui`) for workspace and manager |
| `crates/elves-harness/` | Harness backend, Codex / Claude / Antigravity engines, SQLite storage, file preview, and remote sessions |
| `crates/elves-core/` | Core settings, multi-protocol proxy gateway, upstream WS pool, local compaction, and execution primitives |
| `crates/elves-session-store/` | SQLite storage for sessions, turns, and large outputs |
| `crates/elves-assets/` | Embedded public workspace web bundle shared by Elves and Harness |
| `crates/elves-callback/` | Lightweight windowless Windows callback helper |
| `crates/elves-protocol-types/` | Shared protocol type definitions |
| `crates/elves-unpack/` | Streaming zstd payload unpacker and SHA-256 verifier for Windows setup |
| `assets/harness/` | Shared workspace runtime assets and brand icons for desktop, Web, PWA, and Android |

</details>

### Further Reading

| Topic | Document | Notes |
| --- | --- | --- |
| Index | [Documentation Index](docs/README.md) | Complete index of guides, architecture docs, and Android references |
| Desktop | [Windows Local Workspace](docs/product-standards/clients/windows-workspace.md) | Startup, window lifecycle, auto-update, and data directories |
| Mobile & Remote | [Remote Session Guide](docs/product-standards/sessions/remote-access-guide.md) · [Mobile Guide](docs/product-standards/clients/mobile-web-pwa-android.md) | Web / PWA / Android setup, tunnels, and troubleshooting |
| Architecture | [Elves & Harness Architecture](docs/harness-architecture.md) · [Architecture Diagrams](docs/architecture/README.md) | Layered architecture, dual-plane transport, engines, and storage boundaries |
| Standards | [Product Standards Index](docs/product-standards/README.md) · [DESIGN.md](DESIGN.md) | Product behavior rules and UI/UX guidelines |
| Android | [Android Build & Run](docs/android.md) · [Android Release](docs/android-release.md) | Android toolchain, release signing, and independent release workflow |
