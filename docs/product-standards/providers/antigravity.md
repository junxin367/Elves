# Antigravity 会话与原生能力

[产品规范索引](../README.md)

## Antigravity ACP 实例

Antigravity 实例同时识别 Windows 本机（`agy.exe`、`%LOCALAPPDATA%\agy\bin\agy.exe`）与已安装 `agy` 的 WSL 发行版环境；在「设置 → 会话实例」中按实例独立启用与停用，默认关闭，启用后可参与侧栏发现、筛选与新建会话。

涉及调用官方运行时与上游在线能力的场景（对话执行、流式输出、模型与思考深度能力发现、会话权限切换、审批与提问、会话发现/创建/恢复/停止、官方订阅与额度查询、隔离命名调用）严格经目标实例的官方 `agy` CLI 公开接口（`agy acp` 协议、官方 TUI 的 `/usage` 与 `statusLine`，以及 `agy models` 等公开查询命令）完成，禁止绕过 CLI 提取凭据或直连私有接口；

本地非敏感状态与用户配置文件（`~/.gemini/google_accounts.json` 登录展示邮箱记录、`~/.gemini/GEMINI.md`、`~/.gemini/config/mcp_config.json`、`~/.gemini/config/hooks.json`、`~/.gemini/config/skills/`、`~/.gemini/antigravity/skills/` 及 Elves 实例偏好）与本地已落盘对话转录（`~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain/<id>/.system_generated/logs/transcript[_full].jsonl`）属于本地数据操作，按本机或所属 WSL 实例直接安全读写。

### 实例发现与官方 CLI 更新

- **已支持能力**：
  - 本机与 WSL 实例自动识别；会话发现只走本地只读索引，不启动 `agy acp`：读取 `~/.gemini/` 下 CLI（`antigravity-cli`）、桌面 App（`antigravity`）、IDE（`antigravity-ide`）三个产品目录的 `conversation_summaries.db`，仅准入真实顶层主会话（跨三产品库全局排除 `parent_conversation_id` 非空、`nesting_depth != 0`、`killed != 0`、`raw_summary` 命中 `hide_from_conversation_list` / 工具与 sidecar 来源 / `NOTICE` / Battle 分支 / `agent_script.{hidden,subagent}`、`brain/*/.system_generated/subagents/*.json` 已登记子智能体、`brain/*/.system_generated/swarm/members.json` 非 `coordinator` 成员、首步 `step_index == 0` 为系统派发 `<SYSTEM_MESSAGE>` 的轨迹，以及 Harness 内存已登记的子智能体 ID；

    仅拦截新扫描候选，不自动清理或删除已进入 `SavedStore` 的既有会话）；每个会话的归属目录以摘要行声明的 `app_data_dir` 为准（为空取所在摘要库的目录），并以归属目录下 `conversations/<id>.db` 或 `.pb` 在盘存在为收录条件，摘要库里没有对话文件的残留行不收录；同一会话出现在多个摘要库时保留更新时间较新的一条；

    单个产品目录读取失败（损坏或被占用）时其余目录的会话照常导入，失败原因写入发现错误状态并在侧栏提示、同时记诊断日志，全部目录都失败时按整次失败进入退避冷却。本机（`local_store::discover_local_sessions`）与 WSL（`antigravity/wsl_discover.py`）两套实现必须对 `scripts/fixtures/agy-discovery/` 下的同一份夹具给出相同的会话集合，修改任一套时同步另一套并更新夹具。

    `session/new` / `session/load` / `session/resume` / `session/prompt` / `session/cancel` 执行对话，续接 App 或 IDE 目录的会话时按会话实际所在目录传 `--app-data-dir`；打开已有会话时优先直接读取本地 JSONL 转录文件以实现即时历史加载，缺失时在后台异步经 ACP 同步，不阻塞界面。
  - **官方 CLI 更新与运行期自更新**：Elves 启动的全部 `agy` 进程（`agy acp`、官方 TUI 额度与回退查询、`agy usage --json`、`agy models`）一律带 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（值必须为 `true`，`1` 实测仍会自更新；WSL 实例经 `env` 传递）：agy 自带的后台更新会无隐藏窗口地再拉起 `agy.exe --version`，在 Windows 11 上弹窗，违反后台命令无窗口的硬规则。禁用自更新不等于不更新：Elves 经官方 `agy update` 主动更新，规则如下。
    - **对用户完全无感**（用户要求 2026-12-05）：更新不弹任何提示，「设置 → 会话实例」等界面不显示更新中、成功或失败，不改变实例状态文字；只写诊断日志 `harness.antigravity_update`（每次结果：成功、已是最新、失败及原因；更新到期后被挡住超过 6 小时另写一条 `deferred`，带原因，只写一次）。失败后台静默退避重试。后续如需交互由用户另行设计。
    - **启动会话任何情况下都不能被更新拖住**（用户要求 2026-12-05）：更新不持有锁，会话启动不等待、不排队。agy 进程只做登记计数，更新开始前看到有进程登记就让路；更新进行中用户启动会话，会话照常立即启动。官方更新器替换文件的方式未能验证，所以启动命令在更新进行中失败（如替换文件的瞬间路径短暂不存在）会重试至多 3 次、每次间隔 1 秒，没有更新时的启动失败立即如实返回；更新自己若因文件被占用失败，只静默记一次失败并退避。
    - **更新对象**：只更新用户在「设置 → 会话实例」里显式启用且未开启「禁用自动升级」的 Antigravity 实例，默认关闭或已禁用自动升级的实例不自动更新（用户在「设置 → 会话实例 → 版本与升级」中点击「检查并升级」仍可手动触发官方 `agy update`）。
    - **检查间隔**：本进程对每个实例的第一次尝试即“启动程序时更新一次”（服务启动约 20 秒后）；之后更新成功或已是最新的，24 小时内不再检查；更新失败按 1、2、4、8 小时退避，上限 12 小时，成功后清零。没有固定周期的轮询：调度器按各实例的下次到期时间休眠，最长 30 分钟（保证新启用的实例及时被发现），只有到期却被挡住时才每 2 分钟做一次不发网络请求的本地复查，等待 WSL 发行版运行时每 10 分钟复查一次。
    - **空闲的定义**：以会话为准，与 Elves 窗口是否开着无关。该实例没有任何会话进程在运行（执行中、等待审批、尚未被回收的空闲进程、受后台命令保护的进程都算在运行），并且最近一个会话进程退出后已安静 10 分钟（会话进程自己空闲 5 分钟后被回收，所以距最后一次对话约 15 分钟）；第一次尝试（启动时更新）不要求这 10 分钟。额度监控、额度探测、模型目录探测等后台辅助进程不算会话活动：更新前会先关闭该实例的额度监控终端（页面可见时它每分钟刷新，一直占着 agy），额度弹窗沿用上次快照。
    - **WSL**：发行版没在运行时不为更新而唤醒它，等用户启动后再更新；不会在用户第一次使用时同步更新。
    - **更新进程**：`agy update` 最长运行 10 分钟（约 250 MB 下载），超时按失败处理；它只影响更新自己，不影响任何会话。关停服务时最多等 10 秒让正在执行的更新收尾，超时不再等，不拖住关停。运维可设环境变量 `ELVES_AGY_UPDATE=off` 关闭后台更新。
    - **已知边界**：用户在外部终端里运行的 agy、桌面 App 和 IDE 不受控，若它们占着文件导致更新失败，记为失败并退避，不结束别人的进程；更新进行中恰好启动会话时，官方更新器替换文件的瞬间是否会让新进程异常退出未验证（只有启动命令失败这一种被重试覆盖）；多个 Elves 服务同时更新同一份 agy 安装时没有跨进程互斥；`agy update` 被强杀在替换文件瞬间的后果未验证。
    - 实现与测试见 `crates/elves-harness/src/antigravity/agy_update.rs`。

