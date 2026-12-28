---
name: opt037-cross-instance-review-20261223
description: OPT-037 跨实例切换方案（12-24 后台任务规则按 T3 Code 调研重写，AGY 已用真实模型补测确认）：用户决定、三端历史写入与后台任务实测、打断旧实例的正确时机；S2 三类实例都已用真实模型确认；12-24 查代码补进 11 处没覆盖的问题，并逐条对照 T3 Code 调整（分支改为支持）；AGY 会执行历史里的 /goal 等命令，要套反引号（函数已随 OPT-038 写好）；Claude 会展开写入历史里的 @文件，历史后面要再放一段文字；效果稿由用户安排
metadata:
  node_type: memory
  type: project
  originSessionId: c8181e6b-48f5-4ba6-bbd4-716067e9d65c
  modified: 2026-12-23T14:15:38.162Z
---

2026-12-23 用户让我评审 `docs/待跟进/2026-12-23-OPT-037-多CLI统一会话与上下文接续.md`，随后逐项拍板，我据此重写了方案（三阶段：落地前支持 → 分批落地 → 最后验收），原讨论稿备份在 `attachments/OPT-037/2026-12-23-首轮讨论稿.md`。

**用户决定（12-23）：** 只在会话空闲时切换、不在排队中切换（取代之前的“执行中允许切换并入队”）；切换前的消息不能编辑；首期不过滤敏感信息；交接用“恢复旧会话 + 只补缺的轮次”；只读历史查询要做但**不能导出文件**（嫌文件重复），架构不支持就提前改造；AGY 先由新会话实验，提示词由我写（`2026-12-23-OPT-037-AGY交接实验执行提示词.md`，脚本 `attachments/OPT-037/agy_lab.py`，只用假程序验过收发）。实验已由用户的新会话跑完（27 次真实调用），结果在 `attachments/OPT-037/agy-实验结果.md`，我用原始帧复核过并已更新方案。

**隔离实测（真实 CLI + 本地模拟上游，脚本已删；没用真实模型验过）：**
- Codex 0.174.0 `thread/inject_items`：不触发模型、`thread/read` 看不到、重启 `thread/resume` 后仍在、注入后没发送就退出也不丢、新线程首轮前可注入、`thread/revert` 改写后仍保留；缺结果的工具调用会被自动补 `aborted`。
- Claude 2.1.337 stream-json 用户帧加 `shouldQuery:false`（官方 SDK 类型有此字段）：同样成立，JSONL 里是独立一行，uuid 就是发送帧 uuid。坑：会冒出 `result/success` 和 running/idle 帧，不能当成一轮；写完没发消息就退出的，恢复后发第一条消息时 CLI 会先补一条 “No response requested.”（12-24 复测，`<synthetic>` + `isApiErrorMessage:false`，现有 `native_response_placeholder` 已隐藏）；末尾是注入行时，按界面最后一条传 `last_seen` 会被 `rewind_conversation` 以 `unseen_later_turn` 拒绝，要传注入行的 uuid。Elves 读取器目前只对后台任务通知识别 `shouldQuery`，不会通用隐藏。
- Claude 读工作区外文件默认要审批，启动加 `--add-dir <目录>` 后 Read 和 Bash grep 都免审批。
- AGY 1.6.3 `initialize` 没有历史注入能力，只能信封 + 剥离。

**AGY 真实模型实验（12-23，原始帧在 `temp/opt037-agy/evidence/`）：**
- 我没采纳报告“全部把历史放后面”的推荐：长历史、两次交接、历史工具都只测过历史在前；定为普通消息历史在前、`/` 开头的消息历史在后（前面有文字就没有 `[Slash Command]` 展开）。
- `IsDaemon: true` 的命令会让会话先空闲、结束后自己续一轮；`session/close` 能停住。AGY 没有单项停止入口，且 `live_tasks.rs` 在轮次结束后清空列表。12-24 用模拟接口测清（见下），方案已定。
- 历史工具每次都弹审批（只有 allow_once），要由 Elves 自动答复；AGY 会按交接内容给会话起标题；精简转录里用户消息只剩约 4 KB。
- 再用 `agy_lab.py` 时注意：`reopen()` 不会重设思考深度（实际跑 high）；`agy conversations clean` 不删 `brain/<ID>` 和 `mcp/<工具名>/`，收尾要按完整路径补删。

