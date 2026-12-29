---
name: session-ux-plan-20261226
description: 会话体验（卡顿、跳动、反复退化）规划，由新会话（用户用 agy 的 Gemini neon xhigh）按拆分后的执行提示词分阶段开发；附真实录制、测量方法和踩过的坑；阶段 0、0.5、0.6、1（33751c900）、2+阶段1补修（0a16d78d6）已提交；12-28 新增阶段 3.1（`执行/阶段3.1.md` + 原型补丁）根治三端收尾临界点 activity-group 状态扑动并补强 watch.mjs 已执行历史会话流式回放与 HUD LTL 告警
metadata:
  node_type: memory
  type: project
  originSessionId: 08869c4b-7645-4f91-a5fa-25527f9ad815
  modified: 2026-12-25T17:59:31.690Z
---

用户 12-25 要求先分析、规划。12-26 确认“全部按建议处理”，并要求我不直接开发，只写提示词，由用户另开会话执行。文档都在 `docs/待跟进/`：规划 `2026-12-26-会话体验根因与解决规划.md`，执行提示词 `2026-12-26-会话体验修复-执行提示词.md`（一个会话做一个阶段，先做阶段 0 自动体验检查），脚本、原型补丁和平滑上移示例在 `attachments/会话体验/`。截至 12-26 没有改产品代码。

12-26 中午用户说新会话用 Gemini neon xhigh 开发，问提示词够不够细。原来不够：5.5 万字节超过 agy 一次能读的 4.6 万，后半段会被截掉。已拆成主文件（2 万字节，开头是禁止事项）加 `attachments/会话体验/执行/` 8 个文件（检查项、阶段 0～4、复核）；真实录制 6 份在 `录制/`，录制、脱敏、指纹、关闭 Debug 的脚本在 `实测脚本/`。启动语不变：“请完整阅读 docs/待跟进/2026-12-26-会话体验修复-执行提示词.md，执行阶段 0”。

**表格和行内代码写到一半就按写完后的样子显示**：用户 12-26 回“同意”，已写进 `执行/阶段1.md` 的 1-13、第 2.1 节和检查项 E21，源码加测试的示例是附件 `表格和行内代码示例.patch`（已用真实录制实测归零）。做的时候查出三件事：两份 AGY 记录里缩进 4 格以上的嵌套列表占列表行 14%～22%，原规则当代码块整行跳过；表格分隔行写出来时画面不变，调速要整行放出，否则 Claude 表头后停 0.35 秒；`phase1-incremental-markdown.test.mjs` 第 2 项在 `eb7d37bf4` 上本来就不通过，`tests.mjs 对比` 不会提醒。

**执行方 12-26 12:30 开始阶段 0**（工作树 `.worktrees/experience`，进度 `temp/experience-progress.md`，压缩后重读主提示词、检查项.md、阶段0.md）。它在跑时只改它不读的阶段文件，改动要告诉用户；`temp/experience/` 是它的，别删。

**验收节奏**（12-26 用户让我定，我给的决定，用户没有改就按这个走）：一共验 3 次。① 阶段 0 做完、提交之前，重点验自动检查准不准，按 `执行/复核.md` 重跑，不采用对方汇报的数字；② 阶段 1 做完（连同 0.5），用户也要在 Elves Debug 里试；③ 阶段 4 做完（连同 2、3、3.5）做完整验收，含手机。12-26 用户要求每个阶段和返工都加一步：合回之前，执行方同时派两个不同模型的子代理独立验收一次（Carbon High 只读代码，Neon XHigh 动手实测），查出的问题修完再往下走（`执行/复核.md`，主提示词第 4.1 节）；因此阶段 3 后面那次单独的“复核阶段 3”取消。中间的阶段汇报全部通过就提交、开新会话做下一个；结论是“部分完成”“受阻”，或者要放宽上限、加长“允许暂时不通过”名单、改方案时，先来找我。

