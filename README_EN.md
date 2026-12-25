<div align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/harness/icons/elves-logo-light.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/harness/icons/elves-logo.svg">
    <img src="assets/harness/icons/elves-logo.svg" alt="Elves Logo" width="104">
  </picture>
  <h1>Elves</h1>
  <p><strong>One clean, native workspace for Codex, Claude Code, and Antigravity</strong></p>
  <p>Rust + Tauri 2 native · Zero telemetry, zero cloud account · Never edits your CLI configs · First-class Windows &amp; multi-WSL</p>
  <p>
    <a href="https://github.com/junxin367/Elves/releases"><img src="https://img.shields.io/github/v/release/junxin367/Elves?display_name=tag&label=Release" alt="Latest Release"></a>
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Android-2563eb" alt="Platforms">
    <img src="https://img.shields.io/badge/Engine-Codex%20%C2%B7%20Claude%20%C2%B7%20Antigravity-0f766e" alt="Engines">
    <img src="https://img.shields.io/badge/Built%20with-Rust%20%2B%20Tauri%202-ea580c" alt="Rust + Tauri 2">
  </p>
  <p>
    <a href="README.md">简体中文</a> · <strong>English</strong><br>
    <a href="https://github.com/junxin367/Elves/releases"><strong>Download</strong></a> ·
    <a href="#mobile-companion-with-a-built-in-tunneled-browser">Mobile Loop</a> ·
    <a href="#clear-spend--cheaper-model-compaction">Cost &amp; Compaction</a> ·
    <a href="#one-click-skills--mcp-sync-across-host--wsl">Cross-Env Sync</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="docs/README.md">Docs</a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase-hero-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-hero-dark.png">
    <img src="docs/images/showcase-hero-dark.png" alt="Elves multi-engine desktop workspace and mobile companion" width="100%">
  </picture>
</p>

- **Clean UI, ready in 30 seconds**: Auto-discovers your host and multi-WSL Codex, Claude, and Antigravity projects and histories—no squinting at raw terminal diffs, no juggling three heavy vendor apps.
- **Genuinely great mobile companion**: Native Android app, mobile web, and PWA with fluid gestures, native push approvals, and a **built-in tunneled browser** to open local and LAN pages on your PC from anywhere.
- **Transparent spend & smart compaction**: Live speed, per-turn/total USD cost, cache countdown, and 5h/7d quota forecast in the footer; manual compaction **auto-switches to a cheaper model when cache expires** without affecting your main model.
- **Detached runs & local control**: Tasks survive closing the window or upgrading; connects strictly to your local CLIs and hands back to native terminals anytime.

---

## Mobile Companion with a Built-In Tunneled Browser

No cloud account needed. Start or take over host and WSL sessions from your phone with scroll-linked composer collapse, tactile haptics, and private native push approvals. **The Android app includes a built-in tunneled browser** that forwards web requests straight through your existing remote session to your PC and LAN with zero extra port forwarding—so you can verify running dev pages away from your desk alongside wrapped portrait diffs and full-screen Markdown docs.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase-mobile-devloop-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-mobile-devloop-dark.png">
    <img src="docs/images/showcase-mobile-devloop-dark.png" alt="Mobile dev loop: built-in tunneled browser, wrapped portrait Git diffs, and full-screen docs" width="100%">
  </picture>
</p>

<details>
<summary>More mobile screens: multi-engine &amp; WSL switcher, push approvals, and swipeable Q&amp;A</summary>
<br>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase-mobile-flow-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-mobile-flow-dark.png">
    <img src="docs/images/showcase-mobile-flow-dark.png" alt="Mobile multi-engine thread switcher, native push approvals, and compact Q&A" width="100%">
  </picture>
</p>
</details>

---

## Clear Spend & Cheaper-Model Compaction

A quiet footer tracks live model speed, per-turn and cumulative USD spend, live cache expiry countdown, and 5h/7d official quota forecasts. When manually compacting a long thread, **if your main model's cache has expired, Elves automatically switches to a cheaper model for compaction** while keeping the latest turn verbatim—leaving your main model completely unaffected.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/feature-cost-quota-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/feature-cost-quota-dark.png">
    <img src="docs/images/feature-cost-quota-dark.png" alt="Live USD cost breakdown, prompt cache countdown, and 5h/7d official quota forecast" width="100%">
  </picture>
</p>

---

## One-Click Skills & MCP Sync Across Host & WSL

Keep `~/.agents/skills/` and a single MCP registry as your source of truth. Toggle checkboxes once to sync Codex, Claude, and Antigravity across your Windows host and every WSL distro—no more hand-editing configs in five places.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/feature-skills-matrix-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/feature-skills-matrix-dark.png">
    <img src="docs/images/feature-skills-matrix-dark.png" alt="Unified Skills sync matrix across Windows and multiple WSL distros" width="100%">
  </picture>
</p>

---

## Detached Runs & Lossless CLI Handover

Background tasks run detached from the window, continuing smoothly across tray minimization and in-place upgrades. If another terminal holds a session lock, click **Release other holders** (even on mobile) to take over immediately—or use **Open in** to jump straight back into native `Claude CLI`, `Codex CLI`, `Antigravity CLI`, WSL, or your IDE with permissions intact.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/feature-handover-openin-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/feature-handover-openin-dark.png">
    <img src="docs/images/feature-handover-openin-dark.png" alt="One-click lock release and lossless Open in native CLI/IDE handover" width="100%">
  </picture>
</p>

---

