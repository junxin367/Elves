# 主会话正文排版与滚动锚定架构决策（UI-021 / 阶段 3 / OPT-042 阶段 3.5）

## 核心不变式

1. **浏览器决定行间位置**：`VirtualizedTranscript` 已挂载消息在上下两个占位块之间按正常文档流（`flex-col`）排列，列表不设固定 `height`，行上禁止用于排版定位的 `position: absolute`、行坐标 `transform` 或纵向外边距。
2. **绘制前同步修正滚动与叠层留白**：确定性单一跟随规则（内容变化之前在底部，变化之后继续贴底；只有真实用户操作能改变它）；排版变化引起的 `scrollTop` 修正只在锚定执行器的 `ResizeObserver` 回调（排版之后、绘制之前）、叠层停靠区 `border-box` 尺寸变化与推栏起止同步完成，且全正文仅允许唯一一个函数写入 `scrollTop`（写前先同步叠层留白，写完即记录实际落点）。
3. **合成层平滑上移与步骤收起过渡**：列表容器外层包一层 `overflow-y: clip` 容器（防止合成层位移撑高 `scrollHeight`）；跟随时仅因内容变高引起的上移允许在列表容器上施加一次约 0.2s 的合成层 `translateY` 位移（滚动位置一次写到底），正文区自身变矮、叠层留白变化、输入框收放、叠层与上下排列互切、向下移动或开启“减少动态效果”时当帧到位不播放，用户开始滚动立即取消；过程步骤自动收起时允许对收起组及其上方已挂载行施加一次约 0.2s 的合成层 `translateY` 过渡以保持正文不动。
4. **禁止追帧与猜测时间窗口**：严禁使用 React 状态、`requestAnimationFrame`、`setTimeout`、毫秒级防吸收/程序滚动抑制/导航猜测/触底展开保护（已随阶段 3.5 删除 220ms `BLOCKED_EXPAND_HOLD_MS` 与 80ms `DIRECT_GESTURE_MOMENTUM_GUARD_MS`，滚动引擎仅保留 `WHEEL_CONTINUITY_WINDOW_MS = 250ms` 滚轮同轮连续性分层）或“连追 N 帧”追赶排版。

## 职责划分

| 职责 | 归属模块 | 范围边界 |
| --- | --- | --- |
| 可见范围、占位高度与库自带跟随 | `@tanstack/virtual-core` 3.21 + `transcriptFollowVirtualizer.ts`（`VirtualizedTranscript.tsx`） | 计算可见切片、上下占位块高度与测量缓存；跟底态启用 `anchorTo: "end"` / `followOnAppend: "auto"` / `scrollEndThreshold` / `isAtEnd()`，关闭 `shouldAdjustScrollPositionOnItemSizeChange` |
| 已挂载消息上下位置 | 浏览器正常文档流 | 当帧直接排定相邻行，确保正常排版下 `next.top - prev.bottom === 0px` |
| 滚动锚定、唯一写入与平滑过渡 | `transcriptScrollWriter.ts` + `dockReserve.ts` + `transcriptFollowGlide.ts` + `transcriptAnchorExecutor.ts` + `scrollAnchor.ts` | 全正文经 `writeTranscriptScrollTop` 唯一写入并记录实际落点、由同模块 `measureUserScrollDelta` 测算真实用户滚动位移；监听滚动容器、列表、上占位块与已挂载行，在 RO 内对齐并驱动合成层平滑上移与步骤收起过渡 |
| 叠层布局与停靠留白测量 | `paneDockLayout.ts` + `dockReserve.ts` | 单源判定 `data-dock-overlay` / `data-scroll-collapse`，按 `border-box` 监听 `.composer-area` 同步裁切线（卡片底边上 `24px`）与滚动容器不继承变量 `--composer-dock-reserve`；恢复阅读位置/贴底前主动同步留白 |
| 推栏冻结与锚定编排 | `panelMotionAnchorOrchestrator.ts` + `offscreenFreeze.ts` | 左侧栏、右侧标签栏与拖拽调宽共用，按扣减叠层留白后的可见中心行与实测浮点高度锁高；不跑 rAF、不派发自定义事件 |

## `scrollTop` 唯一写入点与叠层留白口径