### 共享进程与闲置回收

- **共享 `agy acp` 进程池、两级空闲回收与整树终止**（用户要求 2026-12-07 确认方案）：Antigravity 运行时按六元组 `(instanceId, executable, effectiveCwd, dangerouslySkipPermissions, appDataDir, autoCompactOverride)` 分组复用共享 `agy acp` 进程池（`acp_pool.rs`），消除同项目后续建会、恢复与侧边分支时重复执行 `initialize + authenticate`（重复拉起全套 MCP 进程树）的冷启动耗时与多倍内存占用；

  严禁跨项目目录复用（避免启动目录残留在 `Active Workspaces` 并双注入 `AGENTS.md`）。同一分组同时最多保留 1 个 `Active` 宿主，并发冷启动经 singleflight 合并为 1 个进程；单宿主最多同时挂载 8 个活跃会话（超限时并列拉起新宿主接管新请求），累计加载过的历史原生会话（含已 `session/close`）达到 16 个后自动转 `Draining` 换代，防止 Windows 残留 `.db` 句柄无限累积。

  协议层（`acp.rs`）按 `sessionId` 多路复用 `session/update`、隔离各会话独立的 `OrderBarriers`（守住 AGY-009 且互不阻塞）与表单等待状态，按 `request_id -> sessionId` 反查并路由反向请求及 `$/cancel_request`，并对 `session/new` / `session/fork` 返回前到达的早到帧做短期缓存与原子回放。后台每 30 秒执行两级回收：
  - **阶段 1（会话级分离）**：距本会话最近一次收发帧超过 5 分钟、或同实例挂载数超上限（默认 8）且已安静至少 30 秒时，只对空闲目标执行 `session/close` 和解绑，不关闭同宿主其他会话。执行、被动唤醒、压缩、待审批/问答、在途请求、会话锁占用均不分离。本会话已启动未结算的命令、原生已登记的 `schedule` 计时器及已受理但尚待回信的子代理也受保护：宿主转为 `Draining`，最多保护空闲 4 小时。计时器按原生时长另留 60 秒接收回执；保护到期不推断成功或触发。继承历史不保护当前会话，保护并不代表存在可列举的实时后台任务。
  - **阶段 2（宿主级回收）**：`Draining` 宿主在活跃会话与预占位归零后立即优雅退出整棵进程树（先关 stdin 最多等 5 秒落盘退出，超时强杀，立即释放 Windows `.db` 句柄并唤醒路线 2 延迟补删）；`Active` 宿主在活跃归零后先热待机 5 分钟以吸收短时连续操作，期满仍空则优雅退出，衔接 `agy_update` 的 10 分钟空闲更新窗口；

    **常态热待机宿主上限与多项目并发弹性（2026-12-28 OPT-046 决策 3B）**：单实例常态空闲热待机 `Active` 宿主上限收紧为 **`4`**（保留会话级 `max_per_instance = 8`）；获取同实例第 5 个及以上不同 `HostKey` 宿主前及后台回收巡检时，按空置最久优先同步关闭同实例 `0` 会话空 `Active` 宿主，其次解绑全部挂载会话均非 `busy`、非 `pinned` 且已安静至少 `30 秒` 的最久空闲热待机宿主并关闭它。若同实例已有 `≥ 4` 个宿主均包含 `busy`、`< 30 秒` 刚激活或 `pinned` 会话（含活跃父会话的独立附属分叉宿主），**全部放行新建宿主，严禁返回 `503` 阻断真实多项目并发**，待轮次结束并安静满 `30 秒` 后自动收敛回 `≤ 4` 个宿主、空闲满 5 分钟后收敛归零。Windows 本机仍将 `agy acp` 根进程纳入 `KILL_ON_JOB_CLOSE` 作业对象确保整树退出（作业对象绑定失败时退回结束根进程并写 `harness.antigravity_process_tree`）；WSL 经 `wsl_gateway` 去垫片无窗口启动并注入 `ELVES_ACP_CONN_ID` 环境变量。

    回收与换代分别记录诊断日志 `harness.antigravity_runtime_reclaim`（含 `scope: "session" | "host"`、`hostId`、`reason`、`idleMs`）与 `harness.antigravity_host_draining`。
    实现与测试见 `crates/elves-harness/src/antigravity/acp.rs`、`acp_pool.rs` 与 `runtime_reclaim.rs`。

### 消息送达与停止

- 流式正文、思考过程、内置工具与 MCP 工具分流展示（命令、文件变更、内置文件浏览/搜索/通用工具、MCP 集成）、计划、审批与交互式提问、图片与文件附件；输入区模型、思考深度（`thought_level`）与四种权限模式（`default` 询问确认、`accept-edits` 自动编辑、`auto` 自动执行、`bypassPermissions` 无限制模式；
  移除原 `plan` 计划模式项，其中前三项经官方 ACP `session/set_mode` 切换，无限制模式经官方 `agy acp --dangerously-skip-permissions` 启动并在空闲切入/切出时立即释放旧连接经 `session/resume` 平滑重连、不标待生效，运行中切入/切出采用方案 A 保留当前轮次不断流并在桌面入口附 `· 待生效` 与“本轮结束后自动生效。”说明、轮末自动释放旧宿主转正生效，入口与菜单项复用 Claude「绕过权限」图标与 `--permission-elevated-color` 警示色；
  无限制模式命中本地 `PreToolUse` 钩子、Ask 规则或权限上限强制询问，以及无限制待本轮结束后生效期间触发审批时，通过 `approvalHeaderHint` 在审批卡顶部左侧类型身份行同行内联展示原因说明，不含权限模式前缀、不在标题下单独占行、窄屏单行省略不挤压右侧控件、悬停 `300ms` 查看完整说明）。
