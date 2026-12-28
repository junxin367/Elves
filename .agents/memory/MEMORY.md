> 本目录（`.agents/memory/`）为纳入 Git 跟踪的跨 CLI 共享项目记忆库（WSL Claude `memory` 亦软链至此），供 Claude Code、Codex、Antigravity 共同查阅与同步更新。新增或更新记忆须确保零密钥、零邮箱及零本机私有路径残留；已收编进 `AGENTS.md` / `.agents/rules/` / `docs/` 的规则或已闭环的一次性进度应及时清理（本索引须控制在 22,000 字节以内）。

## 进行中与待启动主线（结项后清理）

- [会话体验根因与规划（12-26）](session-ux-plan-20261226.md) — 分阶段 0～4（含 0.5、0.6、3.5=OPT-042）开发；阶段 0～1（`33751c900`）已提交，阶段 1 独立审核 7 处补修（G1 划词、G2 停止重打、G3 间距统一、M1～M4）并入阶段 2 合并后统一验收；含真实录制、破坏自检 `break-check.mjs` 与帧率/滚动防坑
- [OPT-042 输入区叠层（阶段 3.5）](opt042-composer-overlay-review-20261224.md) — 并入会话体验阶段 3.5；用户选定 `@property … inherits: false` 方案；含掉帧根因、`border-box`/留白扣减等 5 处实现坑点、7 个验收脚本 SHA-256 指纹与绘制后采样法
- [OPT-037 执行提示词（12-27）](opt037-execution-prompt-20261227.md) — 5 阶段按组并行（阶段 1 随时可做，2 等体验 0.6，3 等体验 3.5 且错开阶段 4）；含 UI 细节代决、Claude 运行中动态挂 `elves_history` MCP 与前端 `permissionRevision`/`queueEpoch` 拦路点
- [OPT-037 跨实例切换：背景与实测依据](opt037-cross-instance-review-20261223.md) — 仅空闲切换、恢复旧会话只补缺轮次、只读历史工具不导出文件、后台命令不挡切换、旧实例自启即打断；含三端历史注入、AGY 命令转义与 T3 Code 对照结论

## 三实例协议规律与联调探针

- [Claude 只解析最后一个文本块](claude-cli-parses-last-content-block.md) — `stream-json` 仅解析末尾 `text` 块（决定 `/技能`、`@文件`、`@agent`、`ultrathink` 触发与引用分块排序）；执行中引导整条不解析；Codex `$技能` 全文扫描
- [Claude SDK 传输真实联调](claude-sdk-transport-live-testing.md) — `wsl-elves-us` 隔离 `CLAUDE_CONFIG_DIR`、联调必开 `test_skip_holders.store(false)`、`cargo test` 禁 `CREATE_BREAKAWAY_FROM_JOB`、免编译 `stream-json` 探针、三种外部持有者构造与 `peer.rs` 假宿主写端 EOF 模拟
- [Claude 内存脏追踪与持久化契约](claude-state-sharded-persistence.md) — 落盘已迁入 SQLite `session-store.db`；`Turns`/`Conversations` 脏追踪、`change`（带回滚）与 `change_lazy`（无回滚延迟合并，`spent_requests` 与新会话立即 `flush`）分工及测试重载前 `flush()`
- [Claude 排队续发与自动压缩记录形态](claude-queue-stuck-causes-20261224.md) — 引导合并（`queued_command` + `hostsOwnTurn:true`）、半途自动压缩（`logicalParentUuid`）与未达成压缩（`compact_result:failed`）的真实 JSONL 形态；零额度 14 场景脚本与 WSL 内部计时技巧
- [Claude 引导耗时三处对时定位](claude-guide-latency-diagnosis.md) — `elves.log`（`steerQueued`）+ 会话 JSONL（`absorbed_mid_turn`）+ `harness.db`（`turnEndedAt`）分段对账；主因是 CLI 等待当前前台工具命令结束
- [Claude 模型目录多出同名 Custom 行](claude-cli-model-catalog-extra-custom-row.md) — 顶层 `model` 与 `modelPicker` 仅差 `[1m]` 时 CLI 追加裸行；写入对齐、`equivalentModels`、`catalog_epoch` 缓存失效与免密钥 `control_request: initialize` 探针
- [agy 本地模拟模型与隔离探针手册](agy-mock-gemini-api.md) — 手动/探针启动 `agy` 必设 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 并收尾查 `--bg-updater`/`.new`；零额度接本地模拟 Gemini SSE；顶层 `agy.exe` `USERPROFILE` + `onboarding.json` ConPTY 隔离与提取内置 Changelog
- [AGY 合规边界与上游已知限制](agy-ecosystem-comparison-20261205.md) — Google `#1505` 个人登录交互使用边界；上游 `#1812`（ACP 忽略压缩阈值）、`#1834`（`fork` 无截断位置）、`#1966`（默认模式 MCP 不发审批）、`#1884`（Linux 同目录并发恢复）及 T3/Orca 对照
- [Codex app-server 协议探针与帧序对比](codex-real-cli-e2e-mock-responses.md) — 私有套接字父目录权限、断线 `thread/resume` 与审批不补发、后台终端与 `readState` 事件序；隔离 `CODEX_HOME` 模拟 Responses SSE、三后端帧通道对比与隔离目录孤儿 `git.exe` 清理