## Quick Start

Download from [GitHub Releases](https://github.com/junxin367/Elves/releases) (requires at least one of **Codex CLI**, **Claude CLI**, or **Antigravity (`agy`) CLI** installed on your host or WSL):

- **Windows x64**: `Elves-<version>-windows-x64-setup.exe` (installer; in-place upgrades preserve all settings and history)
- **macOS (Apple Silicon)**: `Elves-<version>-macos-arm64.dmg` (single disk image containing `Elves.app` and `Elves Proxy Manager.app`; currently unnotarized—allow in **System Settings → Privacy & Security** on first launch)
- **Android**: `Elves-<androidVersion>-android.apk` under independent `android-v<version>` releases (signed for in-place upgrades; iOS works via mobile browser / PWA)

1. **Launch right in**: Opens directly into your local workspace—no sign-in or remote URL required.
2. **Enable instances**: Open **Settings → Session Instances** to toggle discovered host or WSL instances and start chatting.
3. **Pair your phone (optional)**: Open **Remote Sessions**, turn on the web service, set an access key (FRP / zrok / ngrok supported), and connect from mobile.

> [!TIP]
> Closing the desktop window minimizes Elves to the tray so background runs and mobile access stay live. Elves stores its own data under `~/.elves/`, never modifies CLI configs or injects into Codex App. Built-in Git Worktree automation is not included yet.

---

<details>
<summary><strong>More Details, Privacy Isolation &amp; Optional Proxy Manager</strong></summary>

- **Thoughtful workspace extras**: Right-hand multi-tab panel for repository files, wrapped diffs, Markdown / live HTML / Office / PDF / media previews, highlight-to-quote, temporary/persistent side sessions (without polluting your main thread), long-thread message rail & bookmarks, lossless in-place message editing, turn branching, scheduled sends with optional compaction, and paired light/dark custom backgrounds.
- **Strict port & data isolation**: The local workspace (`127.0.0.1:45223`) and optional remote service (`45222`, off by default) are strictly isolated; remote access exposes only conversations and ordinary settings. Both upgrades and uninstalls leave `~/.elves/` intact.
- **Optional standalone Proxy Manager**: The installer also bundles an optional standalone `Elves Proxy Manager` window for local multi-channel API forwarding and custom compaction settings, without touching any native CLI config files.

</details>

<details>
<summary><strong>Developer Guide: Build from Source &amp; Repository Layout</strong></summary>

### Toolchains

- **Desktop**: Node.js 22+ / npm, Rust stable (Windows requires MSVC & C++ Build Tools; NSIS is needed for Windows installers).
- **Android (optional)**: JDK 17 and Android SDK (`platforms;android-35`, `build-tools;35.0.0`).

### Common Commands

```powershell
# 1. Install dependencies and typecheck frontends
npm ci
npm run workspace:check
npm --prefix apps/elves-management run check

# 2. Check Rust formatting and workspace compilation
cargo fmt --all -- --check
cargo check --workspace --locked

# 3. Incremental build for the Elves Windows client
.\scripts\build-windows-client.ps1

# 4. Build the full Windows installer (outputs under dist/windows/)
.\scripts\build-windows-installer.ps1
```

> None of the Windows scripts trigger Android builds. Build Android explicitly with `.\scripts\build-android.ps1 -Configuration Release`. Set both `ELVES_DATA_DIR` and `ELVES_STATE_DIR` to absolute paths for isolated dev runs.

### Repository Layout

| Path | Responsibility |
| --- | --- |
| `apps/elves/` | Desktop client (Tauri 2 native shell, Windows/macOS windows & tray, auto-updater, local workspace bridge) |
| `apps/elves-workspace/` | Workspace frontend (React 19 + TypeScript + Vite 8 + Tailwind CSS 4, builds into `assets/harness/app/`) |
| `apps/elves-manager/` | Optional standalone Proxy Manager Tauri shell and `--proxy-service` launcher |
| `apps/elves-management/` | Proxy Manager frontend (React 19 + TypeScript + Vite 8 + Tailwind CSS 4) |
| `apps/elves-android/` | Native Android client (`com.junxin367.elves`, including isolated controlled browser & push notifications) |
| `packages/elves-ui/` | Shared UI component and icon library (`@elves/ui`) |
| `crates/elves-harness/` | Harness backend, Codex / Claude / Antigravity engines, SQLite storage, file preview, and remote sessions |
| `crates/elves-core/` | Core settings, protocol proxy, local compaction, and cross-platform windowless execution primitives |
| `crates/elves-session-store/` | SQLite storage for sessions, turns, and large outputs |
| `crates/elves-assets/` | Embedded public workspace web bundle |
| `crates/elves-callback/` | Lightweight windowless Windows callback helper |
| `crates/elves-protocol-types/` | Shared protocol type definitions |
| `crates/elves-unpack/` | Streaming zstd payload unpacker and SHA-256 verifier for Windows setup |
| `assets/harness/` | Shared workspace runtime assets and brand icons for desktop, Web, PWA, and Android |

</details>

---

<p align="center">
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/product-standards/clients/windows-workspace.md">Windows Guide</a> ·
  <a href="docs/product-standards/sessions/remote-access-guide.md">Remote &amp; Mobile</a> ·
  <a href="docs/harness-architecture.md">Architecture</a> ·
  <a href="docs/product-standards/README.md">Product Standards</a> ·
  <a href="DESIGN.md">UI Design</a> ·
  <a href="docs/android.md">Android Build</a>
</p>
