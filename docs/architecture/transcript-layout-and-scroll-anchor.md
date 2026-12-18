# 主会话正文排版与滚动锚定架构决策（UI-021）

## 核心不变式

1. **浏览器决定行间位置**：`VirtualizedTranscript` 已挂载消息在上下两个占位块之间按正常文档流（`flex-col`）排列，列表不设固定 `height`，行上不设 `position: absolute`、`transform` 或纵向外边距。
2. **绘制前同步修正滚动**：排版变化引起的 `scrollTop` 修正只在锚定执行器的 `ResizeObserver` 回调（排版之后、绘制之前）同步完成；推栏开始冻结后与结束解冻后各允许一次同步对齐。
3. **禁止追帧与时间窗口**：严禁使用 React 状态、`requestAnimationFrame`、`setTimeout`、毫秒级防吸收窗口或“连追 N 帧”追赶排版。

## 职责划分

| 职责 | 归属模块 | 范围边界 |
| --- | --- | --- |
| 可见范围与占位高度 | `@tanstack/react-virtual`（`VirtualizedTranscript.tsx`） | 计算可见切片、上下占位块高度与测量缓存；关闭 `shouldAdjustScrollPositionOnItemSizeChange` |
| 已挂载消息上下位置 | 浏览器正常文档流 | 当帧直接排定相邻行，确保 `next.top - prev.bottom === 0px` |
| 滚动锚定与缓冲判定 | `transcriptAnchorExecutor.ts` + `scrollAnchor.ts` | 监听滚动容器、列表、上占位块与已挂载行，按跟随 / 阅读 / 推栏模式在 RO 内修正 `scrollTop` |
| 推栏冻结与锚定编排 | `panelMotionAnchorOrchestrator.ts` + `offscreenFreeze.ts` | 左侧栏、右侧标签栏与拖拽调宽共用，按实测浮点高度锁高；不跑 rAF、不派发自定义事件 |

## `scrollTop` 写入点白名单

全仓仅允许以下 4 类写入点：

- **W1**：锚定执行器的 `ResizeObserver` 回调（跟随贴底、阅读锚点对齐、推栏中心锚点对齐）。
- **W2**：推栏锁定冻结后（`alignLayoutMotion`）与解锁解冻后（`endLayoutMotion`）各同步对齐一次。
- **W3**：显式用户命令（回到底部、发送/编辑后贴底、自定义 `scrollToFn` 跳转、切会话恢复阅读位置与首开定位）。
- **W4**：TanStack 挂载时的内部原样写回。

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

- 禁止恢复 `absolute + translateY` 行定位或列表固定 `height: totalSize`。
- 禁止重新引入毫秒防吸收窗口、动画期跳过重测、同步全量重测补丁、`elves:layout-motion-*` 自定义事件、rAF 逐帧校准与解冻后追帧。
- 禁止用 `opacity` / `clip` / `overflow: hidden` 遮盖错位帧，或关闭 OPT-025 真实宽度推栏动画。

## 长期回归测试

- 真实无头浏览器不变式测试：`scripts/transcript-layout-invariants.test.mjs`（覆盖 A～K 全场景，S1 rAF + S2 RO 双采样）。
- 纯逻辑与契约单测：`scripts/phase1-virtualization.test.mjs`、`scripts/opt025-offscreen-freeze-layout.test.mjs`。