**历史工具与后台任务实测（12-23，同样是模拟上游）：**
- 工具不用导出文件也能挂：Claude 走 `initialize.sdkMcpServers`（现有 stdio，`--allowedTools` 预放行后免审批）；Codex 走 `thread/resume` 的 `config.mcp_servers`，但会话仍加载时补挂无效，要先 `thread/unsubscribe`；AGY 走 `session/new|resume` 的 `mcpServers`，WSL 里连不到 Windows 回环地址，要经 `/mnt/c/Windows/System32/curl.exe`。
- Claude 后台任务结束后没人发消息也会自动开新一轮；直接杀进程留孤儿，先 `stop_task` 就不会再继续。界面目前只能停 `local_bash`。Codex 后台终端结束后不会自己继续，且有后台终端时不能卸载会话。
- AGY 侧边会话已有“标记拼在首个 text 块开头 + 统一剥离”的现成做法（`antigravity/sides.rs`），但遇斜杠命令会跳过；多段 text 会让送达核对退到慢路径（`input_receipt.rs`）。
- 开发宿主自身所在的私有 WSL 发行版不可用于测试会话：提示词里若写“禁用该发行版”会让执行方误连普通脚本都不跑，应写明“不在该发行版启动目标 CLI、不读写其会话目录，仅运行辅助 `python3` 脚本可以”。

**后台任务规则（12-24 定，取代“Claude 必须先停、AGY 确认后停”）：** 后台命令不挡切换、继续跑；子智能体、监视器、定时提醒点一次“停止并发送”；旧实例自己开始新一轮就打断；命令结束只提示用户，不自动给新实例发消息（产品规范）。依据是 T3 Code 走过的弯路：11-03 拦截切换（#23198）→ 用户额度用完被挡住 → 11-29 改为不拦（#45373），但留下 #59116、#51219、#37000 没修。
- 真实 Claude 2.1.337 实测：要等 `system/init` 出现再 `interrupt`；在 `task_notification` 时打断会回执成功但无效，照样跑完并写文件。停子智能体会引发旧会话自己开始一轮，且当时状态一直是 running，不能靠状态变化识别。关闭输入会先跑完手头一轮。Monitor 与普通后台命令的 `task_type` 都是 `local_bash`。
- Codex 0.174.0 `thread/backgroundTerminals/terminate {threadId, processId}` 可单停一条，另一条不受影响（产品规范还写着“尚未验证”）。

**AGY 后台任务（12-24，真实 `agy 1.6.3` + 本地模拟模型，Windows 与 WSL 一致，做法见 [[agy-mock-gemini-api]]）：**
- 空闲时还在跑的只有守护命令和 `schedule` 带 `IsDaemon: true` 的长期周期提醒；测试、构建不设 `IsDaemon`，会话一直是执行中。90 秒提醒只作用于普通后台命令。
- `session/cancel` 任何时候（空闲也算）都停掉这个会话全部守护命令和孙进程，ACP 没有只停一条的接口；`session/close` 0.01 秒、同进程其他会话不受影响、恢复后不会重启任务。
- 打断它自己开始的一轮：只在 `tool_call_update(completed)` 时取消一次不可靠（WSL 30 次漏 29、Windows 20 次漏 4），0.3 秒后再取消就 70 次全拦住。方案采用这个，代价是其余守护命令一起停。
- 没采用“改默认权限 + 拒绝审批”：能保住其他守护命令，但完全访问（`--dangerously-skip-permissions`）下 `set_mode` 无效，而用户近 14 天 AGY 会话 92% 是完全访问。
- `/goal` 会反复要求模型重读原始请求逐项核对，历史在同一条消息里，可能重做旧要求，只有真实模型能测。
- **真实模型补测（12-24，用户的新会话跑，11 次调用，我按原始帧复核）**：8 项全部成立。守护命令结束到它自己写文件约 8.5 秒，所以要按结束通知打断，不能等看到输出。`/goal` 只测过 3 轮短历史，长历史放在验收项 V6，不通过就不支持它当切换后的第一条消息。
- 看代码发现（未实测）：Elves 只识别带 `DurationSeconds` 的 `schedule`，`CronExpression` 周期提醒不显示也不保活，会话空闲 5 分钟被回收后就失效；已并入 S8。
- OPT-036 用户定过：AGY 任务详情不放停止按钮，实时列表不含 `schedule`。OPT-037 的“全部停止”只能放任务菜单，提醒只在切换确认里列。

**Codex、Claude 真实模型互切（12-24，8 条消息，13 项全过）：** 脚本 `attachments/OPT-037/codex_claude_s2.py mock|real`（CLI 升级后先跑 mock，约 35 秒），结果在同目录 `codex-claude-实测结果.md`。Claude 用 `wsl-elves-us`（若其原有自定义接口地址不可达，脚本用隔离配置绕开，不改实例自身配置）。
- 补充实验：Codex、AGY 不展开历史里的 `@文件`；**Claude 会**（最初写成“三类都不会”是错的，那次恰好把图片放在最后一块，见 [[claude-cli-parses-last-content-block]]）。Codex 历史里的 `$技能名` 不触发。Claude 写入历史不触发 `UserPromptSubmit` 钩子，三类都能把图片和历史一起送到模型。