12-26 用户追问后端能否统一、能否用 Debug 版验收后，提示词加了两处：回放改为在 Elves Debug 窗口播放（写进阶段 0）；新增阶段 0.5“统一 Claude 的正文推送”，用户 12-26 已确认要做，排在阶段 1 之前。Claude 的录制和测试用 `wsl-elves-us` + `gpt 6.1 sol`（用户指定）。

已定：跟随时平滑上移（阶段 3）；电脑掉帧 ≤5% 且无 >50ms 停顿、手机不低于重写前；核心文件同一时间只让一个会话改，OPT-042 是阶段 3.5（12-26 用户提出放在阶段 3 之后，原定阶段 1 之后）；提交时自动跑体验检查：原说约 1 分钟，实测构建 45 秒 + 32 个场景 8 并行 53 秒，上限改为 2 分钟，检查过的内容再提交直接放行。UI-039（结束后仍显示停止按钮）建议单独开小任务，不在范围内。

**Why:** 用户最在意的是“修好的又坏”。两个现存问题都是近几天的提交带进来的（`ae6b83429` 带来 UI-037 底部空白，`76e605b10` 只改 Markdown 却弄丢跟随），当时布局测试全过。

**How to apply:**
- 改会话、滚动、Markdown 前先跑附件里的回放，不要只信 `transcript-layout-invariants`：它测的是组件样例，在未改动代码上重复跑 27 次也失败 7 次（C2 阅读位置偏移）。怀疑自己改坏了，要和未改动版本各跑 18 次以上再下结论，小样本会得出相反结论。
- 帧率受机器忙闲影响极大（同一版本 5～40 FPS），对比要交错执行、取中位；离底、空白、出字数、重算数不受影响。
- **回放数据要从真实会话录，不能手写**，已因此误判两次：12-20 只模拟 Codex 增量（LP-0580）；12-26 我把 Claude 写成和 AGY 一样的 `item/updated`，误以为原型修好了 Claude 出字。三种实例真实推送：Codex 增量；AGY 每次 `item/updated` 推这一条全文，结束只发一个 `turn/completed`；Claude 走 `claude/history/updated`，每 120ms 重发整轮，正文挂临时条目 `native-live-…`；写完先来一份空闲快照（正文变 `unknown`），0.1～0.2 秒后再换成正式编号，页面连续重建两次。看出字和结束用 `real-turn.mjs --record ../录制/<文件>`。录制要有 12 个命令、中间穿插说明，正文换成约 520 字，才测得出“结束分两次到达”的上跳 186px 再落回 157px。
- 出字标准要随模型速度放宽：AGY 的 Gemini Carbon 约 330 字/秒，Gemini Helium 约 750 字/秒，每帧固定 10 字的上限跟不上。
- `wsl-elves-us` 的 Claude（2.1.337，`gpt 6.1 sol`）12-26 实测可用：请求经正式版 Elves 的本地代理 45221，正式版要开着；用户会在账号和 API 方式之间切换，测前看 `settings.json` 的 `model` 和 `ANTHROPIC_BASE_URL`；Elves Debug 里记的 `activeMode` 是旧记录，不影响执行。它不返回思考内容。流里的 `message.id`+段落序号与落盘的 `apiBlockIndex` 一致，带思考的情况用模拟接口验证过。
- **出字要同时看停顿**：上游的字是分批到的（`gpt 6.1 sol` 约 0.33 秒一批，每批 17～270 字），旧的 `stream-pacer` 每秒至少放 120 字、向上取整，放完就停，52% 的时间在停顿，但“每次几个字”照样合格。按到达间隔匀速摊开后为 0，字晚 0.15～0.3 秒，写法在附件 `出字调速示例.patch`。算“晚出现”只能在每个字第一次出现时计时，带 Markdown 的正文换算会差一批。
- 使用占比：AGY 85%、Claude 4%、Codex 11%，手机占 45%。
- 统计使用量用 `send_timing.client`，`send_timing.first_output` 不含 Claude。
- 同一目录并行跑 `conversation-pane` 等测试会抢 `node_modules/.vite/deps`，报 ENOENT rename 假失败。

