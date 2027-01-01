# Elves 与 Harness 架构

Elves 是用户安装的桌面产品。Harness 是独立执行产品，提供原生会话、实例设置、共享偏好及可选远程接入。渠道管理、本地协议代理和上下文压缩配置由独立的 Elves 代理管理器提供（固定三页结构，不提供会话管理页；会话删除由 Elves 工作区侧栏完成）。“远程会话”只表示网页、PWA、Android 访问 Harness 的能力，不表示整个项目或后台架构。

## 总体架构图

正式存档图纸（可编辑源文件：[elves-system-architecture.drawio](architecture/elves-system-architecture.drawio) · 矢量图：[elves-system-architecture.drawio.svg](architecture/elves-system-architecture.drawio.svg) · 归档索引：[architecture/README.md](architecture/README.md)）：

![Elves 总体分层架构](architecture/elves-system-architecture.drawio.png)

```mermaid
flowchart TB
    subgraph Clients["客户端与独立管理端"]
        ElvesWin["Elves Windows 客户端 (elves.exe / WebView2)"]
        RemoteClients["远程网页 / PWA / Android"]
        ProxyManager["独立代理管理器 (elves-manager.exe / Tauri 三页)"]
    end

    subgraph FrontendTransport["前端调度与多路复用层 (assets/harness/)"]
        ReqSched["RequestScheduler (P0-P3 优先级 · 去重 · 同文档面板共享限流)"]
        SharedW["SharedWorker elves-events-v4 (移动/受限环境直连)"]
        WsFast["Read-Over-WS 快车道 (/api/events/ws?bin=1 · 6 字节 gzip)"]
        HttpMedia["HTTP 写/回落与媒体流 (413/429 回落 · 4 MiB Range)"]
    end

    subgraph AccessEntry["本机 / 远程 / 代理三路隔离入口"]
        LocalListener["本机回环入口 (127.0.0.1:45223 · HTTP/1.1 + H2 · 本机 Cookie)"]
        RemoteListener["远程入口 (默认 45222 · HTTP/2 + H1 · FRP ALPN h2 / zrok / ngrok)"]
        LocalProxy["独立本地协议代理 (127.0.0.1:45221 · --proxy-service)"]
    end

    subgraph HarnessCore["Harness 核心服务 (elves.exe --harness-service)"]
        AccessGuard["访问边界与鉴权 (RFC 9113 :authority 与多 Cookie · 细粒度锁)"]
        WsRpc["WS 只读分发与实时推送 (单连接 32 并发 · rpcCancel · Notify 直推)"]
        BizCore["业务控制器与共享缓存 (会话 · 工作区预览 · 回执 · SWR 环境缓存)"]
        SqliteWal["harness.db (SQLite WAL+NORMAL · 单写线程 + 4 读连接池 · 提交后发布)"]
    end

    subgraph NativeEngines["原生执行引擎与上游服务"]
        CodexEngine["Codex 私有 app-server (Unix Socket Proxy / stdio 兜底)"]
        ClaudeEngine["WSL Claude CLI (stream-json · host.py + claude_shared.py)"]
        AgyEngine["Antigravity 官方 agy CLI (agy acp + 本地非敏感配置/转录)"]
        UpstreamApi["上游模型 API (Responses / Chat Completions / Anthropic / Gemini)"]
    end

    ElvesWin --> ReqSched
    RemoteClients --> ReqSched
    ReqSched --> SharedW
    SharedW --> WsFast
    ReqSched --> HttpMedia

    WsFast --> LocalListener
    WsFast --> RemoteListener
    HttpMedia --> LocalListener
    HttpMedia --> RemoteListener

    LocalListener --> AccessGuard
    RemoteListener --> AccessGuard
    AccessGuard --> WsRpc
    AccessGuard --> BizCore
    WsRpc --> BizCore
    BizCore --> SqliteWal
    BizCore --> CodexEngine
    BizCore --> ClaudeEngine
    BizCore --> AgyEngine

    ProxyManager -->|"Tauri 命令桥 (仅核心配置)"| LocalProxy
    CodexEngine -.->|"可选指向 45221"| LocalProxy
    ClaudeEngine -.->|"可选指向 45221"| LocalProxy
    LocalProxy -->|"统一 IR / 透传 / 双段 WS"| UpstreamApi
```

## 代码边界

| 目录 | 责任 |
| --- | --- |
| `apps/elves/` | Elves Windows 客户端、原生窗口、启动、本机文件能力与安装迁移入口 |
| `crates/elves-assets/` | 客户端与 Harness 共用的内嵌网页资源，不包含执行或授权逻辑 |
| `crates/elves-callback/` | Windows 本机无窗口轻量反向回调器（`elves-callback.exe` / `-debug.exe`），承载后台官方 TUI `statusLine` 落盘与受管钩子评估 |
| `crates/elves-harness/` | Harness 服务、原生执行引擎、WSL 跨边界准入网关（`wsl_gateway`）与单 `(distro, user)` 多路复用 `WslSidecar`（`wsl_sidecar`）、业务 SQLite、共享查询缓存、安装迁移及远程授权 |
| `crates/elves-core/` | 设置、模型能力、协议代理、原生供应商配置、文件锁容错（`fs_lock`）及加速执行器原语（`fast_exec` / `harness_callbacks`） |
| `crates/elves-session-store/` | Harness 规范化会话、轮次与大输出的 SQLite 存储，支持独立数据库或复用 Harness 连接 |
| `crates/elves-unpack/` | Windows 安装阶段释放至临时目录的轻量 zstd 载荷流式解压与 SHA-256 校验器（不安装到目标目录） |
| `apps/elves-management/` | 代理管理器的 React/Vite 前端，构建为独立 Tauri 管理器资源 |
| `apps/elves-manager/` | 独立代理管理器的 Tauri 壳、管理命令桥和代理服务启动入口 |
| `assets/harness/` | Elves 与 Harness 网页共用的工作区资源 |
| `apps/elves-android/` | Android 远程接入容器，使用 `com.junxin367.elves` 并保留正式签名 |

依赖方向为客户端调用 Harness，Harness 使用 core 与 data，data 使用 core；客户端与 Harness 共用 assets，`elves-callback` 仅依赖 `elves-core`。core 不依赖 Harness 或桌面窗口。管理接口使用固定白名单；所有执行仍经过目标原生实例。

## 加速执行器（`harness-exec`）与文件锁容错边界

正式交互式架构图与新旧对比存档：[architecture/harness-exec-architecture.html](architecture/harness-exec-architecture.html)（索引见 [architecture/README.md](architecture/README.md)）。

`harness-exec`（加速执行器）是**仅供 Elves Harness 内部使用**的无窗口进程执行、跨 WSL 常驻复用与轻量反向回调提速子系统，与外部 `fastsh` 概念彻底脱钩，**严禁向 Codex、Claude、Antigravity Agent 暴露 MCP 工具、`cmd.exe` 垫片或环境变量**。按「调用方向 × 适用端」正交划分为 3 块职责：

| 正交组件 | 代码落点 | 调用方向与适用端 | 核心机制 |
| --- | --- | --- | --- |
| **1. 子进程快原语** | `crates/elves-core/src/fast_exec.rs`（联动 `process.rs`） | Harness **向外调**外部 CLI（通用，重点优化 Windows） | Win32 `ProcessJob` 整树托管、主进程退出后 `150ms` 孤儿管道快速排空截断、纯 Rust `which_all_on_path`（`< 0.05ms` 替代 `where.exe`）、`sanitize_command_verb` 日志脱敏 |
| **2. WSL 多路复用辅助宿主** | `crates/elves-harness/src/wsl_sidecar/`（`wsl_worker.rs` 委托入口，回退 `wsl_python.rs`） | Harness **跨边界调** WSL 辅助控制与数据平面（**仅 WSL**，单 `(distro_lower, user)` 至多 1 个） | 将旧 `wsl_worker` 双桶、Claude `discovery`/`fast_readers`、会话级 `SdkReader` 及 WSL 扩展/`CLAUDE.md`/`GEMINI.md` 读写合并为单一可 `60s` Scale-to-Zero 的 `WslSidecar`；经 `CachedScript` stdin 引导后起线程前完成 `dup2(0->3, 1->4)` 隔离帧通道与预 fork 单线程 `Zygote`，内建 3 舱壁 + 单进程唯一 `inotify` fd + 双层有界工作集（不可驱逐 `<4KiB` `SessionControlBlock` + `8 会话 / 32 MiB` `ParsedTranscriptCache`）；Windows 本机由常驻原生 Rust 内存直跑，不设本地脚本池、不依赖本机安装 Python |
| **3. 无窗口轻量回调器** | `crates/elves-callback/` + `crates/elves-core/src/harness_callbacks.rs` | 外部官方 TUI 或手动受管钩子**反向回调** Harness（**仅 Windows 本机**） | `windows_subsystem = "windows"` 极简原生二进制（冷启 `~14ms` 零弹窗，对比 PowerShell `300–800ms` 与主程序 `~529ms`）；仅受理 `--agy-statusline-sink <quota\|rewind>` 与 `--managed-hook <name>`，经 `resolve_callback_executable` 严格限定同目录寻址并在缺失时回退 `elves.exe` |

**独立文件 I/O 锁容错边界（不属于 `harness-exec`）**：`crates/elves-core/src/fs_lock.rs`（`is_file_locked_error`、`retry_on_file_locked`、`read_bytes_with_lock_retry`、`replace_file_with_lock_retry`）采用 `[10, 25, 50, 100]ms` 短有界退避（上限 `185ms`）与 `MoveFileExW` 原子替换，专用于抵御 Windows Defender 扫描或外部 CLI 并发刷新引起的瞬态共享锁（Win32 `32/33`），归属存储与配置文件读写稳定性原语。