**“一个聊天只有一个原生会话”这个假设散落在哪（12-24 查代码，已写进方案 2.x、S3～S9）：** Claude 宿主进程在 Elves 关闭后仍活着（WSL `claude_sdk/host.py`、本机 `elves.exe --claude-host`），后台命令结束会自己开始一轮；`call_authorized` 在 `call_backend` 之前就按会话 ID 处理引用、权限、定时消息，自动命名和优先事项在事件出口之前就消费事件；`filter_sidebar` 按行的实例过滤，停用第一个实例会让聊天消失；目录信任只在新建 Claude 会话时检查（`composerController.ts`）；按轮次的读取都按会话 ID 前缀找实例。

**11 处对照 T3 Code 后的调整（12-24，用户要求先看它的做法和用户反馈再定）：** 全文在 `attachments/OPT-037/t3-code-切换对照.md`（源码 `dd84eaaa`）。
- 改做法 3 处：旧页面发送时服务端自动跟随当前成员，不再要求刷新；图片跟着带入的消息走；切换过的聊天**支持**分支（我之前建议置灰，已推翻），分支点那一轮由谁执行就用谁的原生分支，其余段引用旧会话，引用来的只能翻看、不能恢复发送，被引用的旧会话延后删除。放在批次四，验收 V21。
- 补细节 4 处：旧成员的迟到事件不改聊天状态；目标报错时也要停掉它那一轮；写入历史结果未知就弃用该会话；外部轮次按原生 ID 去重。
- 新发现：agy 1.6.3 会执行整条消息里任何位置的内置命令（前后都是空白、大小写完全一致，引用行、代码块里也算），所以历史、引用里和命令同名的词要套反引号。规则是“AGY 公布的清单 ∪ 内置名单”，不是“凡 `/` 开头都套”（会改坏代码里的 `/**`、`cmd /c`），也不能只写死名单（`/teamwork` 就没有公布）。T3 用的 U+2060 会被 AGY 从转录里去掉，送达核对对不上，不能照抄。回归用 `agy_s2.py embedded`。
- 现有功能也中招（引用含 `/goal` 的文字、侧边会话先发命令再发普通消息），登记为 OPT-038，已在 `f864675ff` 修好并随 v0.2.0 发布（`antigravity/command_names.rs` 的 `CommandNames::escape`，交接直接复用它）。连带发现的 OPT-039（`09f1fb18f`）、OPT-040（`98524c350`，见 [[claude-queue-stuck-causes-20261224]]）与 OPT-041（`77e586eaf`）均已随 v0.2.0 / v0.2.1 发版闭环。

**方案里的事实错误：** `session-store.db` 只有 Claude/AGY 写，Codex 历史由 app-server 现读；AGY `session/new` 不接受 `systemPrompt.append`；T3 的 “MCP 过重” 证据里 #42688 只影响 Cursor、#5605 说的是工具缺失不是阻塞。T3 本身就是“恢复旧会话 + 增量”，另一端压缩过则旧会话退役（#58768）。

**Why:** 这些结论决定 2.1/2.2 两节怎么选，探针已删，重做要花时间。
**How to apply:** 现行状态、阶段先后和执行提示词看 [[opt037-execution-prompt-20261227]]，本文件只留背景和实测依据（旧的 S3～S10 编号已改成阶段 1～5）；CLI 升级后先跑 `agy_s2.py selftest` 和 `codex_claude_s2.py mock` 再依赖这些结论。相关：[[codex-real-cli-e2e-mock-responses]]、[[claude-sdk-transport-live-testing]]、[[agy-ecosystem-comparison-20261205]]。

**12-24 按已解决的问题整理过方案（用户要求）：** S1、S2 和 OPT-038～041 移到阶段一“已完成”表，待办 S3～S10。整理时查实的几点：
- 旧实例自己续跑的内容，Claude 是单独一轮，AGY 是追加到最后一轮（`runtime_events.rs` 没有活跃轮次时写 `turns` 最后一项），测试只数轮次会误判通过。
- 一轮可能有几段正式回复（`waveCompleted` / `phase`，`aaaedb148`）；Claude 的引导单独成轮，Codex、AGY 的引导在同一轮里。交接内容都要按这个取。
- AGY 审批帧的 `rawInput` 带 `ServerName`、`ToolName`，可据此只放行 `elves_history`。
- agy 12-24 自动更新到 1.6.4，`agy changelog` 里查不到 1.6.4 的条目；`agy_s2.py` 五项在本机和 WSL 用模拟接口重跑 10/10 成立（分两批、每批 5 个并行，各不到 1 分钟），挂载历史工具没重跑。

**12-27：** 效果稿已由用户补齐并并入方案，方案按代码重新分成 5 个阶段，执行提示词已写好，见 [[opt037-execution-prompt-20261227]]。