- AGY、Claude 出字时没有 `phase`，到回合结束才标 `final_answer`，后端提前也不知道。普通一轮结束只上移 28px；“上跳 190px 再落回 160px”只在正文完成和本轮结束分两次到达时出现，之前当成普遍问题报给用户是错的。
- 测开关标签页要先打开 4 个会话（保活池常驻），还要测首次打开；只开 1 个会话会低估。
- 平滑上移（列表容器 `translateY`）会撑高 `scrollHeight`，外面必须包 `overflow-y: clip`；起点用上一帧画面里的行位置，且要在取消动画之前量。
- `remote_access.execution` 日志只记超过 1 秒的请求，算中位数要看 `execution_summary`。
- 旧提交可直接 `git archive` 导出到仓库 `temp/` 下，在 `apps/elves-workspace` 里 `node scripts/build-workspace.mjs` 构建，不用装依赖；子目录里 `git apply` 不生效也不报错，用 `patch -p1`。

相关：[[opt042-composer-overlay-review-20261224]]

**阶段 3.5 = OPT-042**（12-26 并入，文件 `执行/阶段3.5.md`，旧的单独提示词已停用）：7 个时间窗口改为阶段 3 删 4 个、3.5 删 2 个（只服务手机收放），`WHEEL_CONTINUITY_WINDOW_MS` 是规范写明的 250ms 滚轮规则，保留（原来误列进要删的）。`AGENTS.md` 临时占用约定顺延到 3.5 验收后删。叠层后正文区底边伸到输入框下面，E2b、E6、E10 要换成以输入区顶边为参照；OPT-042 的 7 个脚本在阶段 3 之后要先修（只许改装组件、模拟滚动、读内部状态三类），`--source` 模式仍可用，原型模式只能在 `874bb0375` 上跑。

**阶段 0～2 已闭环阶段经验沉淀**（阶段 0、0.5、0.6、1 `33751c900`、2+阶段1补修 `0a16d78d6` 均已提交）：
- **测量防假绿**：每次复核先跑 `实测脚本/break-check.mjs`（全部破坏必须报错）；比例型指标必须查分母（渐显包裹层未拆曾把节点分母撑大 5 倍致 E12 假过）；最近看过的会话隐藏留在 `.conversation-pane` 内，脚本数行须用 `checkVisibility({ visibilityProperty: true })` 排除；给列表加 `translate` 会撑高 `scrollHeight` 被贴底抵消，自造破坏须先逐帧确认画面真变了。
- **多时机与全链路验收**：不只测 3 秒短命令线性回放，须覆盖退出重开、断线、编辑重发、>30s 命令、>40 条长轮次、切走切回、切后台、缩放与 20 种上翻（`user-scroll.mjs`、`after-switch.mjs`、`phone-cost.mjs`、`no-loss.mjs`、`restart-steer.mjs`）；不能把“Elves 退出/断线”当成“Claude/Codex CLI 已退出”。
- **真实延迟与环境基准**：人为加延迟前先在真实环境量（真实读历史 7～12ms，后端保留最近 1,024 条推送按序号补发；后端真耗时看 `performance.getEntriesByType("resource")` 的 `responseStart - requestStart`）；测帧率时机器严禁同时跑编译、门禁或 git 扫描（会低 6～8 FPS）。
- **并行提效与验收模型**：各组交活前自己跑 `check-arch-ratchets.mjs`（`ratchets.mjs` 并行约 1 分钟）和 `tests.mjs 对比`；合回前同时派 `Gemini Carbon (High)`（只读代码，要求边查边写防推理超时）与 `Gemini Neon (XHigh)`（动手实测），`TypeName: "self"`，放连跑和测帧率之前。
- **阶段 1 补修关键约束（已随 `0a16d78d6` 合入）**：G1 左键按住正文暂停跟随（起选探针排除 `<a href>`）；G2 `streamPacerStore.ts` `displayedLength < 0` 按 `seedIfNew: true` 续接；G3 首波无步骤常驻“已处理/用时”摘要行、`.commentary` 与主回复字号边距统一、用户消息上方统一 24px；M1～M4 隐藏侧边/子智能体 `hidden contain-layout` 并按 `contentVisible` 冻结保活槽、`replayHeldDeltas` 过滤编辑驱逐轮次、沿祖先链累乘不透明度 `< 0.95`。