### WSL 跨边界准入与优雅监督网关（`wsl_gateway`）

为消除 `System32\wsl.exe` 垫片导致的 Windows 桥接进程放大、硬杀导致的 `DEAD_PARENT` `wslhost.exe` 与 Linux `PPID=1` `Relay` 双侧孤儿，以及停机 WSL 被周期轮询与 9P 文件访问隐式唤醒，Harness 在 `crates/elves-harness/src/wsl_gateway/` 建立统一跨边界网关（配合 `elves_core::process::{resolve_wsl_executable, hidden_tokio_wsl_supervised_command}`）：

- **去垫片与无窗口受管启动**：Windows 优先解析 `%ProgramW6432%\WSL\wsl.exe`（回退 `%SystemRoot%\System32\wsl.exe`），统一保留 `CREATE_NO_WINDOW` 并显式设 `kill_on_drop(false)`、不绑即时强杀 `ProcessJob(true)`。
- **双通道唤醒门控与空闲时钟**：`WakePolicy::{RequireRunning, AllowWake(WakeReason)}` 同时门控 `wsl.exe` 子进程启动与 `\\wsl.localhost\` / `\\wsl$\`（含 `\\?\UNC\wsl...`）9P 访问；`RequireRunning` 经 `1.5s` TTL 零唤醒 `--list --running` 快照拦截停机发行版，`AllowWake` 在真实冷唤醒时记 `wsl_gateway.wake` 诊断日志并更新发行版前台活跃时钟（驱动额度 5 分钟空闲静默保眠）。
- **`SupervisedWslChild` 4 阶段有界优雅关闭与防 panic Drop**：注入唯一 `ELVES_WSL_TOKEN`（经 `WSLENV` 透传至 Linux `/proc/*/environ`；`claude_sdk/host.py::start_host` 派生独立 `setsid` 守护宿主时显式剥离防连坐），Linux 包装器注入后台 `POLLHUP|POLLERR` 满 `2.0s` 自毁进程组看门狗；关闭严格执行 **Stage 1（协议停机 + 关闭 `stdin` 等 EOF `1.5s`）→ Stage 2（Linux 按 Token 发 `TERM` `1.5s`）→ Stage 3（`KILL` `0.5s`）→ Stage 4（Windows `ProcessJob` + `start_kill` 兜底并计 `stage4_forced_kills`）**；同步 `Drop` 经 `Handle::try_current()` 限流异步回收，无活跃 Tokio Runtime 时回退 `std::thread::spawn` 同步收尾，绝不 `panic!`。
- **统一错误解码与退避**：`wsl_gateway::probe` 统一处理 UTF-8 / UTF-16LE（含 BOM 与奇偏移）`wsl.exe` 系统报错解码及按 `distro_lower` 聚合的指数退避。

### 单 `(distro_lower, user)` 多路复用 `WslSidecar`（`wsl_sidecar`）

为彻底消除单发行版并存 5 路独立常驻 Python 通道、每会话 `0.25s` 轮询全量重传及跨 9P 写 `CLAUDE.md`/`GEMINI.md` 篡改 Linux 属主与权限的问题，Harness 在 `crates/elves-harness/src/wsl_sidecar/` 建立唯一辅助控制与数据平面（真实执行平面 Claude `host.py --serve` + `claude` CLI、AGY `agy acp` 与本机 `codex app-server` 保持原生独立隔离，严禁合入 Sidecar）：

- **进程拓扑与 `Zygote` 防死锁**：同一 `(distro_lower, user)` 最多存活 `1` 个 `Ready` Sidecar（对应 Windows 侧 4 个去垫片桥接进程）；`sidecar.py` 与 `claude_shared.py` 均经 `CachedScript::new` 走 `stdin` 引导，起线程前先 `dup2(0->3, 1->4)` 并重绑 `fd 0/1 -> /dev/null` 隔离帧通道、一次性捕获 `$SHELL -> bash -> sh` 登录环境、并预 `os.fork()` 单线程干净 `Zygote`（经 `AF_UNIX` `socketpair` 派生 `setsid` 隔离临时子进程执行脚本与原子文件保存，根除多线程 Python `os.fork()` 持锁死锁），随后启动 `fd 3` `POLLHUP|POLLERR` 满 `2.0s` 自毁进程组看门狗。
- **三舱壁与单 `inotify` 增量推送**：舱壁 1（单事件线程）持有全进程唯一 `1` 个 `inotify` fd（`40ms` 微批、`v9fs`/`ENOSPC`/`EMFILE` 自适应 `stat`、`IN_Q_OVERFLOW` 全量对账）；舱壁 2（2 解析线程）复用内存载入的 `claude_shared.py`，追加态仅 `pread` `[last_offset, st_size)` 发 `shared_delta`，截断/替换/`sdk_rewind` 发 `shared_snapshot`；舱壁 3（2 调度线程 -> `Zygote`）隔离执行 `ExecIsolated`、`ClaudeDiscover`、`native_delete`、`sdk_rewind` 及 `ReadTextFile`/`AtomicWriteTextFile`（按 `os.lstat` 拒软链返 `403`，普通文件继承原 `st_mode` 并经同目录临时文件 + `fsync` + `os.replace` 100% 保真 `uid:gid` 与 `mode`）。
- **双层有界工作集与双时钟 `60s` Scale-to-Zero**：不可驱逐 `SessionControlBlock`（`<4KiB`/条，持有 `_held_edit_lock` fd、未决 `sdk_prepare` 事务与文件水位）与可驱逐 `ParsedTranscriptCache` LRU（上限 `8 会话 / 32 MiB`，单会话 `> 16 MiB` 流式直发）物理分离，确保 `VmRSS < 96 MiB`；`PassivePiggyback` 严禁在 `Cold` 态冷启、在 `Ready` 态绝不刷新空闲时钟；无活跃订阅、无在途 RPC 与跨步事务满 `60s` 经 `Draining`（放行在途 `sdk_prepare -> sdk_delivered` 闭环）归零至 `0` 进程；意外崩溃在 `60s` 内最多退避重连 `3` 次并按 `(last_committed_offset, last_inode)` 自动续订补齐增量。

## 启动与代理

默认运行 `elves.exe` 创建原生窗口，自动启动同一程序的 `--harness-service` 后台模式。后台先启动本机回环工作区，再启动会话执行和可选远程接入。代理服务由 Elves 客户端按启动策略单独拉起，也可以由代理管理器单独启动；代理管理器只通过核心设置管理代理，不接管 Harness 会话请求。

当前启用开关和“随 Elves 启动”策略同时为真时，Elves 客户端会启动独立的 `--proxy-service` 子进程；代理管理器也可以按同一策略启停该进程。Harness 只负责本机工作区和会话执行，不再嵌入代理监视器。关闭启动策略只阻止自动拉起，不改变实例请求是否指向本地代理；管理器或 Harness 退出不会回收已运行的独立代理，代理默认端口 `45221`，与远程开关无关。本地协议代理与各 CLI 配置文件彻底解耦，不覆写 `~/.codex/config.toml`、`auth.json` 或 Claude `settings.json`，作为纯 API 聚合与自动协议网关统一接收 OpenAI Responses（HTTP / WS）、Chat Completions 与 Anthropic Messages 请求，通过统一 IR、同协议透传、异协议互转与双段解耦 WebSocket 转发上游。

## 本机与远程隔离

| 入口 | 默认监听 | 授权与策略 |
| --- | --- | --- |
| Elves 本机工作区 | `127.0.0.1:45223` | 独立本机 Cookie，一次性证明，不加入远程设备清单 |
| 远程网页、PWA、Android | 配置地址，默认 `45222` | 访问密钥、设备授权、只读和审批策略、公网入口 |
| 本地协议代理 | 默认 `45221` | 供应商请求路由与“随 Elves 启动”策略分别控制，局域网访问沿用显式开关与网段校验 |

远程监听不能占用本机工作区或代理端口。本机入口只接纳真实回环 Host，远程访问不能提交本机证明。远程关闭、只读、换密钥、撤销设备或公网故障不影响 Elves 授权、执行或代理。本机不发现或切换公网通道。

Harness 不提供代理设置和会话管理页面或管理 API；代理管理器使用本机 Tauri 命令桥读取核心设置和本地会话数据。远程网页、PWA、Android 只提供会话和普通设置；旧 `/management/` 资源不再进入 Harness 清单，旧缓存入口继续拒绝该路径。

本机客户端不使用远程密码登录。Cookie 失效后，受限原生命令重新建立或恢复本机 Cookie，随后只恢复会话读取；草稿与待确认回执保留，不重发写操作。本机恢复命令不接受目标地址，也不向网页返回令牌。

## 传输与并发架构

为消除 HTTP/1.1 同源 6 连接池拥塞、大读响应队头阻塞、后端全局大锁竞争及视频长连接占位，Elves 与 Harness 采用“前端调度 + 双平面传输 + 后端细粒度锁与 WAL 读写分离”架构（可编辑源文件：[elves-transport-concurrency.drawio](architecture/elves-transport-concurrency.drawio) · 矢量图：[elves-transport-concurrency.drawio.svg](architecture/elves-transport-concurrency.drawio.svg)）：

![Elves 双平面传输与并发架构](architecture/elves-transport-concurrency.drawio.png)

```mermaid
flowchart LR
    subgraph Client["前端工作区 (PC 同文档面板 / 移动端整页)"]
        UI["业务模块 (api.js / session-files.js / session-tools.js)"]
        Sched["RequestScheduler (P0 核心直通 · P1-P3 分级 · 在途去重 · 同文档限流)"]
        Worker["SharedWorker elves-events-v4 (同源标签共享单 WS · FIFO 解码链)"]
        VideoUI["媒体播放器 (弹窗打开卸载页内流 · 关窗恢复进度)"]
    end

    subgraph DualPlane["双平面传输"]
        WS["Read-Over-WS (/api/events/ws?bin=1 · 6 字节头 gzip · rpcCancel)"]
        HTTP["HTTP/2 与 HTTP/1.1 (H2 256 并发流 / 20s PING · H1 95s keep-alive)"]
    end

    subgraph Server["Harness 服务并发核心"]
        Guard["AccessBoundary (RFC 9113 :authority + 多 Cookie · 拆分细粒度锁)"]
        RpcPool["WS 只读分发 (单连接 32 并发 · >=4 KiB gzip · 1 MiB 线/8 MiB 明文上限)"]
        Notify["Projection::push Notify (微秒级实时事件直推)"]
        SwrCache["SWR 环境缓存 + 共享查询缓存 (TTL 过期秒回旧值 + 后台单飞刷新)"]
        DbPool["SQLite WAL + NORMAL (单写线程 + 4 读连接池 + 同域写栅栏)"]
        MediaStream["视频与媒体流 (开放式 Range 封顶 4 MiB/片 206 · 闭区间/HEAD 原样)"]
    end

    UI --> Sched
    Sched -->|"白名单只读 JSON (/api/read/* · /api/workspace/* · 只读 /api/settings/*)"| Worker
    Worker --> WS
    Sched -->|"写操作 /api/action/* · 回执 · 413/429/断连回落"| HTTP
    VideoUI -->|"GET Range /api/workspace/media/* & /api/videos/*"| HTTP

    WS --> Guard
    HTTP --> Guard
    Guard --> RpcPool
    Guard --> SwrCache
    Guard --> MediaStream
    RpcPool --> SwrCache
    SwrCache --> DbPool
    Notify --> WS
```

| 层级 | 关键机制 | 已落地参数与边界 |
| --- | --- | --- |
| 前端请求调度 (`core/request-scheduler.js`) | P0–P3 四级优先级、同参数在途只读去重、多调用方独立 `AbortSignal`、同文档面板共用调度实例 | P0（`thread` / `history` / `session` / 写操作 / 回执）直通且让 P2/P3 让路；HTTP 辅助请求总并发 `<= 2`（侧边面板共占 `<= 1`） |
| 共享连接与只读快车道 (`events-client.js` / `events-worker.js` / `channels.js`) | `SharedWorker (elves-events-v4)` 复用单条 `/api/events/ws?bin=1`（不支持时自动直连）；覆盖 `/api/read/*`、`/api/workspace/*`、只读 `/api/settings/*` | 单连接最多 `32` 路在途只读 RPC；前端取消发 `rpcCancel` 穿透中止后端任务；遇 `413` / `429` / 断连自动回落 HTTP 并经非枚举 `excludedOrigins` 规避单次故障次通道 |
| WS 二进制 gzip 帧 (`lib.rs` / `channels.js`) | 固定 6 字节协议头 `[0x7A][0x01][inflatedLen u32 LE]` + RFC 1952 gzip；前端串行 `decodeChain` 保序解压 | `>= 4 KiB` 启用 fast gzip，`< 4 KiB` 保持明文；线上单帧上限 `1 MiB`，明文与 Zip Bomb 硬上限 `8 MiB`（超限回 `413` 改走 HTTP）；支持 `ELVES_DISABLE_WS_GZIP=1` 应急降级 |
| HTTP/2 与隧道兼容 (`configure_http_server` / `frp_tunnel.rs`) | 本机回环、远程监听、FRP 隧道与后台服务统一开启 H1 + H2；FRP TLS 协商 ALPN `["h2", "http/1.1"]` | H1 `keep_alive(true)` + `95s` `header_read_timeout`；H2 自适应窗口 + `20s` PING / `30s` 超时 + `256` 并发流；不开 RFC 8441 Extended CONNECT 保持 WS 通用 H1 Upgrade；`request_host` 支持 `:authority` 并拒重名冲突 `Host`，`cookie_value` 合并 RFC 9113 多条 `cookie` 头 |
| 媒体分片与流槽位保护 (`video.rs` / `workspace/preview/media.rs` / `file-preview.js`) | 开放式 `Range: bytes=start-` 按单片封顶返回 `206`；闭区间、后缀 Range、`HEAD` 与无 Range `200` 保持原样 | 开放式 Range 单片上限 `4 MiB`（`MAX_OPEN_RANGE_CHUNK_BYTES`）；全屏视频弹窗打开时卸载页内 `<video>` 释放流连接，关窗自动恢复进度 |
| 后端并发与实时推送 (`lib.rs` / `preferences.rs` / `storage.rs`) | 核心大锁拆分为 `auth` / `access_policy` / `event_seq` 等细粒度锁；`Projection::push` `Notify` 唤醒推送取代 650ms 轮询；环境探测 SWR 缓存 | `harness.db` 运行时采用 `WAL + NORMAL` + 单写线程 + 4 连接只读池 + 提交后发布与同域写栅栏；退出时持 `USE_LOCK` 执行 `wal_checkpoint(TRUNCATE)` 并切回 `DELETE` |

## Codex 执行引擎

Harness 优先使用 Elves 自己拉起的 Codex app-server（私有服务）：用当前选中的 Codex CLI 执行 `app-server --listen unix://<状态目录>\codex-app-server\<Codex Home 摘要>\app-server.sock`，注入与 stdio 相同的工具环境，进程脱离 Harness 存活。套接字所在目录由 Codex 以私有权限创建，预先建好的普通目录会被拒绝。Harness 每次连接启动 `codex app-server proxy --sock <套接字>`，在 proxy 的标准输入输出上完成 WebSocket 握手，用文本帧收发 JSON-RPC；超过 8 MiB 的请求分片发送。服务身份（PID、进程创建时间、CLI 路径与版本、服务代次）记录在同目录的 `<摘要>.json`，复用和停止前都按身份核对。不使用 Codex 终端版共享的托管 daemon，它的版本自行更新，更新可能中断执行中的任务。

私有服务只在确认没有可继续的任务时停止：引擎空闲释放，或托盘退出、安装升级时没有执行中、等待中的会话与后台终端。当前没有连上的服务（连接断开，或上次留下的服务）退出前先经 proxy 只读核对再决定，读取失败才按状态未知保留。CLI 更新后，服务里没有已加载会话才重启换新，否则沿用旧版本直到下次空闲。私有服务不可用（脚本包装器 CLI、启动失败、无响应）时退回 stdio 子进程，此时 Codex 随 Harness 结束，退出与升级照常放行，执行中的任务随之中断。会话命名等短时推理固定使用独立 stdio 进程，不进入私有服务，私有服务里只有 Harness 自己的会话。

Harness 接上同一代次的私有服务后，对执行中或有后台终端的会话执行 `thread/resume`，恢复流式事件。后台终端只能按命令条目的开始与结束事件跟踪，交接时随服务代次写入 Harness 状态，新连接用会话历史核对是否已结束。当前 Codex 协议不会向新连接补发待处理的审批或用户输入请求，所以等待中的轮次退出后会留在服务里继续等待，重新打开 Elves 后只能停止这一轮再重新发送。

## Claude 执行引擎

Claude 会话通过 Claude Agent SDK 使用的 stream-json 控制协议驱动所选 WSL 发行版里的原版 CLI：`claude --print --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio`，不使用 `--bg` 后台会话，也不识别终端画面。执行状态（`session_state_changed`）、审批与问答与计划确认（`can_use_tool`）、消息回执（`command_lifecycle`）、模型、思考深度、权限模式、打断和历史回退都来自 CLI 的结构化帧或控制请求。不使用 bare、替代系统提示词或跳过审批参数；CLI 经目标 WSL 用户的登录 shell 启动，继承该用户的时区。

三个部分各司其职，代码在 `crates/elves-harness/src/claude_sdk/` 和 `claude_shared.py`：

| 部分 | 位置 | 职责 |
| --- | --- | --- |
| 对端 `peer.rs`、状态机 `state.rs` | Harness（Windows） | 对上层说与原共享连接端相同的帧协议，所以队列、视图和历史投影不变；状态机把 CLI 帧折算成执行状态、待处理请求和回执阶段，不含 I/O |
| 宿主 `host.py` | 所选 WSL | `setsid` 脱离启动它的连接端，持有 CLI，通过 unix 套接字只接受一个连接；Harness 退出、被终止或安装升级时执行中的任务继续，等待审批或问答时保留未答复的请求，重新连接时补发初始化、状态、后台任务和未答复请求；无人连接且没有任何工作时 3 秒后收尾，只剩等待审批时最长保留 12 小时；对连接只限制发送方向的等待（60 秒），读取不设超时，Harness 因用户迟迟不批准或任务长时间无输出而没有写入时不会被当成断线 |
| 读取器 `claude_shared.py`（托管于 `WslSidecar`） | 所选 WSL | 经单 `(distro_lower, user)` `WslSidecar` 内存载入复用：以单 `inotify` fd 驱动会话级增量监听（`shared_delta` / `shared_snapshot`）、原生历史规范化与回退，并承载发现与快通道只读查询，不再为每会话或发现/快通道各起独立常驻 Python 进程。不连接后台、不控制 CLI |

Claude 会话采用 **Virtual Actor 生命周期状态机**（`Passivated / Activating / Active / Draining`，实现见 `crates/elves-harness/src/claude/reclaim.rs`）：

- **冷启动 Level-Based 对账**：Harness 重启后仅扫描存在未决运行态（执行中、等待审批/问答、待发/在途排队或 `pending_steerings`、活跃后台任务或未完成 `compaction_model_restore`）的会话，前置 `RequireRunning` 门控——`Stopped` WSL 零唤醒离线结算并标 `external_transcript_dirty`，`Running` WSL 按每实例 `Semaphore(2)` 以 `attach_only = true` 探测接回，`HostExited` 尾同步后即刻钝化；历史已完成会话保持 `Passivated`（0 常驻进程、0 `SdkReader`、0 `TurnSlot` 冷击穿），在打开或发送前按轻量文件水位按需增量同步（`Stopped` WSL 直读 SQLite 缓存）。
- **空闲钝化与 6 类 `HardPin` 保护（决策 2A）**：后台每 30 秒巡检——持任一 `HardPin`（轮次执行/在途控制帧、待答审批/提问、队列待发/在途/`pending_steerings`、压缩/`native_control`/`compaction_model_restore`/待生效权限、存活 `< 4h` 后台任务、会话锁/编辑 `flock`/`TurnSlot.dirty`）期间禁止钝化；无存活 CLI 的纯读取连接空闲 `0~30s` 快速钝化；有存活 CLI 的空闲会话满 `5 分钟` 钝化，单实例空闲热待机上限 `8`（超限时对安静 `≥ 30s` 非 `HardPin` 会话按 LRU 钝化）。
- **锁内尾帧排空与收口**：钝化全程持有会话级互斥锁，先离线落盘待恢复模型/权限，关闭控制信道写端并等待读泵自然读完尾帧 EOF（防丢末帧 `retired_usage`）及 `SupervisedWslChild` 优雅退出，再从 `self.processes` 摘除回落 `Passivated`；并发新消息、引导、队列轮转或控制命令在同锁内衔接单飞重激活。`release()` 与 `release_for_terminal()` 同步摘表清空 `self.processes`，解除对实例级 `discovery` / `fast_readers` 回收的反向锁死。完全访问（`bypassPermissions`）必须在 CLI 启动时声明，所以只在会话空闲时通过重启 CLI 切换。

同一个原生会话同一时间只允许一个进程写入。发送、编辑历史、压缩、设置目标派发前和启动 CLI 前，发现读取器核对 `~/.claude/sessions/<pid>.json` 的进程登记：会话 ID 相同、进程存活且启动标识与 `/proc` 一致的进程算持有者，按命令行里的宿主、读取器脚本路径排除 Elves 自己的宿主、CLI 和回退用的短进程。别的应用持有时，线程读取返回 `externalWriter` 并置只读，派发被拒绝，网页在输入区原位提示“已在另一个应用中打开”。在 WSL 打开会话时，Open in 返回 `occupancy`，由用户确认后才关闭 Elves 自己的占用（见[Open in 的应用识别与前台显示](product-standards/clients/windows-workspace.md#open-in-的应用识别与前台显示)）。被占用的会话仍显示 Open in 入口，占用只让输入只读。

用户在占用提示上确认“关闭其他占用”后，任一端（本机客户端、网页、PWA、手机、Android，不区分设备，只读访问除外）提交 `releaseExternalHolders`（只接受会话标识，非 Claude 会话返回 409），Claude 服务经发现读取器发 `release_holders`：读取器重新枚举持有者，登记为 `kind=bg` 且带任务 ID 的旧版后台任务先执行原生 `claude stop <任务 ID>`（真实 CLI 验证：只结束进程会被守护进程约 15 秒内重新拉起），其余持有者 SIGTERM，5 秒后仍不退出才 SIGKILL；每次发信号前核对 `/proc` 启动标识，僵尸进程不算持有，Elves 自己的宿主和读取器按脚本路径排除。线程读取在被占用时带 `externalHolders`（只含 PID、类型和入口，最多八项），网页以它判断是否提供该按钮并在确认框里说明占用者；会话能力 `releaseExternalHolders` 对所有设备声明为真。

新版本不兼容旧版本的 daemon 后台任务，旧版代码（daemon 连接、终端画面识别、迁移与退出回收）已删除：旧任务仍持有会话时按“已在另一个应用中打开”处理，不迁移也不自动停止。包含 `nativeJobId` 的 Claude 旧主存档在安装事务内临时备份，成功后删除，新业务记录不再透传该字段；`remote-claude-cleanup.json` 等其他旧文件不由新业务读取或改写。退出响应和管理状态里的 `cleanup` / `claudeCleanup` 保持原结构并恒为已完成。已接受新写入后不能直接恢复旧备份作为无损降级。

## 数据与兼容

共享设置、历史和授权继续使用既有用户状态目录。已发布协议字段、Cookie、缓存键和 Android 标识按兼容需要保留旧名称；它们不作为新产品名。Windows 安装包含 `elves.exe` 与 `elves-manager.exe`，固定工具只由 Elves 客户端内嵌并按需释放。任务看板入口删除。

桌面主窗口关闭收进托盘，明确退出才执行安全回收。回收按原生任务状态和未确认操作判断，结果未知时保留原始回执，不自动重发或把强制终止视为成功。

### 设置文件的读取与写入

`settings.json`（状态目录下，`SettingsStore`）的读取规则：

- 文件不存在时使用默认配置。读取失败、内容不是 JSON 对象，或含当前版本无法识别的取值（如未知的枚举值）时返回错误，错误里写出文件路径；不再静默换成默认配置。原先换成默认配置后，协议代理会按默认供应商转发，代理管理器显示默认配置后再保存一次，就会覆盖全部供应商配置和 API Key。
- 同一份内容只解析一次：按文件字节与上次解析时比较（不按修改时间），相同就直接返回缓存结果；进程内最多缓存 16 个设置文件路径。
- 协议代理、Responses WebSocket 桥接和 Harness 监控循环使用 `load_or_last_good`：当前内容无法解析时沿用本进程最后一次成功解析的结果，每种错误只记一次诊断 `settings.load_failed_using_last_good`。本进程从未读取成功时返回错误：代理请求报错（WebSocket 升级返回 502，不返回 426，以免 Codex 认定该端点不支持 WebSocket），监控循环不调整远程会话状态，同一错误只记一次 `harness.settings_unreadable`。
- 代理管理器保存设置、导入供应商、切换供应商，以及写入 Codex 配置目录（删除会话、保存 `auth.json`）前，读不到当前设置就停止并说明原因，不用默认值覆盖已有配置；只读展示仍沿用上次有效结果。

写入规则：

- 每次写入在 JSON 顶层带格式版本 `settingsVersion`（当前为 `1`），旧版本按未知字段忽略。文件里的版本高于当前程序支持的版本时，当前程序仍可读取，但拒绝覆盖，提示升级后再修改。
- 整份覆盖前，原文件若无法解析，先另存为 `<文件名>.corrupt-<毫秒时间戳>`，再写入新内容，便于人工找回手改的内容。

### 状态文件的原子写入

`atomic_write` 继续用于设置、授权、正文侧文件与迁移清单。Harness 业务元数据及回执改由 SQLite 提交，不再写入旧 JSON 主档：

1. 写入同目录临时文件 `<文件名>.<进程号>-<序号>.tmp`。同一进程并发写同一文件时各用各的临时文件，不再互相截断。
2. 写完调用 `sync_all` 刷盘，再用 `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` 替换原文件；Unix 下替换后再同步父目录。
3. 任一步失败都删除临时文件，原文件保持不变。诊断导出的临时文件清理识别新的临时文件名。

状态文件损坏时的处理：

- Harness 数据库损坏、版本不匹配、必要表缺失，或主库丢失但仍有格式标记、安装完成报告或恢复日志时，拒绝启动，不重新建空库。旧业务文件只由安装器读取，损坏时阻止迁移并保留原件。
- 经 `read_json_or_default` 读取的状态文件（访问密钥、主入口配置等）损坏时，错误里写出具体文件路径；各调用方原有的处理方式不变。会话命名记录已经进入业务库。
- `remote-access-devices.json` 无法解析时先另存为 `.corrupt-<毫秒时间戳>`，记诊断 `harness.remote_devices_unreadable`，再按没有授权设备启动，各设备需要重新登录；原先会直接按空列表启动，下次保存时覆盖损坏的原文件。

### 写操作回执的保留与落盘

回执按“设备 ID + 客户端请求 ID”记录每次写操作的受理状态（`pending`、`completed`、`failed`、`unknown`）、内容摘要和结果，同一请求 ID 重试时返回原结果、不重复执行。实现见 `crates/elves-harness/src/receipts.rs`。

保留规则（每次受理新的写操作前整理一次）：

| 回执 | 处理 |
| --- | --- |
| `pending`、`unknown`、仍受保护的删除回执 | 一直保留，不精简、不淘汰 |
| `completed`、`failed`，创建不满 7 天 | 保留完整结果 |
| `completed`、`failed`，创建超过 7 天 | 结果只保留空值、布尔值、数字和不超过 512 字符的字符串字段，并标记 `receiptCompacted`；队列快照等数组、对象字段去掉。请求 ID 与内容摘要仍在，重试仍按已处理返回 |
| 设备已撤销或已过期 | 已处理的回执随之清除（原有规则） |

总数达到 20,000 条上限时，先淘汰最旧的精简回执，再淘汰最旧的完整回执，连同本次新增一次降到 19,000 条。剩下的全部是不能淘汰的回执时，新的写操作返回 429“结果未确认的操作过多，暂停新的写操作，请先在会话中核对这些操作”；原先回执满 20,000 条后所有写操作都返回 429。

落盘方式：

- 内存中仍保存全部回执。每次改动只更新 `operation_receipts` 中对应记录，由同一状态目录的单写线程按提交顺序执行 SQLite 事务。改动在持有授权锁时提交，释放锁后等待持久确认；成功后才派发操作，失败返回原有 503 并保留核对语义。取消等待不撤销已提交写入，不自动重发。
- 累计 4,096 次变更或 32 MiB 序列化载荷后，将精简和淘汰后的内存回执同步到数据库；启动恢复及正常退出也同步。后台整理失败记录 `harness.storage_write_failed`，不记录回执内容。
- 启动直接读取数据库，把遗留 `pending` 改为 `unknown` 并持久化后再接请求。旧 snapshot + journal 的重放只在安装迁移执行；只有末尾未写完、且没有换行终止的最后一行允许忽略，中间损坏、未知版本和重复键都阻止迁移。
- 尚未同步到数据库的精简和淘汰，异常退出后可能恢复，下次受理时再次整理，不影响请求去重。正常业务不再读取、追加或重写旧回执 JSON / journal。

### 远程设备授权核对

推送事件和请求核对设备授权时，不再每次在全局授权锁内加文件锁并重读 `remote-access-key.json`：先比较访问密钥文件和登录锁定标记 `remote-access-key.lock` 的长度与修改时间，都没变就直接使用内存中的授权状态，变了才完整重读。文件戳在重读前读取，重读期间文件再变化时，下一次核对会再次重读。同一时钟刻度内长度不变的改写理论上可能漏判，监控循环每 2 秒的 `reconcile` 仍完整重读兜底。

### Claude 会话正文与内存观测

Claude 会话正文（`Turns`）按写时复制共享：`conversation(id)` 取副本、启动时收集待重连会话、持久修改保存回滚副本时，克隆只增加引用计数；只有真正修改、且正文仍被其他副本共享时才复制一次。原先每次克隆都深拷贝全部正文，最大的会话侧文件约 26 MB，解析后的内存占用是文件大小的数倍。正文仍在启动时全部载入；按需载入没有实现，原因见下一段。

Harness 监控循环在服务启动约 1 分钟后写第一条诊断 `harness.memory_usage`，之后每 10 分钟一条。内容包括进程工作集、峰值工作集和私有内存（Windows 取 `GetProcessMemoryInfo`），回执及授权设备数量、Claude 会话与正文数量、Codex 已发送记录、压缩详情、队列与删除记录数量、图片与预览缓存大小，以及数据库、公开价格文件和正文目录大小。新增 `storageRecords` 分表数量与 `sharedCaches` 命中、加载、失败计数；旧后台任务计数改为存储格式版本。只记录数量、大小和状态，不写正文、回执结果、密钥或设备名称。

Claude 正文按需载入需要先在约 70 处按会话读取的入口前、在会话锁外预读正文；若在锁内同步读取，最大的会话一次要阻塞其他会话上百毫秒。2026-11-29 实测本机只有 25 个正文侧文件、合计 39 MB，空闲卸载能省下的常驻内存有限。先用上面的内存诊断确认 Claude 正文在常驻内存中的实际占比，再决定是否实现。

### Codex 旧后台任务记录

旧版本曾把运行中的终端误收为后台任务，记录位于 `remote-harness-state.json` 的 `taskRecords` 或后来拆出的 `remote-harness-task-records.json`。2026-11-29 的历史测量为主档 4.75 MB，其中旧字段 3.85 MB；这不是当前 SQLite 的体积或性能测量。

安装器将含 `taskRecords` 的主档和旁档在安装事务内临时备份，成功后删除；导入当前业务记录时去掉 `taskRecords`。运行时不再读取、合并或修复这些旧档，也不保留供人工核对的永久原件。没有原生转后台证据的记录仍不展示为后台任务。

### 关联子智能体汇总缓存

会话页约每 2 秒补读一次关联会话（`relatedThreads`）。2026-11-29 实测每次补读要向 Codex 引擎发 5 个以上请求，90 分位约 0.8 秒、最长 9.5 秒。现在：

- 子智能体状态只读最近一轮的状态和开始时间（`thread/turns/list` 带 `itemsView: "notLoaded"`），不再拉取条目正文。
- 每个主会话的汇总在服务端缓存 10 秒，最多 64 个主会话。引擎连接代次变化，或该主会话收到 `remote/relatedThreadsChanged` 时立即失效；命中缓存时只按当前时间重算已运行时长。
- 同一主会话同时只有一个请求重建汇总，其余请求等待后直接复用。汇总不完整（`subagentsComplete` 为 false）时不缓存。

### 诊断日志降噪

2026-11-29 实测 10 小时内远程执行记录约 6,000 条、占诊断日志体积约 45%，代理管理器的状态刷新约 3,700 条、约 29%，故障记录因此被提前轮转。现在：

- 执行记录 `remote_access.execution` 只逐条写入写操作（带客户端请求 ID）、结果不是 `completed` 的调用（失败、拒绝、结果未知、入队）和耗时达到 1 秒的调用。其余快速成功的读取按分钟合并为一条 `remote_access.execution_summary`，写出各 action 的次数、50/90 分位和最大耗时；监控循环空闲时也按时写出满一分钟的窗口，正常退出前写出未满一分钟的部分。诊断页使用的最近 256 条内存审计记录不变。
- 代理管理器的 `manager.local_proxy_status` 与 `manager.local_proxy_status_settings_load_failed` 只在内容与上一次写入不同时记录；进程启动后的第一次刷新仍记一条作为基线。

### 公开模型价格表

Claude 额度详情、Antigravity 额度详情和会话本轮费用都用 LiteLLM 公开价格表（`model_prices_and_context_window.json`）估算金额，只下载公开规则，不上传用量、消息、实例、账号或凭据。原先三处各自下载、各自在内存保留一份，并写同一个 `claude-public-model-prices.json`：额度详情写精简表，会话费用写完整原表，谁最后写入谁决定文件格式。2026-11-29 实测本机文件是精简表（约 1 MB、5,044 个型号），会话费用读到它时缺少推理 Token 单价和地域倍率。现在统一由 `public_prices.rs` 处理：

- 进程内每个状态目录只保留一份精简表，三处共用。精简时保留三处计价读取的全部字段：输入、输出、推理输出、缓存读取和缓存写入单价（含长上下文、服务档位后缀和 1 小时写入），地域倍率，以及 `provider_specific_entry` 中的 Fast 与地域倍率；说明、能力等其他字段丢弃。
- 表满 24 小时才重新下载（只走 HTTPS、最多 2 次重定向、连接 3 秒、整体 6 秒超时、上限 16 MiB）；失败沿用旧表，最多每 5 分钟重试一次。同一状态目录同时只有一个读盘或下载流程。
- 额度详情只在用户展开弹层时计算，可以等待下载；会话费用随统计响应返回，只取内存中的表，读盘和下载在后台进行。
- 文件名不变，只接受 `format: 2`。已知旧格式只由安装器转换，保留原 `fetchedAtMs` 并标记 `needsRefresh`；无法安全转换的可重建缓存失效。正常运行的下载器仅生成当前格式，不保留旧格式读取分支。

## Harness 统一存储与共享缓存

实现日期：2026-11-30；开发基线：`03389b5f62f47154a64bc96ab5b927df7ef6581c`。以下描述统一存储与共享缓存实现，真实用户数据的安装升级仍待实机验收。2026-11-29 的体积、内存与耗时保留为历史证据，本轮没有进行真实性能对照。

### 范围与本轮修正

只调整 Harness 自有数据的访问、持久化与缓存管理。代理管理器、独立协议代理、代理配置、请求记录和代理缓存保持现状，不新增 `proxy.db` 或 `proxy-cache.db`。定时任务继续暂缓，其调度逻辑与专属存储不迁移。

| 范围 | 改造前 | 当前工作区实现 |
| --- | --- | --- |
| SQLite | 已有 `rusqlite`，`elves-data` 访问原生数据库 | 新增 Harness 自有 `harness.db`，原生数据库归属不变 |
| 多端额度 | 已有按实例、账号隔离的服务对象与查询合并 | 复用采集器，统一缓存策略、计数与 `cacheStatus`，向页面保留明确失败原因 |
| 额度持久快照 | 独立 JSON 保存最后完整双窗口 | 进入 `quota_observations`，不按普通缓存过期清除，恢复仍核对实例与账号 |
| 公开价格 | 三处已共享同一价格表 | 保留 24 小时刷新与失败退避，旧格式移到安装阶段 |
| 模型、Skills、关联状态 | 已有连接代次、参数缓存及失效保护 | 迁入 `cache.rs` 统一策略和计数，保留原有容量及失效机制 |
| 业务主存档 | 多份 JSON，部分附带历史兼容分支 | 按域拆成 SQLite 记录；旧 taskRecords 原件归档，运行时不再迁移 |
| 回执 | JSON snapshot + journal、分级保留 | 单条事务写入、FIFO 持久确认，保留原请求身份及未知结果语义 |
| 安装迁移 | 旧目录复制与程序替换缺少统一启用门槛 | 临时安装入口转换、校验、备份、启用与恢复；pending 未解除时拒绝业务启动 |

源码入口：[统一存储](../crates/elves-harness/src/storage.rs)、[安装迁移](../crates/elves-harness/src/storage_upgrade.rs)、[缓存策略](../crates/elves-harness/src/cache.rs)、[额度快照](../crates/elves-harness/src/quota_snapshot.rs)、[公开价格](../crates/elves-harness/src/public_prices.rs)、[Windows 安装脚本](../scripts/installer/windows/Elves.nsi)。

### 数据分类与存放位置

“缓存”按能否安全丢弃区分。原生接口可以再次返回最新额度，但不能重建十天前的最后一次完整记录，因此额度历史快照需要持久保留，不能采用普通缓存的淘汰规则。

| 类型 | 本项目中的具体对象 | 存放位置与清理规则 |
| --- | --- | --- |
| 简单配置 | 启动和监听配置、低频人工配置；现有 `settings.json` 含代理字段 | 保留 JSON / TOML 文件及现有归属；不整份迁入 Harness 业务库 |
| 持久业务记录 | 项目登记、会话身份与标题、置顶、共享偏好、实例偏好、会话权限选择、队列、目标、命名记录、优先事项 | Harness 自有 SQLite 业务库 `harness.db`；按业务操作更新，不按缓存容量删除 |
| 操作与恢复记录 | 请求回执、已发送身份、内容摘要、历史编辑关联、删除保护、模型恢复记录、后台终端交接证据 | 同一业务库；保留原 ID、状态和时间；重启后核对原生状态，不据此自动重发或认定仍在执行 |
| 必须保留的观测记录 | 同实例、同账号、同模型组最后一份完整额度；无法从原生重建的已确认耗用与控制证据 | 业务库中的独立观测记录；共享内存保存读取副本，完整额度不按 72 小时或 LRU 淘汰 |
| 可重建查询缓存 | 模型 / Skills 目录、关联会话汇总、文件列表和预览、原生正文投影、公开价格表 | Harness 共享内存及现有文件缓存，按类型控制容量与失效；价格仍用现有单文件。本轮未引入 `harness-cache.db`、Moka 或 Redis |
| 文件与日志 | 上传原件、仍被草稿或队列引用的附件、会话正文侧文件、诊断日志 | 文件系统；业务库只存需要的索引与引用，日志轮转单独管理，原始附件不能按预览缓存淘汰 |
| 客户端私有数据 | 草稿、未知回执恢复、阅读位置、窗口外观、Cookie、系统通知权限 | 仍由各端本地存储持有；不能为“共享缓存”把它们合并到其他设备 |
| 原生及授权数据 | CLI 的 SQLite / JSONL / 配置、登录凭据、本机与远程设备授权 | 沿用既有来源、保护和协议；本次不更换账号凭据、设备 ID 或 Cookie |

业务库分为 `projects`、`session_records`、`session_preferences`、`message_queues`、`operation_receipts`、`operation_records`、`shared_preferences`、`instance_preferences`、`permission_selections`、`naming_records`、`priority_records`、`quota_observations`、`deletion_guards`；`document_shapes` 保存对象/数组形状，`storage_metadata` 预留格式元数据。记录按 `(domain, section, record_key)` 唯一，以 `ordinal` 保留顺序，JSON payload 保留业务字段，并提取实例、会话、状态和观测时间用于查询。

Codex 的各业务字段分别落表；Claude / AGY 按会话保存元数据，队列随所属会话提交，回执按请求单条更新。领域模型仍在内存中，提交时计算差异，只更新内容或顺序实际变化的行。这是统一持久层，并未将所有业务读取改成 SQL 查询。正文侧文件和附件继续使用文件系统；非共享 Claude 正文、不能生成规范侧文件名的已支持会话身份，正文随持久会话记录保留，不改名或丢弃。

### 现有文件按字段迁移

以下转换只在安装入口执行。完成报告记录各域实际 SQL 行数、可重建缓存失效数、变更/备份文件数与备份批次位置；位置只标识原安装批次，不代表副本仍存在。安装期间的固定备份清单记录每个原路径、暂存/备份编号及 SHA-256，不包含凭据内容。成功后的清理遵循[安装备份规则](product-standards/clients/windows-workspace.md#elves-安装启动与-harness)。

| 当前来源 | 持久保留的内容 | 可重建或单独处理的内容 |
| --- | --- | --- |
| `remote-harness-state.json` | `localProjects`、置顶、偏好与会话设置、`queues` / `queueGates`、`edits`、`sent` / `sentHashes`、分支与持久侧边关联、已答问记录、设备关联、删除记录、模型恢复及已有控制证据 | `backgroundCommands` 只作为待原生核对的交接证据；带 `taskRecords` 的主档与旁档在安装事务内临时备份，成功后删除，活动记录不保留该字段 |
| `remote-claude-sessions.json` 及正文侧文件 | 会话 / 原生 ID、所属 WSL 配置、项目与标题、置顶与已读、权限版本、队列、原生控制关联、历史编辑关联、已确认耗用与模型恢复 | `nativeStatus` 等快照仅作展示或核对依据；正文先保留现有侧文件，只有确认可从原生重建的投影才允许清除；内存 `live_preview` 不迁移为正式正文 |
| `remote-antigravity-sessions.json` | 会话 / 原生 ID、实例、项目与标题、权限版本、队列与目标、编辑关联、模型恢复 | 转录文件戳、投影版本等现有字段保留，读取时继续按原生文件核对；`active_turn_id` 等状态不能直接恢复执行或审批权限 |
| `remote-shared-settings.json`、`remote-instance-preferences.json`、`remote-session-permissions.json` | 共享设置与修订号、按实例偏好、按会话权限选择及版本 | 不迁移客户端系统权限，不改写 CLI 的原生配置 |
| `remote-conversation-naming.json`、`harness-recent-priority.json` | 手动命名标记、已计数消息身份、命名尝试与修订、优先事项成员及修订 | 进程内任务和锁不迁移，不能因重启重新执行已受理的命名 |
| `remote-access-receipts.json` + `.journal`、`<backend>-permanent-deletions.json` | 先按顺序重放 journal，保留请求身份、payload 摘要、原状态与时间、删除目标及保护关系 | 不把未知回执当失败或成功；不因迁移丢掉去重信息，也不触发原生删除 |
| `quota-snapshot-v1-*.json` | 来源、实例绑定、账号 scope、模型组、原采集时间、完整 5h / 7d 窗口及匹配的统计 | 迁移后仍须核对账号才能展示；不能用迁移时间刷新额度或跨账号恢复 |
| `claude-public-model-prices.json` | 可用的当前格式价格缓存及原采集时间 | 已知旧格式在安装阶段规范化并标记过期；损坏或不能安全转换的可重建缓存可失效，记录原因，正常运行再经当前格式采集器获取 |

`settings.json`、访问密钥与设备授权、原生 CLI 数据、客户端恢复库、定时任务专属文件均不进入上述业务格式迁移。共享回执如果被定时消息引用，必须保持原请求身份和状态语义。

### 共享缓存的范围与刷新

本轮“多端共享”指连接同一 Harness、且有权读取该对象的本机客户端、网页、PWA、Android，共用该服务采集的数据；不同主机上的独立 Harness 不自动同步数据库，也不因邮箱相同共享账号数据。共享结果之前，每次请求仍核对当前设备权限。只读设备可以读取允许展示的结果，但不能借缓存刷新启动被禁止的 CLI 查询。

缓存键按数据实际范围组合，不把设备 ID 加进可共享的原始查询缓存键，也不把必要的实例、账号或目录身份删掉：

| 数据 | 共享范围 | 保留的刷新 / 失效策略 |
| --- | --- | --- |
| Claude 额度 | 状态目录 + backend + WSL 发行版 / 用户 / CLI 配置绑定 + 经 CLI 确认的账号 / 授权 scope | 60 秒刷新与失败退避；先返回已有完整结果，过期后台查询；同键只执行一次采集 |
| AGY 额度 | 状态目录 + backend + 本机 / WSL 实例绑定 + 账号 scope；分组分别发布完整窗口 | 保留手动刷新和“新账号 / 新分组缺完整记录时首次查询”；60 秒内复用；不改成定时轮询 |
| 本地用量估算 | 同实例 / 账号 + 原生会话数据范围 + 额度窗口起止 + 统计来源版本 | 展开详情时按需读取；旧窗口统计不绑定到新窗口；与官方额度和公开价格估算分别标明来源 |
| 公开价格 | 同一状态目录 + 来源 + 格式版本 | 保留现有单份表、24 小时更新、失败至少间隔 5 分钟；不能作为官方账号账单 |
| 模型及能力 | 原始目录按实例配置、原生连接代次和完整查询参数；展示结果额外绑定偏好修订号 | Codex 现有目录读取为 30 秒；强制刷新和配置变化失效；其他实例继续使用自己的原生获取方式 |
| Skills | 实例配置 + 连接代次 + 规范化工作目录 + 查询参数 | Codex 现有 5 秒缓存及强制刷新；不同项目不混用 |
| 关联会话汇总 | 实例 + 主会话 + 连接代次 + 关联版本 | 保留 10 秒、最多 64 个主会话；关联事件失效，不完整集合不缓存 |
| 文件、变更与正文投影 | 实例 + 项目 / 会话 + 路径 / 查询参数 + 内容版本或文件戳 | 只复用同一来源版本；删除、编辑、目录变更、授权变化后隔离迟到结果 |

额度响应新增 `cacheStatus`，包含 `state: fresh | historical | empty`、`observedAtMs`、`refreshing` 与 `error`；错误区分不支持、未登录、不完整、查询失败和存储失败。原有额度数据、来源、窗口与时间字段保留。失败不覆盖最后完整结果；当前页面用已有通知提示，同实例相同错误去重，详情保留失败说明，首次没有完整记录时仍隐藏额度底栏。

额度的 72 小时是资料有效期和陈旧标记，**不是最后完整快照的删除期限**。按模型组原子发布同次采集的 5h / 7d，窗口到期或部分响应保留上次完整记录；换账号、失去账号授权或用户清除时失效；读取、复制、落盘和迁移均不延长原采集时间。产品行为以[额度底栏规则](product-standards/sessions/usage.md#claude-额度底栏显示)为准，客户端恢复继续遵循[展示缓存与恢复](product-standards/sessions/display-cache-and-recovery.md)。

额度存储失败分开处理：写入失败标记待补存，下次发布相同内容也会重试，保留原采集时间；读取失败只保存错误，不能生成待写的空值。读库失败后按 60 秒退避，在同实例、同账号再次绑定时重读；明确取得新观测或执行清除后取消旧值重读。换账号不会重试上一账号的待写记录，这些存储重试不会新增 CLI 查询。

磁盘额度记录必须先通过完整性与身份校验，再判断是否属于旧账号。`binding` 与存储主键不符、缺少账号 scope 或 scope 为空时，报告读取失败并保留原记录；只有记录有效、属于本实例且与当前已核对账号不同，才按换号清除。

### 模块与数据库决策

- `storage.rs` 提供统一持久层，`cache.rs` 集中查询策略和统计，`storage_upgrade.rs` 只供安装进程调用。领域模块保留自身业务校验和文件适配，不再直接写旧业务 JSON。
- 同一规范化状态目录复用一个数据库句柄和单写线程。事务只包含 SQL；原生 CLI、网络与正文文件 I/O 不占用数据库事务。最后一个句柄释放时排空写队列，之后才允许该目录重新打开。
- 单域提交在 `IMMEDIATE` 事务内完成，带预期版本的修改冲突返回 409；回执派发前持久确认。SQLite 不替代外部派发回执或文件删除结果，文件与数据库之间也不是一个事务，仍沿用原有恢复记录与写入顺序。
- 回执进入写队列后，由独立任务等待受理落盘并继续派发或清理失败受理；HTTP 调用方取消等待不会丢弃这项责任。受理落盘失败返回未发送，业务尚未执行；完成回执保存失败仍按结果未知处理，不自动重发。
- 手动命名保护与用户发起的恢复、重试、重新命名，在同一锁内修改记录并保存；失败恢复该条记录，不留下可被后台恢复扫描执行的 `force / queued` 状态。已实际送达的消息计数仍按原观察规则处理，不随用户控制操作一起回滚。
- Claude 的主记录与正文侧文件分别追踪写入批次的完成顺序。较晚成功或失败确认均阻止迟到的旧确认覆盖状态；替换同 ID 会话后，旧正文确认不能证明新正文已保存。批次序号仅在内存中使用，不改变存储格式，也不随业务回滚倒退。
- Antigravity 持久化失败时恢复已提交的业务元数据，保留当前正文与运行观察，同时暂停新的写操作和自动队列/目标派发，避免失败队列被后来的事件意外保存。停止仍尝试原生取消；取消已发送而状态保存失败时明确返回待核对错误，不宣称任务已经结束。检查磁盘并退出、重新启动 Elves 后才恢复业务。
- 内存缓存继续使用已有请求合并与代次失效机制，不引入 Moka、Redis 或额外缓存库。原生只读缓存最多 64 项、单项 256 KiB；关联汇总最多 64 个主会话。客户端既有容量继续保持：只读 IndexedDB 32 MiB / 64 条 / 单条 6 MiB / 默认 7 天，正文内存 5 会话 / 6 MiB / 250 轮 / 3000 条目，额度页面内存最近 16 个实例。
- `harness.db` 与可重建缓存分开管理。缓存维护不能清除业务回执、删除保护或完整额度观测。格式通过 SQLite `application_id` 与 `user_version=1` 校验，独立 `harness-storage-format.json` 证明目录已使用过业务库；破坏兼容的格式变更必须递增版本并增加安装转换。
- 结构目录缺失但分表仍有记录时，整域与单条读写均报错，不用默认空值重建目录；整域读取与提交还核对记录所属表和已登记字段，异常时保留原数据。文件状态检查失败与文件不存在分开处理，损坏链接也算已有数据的证据。
- 继续使用锁定的 `rusqlite 0.32.1` / `libsqlite3-sys 0.30.1` 与 5 秒 `busy_timeout`。2026-11-30 初版采用 `DELETE` journal + `FULL` synchronous 单连接；后续并发升级后，运行时主库已改为 `WAL` journal + `NORMAL` synchronous + `wal_autocheckpoint=1000` + 单写线程与最多 4 连接只读池（`MAX_READ_POOL_SIZE = 4`），无关域实现零阻塞并发 WAL 读，同域在途异步写插入短 FIFO 写栅栏保障“读己所写”与提交后发布，正常退出或句柄关闭时在持有 `USE_LOCK` 期间执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并切回 `DELETE` 避免残留 `-wal/-shm` 文件；安装迁移与离线校验仍保持 `DELETE + FULL`。
- 保持 `Harness → core / data`、`data → core` 的依赖方向，不让 core 反向依赖 Harness，也不以统一存储为由让代理复用 Harness 业务库。共享 `settings.json` 的跨进程读改写问题仍是已知边界，本次数据库改造不能声称顺带解决代理设置竞争。

### 安装专用迁移与失败处理

`Elves.nsi` 先把新程序释放到 `$PLUGINSDIR`，沿用现有退出流程，旧目录复制成功后调用 `elves.exe --install-harness-upgrade --install-dir <绝对路径> --package-dir <绝对路径>`。两个迁移入口返回非零时均设置安装失败并中止，不创建成功快捷方式。专用入口不打开窗口、不启动 Harness、代理、命名或原生 CLI。

1. **确定用户与锁。** 安装使用 `RequestExecutionLevel user`，沿用当前用户状态目录；自定义目录必须显式提供绝对 `ELVES_STATE_DIR`，不会猜测其他进程的环境。取得 `harness-service.lock` 和 `harness-storage.lock` 独占锁；正常库使用者和独立只读检查都持共享锁，无法取得独占访问时停止。运行时取得存储锁及初始化锁后再次核对 pending，避免使用第一次检查后的过期结果。
2. **固定来源。** 在状态目录同卷的 `migrations/harness-storage-<UUID>/` 临时备份需要转换的旧来源，再仅从备份解析。新旧程序及格式标记内容一致时只登记指纹，不复制也不替换；目标缺失时只暂存新文件，不生成旧副本。缺失来源也登记，转换结束后出现同名新文件或原件变化都会阻止启用。恢复目标限制为 Harness 数据与两个程序，拒绝越界和链接路径；代理设置与凭据不在白名单内。
3. **转换与校验。** 创建 `database.new`，严格检查重复 JSON 键、业务结构、回执版本、额度绑定与双窗口，逐域回读比对并统计实际 SQL 行数，执行 `integrity_check`，关闭数据库后刷盘。已有当前库也逐域检查结构目录及业务值，复用各域实际读取规则，不能只依赖 SQLite 页面完整性或 JSON 合法性。回执身份和状态、删除保护的 4096 个原生 ID 上限由安装与运行时共享校验。旧内联 Claude 正文转为当前侧文件，临时 preview 不成为正式消息；旧主档在安装事务内临时备份，成功后删除。价格缓存仅接受当前格式或转换已知的无标记旧表；未知格式缓存失效，其原件在安装事务内临时备份，成功后删除，不能冒充当前格式或重写采集时间。
4. **持久化恢复信息。** 固定 `manifest.json` 保存目录、操作路径、`before-N / after-N` 对应关系和前后 SHA-256；根目录 `migrations/harness-storage-upgrade.pending.json` 单独保存 `prepared / committed` 阶段。任意 pending 都阻止正常业务启动，备份清单本身不授权自动降级。
5. **按顺序启用。** 先替换能够识别 pending 的两个程序，再启用侧文件和格式标记、新数据库，最后从活动位置移走已归档旧文件。失败时先检查全部恢复目标及所需备份，再反向恢复数据、最后还原旧程序，避免还原到一半才发现其他目标被改动。每次替换使用刷盘与原子文件替换并核对 hash；检测到外部改动时保留现场，不强行覆盖。
6. **完成与重入。** 替换完成后再次校验实际数据库的完整性与各域业务值；失败仍走旧组合恢复。写入 `committed` 后保存 `harness-storage-v1.done.json` 报告，最后移除 pending；不生成清理凭据。有 pending 时先核对固定清单完全一致；清单缺失、损坏或不符均保留保护，所有批次都是恢复材料，一个不删。未提交批次可恢复旧组合；已提交批次核对所有目标仍匹配启用后的指纹后解除 pending，不自动降级。再次安装验证当前库，不重新导入旧数据。提交后的空间清理仅将异常写入 `report.cleanup.warnings`，不得因为清理失败返回安装失败或重新留下 pending。
7. **提交后清理。** 用户于 2026-12-04 选定方案 B：安装成功且 pending 不存在时，所有批次都只是副本，仅存在于备份中的旧数据原件也一起删除。仍持有两把独占锁时，扫描 `migrations/` 下每个 `harness-storage-<规范 UUID>/` 普通目录，不要求清单、清理凭据、身份匹配或只含程序。全目录预检只允许普通文件 `manifest.json`、`before-<数字>`、`after-<数字>`、`database.new`、`.elves-upgrade-*.tmp`，以及上述文件名追加 `.<pid>-<序号>.tmp` 的暂存文件；存在其他文件、子目录或链接时整批保留并在警告中给出路径。通过预检后逐文件删除，再删除空目录，不递归或跟随重解析点；无清单半成品、已回滚和删除中断的批次在下次成功安装时使用相同规则继续清理。完成标记保留用于缺库保护。安装输出和 `installer.harness_upgrade_completed` 日志记录变更/备份文件数、清理目录数、释放字节及保留原因。

旧目录复制仍独立使用 `--migrate-legacy-data`。新增 `legacy-input-attachments-v1.done` 步骤，即使已有旧通用完成标记也会补迁 `desktop-input-files`，保留用户 `.tmp` 附件、不覆盖新目录已有文件、不改动原目录。它验证复制结果，不等于已核对所有历史业务引用的附件可达性。

正常运行只接受当前结构：不双读、不双写、不在首次启动迁移。空数据目录可初始化；已有旧业务文件且没有新库时要求运行安装器。缺库但存在格式标记、完成报告或 SQLite 恢复文件时拒绝初始化，错误格式标记不覆盖。便携 EXE 覆盖旧安装不能绕过这些门槛。

已从正常业务路径移出的旧格式处理：

| 原位置 | 安装阶段处理 | 正常运行 |
| --- | --- | --- |
| `codex/store.rs` 的 `taskRecords` 读取与 `sync_task_records` | 主档与旁档在安装事务内临时备份，成功后删除；导入时移除旧字段 | 不在 `open` / `commit` 中迁移或读取旧字段 |
| `claude_store.rs` 的旧内联正文与 `migrate_legacy_layout` | 转成当前正文侧文件结构并核对引用；原件在安装事务内临时备份，成功后删除 | 只读当前结构，不在 Claude 启动时拆旧正文 |
| `public_prices.rs::read_cache` 的无当前 `format` 分支 | 已知格式转换或使缓存失效，保留原采集时间 | 只读当前价格格式；读取缺失缓存后重新下载属于正常采集 |
| Claude 为旧 daemon 回滚透传的 `native_job_id` 等字段 | 原件在安装事务内临时备份，成功后删除；不接管或停止旧 daemon | 不为旧程序继续在业务模型中往返这些字段；已发布响应字段按协议要求另行保留 |

这里移除的是 **Elves 自有旧存储格式** 的业务兼容。原生 CLI 的协议适配、已发布客户端 API、Cookie 与设备身份兼容继续保留。Windows 安装器无法迁移其他设备上的浏览器 / Android 私有数据，因此本次保留客户端草稿和未知回执格式；可重建展示缓存通过版本失效处理。

### 验证结果与实际验收边界

2026-11-30 首轮开发的验证结果如下（追加边界排查之前）。完整回归之后补齐了 AGY 存储故障下的停止、迁移身份与类型校验及路径保护；随后重新编译，并对涉及的模块执行定向回归。

| 检查 | 结果 |
| --- | --- |
| Harness 完整串行回归 | 876 通过、0 失败、21 按原有标记忽略，耗时 1856.64 秒 |
| 首轮收尾定向回归：AGY、Claude/Codex 存储、公开价格、额度快照、回执、SQLite、安装迁移 | 112 通过、0 失败、1 忽略，耗时 155.98 秒；包含程序与数据共同恢复、重复安装、缺库保护及存储失败后停止 |
| 旧目录与附件迁移 | 6 通过、0 失败 |
| 前端额度、缓存、授权 | 107 通过、0 失败 |
| 工作区资源完整性 | 163 个资源、156 个 JS 校验通过 |
| `cargo test -p elves-harness --lib --no-run` 与 `cargo check -p elves --bins` | 首轮源码编译检查通过，仍有未使用代码警告 |

追加边界排查使用隔离夹具复现出 9 个失败场景，随后修复；修复首批回归 33 项通过，并继续补齐读取恢复、文件状态错误和恢复前完整检查的用例，共新增 13 个边界回归。发现的问题和处理如下：

| 场景 | 原问题 | 修复 |
| --- | --- | --- |
| 数据仍在但结构目录缺失，或记录落在错误表 | 读取可能返回默认空值或把同名记录合并，后续保存可能覆盖原记录 | 拒绝相关读取、单条更新和整域覆盖；安装验证已有库也检查记录结构 |
| 运行与安装发生交错 | 启动仅提前检查 pending，独立只读检查未持升级互斥锁 | 取得锁后重新核对 pending，只读检查也持共享锁 |
| 安装中断后重新运行 | 只信任 pending，不核对固定清单；committed 直接解除保护，恢复也可能先改动部分文件 | 先核对清单及全部目标；恢复前检查所需原件；不一致时保持 pending 和现场 |
| 额度存储短暂失败 | 相同结果不再保存；首次读取失败的空缓存不再重读 | 按账号保存待写状态，相同结果可补存；读失败按 60 秒退避重读，不产生空值写入 |
| 未知版本的价格缓存 | 可能被改成当前格式号后继续使用 | 原件备份后使缓存失效，正常采集器再获取当前格式 |
| 文件状态检查报错 | 部分入口把错误当成不存在 | 传播实际错误，损坏链接仍阻止新建空库；迁移目录与锁检查同样处理 |

缓存容量耗尽时的直接读取也已计入失败统计，避免诊断漏记该分支。以上修复不更改数据库格式版本、代理、定时任务或原生额度采集方式。

第一轮扩展回归覆盖设置、权限、命名、服务退出、会话存储、额度、回执、安装迁移与并发操作边界：251 通过、0 失败、4 按原有标记忽略，耗时 479.58 秒。最后收紧文件状态检查后重新编译，存储、迁移、额度、缓存与回执 43 项全部通过，耗时 1.23 秒；当时的 `cargo check -p elves --bins` 通过。两轮覆盖有重合，不累加为独立用例数。前端与安装脚本该轮未改变，未重复执行上一轮的前端和 NSIS 检查。

2026-11-30 第二轮继续检查内存状态、写入受理和持久确认的交接，用 9 个新增用例复现失败，修复以下 5 类问题：

| 触发场景 | 原问题 | 修复后的行为 |
| --- | --- | --- |
| 请求已进入回执写队列，客户端此时取消等待 | 写盘仍会继续，但业务派发或写失败清理无人执行，回执永久停留在 pending | 独立任务接管确认；成功继续业务，失败撤销受理，不依赖客户端继续等待 |
| 手动命名保护或恢复自动命名保存失败 | 内存保留已失败的控制状态，随后可能意外保存或自动执行 | 失败恢复原记录；修订号达到上限也保留原状态 |
| 额度记录的实例绑定不符、账号范围缺失或为空 | 被当成无匹配记录，绑定账号时可能删除原件 | 先校验记录与主键；异常只报错并保留，合法换号仍可清除旧账号观测 |
| 安装检查已有 SQLite 库或导入删除保护 | 只检查结构，或遗漏运行时的目标数量上限；安装成功后业务仍无法加载 | 新导入和已有库均验证业务值；回执与删除保护复用运行时校验 |
| Claude 不同批次的写入确认乱序到达 | 旧确认可使新状态重新变脏、确认被替换的正文，或清掉较晚失败的修复标记 | 按文件与批次顺序接收确认，失败也推进顺序；不同会话分别处理 |

本轮补充的保护用例还覆盖不同会话正文分别确认、命名修订号上限，以及安装与运行时拒绝同样的非法回执。`storage_handoff_` 定向回归 12 通过、0 失败、0 忽略，耗时 22.76 秒；包含请求取消后写盘成功和失败两条分支。

随后使用同一测试程序串行执行存储、安装迁移、额度、回执、命名、Claude 存档与延迟写盘、删除、授权派发及幂等相关回归：140 通过、0 失败、2 按原有标记忽略，耗时 525.75 秒。该范围包含上述 12 个新增用例，不累计为 152 项。忽略的两项分别需要显式调用真实 AGY CLI 与目标 WSL CLI，本轮未执行。

本轮 `cargo check -p elves --bins` 已通过，仍有未使用代码警告。存储格式版本、代理服务与定时任务保持原有范围；上述开发验证未重新生成安装包或迁移真实用户数据。工作区另有 AGY 额度采集等并行改动，本节仅记录本轮存储边界修复，不将其他改动归入本轮成果。

忽略项包含需显式提供真实 CLI / WSL 环境的验收，以及由父测试单独启动的子进程入口。自动化测试使用隔离目录、模拟输入或受控测试子进程，不等于真实账号和已安装客户端验收。

上述开发验证阶段，NSIS v3.12 的 `/SAFEPPO /INPUTCHARSET UTF8` 安全预处理通过，尚未生成安装包或提交推送代码；没有替换或停止已安装的 Elves，也未进行真实用户数据迁移、安装或发布。

仍需实际安装与运行验收：旧高权限进程、不同账户、自定义状态目录、真实安装中断与磁盘故障、真实附件引用可达性、目标 WSL CLI 额度及多端同时访问、Windows 图形环境无闪窗。当前自动化故障注入覆盖事务失败、源文件变化、程序替换失败、部分启用与恢复，不能代替这些实机结果。

性能仍须用同规模数据比较写入耗时、写入量、常驻内存、缓存命中与真实 CLI 调用次数。本轮完成存储结构与故障边界调整，没有声称已测得性能提升。共享 `settings.json` 跨进程竞争、Claude 正文按需载入、代理管理侧原生数据删除后的文件清理问题仍不在本次实现内。

## 暂缓处理的架构事项

### 定时任务执行记录与重启恢复

- 登记日期：2026-11-29。
- 状态：用户要求先记录、暂不处理；本次未修改定时任务实现。
- 已发现的代码路径：自动领取任务时先修改内存中的 `running` 状态，保存失败后仍返回任务继续派发；启动加载没有针对遗留 `running` 的恢复分支，后续自动领取仅接受 `active` / `error`。
- 可能影响：磁盘记录与实际派发不一致，或重启后任务停留在执行中、无法继续自动调度。这是源码检查发现的故障路径，尚未进行真实服务故障注入验证。
- 后续恢复此项工作时，再统一评估每次执行的身份、派发前持久化、原回执核对及结果未知时的处理；不能仅把 `running` 重置为可执行后自动重发。
- 代码入口：[scheduled_tasks.rs](../crates/elves-harness/src/scheduled_tasks.rs) 的 `new`、`claim_due`、`run_one`；对照 [scheduled_messages.rs](../crates/elves-harness/src/scheduled_messages.rs) 的领取与稳定请求 ID 机制。