- **普通消息送达**：直接发送单段文字（含单独或句首 `/` 斜杠命令、`/skill` 及附带图片/引用）时，如果本次写入后，目标实例、产品目录及原生会话的转录在派发前的末尾新增了唯一匹配的完整用户输入（分支/侧边会话首条自有消息允许延续父会话非零起始步骤号；若个别命令未按原文落盘则自动回退 ACP 事件/终态确认），就结束“发送中”，不等首段思考或回复。
  历史同文、纯图片无文字、图片只匹配了文字、输入尚未写完整或归属不明时不因转录误匹配提前确认；**存活管道有界软超时送达确认（`OPT-061`）**：当且仅当新轮次已原子落盘 SQLite、JSON-RPC 请求已确认完整写入存活的 ACP 管道（`write_observed` 已完成且 `runtime.client.is_healthy_for_pool()` 含写管道未断裂校验且仍绑定当前会话），若超过可配置软确认预算（默认 `2500ms`）仍未等到转录刷盘、模型首帧、审批或终态且未收到报错/断连，按 `acp_pipe_written` 结束“发送中”释放回执，同时保留后台 `spawn_backfill_input_step_index` 持续追踪转录补齐精确 `step_index`；若管道尚未写入完成、写入报错、连接已断开或收到原生错误，仍严格按错误或 `outcome_unknown` 保留核对状态，绝不伪造离线成功。已接收不等于执行成功；后续失败继续展示原生错误。
  正常等待只使用原有发送按钮，不新增“等待开始 / 确认响应”的通知或正文；送达不明才走原有核对提示。重连只认同会话同消息的已接收或已排队证据，不能把送达未知当作可重发。