**阶段 2（含阶段 1 补修）已合回提交 `0a16d78d6`；12-28 新增阶段 3.1（`执行/阶段3.1.md`，原型补丁 `复现/阶段3.1-活动组单调状态机与回放监测-原型.patch`）**：
- 用户在阶段 1 编译版实机使用中发现收尾临界点 `details.activity-group` 状态扑动（`已处理(open=true) → 用时(open=false) → 已处理(open=true)`）并质询 Debug 回放为何漏检。
- 四层取证证实三端诱因均存在：① Claude 双通道 `tempo=idle, turn.status=unknown` 未决瞬态抢跑假折叠 + 滞后 `/api/read/history` `inProgress` 覆盖已完成 `unknown` 轮次；② Codex/三端 `final_answer` 后同轮继续调工具（本机真实 DB 近 200 轮中占 24%～25.5%）在次波文字产出前 `closedByFinalPhase` 拒绝拆波致 `finalMessageIndex` 回退 `-1`；③ AGY/Codex `mergeItemProjection` 漏保 `phase`/`waveCompleted`/`waveDurationMs`、被动唤醒 `passiveActiveTurnId` 先于新步骤到达、`withExclusiveRead` 取锁后才采 `statusRev`。
- Debug（OPT-043）漏检四因：只播 6 份单波次线性 `echo` 录制不支持回放本地 `session-store.db` 已执行复杂会话；`syncMockTurn` 0ms 同步抹平在途读取竞态；HUD 无活动组单调性告警且 `e2b`/`gap-shift` 在 `open` 切换改变上方相邻元素类型时 `ref=null` 跳过；无 `4x` 快进档难盯完 60s 末秒。
- 原型踩坑必记：Codex 首字 `delta` 即带 `phase: "final_answer"` 且 `status: "inProgress"`，`SealedWaveBoundary` 必须区分前序活动组封口与 `replyCompleted`（未完成前 `restoreSealedReplyMetadata` 严禁把 `inProgress` 改成 `completed`，否则打断 `StreamPacer` 在 `E2b② codex-steps` 结束帧上跳 `442px`）。阶段 3.1 与阶段 3（`engines/virtual/`）核心滚动模块不重叠，可先做也可紧随阶段 3 做。
- **用户补充真实案例 `codex 01a2bc3a-5dbd-7cb3-a570-4028f9798c39`（单轮 58 条，图 1 `5分47秒` 正常 → 图 2 `5分48秒` 折叠正常 → 图 3 `5分51秒` 前 3 段过程说明逃逸到 `用时` 上方裸露且中间工具消失）**：
  - 双重根因：① `turn/completed` 因 `messageEditHistory: true` 标 `stale` 触发 `/api/read/history`，`crates/elves-harness/src/codex/reads.rs:279-307` 按 `HISTORY_ITEM_PAGE_LIMIT = 40` 截尾页 40 条，且 `prepend_visible_context` 把前半轮 3 条 `phase == "commentary"` 剥离前序工具打上 `remoteHistoryContext: true` 拼在头部；② 前端 `conversationController.ts::mergeHistoryItemsWithLive` 漏迁移旧基线 `history.ts:957-977` 分页前缀保留，丢弃内存完整前序工具，再被 `turnWaveProjector.ts` 在 `historyGap` 处劈出无标题不可折叠的 `.activity-continuation` 孤儿组。
  - Debug 漏检深层原因与通用升级（用户拍板并入阶段 3.1，当前另一会话正在做阶段 3，阶段 3 完成后紧接做阶段 3.1）：① 仅在 `#[cfg(feature = "debug-edition")]` 下新增 `crates/elves-harness/src/debug_flight_recorder.rs` 拦截三端唯一汇流口 `channels::publish_event` 与 `http_api::execute_read_value`，在 `~/.elves-debug/flight-records/` 记录原样 SSE + `/api/read/*` 请求响应与耗时（正式版 `default = []` 物理剔除零代码零开销，硬拒 `.elves` 与 `wsl-cc-us`）；② `watch.mjs`（`--from-flight` / `--audit` / `--session` / `--real-backend`）与 `E28` 统一启用 5 条与具体 bug 无关的通用不变量（U1 任意块掉字、U2 任意稳定块间距/样式跳变、U3 跨折叠容器逃逸与无点击重开、U4 页面异常、U5 流式终态 === `Page.reload` 冷重载 1:1 块结构同构对账），可自动抓出未预见的新型渲染/补读故障。