## 本机调试、安全边界、安装与诊断

- [Elves AI 调试（CDP）与隔离运行](elves-ai-debug-cdp-access.md) — 开启与无 `Origin` 直连、WSL NAT 须用宿主机 `node.exe`、`/app-resources.json` 核对修订号；宿主窗口内 Agent 禁 `navigate/reload` 防白屏自杀；Debug 启停录制与 `elves-manager` 隔离验证
- [实机与 Debug 测试写操作边界](test-project-write-boundary.md) — 其他项目仅只读，真实 `/api/action/*` 与写文件仅限专用 `test` 测试目录；严禁读写用户日常私有 WSL 实例（按 `distribution` 识别哈希实例 ID）
- [状态目录诊断日志与排查证据位置](phone-diagnostics-log-location.md) — `~/.elves` 下手机上传报告（`remote-client-diagnostics/`）、`elves.log`（含本地拒绝的 WS 握手）、`harness.db`（`operation_receipts`）、公开价格缓存与原生 Codex rollout 路径
- [安装器关停判定与 WER 快照过滤](installer-shutdown-judged-by-running-harness.md) — 安装器自行关停 Elves 绝不 `Abort`、过滤 `thread_count == 0` 的 WER 挂起快照、安装期停 `--proxy-service` 影响及隔离 `ELVES_STATE_DIR` 测 `--prepare-shutdown`
- [删除与发现测试及真实数据只读复测](session-deletion-tests-and-real-data-probes.md) — Linux Python 测试进 CI、Rust/Python 共享夹具双向同步、Rust 删除测试设 32 MiB 栈、WSL `stdin` 只读跑 `prepare/discover` 及 WAL 库拷至 `temp/` 只读打开
- [ConPTY 句柄继承竞态](conpty-handle-inheritance-race.md) — Windows `CreatePseudoConsole` 期间可继承管道被并发 Rust `spawn` 继承致 `reader.join()` 阻塞；Rust 1.95 无稳定 `HANDLE_LIST`，PTY 收尾须有界等待配合 `CancelSynchronousIo`
- [Playwright MCP 输出与增量清理](playwright-mcp-output-in-repo.md) — 截图与 `evaluate` 输出仅限写仓库内 `temp/`；共用工作区下先记 `.playwright-mcp/` 清单、收尾只删本次新增文件

## Windows / WSL 工具链、工作树与编译测试门禁