- **运行中引导送达**：遵循统一规则[一条消息的状态和位置](../sessions/messaging.md#一条消息的状态和位置)。AGY 专有实现：派发引导 `session/prompt` 并观测到写入后并行核对两条原生证据：① **转录落盘直认**（无 15 秒上限，由统一查找函数持续确认到底，发出前游标读取超时 1 秒失败后后台自动回扫补齐；跳过其他用户输入、压缩摘要与系统消息；每条确认后持久化记录原生 `step_index` 供排序与去重）；

  ② **前序 prompt 正常让位确认（`prompt_superseded`）**：官方 `agy acp` 受理运行中引导后（`FinishSteer`）会立即让前序在途 `session/prompt` 返回干净 `end_turn`（排除 `cancelled`、错误及已请求停止的轮次），经 25ms 防误判微窗确认本条引导未被原生拒绝、连接与会话归属未变后立即确认接收，以待生效引导态（`pendingSteering: true`）置入正文底部待生效层（推送先发、回执后返并补齐 `turnId`、`pendingSteering`、`sentAtMs`）。

  界面 1:1 对齐 Antigravity App 外发版：慢步骤未结束前，待生效引导固定渲染在正式消息区底部（若本轮存在任务清单 `turn_plan`，任务清单始终固定在引导气泡及其下方承接的“正在思考”指示器之后，避免引导转正后跨过任务清单换位），复用标准用户气泡外观（无状态文字徽章、无脉冲呼吸动画），旧慢步骤后续流式思考/工具/正文始终生长在其上方而不发生错位，进行中的“正在思考”指示器移至新气泡下方承接（上方无进行中工具时收敛为汇总避免重复“正在思考”）；

  后台持续滚动观察转录（`usage_update` 边界立即唤醒，连续失败按 350ms～5s 退避，支持大记录推进与连续多条引导按序晋升），一旦观测到对应 `USER_INPUT` 落盘即按原生记录位置对齐转正（后方已有新内容时按原生顺序插入而非直接置尾）；轮次结束、停止、CLI 退出或重启时，必须先完成两遍核对再决定转正、拆轮通知（拆出的每一轮均发送结束事件）或退回排队区，绝不跳过核对直接清除 `pendingSteering`。两遍核对确认某条受管引导为 `Ineffective` 且宿主不再执行该请求并退回排队区后，同步按该引导的归一化正文与派发时间窗口清理目标会话本地/WSL `.system_generated/messages/` 信箱中尚未进入有效 `transcript_full.jsonl` 的对应未投递用户消息（仅清理 `sender: "user"` 未投递输入与对应 `undelivered/` 标记，完整保留子智能体、后台任务、系统通知及无关文件，拒绝符号链接/NTFS Junction 与路径穿越；`Stopped` 态 WSL 实例直接跳过绝不唤醒）。
- **原生回执与失败状态**：模型、思考深度和普通权限切换被原生拒绝时显示错误，不保存为已生效；切入/切出无限制模式在运行中只保存为下一轮生效，空闲时释放旧连接。准备失败保留队列和原顺序，未接收的引导被原生拒绝后只暂停该待发消息，不把原任务改成失败；已接收后原生返回的失败属于执行结果，保留已确认输入并显示原生错误。断线或服务重启造成的在途结果未知保留核对状态，不自动重发。不支持引导时保留原任务与队列，不自动中断任务。只有确定正在执行才允许普通消息入队，旧 `queueOnly` 标记不能使空闲会话入队。
- **业务保存失败**：恢复最后已提交的队列与会话元数据，保留当前正文和原生运行观察；暂停新的写操作、自动队列及持续目标派发并提示实际错误，避免后续事件把失败操作保存成成功。停止仍可请求；检查磁盘并退出、重新启动 Elves 后，再核对原生状态恢复操作，不能自动重发未知请求。
- **停止回执**：点击停止先暂停该会话的队列和持续目标，再向现有原生连接发送取消通知；连接缺失或写入失败返回实际错误，保留原执行状态。通知写入成功仅提示“已请求停止”，不提前将轮次或工具标成中断；原生返回取消才记为中断，同时自然结束则保留完成状态。停止时已有及之后迟到的审批、选项提问答复为取消，只有答复写入成功才移除；失败保留请求和待确认状态，不影响下一轮提问。会话已空闲时停止只暂停后续派发，提示“本轮已结束”，不重建原生连接或强制结束进程。

与 Codex、Claude 共用的规则见[错误提示、原位重试与暂停队列](../sessions/messaging.md#错误提示原位重试与暂停队列)、[原生问答表单与回答恢复](../sessions/messaging.md#原生问答表单与回答恢复)和[消息操作栏时间](../sessions/conversation.md#消息操作栏时间)。

### 历史一致性与外部回退

- **历史一致性**：原生明确清空计划时清除旧计划；明确返回零缓存命中时显示 `0%`，缺少缓存数据时省略。后台历史发现按同一实例的原生 ID 复用已有记录，不再导入第二个入口，已换绑的旧原生条目也不能更新接续会话的元数据。
  Elves 托管会话经外部 `agy` CLI 接续执行后，读取本地转录时保留已有托管轮次（及其最终原生错误、手动压缩实测耗时与指定模型），仅按受保护前缀之后的原生落盘轮次增量追加并就地刷新外部尾部、按可信原生时间戳推进 `updatedAt`，并在空闲续发或手动压缩前自动先同步本地转录、释放过时的空闲 ACP 连接，避免新托管轮次跳过中间外部对话；缺少原生时间戳时不得伪造排序跳动。
  **已有历史会话首屏只读软等待解耦（`OPT-061`）**：对 SQLite 或内存中已有历史轮次的会话，首屏 `/api/read/thread` 与 `/api/read/history` 并发执行本地转录同步（`150ms` 软等待）与外部占用探测（本机 `80ms` / WSL `150ms` 软等待，实时自托管态优先），超时立即返回 SQLite 既有快照不阻塞首屏，后台单飞跑完同步或占用探测并在发现外部增量变化或确定占用状态反转时经在途只读请求延迟与有界退避补发调度器（等待该会话在途 `detail`/`history` 全部退出后再发第 1 次 `remote/resync`，广播前复核尚未切入自托管，若 `200ms`/`600ms` 内无新 `detail` 核销则最多补发 2 次，核销或删除/关停即停，零常驻轮询）静默更新（WSL 仅确定 `Free | Occupied` 写入 2 秒缓存且过期缓存作为软超时回退受 `30s` 最大陈旧上限约束，本机 Windows 严禁 2 秒常驻缓存仅对超时状态反转保留 `1500ms` 一次性按端交接，`ExternalOccupancy::Unknown` 永不缓存也不触发反转广播；对尚无任何轮次的空壳 `discovered` 首次打开会话维持同步读取并保留并发占用单飞合并，防止首开闪空页）。
- **执行中长轮次节流检查点落盘与中断残缺托管轮次精准回填（`AGY-016`）**：常规托管轮次流式执行期间发生实质步骤进展（新增工具调用或工具进入终态、思考块结束、或公开 `agentMessage` 累计新增 `≥ 1024` 字节）且距上次落盘满 `4 秒` 时，在服务可接收写操作且未进入关停排空时经单轮增量脏写落盘至 `session-store.db`（不重写历史旧轮）；空闲 ACP 宿主或会话级回收解绑前，若存在未镜像的脏轮次，先刷盘清理残留尾帧再断开。服务异常重启或中断后，对受保护前缀中的残缺中断托管轮次（仅限 `agy-turn-*` 且 `status == "interrupted"` 并含服务重启标记或未正常结算完结，严格排除用户主动点击“停止”已正常结算的轮次以保住 `AGY-003` 编辑资格，并排除已完成轮次、手动 `/compact`、`_agyInheritedHistory` 继承前缀与已被 `/rewind` 截断越过的轮次；不限于仅含 1 条 `userMessage`，包含重启前最后 4 秒内 CLI 已落盘但未赶上检查点的尾部步骤）在同步原生 `transcript_full.jsonl` 时按该轮已确认 `userMessage` 文本指纹与秒级时间槽保序匹配对应原生轮次，保留原轮次 ID、原首条用户消息（含 `clientId`、附件、引用及引导状态）、`status: "interrupted"` 及重启错误提示（末尾重启 `error` 项保持位于补入步骤之后），按原生顺序幂等补齐缺失的思考、工具调用与公开回复，并对原生未完结工具条目的 `status` 与 `displayStatus` 统一收敛为终态（绝不残留 `inProgress`），严格不跨 `USER_INPUT` 串入后续“继续”新轮内容；实际补入新条目时推进历史头并触发落盘与 `remote/resync`，重复同步保持幂等不重复刷新。
- **外部回退（`/rewind`）后的已展示消息**：外部 `agy` CLI 执行官方 `/rewind` 并重新发送后，转录追加的新 `USER_INPUT` 会让 `step_index` 倒退，解析器同时给出生效分支与被截掉的失效分支。
  Elves 已保存、已展示的托管或外部轮次，只要在失效分支中按“归一化文本 + 原生时间窗口”命中、且在生效分支中没有命中，就视为已被原生回退，随同一次同步直接移除；这是“合并不得缩短已确认正文”的唯一例外，其余情形（转录暂时较短、读取不完整、仅文本相同但时间不在窗口内）仍保留已有轮次。
  正在执行的轮次与编辑历史继承轮次永不移除。发生移除时历史头换成新的唯一值，落盘成功后先广播 `remote/threadReverted`（前端据此清掉该会话的缓存、已发送展示与实时状态）再广播 `remote/resync`，并释放过时的空闲 ACP 连接；同一份转录再次读取不得重复广播。
  只回退、尚未重新发送时官方转录不留任何回退记录，Elves 无法发现，这是已知限制，不得为此绕过官方 CLI。用户要求（AGY-008）：被回退的旧消息直接消失，与 Claude 外部回退一致。
- **同一条原生回复不拆成两条消息**：Antigravity 的 `session/prompt` 结束回执与 `session/update` 通知分属两条通道，回执返回前，通知泵必须先处理完排在该回执之前到达的全部通知，再收尾轮次；这样回复的最后几个文字片段仍进入同一个助手消息，Markdown 链接和列表不会被切到两条消息里。
  Agent 发来的审批、问答等反向请求同样要等排在它之前的通知（例如它所属的工具调用卡）处理完才登记，审批卡不会早于工具卡出现。实现方式是收帧任务在交付回执或请求前，先在通知队列里追加一个屏障帧，通知泵按序读到即放行，因此先后由同一条队列的顺序决定。

  通知泵、回执任务、请求处理仍是各自独立的消费者，不合并成一个事件循环：发送、停止、编辑回退等命令会在整个命令期间持有会话锁，回退还会驱动终端界面而可能持锁很久，合并后通知流会一起被卡住；等待只发生在回执/请求一侧，通知泵从不等待它们，所以不会互相等待。
  等待上限 5 秒，从屏障入队时起算（顺序处理的多个请求共用同一时刻的上限，不会各等一个 5 秒），通知泵退出或连接中断时立即放行，握手阶段通知泵尚未挂载时不等待；连接中断或未登录时合成的错误回执同样排在已入队通知之后；Agent 发来的与屏障帧同名的帧一律丢弃，不能提前放行屏障。

  超时或等待超过 1 秒只记不含正文的诊断（`harness.antigravity_order_barrier_timeout` / `harness.antigravity_order_barrier_slow`，字段为类型 `prompt` 或 `request` 与等待毫秒），并按原行为继续。
  轮次自然完成后仍出现的文字帧，说明原生 CLI 在回执之后才发出，记一条只含会话/轮次标识、时间差和字数的诊断，不据此合并相邻助手消息，以免把被动唤醒的真实新回复并入上一条。

  已落盘的已拆分历史不做补丁，只保证新数据不再拆分。Codex 的结束信号（`turn/completed`）和 Claude 的结束信号（`result` 帧）与正文片段同在一条有序流里，按原生条目/消息身份合并，不需要这个屏障。用户要求（AGY-009）：同一条原生回复显示为一条消息，各实例一致。
- **历史与压缩错误原文**：本地转录的 `ERROR_MESSAGE` 从 `error` 或 `content` 读取明确文本，按原生步骤身份与先后顺序保留在活动记录中，不裁剪空白、不拼接扩展文本，复制仍使用各字段原文；时间只用该错误记录的原生时间，缺失时省略。`DONE` 表示记录完成，文件末尾有错误也不足以证明整轮失败，不因此覆盖后续成功回复或伪造终态。手动压缩及其模型准备阶段收到的原生失败同样保留原文，明确失败回执复用普通发送的原生错误投影，不退回统一限额模板。

### 额度与实例设置

- `/` 斜杠命令与技能目录：合并 ACP `available_commands_update` 内置命令列表与用户/工作区 Skills 目录，以原生 `/command` 语法填入输入区（全入口统一按目标工作区检查自定义 `goal` 技能（2 秒短缓存、停机 WSL 零唤醒、运行态 WSL 120ms 软等待超时回退并在后台反转时通知刷新），存在时自动关闭原生目标入口且绝不污染全局实例快照）。实例级目录探测一律固定在目标用户 Home 目录执行纯净探测，完整内置命令快照（`commands` 非空且 `supports_native_goal.is_some()`，超时空帧绝不写入覆盖）连同不可逆账号范围指纹与 `agent_version` 按 `instance_id` 随模型目录一起持久化至 `harness.db`（`ModelCatalogCache`，向后兼容旧记录，超 256 KiB 降级剥离命令仅保留模型目录），跨工作区切换与服务重启只要存在未标脏、同账号、同版本的完整实例级快照（即便自然超过 5 分钟 TTL）即毫秒级合并当前工作区本地技能返回并在自然过期时按 `instance_id` 后台单飞 SWR 刷新（0 次同步等待临时 `agy acp` 进程），同时同步打通侧栏 `list`、`models_in`、详情 `cached_goal_support`、`native_goal_supported` 与 `command_names()` 引用转义确保同屏一致；CLI `agent_version` 变更、外部换号/登出、技能变更或显式 `force=true`（同时禁止本次落盘继承旧盘命令）时同步清理内存与磁盘命令快照绝不复活旧命令；首次无内置命令快照触发目录探测时同一次临时会话同时填满模型与内置命令目录，消除 `models` 与 `skills` 双重排队。
- 左下角会话统计与上下文占用环：展示生成速率（`tk/s`）、本轮步数与 Token、累计总 Token、缓存剩余倒计时、点击展开明细（首 Token 时间、本轮耗时、缓存命中率、工具耗时）以及模型上下文窗口百分比环。`/api/read/accountUsage` 实例级 ACP Token 聚合严格零唤醒冷会话 `TurnSlot`、物理零解压 `session_item_outputs`（复用 `load_session_turns_unhydrated` 与冷统计缓存），7 天本地转录用量扫描维护有界 LRU（上限 `1,024` 个文件条目）单文件 `(mtime_ms, file_len, prices_fingerprint)` 增量摘要缓存，文件未变时 0 次重开重解析历史 JSONL。
- 右下角 5h/7d 遵循[额度底栏规则](../sessions/usage.md#claude-额度底栏显示)：进入时先恢复所属实例、账号和模型分组的完整快照；当前可见且有读取权限的页面每 60 秒自动刷新，不再要求手动点击。
  账号邮箱首次确认、超过 24 小时复核周期、强制刷新或已登出重探时：**在支持 `agy login --status`（`>= 1.5.28`）且支持 `agy usage` 的实例上，服务端优先经无窗口 `agy login --status`（约 `1.2s`，零 TUI、不受未完成首次引导阻挡）直接获取精确官方邮箱或 `Unauthenticated` 状态，随后配合 `agy usage --json`（额度）与 `agy acp authenticate`（订阅等级）实现全无 TUI 采集并立即释放残留空闲 TUI**；

  仅当旧版 CLI（`< 1.5.28` 实测返回 `unexpected argument "login"`，记入版本缓存至下次 `agy update` 升级后清零）或 `< 1.5.22` 不支持 `usage` 子命令时，回退经目标实例无窗口官方 AGY TUI（Windows ConPTY 或 Linux/macOS PTY，带 `AGY_CLI_DISABLE_AUTO_UPDATE=true`）执行 `/usage` 并从官方 `statusLine` JSON 确认邮箱与额度（Windows 原生 `statusLine` 回调命令严禁包含双引号，规避上游 Go `cmd /c` 转义失败；

  非 `401` 失败或不完整时回退 `agy usage --json`）；邮箱已在 24 小时内确认且支持 `agy usage`（`>= 1.5.22`）时，稳态 60 秒刷新以无窗口官方 `agy usage --json` 为主通道（不发模型消息、不新增会话记录，成功后立即关闭残留空闲 TUI 减少常驻进程，失败时附带脱敏 `stderr` 摘要并自动回退官方 TUI；

  低版本 `unexpected argument "usage"` 记录缓存至下次 `agy update` 升级后重试；明确 `401` 未登录——含新版 `Please sign in to view account usage`——时各通道均立即标登出且不跨通道误重试；同时按方案 C：设置页点击「重新读取」无视 24 小时缓存强制复核真实邮箱与订阅、ACP 返回订阅等级变化时经 5 分钟防抖后台核对邮箱、用户主动点击展开额度弹窗且距上次邮箱核对超 5 分钟时后台顺带核对邮箱，且 `>= 1.5.22` 每次 TUI 邮箱核对完成后立即释放 TUI 进程不空闲挂机 3 分钟）。

  **多模型分组独立校验与防 ConPTY 降级风暴（`AGY-019`）**：Antigravity 官方额度快照按模型分组执行独立结构合法性校验——每组非空 `id`、至少含 1 个合法窗口（`usedPercentage` 在 `0.0..=100.0`，`resetsAt` 为 `null` 或合法正时间戳，允许闲置分组返回已跨过重置点的 `0 < resetsAt <= observedAtMs` 及单窗口分组），只要 `groups` 非空且无损坏字段即判为完整并持久化放行，按组合并立即更新各活跃分组最新百分比（保留 `lastForecast` 跨周期预估继承且不为单窗口合成残缺窗口）。由此 `agy usage --json` 返回含已到期闲置分组的合法多分组 JSON 时直接命中 `Complete` 并进入 60 秒稳态缓存，0 次回退拉起 ConPTY TUI；仅当 `agy usage --json` 退出码为 `0` 却返回空分组或损坏字段（真 `cli_incomplete`）时受 5 分钟（300 秒）独立冷却门控最多尝试 1 次 ConPTY TUI 兜底，冷却期内跳过 TUI 并记录诊断日志 `antigravity.quota_tui_fallback_skipped`（`cli_unsupported` / `cli_failed` 与 401 登出契约不变）。窗口首次跨过 `resetsAt` 触发 1 次即时重探并推进检查与观测时间戳后，即便上游闲置分组仍原样返回旧 `resetsAt`，不再重入即时刷新或将健康缓存压回 15 秒重试循环。

  WSL 使用所属发行版、用户及 Home 登录环境，后台自动刷新遵守[额度空闲静默保眠](../sessions/usage.md#claude-额度底栏显示)（2026-12-28 OPT-046 决策 1A）：`Stopped` 发行版零唤醒直返持久化快照；`Running` 发行版在 Elves 内连续空闲满 `5 分钟`（0 活跃会话/宿主且未跨过 `resetAt`）时暂停后台 60 秒原生 CLI 额度探测并缓存 WSL 时区 `15 分钟`，前台交互、点开额度弹窗或手动刷新立即恢复。60 秒内及多端并发请求共用同次结果，瞬时失败按 15 秒退避（手动展开 5 秒后允许重试），未登录保持 60 秒退避；点击仍可核对账号并读取本地消耗明细，切换已有模型分组不额外查询。
  页面隐藏或离开后停止页面轮询，监控连续 3 分钟无读取、账号或 CLI 配置改变及服务退出时回收专用进程与回调文件。回调仅由启动参数临时配置，不修改用户设置。首次、失败或部分响应不显示半份额度或预测占位；失败说明保留，旧记录不因重试或回调重放更新采集时间。
- 320px 额度弹窗通过所属实例的两个官方通道分别补齐账号与等级，不要求单一接口同时返回两项数据：后台 TUI `statusLine` 负责更新官方 `email` 与额度（若返回 `plan_tier` 亦一并采纳）；当 `statusLine` 未返回等级且同账号尚无等级记录时，通过同一实例隔离的官方 `agy acp` 只读登录确认与 `authenticate` 补齐 `_meta.antigravity.tier`（不创建临时会话，失败按 10 分钟退避且不影响额度返回），并同步复用已有 ACP 会话及模型目录探测返回的官方等级。

  账号与版本标签与 Codex、Claude 统一持久存储在 `harness.db` 正式表 `account_profiles`（并由 `instance_connections` 维护连接状态），跨重启长期复用、换号自动保留历史账号为 `inactive` 而不删除，不按 72 小时自动清空，仅在显式退出或实例 CLI 配置变化时清除当前账号展示；
  距上次确认超过 24 小时且无自然更新时，先继续展示已有数据并在后台定期复核覆盖。Windows 本机的 AGY 桌面登录缓存是 `app_storage.json` 的 `agy.onboarding.lastLoginUsername`，不用 Gemini CLI 的 `google_accounts.json`，WSL 不借宿主机账号。

  邮箱默认脱敏、可手动显隐；等级标签仅显示 `Pro`、`Ultra` 等（保留原始等级），缺失则隐藏，且不因邮箱尚未确认而丢弃已认证实例由 ACP 返回的官方等级；模型分组切换栏固定按左 `Gemini`、右 `Claude · GPT` 排列（其余未知分组排在其后）。
  确认换号或退出时，旧额度、等级和窗口预测都不再展示给新账号。原有剩余比例、重置倒计时及本地转录消耗估算展示不变。
- 消息排队（入队、引导、编辑、删除、拖动排序）、原生目标（动态探测 ACP `available_commands_update` 唯一宣告的 `/goal` 命令后开放，原文透传 `/goal <objective>` 交由 `agy` 原生执行，仅在当前轮运行期间显示只读目标条，本轮结束自动清除）、定时任务（可选 Antigravity 实例与模型）及跨实例自动会话命名（所有 Codex、Claude、Antigravity 主会话及 Codex 侧边会话共用自动命名配置）。
  **命名引擎边界**：Antigravity 实例与 Claude 账号登录方式（非 API 接入模式）的实例均不支持作为自动命名或提示词优化的执行引擎（Antigravity 下拉项显示“（暂不可用）”并禁用，Claude 账号登录方式直接隐藏不出现在实例选择中；服务端显式保存与运行期均拒绝 `antigravity:*` 及非 API 模式的 `claude:*`），仅作为被命名与待优化的会话对象使用 Codex 或 API 接入模式的 Claude 隔离引擎处理。
- 完整实例设置页：会话实例（按实例隐藏/显示模型）、权限（按实例配置新会话默认权限模式）、自定义指令（读写 `~/.gemini/GEMINI.md`）、统一 Skills 矩阵（与 Codex / Claude 共享 `~/.agents/skills/` 单一源目录，本机 Antigravity 及共享宿主机 `.agents` 的 WSL Antigravity 通过 `~/.gemini/config/skills.json` 顶层 `exclude` 独立启停，Windows 本机同步经 `<state_dir>/antigravity-junction-skills.json` 将外部 NTFS Directory Junction 真实父目录幂等桥接到 `skills.json` 标准 `entries`/`include_only` 并在禁用/删除/卸载时回收，独立 WSL Antigravity 通过 `~/.gemini/config/skills/<id>` 软链接指向宿主机源目录）、统一 MCP 矩阵（与 Codex / Claude 跨实例统一管理，读写 `~/.gemini/config/mcp_config.json` 并按原生 `serverUrl` 同步）与钩子（读写 `~/.gemini/config/hooks.json` 并按具名钩子独立启停；

  仅展示实际配置的钩子，修改后让存量宿主进入 `Draining`，不强杀运行中的会话。旧版命令超时钩子的清理遵循[受管钩子约定](../core/instances.md#受管钩子)）。

## ACP 能力边界

- **受 ACP 协议限制的能力与边界**：
  - **外部占用互斥保护**：读取与写入 Antigravity 会话前只读核对本地/WSL 对应会话的 `presence/<id>.lock` 文件锁与 `conversations/<id>.db`（含 `-wal`/`-shm`）句柄占用；在共享 `agy acp` 进程池模式下，因已 `session/close` 的历史会话 `.db` 句柄可能仍由自家存活共享宿主持有，Windows 侧通过官方 Restart Manager（`RmGetList`）按精确 OS PID 仅豁免“全部句柄持有者均属于本服务对应共享宿主”的情形，WSL 侧按 `/proc/<pid>/environ` 中的 `ELVES_ACP_CONN_ID` 做同等精确豁免，核验 API 失败一律 Fail-Closed 视为占用，且 `presence/<id>.lock` 排他锁永不豁免。
    若检测到 Antigravity App 或外部 `agy` CLI 正在占用该会话，会话页按与 Codex 一致的规则展示“已在另一个应用中打开”并置为只读（保留历史只读查看与“重试”核对），同时拒绝发送、权限修改、目标设置、删除及队列自动派发；观测到外部终端续聊推进转录时同步将曾加载过该会话的旧共享宿主标为 `Draining`，确保下次恢复落到新宿主不读旧内存缓存。
  - **原生目标边界**：官方 `agy acp` 仅支持以 `/goal <objective>` 启动单轮原生目标，不上报目标状态通知，也不支持 `/goal` 查看、编辑、暂停、恢复或清除子命令（`goalPause: false`、`goalResume: false`、`goalClear: false`、`goalEdit: false`）。
    若用户存在同名自定义 `goal` 命令，为避免重名冲突自动关闭原生目标入口；前后端共同拦截 `/goal`、`/goal clear`、`/goal pause`、`/goal resume`、`/goal edit` 与 `updateGoal` 写操作，防止被 `agy` 误作新目标执行；不再由宿主轮询续跑或注入 `[GOAL_COMPLETE]` 提示词。
    如需提前结束当前目标，先点击停止中断本轮，再发消息告知 Antigravity 停止追求该目标。
  - **实时后台任务列表与侧栏 `>_` 图标边界**：开放已落盘原生 `task-<step>` 后台身份、显式声明 `IsDaemon: true` 且当前活跃连接对应 `commandExecution` 仍 `inProgress`（按整轮时间序与因果时间戳核销已退出同名旧调用）的守护命令只读实时列表（`kind: "shell"`、`canStop: false`，排除全部非守护命令、`schedule` 定时器与 `invoke_subagent`，事件驱动零 2.5s 轮询并在 `usage_update` 边界短退避吸收异步刷盘延迟，轮次结束/命令退出/断连即刻归零）与 `task-<step>.log` 末尾 `64 KiB` UTF-8 实时输出（`outputKind: "live"`）；

    同时继续通过所属会话本地转录提供守护命令的历史记录与详情（`backgroundTaskRecords` / `backgroundTaskDetail`）。实时运行态变化随 `thread/status/changed`（含归零 `[]`）同步驱动主会话与侧边会话编辑框描边/占位前缀、菜单呼吸图标与分组以及左侧栏 `>_` 图标（首读未返回前仅更新菜单呼吸同步态，不以空数组遮蔽上一会话快照）。

    仍不开放单任务停止（`stopBackgroundTask` 返回 `409`），也不使用 `session/cancel` 代替。正文只解释已核实的原生续跑，条件见[后台任务展示](../sessions/conversation.md#后台任务展示)。
  - **原生异步唤醒（Reactive Wakeup）最小化运行态兼容**：当主 `session/prompt` 已返回（如上游临时 400 中止当前请求而未取消在途后台任务/子代理），随后存活的 `agy acp` 连接因原生后台任务或子代理回信被自动唤醒并持续推送真实执行流（非空思考/正文或进行中非子代理工具调用）时，服务端将当前会话记入纯内存被动活跃态（与旧末轮历史终态和旧 `_stopRequested` 彻底解耦、不改写已持久化末轮终态、服务重启自然清零），经详情视图与 `thread/status/changed: { type: "active" }` 同步下发权威 `passiveActiveTurnId` 与 `passiveStartedAtMs`，实时驱动侧栏运行态、输入区停止按钮、正文末轮流光与独立续跑计时、流式防回退保护、新消息自动入队（在写锁与异步准备后二次核对真实状态）及 `/rewind` 编辑锁定；

    此时合法审批/提问正常放行并刷新静默窗口，点击停止向存活连接发送原生 `session/cancel` 并标记独立被动停止态（自动取消迟到审批且不受残余帧无限拖延），立即引导（`steerQueued`）明确返回 409 并保留排队顺序。
    收敛退出采用四重边界：ACP 断连或新受管轮次/压缩接管时立即退出；收到 `usage_update` 后经短防抖核对无待审批/无在途非子代理工具且本地原生转录尾行严格推进至 `PLANNER_RESPONSE(status="DONE")` 且无 `tool_calls` 时退出（若为旧轮遗留 `DONE` 或 `ERROR` / `ERROR_MESSAGE` 重试则保持活跃）；

    用户点击停止后在短静默与绝对截止上限内退出；无本地转录可读时由静默看门狗兜底退出。退出时统一收尾所有非子代理残留进行中条目（重启恢复同步自愈）、清零本地转录水位并随 `thread/status/changed: { type: "idle", passiveSettled: true }` 触发当前可见会话自动已读，确保既不误闪未读蓝点也不永久卡死在执行中。

### 会话分支

- **分支到新聊天（标准 ACP `session/fork`）**：按 `agy acp` `initialize` 宣告的 `sessionCapabilities.fork` 动态开放（旧版未宣告自动隐藏）；开放规则与 Codex 共用[分支到新聊天](../sessions/lifecycle.md#分支到新聊天)主规范，仅通过回复下方 `⋯ → 分支到新聊天` 发起（输入区 `/` 菜单已统一移除 `/fork`）。

  **在 `agy >= 1.5.28` 上，服务端随流式 `agent_message_chunk` / `agent_thought_chunk` 与本地转录解析记录各轮对应的原生 `step-<N>` 锚点（`_agyForkMessageId`），并向前端动态声明 `forkHistory: true` 开放任意已结束历史回复分支——选择较早历史轮次时通过 `session/fork` 透传 `_meta.jetbrains.air.fork.messageId` 精确截断后续轮次（仅继承至所选轮次并重算后续用量，不回滚工作区文件）；`< 1.5.28` 旧版仍声明 `forkHistory: false`，仅开放最新进度分支并明确拒绝指定早期轮次（409 提示升级）**。

  新分支与侧边分叉按源会话真实忙态分流宿主策略：源会话完全空闲且无挂起后台任务时，继续复用匹配分组的共享 `Active` 宿主执行 `session/fork`；若源会话处于活跃执行、压缩中、待审批/提问、持未落定原生后台等待或 `live_task_trackers` 含运行中后台任务（含获取 `discover:<inst_id>` 锁后的二次复核变忙），则开辟初始即标专用 `Draining` 态的独立附属分叉宿主执行 `session/fork`（不接纳其他普通新会话，绝不在父会话当前宿主内直接分叉，也绝不替换或降级同 `HostKey` 下父会话正在运行的原 `Active` 宿主，规避上游 `fork.CancelInheritedWork` 浅拷贝污染父会话后台任务状态；分叉会话 `session/close` 解绑后该附属宿主立即优雅退出整树）。新分支继承源会话历史（以 `_agyInheritedHistory` 保护前缀，不与新会话后续独立 `transcript.jsonl` 冲突）、模型、思考深度与权限模式（整段最新分支同时继承上下文统计），原会话与工作区文件保持不变。

### 历史消息编辑

- **最近 7 条消息编辑（官方 `/rewind`）与引导拆轮**：因官方 ACP 暂未提供带工作区文件回滚的原生回退方法（`session/rewind`；`1.5.28` 新增的按轮次 `session/fork` 不回滚工作区文件），Antigravity 主会话在保持终端 `ROWS = 40`（`COLS = 160`）的前提下开放**最近 7 条合规原始用户消息**的编辑（`messageEdit: true`、`messageEditHistory: true`、`messageEditRevertsFiles: true`、`messageEditModelSettings: true`；

  实测 Windows `agy 1.6.2` 在 `ROWS = 40` 下 `/rewind` 末页固定显示 `floor((40 - 8) / 4) = 8` 项，即最多 7 条消息加 `> (current)`，免翻页；更早轮次及子智能体仍保持 `editable: false`）。
  仅当末轮窗口内目标轮次空闲、已完成或已被原生确认取消（用户点“停止”后的 `interrupted`，且无 `error`）、无错误（含 ACP 错误帧拆出的尾部 `error` 项）、非纯压缩、无引导占位且仅含单条用户消息、无发送中/送达未知（`sending`/`unknown`）消息与待处理审批时开放；失败轮次与服务重启时补记为中断的轮次（带 `error`）仍不开放。

  **引导拆轮（方案 B）**：运行中引导确认进入原生 `USER_INPUT` 后，在轮次结算时按原生输入边界拆分为独立轮次（执行中仍保留 `pendingSteering: true` 在底部承接区，确保任务清单不跳动），已落盘的旧版同轮多条已确认 `userMessage` 轮次在加载或提交编辑前幂等拆分并落盘，保证原轮与引导轮均只有单条 `userMessage` 且可各自独立编辑。

  用户要求（AGY-003 / 2026-12-09 队列门控对齐 Claude）：点击“停止”后的合规消息即使存在已暂停/待发排队消息或排队取回草稿也必须仍可编辑（本端处于排队编辑中由前端临时屏蔽，退出即恢复）；回退落盘准备重发前，若原队列处于整队暂停，先固化其中剩余待发/手动暂停项（含编辑原件）为系统 `paused` 再解除全局暂停标志（与直接发送及 Claude 一致），确保旧暂停项不被自动续发且不影响新轮次继续排队。

  **闭环校验导航**：打开 `/rewind` 后一次性解析末页全部可见条目，结合目标文本、仅计真实用户轮次的预期倒序位置及前后邻域指纹做唯一匹配与同文消歧（当实际偏移与预期不符时，单候选与同文多候选均要求双侧无冲突且后邻明确锚定，包括严格核验预期末条后邻确为 `> (current)`，绝不在末尾缺失后邻锚点时仅凭单侧匹配盲目放行；同文或邻域无法唯一无歧义确认或超出末页时取消报错、绝不盲翻页）；导航首轮按计算偏移单次批量发送 `↑` 降低多条编辑延迟，随后回读真实光标位置，发现少移或过冲时自动按 `↑`/`↓` 反向纠偏（最多 6 轮，第 2 轮起退回单步防止震荡），排空回调并最终复核高亮目标与列表未变化后才确认回车。

  2026-12-06 在隔离目录用真实 agy 1.5.24 验证了停在生成中/工具调用中/发出后立即停止的回退；2026-12-22 在 Windows `agy 1.6.2` 实测确认引导消息独立列于 `/rewind`、单次批量 `↑×3` 与 `↓` 纠偏工作正常、且引导与普通多轮回退均保留前序文件并回滚目标及之后文件（同时观测到 `agy 1.6.2` 上游回退后会保留目标 `USER_INPUT` 行并附加 `step_type=101`，引导与普通轮次表现完全一致）。

  编辑框在按钮行左侧以 `--warning-text`（`≥ 4.5:1` 对比度）警告图标与文字提示“提交会回退本轮已修改的文件”（有状态/错误文本时让位于状态提示，按钮行保持单行不折行）。

  提交时服务端在写锁内同步最新本地转录并复核目标未变化、无外部占用，先对该会话执行会话级 `session/close` 分离，将曾加载过该会话的共享宿主标为 `Draining`（已空则直接退出，若同组有其他活跃会话则保持其零打断运行；实测 SQLite WAL 允许在旧宿主 `session/close` 后由外部 `agy` 正常执行 `/rewind`），再通过无窗口 Windows ConPTY / WSL PTY 驱动所属实例官方 `agy --conversation <id>` 执行 `/rewind`（使用会话级 `--settings` 临时挂载 `statusLine` 回调并锁定普通编辑模式，不修改用户 `settings.json`），并行预热新一代共享宿主接棒重发（防止回到曾加载过该会话的旧宿主读到内存脏缓存）；多轮会话原位回退完成后、启动新宿主派发编辑后新消息前，持会话锁与 `discover:<inst_id>` 锁清理该原生会话 `.system_generated/messages/` 信箱中残留的全部未投递用户消息（防上游 `/rewind` 未清信箱把先前已停止的误发引导灌入新轨迹，保留子智能体、后台任务与系统通知），多轮会话续接原原生会话，单轮（含从第 1 轮回退）会话若被 `agy` 清空（`statusLine` 返回空 `conversation_id`）则保持原 Elves 会话 ID 不变、新建原生会话接续并将旧原生 ID 记入已替代列表防止发现重复导入（永久删除会话时同步清理已替代旧原生会话）；

  随后保留原消息本地附件与图片（`/skill` 随正文文本提交，无法安全还原外部图片时拒绝静默丢图并提示），以修改后内容重新派发，不再使用 `session/new` + `systemPrompt.append` 文本重放。

  本地 JSONL 转录与统计解析同步处理 `/rewind` 后追加写入时 `step_index` 倒退的截断语义，确保重读与用量统计只保留生效分支。若目标实例此前仅经 `agy login` / `agy acp --login` 登录而从未运行过交互式 TUI，`agy` 启动后会停在首次引导向导（`Welcome to Antigravity CLI! / Choose your color scheme:`）且 `statusLine.agent_state` 长期保持 `"initializing"`：服务端 `/rewind` 初始化阶段识别该引导画面后立即终止等待并返回 `409` 结构化错误（`errorCode: "agyOnboardingRequired"`，附带该实例精确的纯 `agy` 引导命令与实例名称，绝不空等 25 秒超时；

  额度 TUI 同步识别并快速转入 `-p` / `usage` 兜底）；行内编辑框在输入区与按钮行之间独立折行展示引导提示区（不挤压底部取消/发送按钮行），Windows 本机桌面端（服务端声明 `capabilities.agyOnboardingTerminal`）提供「打开终端完成引导」按钮（经本机专属 `POST /api/workspace/open-agy-onboarding` 仅按 `threadId` 解析实例，固定在目标用户 Home 目录、注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 并持有 `agy_update` helper 租约启动纯 `agy`，不带 `--resume` 不锁当前会话）与备选「复制命令」，远程 PC 网页、手机网页、PWA 与 Android 严格屏蔽本机终端启动并展示对应引导命令与「复制命令」，用户完成首次引导并关闭终端后点击发送即可重试。

  官方 ACP 仍未提供带文件回滚的超过末页任意历史轮次编辑及独立无历史侧边会话；会话删除按[各实例统一永久删除](../sessions/lifecycle.md#各实例统一永久删除)处理，通过本地原生关联索引清理历史，不把缺少 ACP 删除方法降级为仅移出列表。