**12-29 用户确认收编关联待跟进单据与文件/变更标签页流式掉帧盲区，新增阶段 3.6（`执行/阶段3.6.md`）、阶段 3.7（`执行/阶段3.7.md`）并扩容阶段 4（`执行/阶段4.md`）**：
- 后续总执行顺序：`阶段 3（5142b5e2e 已提交）` → `阶段 3.1 + 返工（e92f2609c 已提交）` → `阶段 3.5（OPT-042）` → `阶段 3.6（新增，含 UI-043 流式表格防闪）` → `阶段 3.7（新增）` → `阶段 4（扩容收官，验收后删 AGENTS.md 临时占用段，后续可独立做 OPT-048 双端侧边宿主分离）`。
- **阶段 3.6（3 个零重叠并行组 + 新检查 `E29` + 扩展 `E21` + 协调者 `OPT-049` P-3/P-4a）**：① 组 a：`OPT-047` 围栏代码块顶栏「复制」左侧加单块「换行」按钮（同时覆盖 `CodeBlockView`/`WorkerDocument` 与列表嵌套 `HtmlBlockView`，类名进 `FILE_DOC_ALLOWED_INTERNAL_CLASSES` 与 `STREAM_FADE_SKIP_SELECTOR`，流式切换触发 `nonAbsorbingResizeToken` 防底部空白） + `UI-043` 流式复杂表格防闪烁（裁剪单元格起始纯 `| **`、未收到真实闭合反引号前挂起隐式文件链接防 `.js→.jso→.json` `<code>⇄<a>` 乒乓、表头预补全复用同一 `TableMarkdownBlock` ID 零换壳、`streamingActive && committedRows.length >= 1` 期间含行间空窗用 CSSOM `<colgroup>` + `table-layout:fixed` 锁住已提交行列宽并在流结束归还 `auto` 保冷重载 `0px` 同构）；② 组 b：`UI-042①`（`prosemirror-prompt.js::syncDomSelectionToView` 保留 `anchorNode/focusNode` 反向选区修好 `Shift+←`）、`UI-040`（单层 `.composer-context` 融合目标条、5 态 `target` 靶心图标、编辑弹窗移除回执解锁并将 `.goal-edit-status` 移入字数左侧同行零额外占高）、`TOKEN-004`（连续 `N=3` 步缺配对计时才隐藏底栏实时速度）、`UI-039`/`UI-016`/`UI-017` 主会话控制；③ 组 c：`UI-042②③`（侧边 `/` 菜单共享加载 Skill + 消费 `consumePendingSlashPromptOptimizationText` 防 `syncView` 自取消）、`UI-017` 侧边 `fastMode`、`UI-041`（`!shell.parentElement?.closest("[inert]")` + `touchstart` 缓存零回流修手机 MD/Diff 顶栏死锁）、`UI-009`（目录标签页右键菜单）；④ 协调者：`derive.mjs` 表格流式细切片 + `synthesizeStreamFromStoredTurn` 起止时间戳重定基对齐（根除 `watch.mjs --from-db` 跨天计时跳变）、`watch.mjs` 开启 `workspacePathsExist:true`、`e18/e24` 限定 `[data-keepalive-active="true"]`。
- **阶段 3.7（3 个零重叠并行组 + 新检查 `E32` + 扩容 `fps.mjs` 4 项重负载流式场景与 `watch.mjs`）**：根治原先 `输出中开关标签页` 只测 3 行空文件列表及首次/二次打开文件与变更掉帧盲区：① 组 a：新建全站唯一 `shikiHighlightCache.ts`（`<=12 MiB` LRU，供单文件 `createFileCodeHighlightDriver` 与阶段 4 `CodePreBucketsView` 同源复用）、`useTextIndex` `<128 KiB` 行索引 LRU、放开只读 `fileDocument` 定态 Markdown 快照缓存与 `document.worker.ts` 4 槽 LRU；② 组 b：`ChangesListView` 接入 `@tanstack/react-virtual`（带 `initialRect` 兼容 Node 单测）、`pierreDiff.ts` 传入 `cacheKeyPrefix` 打通 `@pierre/diffs` `WorkerPoolManager.diffCache` 并建 `pierreDiffCache.ts`、消除 `DiffDetailView` 未搜时双倍 `buildPierreUnifiedDiffView`、空闲预热 `prewarmPierrePoolOnIdle()`；③ 组 c：`readerStageMachine.ts` 解耦空壳挂载与异步非空重载荷分帧挂载、`KeepAliveContentTabSlot` 去掉冲突 `.flex` 真正 `display:none` 退出布局树并保 `scrollTop`、`readerLiveRefresh` 推栏 260ms 避让且忽略纯文本 `claude/history/updated` 冲刷 + `E32`（150 项变更 + 1,500 行 Diff + 2,000 行代码 + 40 KiB MD 流式首开/关签二次重开/多保活隐藏展开）。
- **阶段 4 扩容（4 个零重叠并行组 + 新检查 `E19,E30,E31,E33`）**：① 组 a（`4-1` + `4-8` `UI-044` + `4-9` `OPT-049` P-1/P-2）：会话正文定态闭合代码块 `CodePreBucketsView` 直接复用阶段 3.7 `shikiHighlightCache.ts`（总内存增量 `<=30MB`），无损保留阶段 3.6 单块换行状态，手机快滚 `>=27 FPS`；根治桌面透明 `[role="log"]` 退化至 `BODY` 非合成层致局部脏矩形漏刷重影与悬停/流式拆层闪烁（激活态 `[role="log"]` 常驻 `will-change: scroll-position` 且无背景图赋 `var(--bg)` 保 ClearType、有背景图 `transparent`，后台槽禁设，流式跟底期 `listEl` 设 `will-change: transform`，停靠输入区 `isolation: isolate` + 助手底部 `···` 与 `<time>` 单包裹合并）；同时在 `transcriptAnchorExecutor.ts` 将流式独立 `assistant` 行因工具到达收编进 `ActivityGroup` 的 `-36px` 减高纳入收缩缓冲防上方视口下跳，并在 `scrollAnchor.ts`/`VirtualizedTranscript.tsx` 守卫 `autoFollow=true` + 监听 `visibilitychange` 消除切后台唤醒回底圆钮假闪现（由 `E33` 一并守护）；② 组 b（`4-2` + `OPT-045`）：弱网断线 1s 平滑补出 + 修复 `events-worker.js`/`events-client.js` 刷新页面旧 `SharedWorker("elves-events-v4")` 不回应卡 10s 问题（刷新就绪 `<=500ms`）；③ 组 c（`OPT-031`）：编辑区选择/粘贴/拖拽图片转码迁入 `image.worker.ts`（流式贴图零 `>50ms` 长任务）；④ 组 d（`OPT-032` + `4-5`）：长会话展示缓存 `recovery-store.js` 跳过未变轮次并推迟切出落盘至新会话首屏后（切离 ≥2MB 长会话阻塞 `<=8ms`），扩充 `crates/elves-harness/src/send_timing.rs` `frame_metrics` 严格白名单上报真机帧率；⑤ 协调者（`4-6`）：基于真机数据输出 AGY/Claude 增量推送与 `OPT-028`（流式 Markdown 独立 Worker）两项技术裁决表。
- 纯后端事项 `AGY-017`、`AGY-018`、`OPT-050`（首轮待同步命名降噪保重试配额）集中在独立后端并行提示词 `docs/待跟进/2026-12-29-AGY-017-018-纯后端会话可靠性并行修复执行提示词.md` 处理。