- [wsl.exe 跨发行版变量提前展开陷阱](wsl-exe-shell-variable-expansion.md) — `wsl.exe -- bash -lc` 会吞单引号致 `$VAR` 提前展开为空串；跨发行版脚本一律走 `--exec ... < stdin`，严禁变量拼接 `rm -rf`
- [WSL 调用 Windows 工具链排障细节](wsl-windows-toolchain-paths.md) — `cargo test` 禁接 `head`、`WSLENV` 传参、非交互 `git push`、删 `mklink /J` 联接须对父目录 `wslpath -w` 防误删主仓 `node_modules`、直调 `git.exe grep` 与 `rustc` 秒编单文件探针
- [Windows 删工作树顺目录联接清空源码](git-worktree-remove-follows-junctions.md) — 工作树内用 `npm ci --prefer-offline` 禁联接主仓 `node_modules`；执行 `git worktree remove` 前必须先 `cmd /c rmdir /s /q node_modules`
- [干净基线副本禁共用主工作区 target](shared-target-dir-worktree-breaks-assets.md) — 同名测试产物会静默覆盖主仓二进制，且 `elves-assets/build.rs` 会固化副本绝对路径；副本须用独立 `--target-dir`
- [多代理并行共用工作区防串改](parallel-sessions-shared-worktree.md) — 先在 `git archive` 干净副本跑通再落盘、改前查近 15 分钟活跃写入、只做局部精确 Edit、混有他人改动时用 `hash-object` + `update-index` 分块暂存提交
- [elves-harness 编译耗时与省时办法](elves-harness-compile-timing.md) — 跨工作树拷 `target` 无效；关闭 debuginfo、`CARGO_TARGET_DIR=target/check` 避锁、纯逻辑下沉 `elves-protocol-types` 有效；单机并发编译上限 2 个
- [Harness Rust 测试并行与夹具注意事项](harness-rust-tests-parallel-blockers.md) — 调试线程 2 MiB 栈上限、`desktop_authorization()` 清空远程设备授权顺序、模块路径过滤与 `--skip tests::` 子串误跳、`nextest` 掩盖进程内竞争及 `jscpd` 大文件参数
- [架构棘轮门禁拆分并行提速](ratchets-gate-split-parallel.md) — `check:ratchets` 默认串行跑 5 个 `jscpd` 范围超 170 秒；注入 `duplicationRunner` 按独立临时输出目录并行可压至约 65 秒
- [同职责重复扫描选型与合并取舍](semantic-duplicate-scan-evaluation.md) — 淘汰 `similarity-rs/ts` 与 `Qlty` 的实测依据；复制 `slopo.db` 进干净副本秒级增量复扫；合并按三项价值判断而非硬行数门槛、小簇盲审、临时验证测试不入库
- [GitHub Actions 工作流与排障](github-ci-workflows-state.md) — `main-tests.yml` 全检、`android-apk.yml` 仅 tag/手动触发、`elves-manager` 编译前置 `build:manager`、CI Chrome `NO_REDUCED_MOTION` 对齐与 WSL `gh.exe` 查日志
- [pgrep / pkill -f 命中自身 shell 陷阱](pgrep-pkill-f-matches-own-shell.md) — 先 `pgrep -af` 核对精确 PID 再 `kill`；模式以 `--` 开头时须加 `--` 防被吞

## 跨代理协作、提示词规范与用户偏好

- [指导意见写成可执行提示词的本仓规范](guidance-as-executable-prompt.md) — 落盘 `docs/待跟进/`、给 `agy` 显式列定向测试声明已确认、运行中禁直接改正式提示词、默认等整轮跑完再盘点纠偏、`.worktrees/` 子代理禁提交、停机查真实违规写入而非 403 拦截
- [Antigravity 会话记录位置与耗时统计](agent-handoff-verify-and-pii.md) — Windows 桌面版、Windows `agy` CLI 与 WSL `agy` CLI 的 `brain/<id>` 路径差异（长文读 `transcript_full.jsonl`）；用工具 `Created At / Completed At` 区分模型推理耗时与命令耗时
- [按 Codex 会话 UUID 审查需求代码](review-by-codex-session-id.md) — 裸 UUIDv7 对应 `.codex/sessions/.../rollout-*.jsonl`；按 `apply_patch` 文件列表划定审查边界以排除共享工作区他人改动
- [额度预算与跨工具模型调度偏好](spend-tokens-on-key-work.md) — Claude Code 内大批量勘探派全新上下文 `sonnet`/`haiku`（禁用 `fork`）；阶段独立复核或重度实现优先提供启动语交由 Gemini 执行
- [规则归属边界与用户级指令文件拓扑](user-level-instruction-files.md) — 模型通用通病写进各工具用户级文件、项目 `AGENTS.md` 只留本仓专属约束；压缩恢复规则仅给 `agy`（Windows `GEMINI.md`），5 份全局文件的同步关系与托管块禁区
- [AI 自查维护事项单独建索引](ai-findings-go-to-separate-index.md) — AI 自行审查出的维护项入 `docs/待跟进/代码维护索引.md`（与优化列表共用 OPT 编号），不混入用户问题/优化列表；架构整改项入 `架构优化方向索引.md`（`ARCH-Rxx`）
- [UI 对比稿须基于实机且支持逐项批注导出](comparison-report-annotatable.md) — 实机采集数值、标题写“元素：属性 基线值，新版值”、逐项带处理决定/意见输入并自动保存 `localStorage`、支持导出自包含 JSON 供下一 AI 执行
- [工程基建优先用成熟工具，仓库只放规则](prefer-existing-tools-only-provide-rules.md) — 格式化、lint、钩子等优先用成熟工具原生能力与配置，不自写筛选/改写轮子；确需自写粘合代码须单列说明缺口
- [用户在东八区，沙箱时钟可能是 PST](local-date-is-utc8-not-sandbox-clock.md) — 代码注释日期、`docs/validation/` 文件名与 `resource-revision.txt` 一律按用户东八区（`+0800`）日期书写，日志时间戳换算注明北京时间