全仓正文滚动位置只允许经 `transcriptScrollWriter.ts::writeTranscriptScrollTop` 修改并记录每次写完后的实际落点（同时提供 `measureUserScrollDelta` 供手机竖屏收放测算真实用户滚动位移，程序写入与浏览器回夹均算 0，`taskPlanScroll.ts` 的 `userInitiated: true` 交接照算一次），所有调用方均通过该唯一函数执行，并在读取 `maxScrollTop` 与写入前同步调用 `syncDockReserveForScrollElement`：

- 锚定执行器的 `ResizeObserver` 回调（跟随贴底、阅读锚点对齐、推栏中心锚点对齐）；
- 叠层停靠区留白变化后的同帧贴底对齐（经注册的虚拟器 reconciler / `writeTranscriptScrollTop`）；
- 推栏锁定冻结后（`alignLayoutMotion`）与解锁解冻后（`endLayoutMotion`）；
- 显式用户命令（回到底部、发送/编辑后贴底、虚拟列表 `scrollToFn`、消息导航、切会话恢复与首开定位）。

叠层留白（`--composer-dock-reserve`，由 `paneDockLayout.ts` 计算、经 `dockReserve.ts` 读写）在下列计算中统一扣减：

- **正文真实高度与收缩缓冲可见高度**：`transcriptAnchorExecutor.ts`（`readRealContentHeight`、`settleShrinkBufferByPolicy`、`clearShrinkBufferImmediate`）；
- **跳转居中定位**：`transcriptAnchorExecutor.ts::computeCenteredScrollTopForElement`、`StaticUserQuotesBar.tsx::beginPaneProgrammaticNavigationToMessage`、`transcriptScrollWriter.ts::scrollTranscriptElementIntoView`（同时由滚动容器 `scroll-padding-bottom` 支撑 Tab 键聚焦避让）；
- **推栏中心参照行**：`offscreenFreeze.ts`（`captureCenterReadingAnchor`、`alignCenterReadingAnchor`）。

## 收缩缓冲单帧判定表（A5）

| 排版变化原因 | 判定结果（`decideShrinkBufferPolicy`） |
| --- | --- |
| 空态或无消息 | `clear`（不吸收并清零） |
| 滚动容器或列表宽度变化 ≥ 1px | `clear`（不吸收并清零） |
| 处在推栏模式中或 `endLayoutMotion()` 对齐 | `clear`（不吸收并清零） |
| `nonAbsorbingResizeToken` 变化后首次排版（活动分组、任务清单、已编辑文件、Mermaid 源码/图表切换） | `clear`（不吸收并清零） |
| 本回调存在新挂载行的首次测量差 | `skip_absorb`（跳过本次回缩吸收） |
| 已测量行在流式输出或执行中变矮 | `absorb`（沿用上限 `min(35%, 160px)` 与单向消费） |
| 其余静止历史会话回缩 | `clear`（不吸收并清零） |

## 禁止做法

- 禁止恢复 `absolute + translateY` 行排版定位或列表固定 `height: totalSize`。
- 禁止重新引入程序滚动抑制/导航猜测/触底展开保护毫秒时间窗口、动画期跳过重测、同步全量重测补丁、`elves:layout-motion-*` 自定义事件、rAF 逐帧校准与解冻后追帧。
- 禁止用 `opacity` / `overflow: hidden` 遮盖错位帧，或关闭 OPT-025 真实宽度推栏动画（仅允许列表外层 `overflow-y: clip` 用于承载跟随时合成层平滑上移与阶段 3.5 的正文裁切线）。

## 长期回归测试

- 真实无头浏览器不变式测试：`scripts/transcript-layout-invariants.test.mjs`（覆盖 A～K 全场景及 OPT-042 A9～A12，S1 rAF + S2 RO 双采样）。
- 体验自动检查：`npm run experience:check`（含 E15 静态门禁、E18 平滑上移/步骤收起/输入区增高防误触发与 E22 输入区叠层/锁定/收放检查）。
- 纯逻辑与契约单测：`scripts/phase1-virtualization.test.mjs`、`scripts/opt025-offscreen-freeze-layout.test.mjs`、`scripts/opt042-dock-layout.test.mjs`。
