# 工作区前端架构与公共组件

Elves 与 Harness 共用工作区网页，位于 `assets/harness/`。会话工作区使用直接运行的原生 ES module；代理管理器由 React/Vite 构建为独立 Tauri 资源，不再进入 Harness 的资源清单。Harness、浏览器 PWA、Android APK 和 Elves Windows 客户端只内嵌会话工作区资源。

`session-status.js` 提供无页面副作用的九状态展示、提示文字与状态摘要校验，供主列表、侧边菜单和同文档侧边标签共用；优先级与图形配色遵循[会话正文阅读与未读](../core/product-behavior.md#会话正文阅读与未读)。内部执行保护仍保留统一等待分组，展示时区分审批和回复；后台状态复用 `background-tasks.js` 的原生任务规范化。业务入口仍负责读取身份、请求代次及写操作权限；图标状态不能授予操作能力。

原入口 `app.js` 约 1.8 万行，现拆分为 90 行的入口和 `ui/`、`core/`、`features/` 下的 102 个模块（最大模块约 1100 行）。拆分分两步：先按领域拆出模块，再按用户要求完成完整分层重构、消除模块间的循环依赖（2026-11-15）。两步都只移动代码、改写模块间的状态写入与上层调用方式，不改变页面行为；原有注释（含用户需求注释）全部随所属声明迁移。

远程会话只是 Harness 的网页和 Android 访问能力，不是项目或整体架构名称。本机和远程授权隔离见 [架构说明](../../harness-architecture.md)；产品行为和视觉要求由 [产品规范索引](../README.md) 指向对应章节。

## 目录与分层

| 层 | 位置 | 职责 | 允许依赖 |
| --- | --- | --- | --- |
| 入口 | `app.js` | 注册上层动作，按固定顺序调用各模块的启动函数，最后发起连接 | 全部 |
| 功能 | `features/` | 会话、侧栏、输入区、正文、队列、目标、外观、设置等业务功能 | `features/`、`core/`、`ui/`、根目录独立模块 |
| 基础 | `core/` | 跨功能共享连接/授权状态 `state.js`、存储实例 `stores.js`、工具 `util.js`、上层动作入口 `actions.js`、请求优先级调度与去重 `request-scheduler.js`、同文档多实例面板注册表与主会话单源只读视图 `pane-registry.js`、全局浮层与 Esc 仲裁 `overlay-coordinator.js` | `core/`、`ui/`、根目录独立模块 |
| 通用组件 | `ui/` | 不含会话业务的界面组件 | `ui/`、根目录独立模块 |
| 独立模块 | 根目录其余文件 | `channels.js`（双通道选路、Read-Over-WS 与 6 字节二进制 gzip 解码）、`events-client.js` / `events-worker.js`（`SharedWorker elves-events-v4` 事件与只读 RPC 多路复用）、`display-labels.js`（跨页共享业务展示字典与纯格式化，首期承载思考深度统一映射）、`session-id-copy.js`（统一封装会话 ID 复制格式与剪贴板写入）、`format.js`、`platform.js`、`pwa.js`、`markdown.js`、`session-menu.js`、`session-files.js`、`session-tools.js` 等既有模块 | 只能依赖根目录独立模块和 `ui/` |

```mermaid
flowchart TB
    Entry["app.js (入口装配与动作注册)"]
    Features["features/ (会话 · 侧栏 · 输入区 · 正文 · 队列 · 目标 · 设置 · api.js / shell.js)"]
    Core["core/ (state.js · stores.js · util.js · actions.js · request-scheduler.js)"]
    Ui["ui/ (纯展示组件 · button / input / select / popup / dialog / state-block)"]
    RootStorage["根目录本地恢复与基础模块 (recovery-store.js · format.js · diagnostics.js)"]
    RootTransport["根目录传输与事件层 (events-client.js · events-worker.js elves-events-v4 · channels.js)"]
    RootTools["根目录工作区工具 (session-files.js · session-tools.js · markdown.js · attachments.js)"]
    HarnessWs["Harness /api/events/ws?bin=1 (实时事件 + Read-Over-WS + 6 字节 gzip)"]
    HarnessHttp["Harness HTTP/2 & HTTP/1.1 (写操作 /api/action/* · 413 回落 · 4 MiB Range 媒体)"]

    Entry --> Features
    Features --> Core
    Features --> Ui
    Features --> RootTransport
    Features --> RootTools
    Core --> Ui
    Core --> RootStorage
    RootTools --> Ui
    RootTools --> RootTransport
    RootTransport -->|"白名单只读 JSON + rpcCancel"| HarnessWs
    RootTransport -->|"写操作 / 回落 / 媒体流"| HarnessHttp
```

`features/` 按领域分目录：

| 目录 | 内容 |
| --- | --- |
| `session/` | 实例 `instances.js` 与实例目录加载 `instance-catalog.js`、会话能力 `capabilities.js` 与动作能力 `action-capabilities.js`、连接状态 `connection.js`、连接共享状态与线路延迟 `connection-state.js`、连接生命周期 `lifecycle.js`、页面挂起与恢复 `page-lifecycle.js`、登录 `login.js`、关联/侧边会话 `related.js` 及其状态 `related-state.js`、工作区侧边面板 `side-panel.js`、会话展示缓存 `thread-cache.js` 与显示快照 `thread-display.js` |
| `sidebar/` | 列表渲染 `list.js` 及其状态 `list-state.js`、会话操作与偏好 `actions.js`、删除会话 `thread-deletion.js` 与删除记录 `deletion-state.js`、类型筛选与项目显示上限 `filters.js` |
| `composer/` | 输入区外设与主入口转发 `composer.js`、主侧共享规则与浮层几何 `composer-rules.js`、主/侧统一单内核输入区 `session-composer.js` 及菜单/发送/辅助控制器（`session-menu-controller.js` / `session-send-controller.js` / `session-aux-controller.js`）、发送状态 `send-state.js`、草稿存储 `drafts.js` 与恢复 `draft-restore.js`、编辑器 `prompt-editor.js` 与撤销历史 `prompt-edit-history.js`、模型目录加载 `models.js`、选项状态 `options-state.js`、当前模型 `model-choice.js`、模型目录查询 `model-catalog.js`、新建会话 `new-chat.js` 及其选择状态 `creation-state.js` 与记忆设置 `new-chat-settings.js`、权限 `permissions.js`、Skill 与命令目录加载 `skills.js`、Skill 目录 `skill-catalog.js`、已选 Skill `selected-skills.js`、跨面板菜单收起与视口适配 `composer-menus.js`、用量 `metrics.js`、Claude 额度 `claude-usage.js`、提示词优化 `prompt-optimization.js` 与运行态注册表 `prompt-optimization-state.js` |
| `conversation/` | 会话选择 `selection.js` 及其状态 `selection-state.js`、统一会话生命周期与多面板同步模型 `session-model.js`、主/侧统一会话读取与历史分页控制器 `session-reader.js`、共享历史页合并与主面板宿主回调 `history.js`、正文视图 `history-view.js` 及共享状态 `history-state.js`、主/侧/子智能体统一同文档面板工厂 `conversation-pane.js`（`createSessionPanel`）、活跃流缓存 `live-store.js` 与统一事件摄入 `live-ingest.js`、流式节拍器 `stream-pacer.js`、正文暂存 `transcript.js`、实时事件总线 `events.js` 与同步状态 `event-sync.js`、写操作与回执 `pending.js`、待发送状态 `pending-state.js` 与本地保存 `pending-store.js`、上下文压缩 `compaction.js`、过程事件 `transcript-events.js` |
| `messages/` | 正文条目 `items.js` 与条目展示 `item-presentation.js`、用户消息 `user-content.js`、消息编辑 `message-edit.js`、媒体 `media.js` 与 `media-state.js`、工具输出 `tool-output.js` 与工具识别 `tool-info.js`、子代理 `subagents.js`、活动分组 `activity.js` 与 `activity-state.js`、变更文件 `edited-files.js` |
| `queue/` | 排队消息 `queue.js`、队列共享状态 `state.js`、排队编辑 `queued-edit.js` 与恢复 `queued-edit-recovery.js`、发送显示 `sent-display.js` |
| `goal/` | 目标输入 `composer.js` 与提交确认 `composer-submission.js`、目标状态 `status.js`、共享状态 `state.js` |
| `appearance/` | 主题文件协议与动态加载 `theme-files.js`（读取 `assets/harness/themes/index.json` 与各主题 `.json`）、外观模型与派生色 `theme.js`、外观应用 `apply.js`、设置页面 `dialog.js` |
| `settings/` | 环境、指令与回顾设置 `remote-settings.js`；会话命名 `conversation-naming.js`；会话实例与单实例 API 设置 `instance-settings.js` / `instance-api-settings.js` / `instance-settings-cache.js`；跨实例统一扩展矩阵模型 `extension-matrix-model.js`、共用设置页外壳 `extension-settings-shell.js`、共用弹窗骨架 `extension-modals-common.js`、统一 MCP 管理 `mcp-settings.js` / `mcp-modals.js` / `mcp-header-model.js`、统一 Skills 管理 `skills-settings.js` / `skills-modals.js` / `skills-header-model.js`；共享设置状态与同步 `shared-state.js` / `shared.js` |
| 根 | 接口调用 `api.js`、主导航 `main-navigation.js`、定时任务 `scheduled-tasks.js`、远程会话 `remote-access.js`、页面骨架 `shell.js` 与共享引用 `shell-state.js`、审批面板 `approvals.js`、审批请求 `approval-requests.js` 与状态 `approval-state.js`、通知 `notifications.js`、Claude 控制提示 `claude-notices.js`、全局输入 `global-input.js`、本机文件 `local-files.js` |

`node scripts/check-harness-assets.mjs` 检查分层，出现反向依赖（如 `ui/` 引用 `features/`）即失败；同时用 V8 只链接、不执行全部模块，具名导入在目标模块中不存在时报告出错的模块，避免页面上线后整页无法加载。`features/` 之间允许互相引用，但全部静态 `import` 不得成环：检查脚本发现环即失败，并给出一条最短的具体环（如 `a.js → b.js → a.js`）。动态 `import()` 的可选模块不参与求值顺序，不计入。

## 消除循环依赖

出现环时按以下两种方式之一处理，不能靠调整入口导入次序规避：

1. **下沉共享声明**：多个模块共用的状态、setter 及只读写这些状态的辅助函数，放到被它们共同依赖的状态模块（`*-state.js` 或领域目录下的 `state.js`，如 `composer/options-state.js`、`queue/state.js`），视图与流程模块从状态模块导入。状态模块不导入使用它的模块。
2. **经上层动作反转调用**：下层模块需要触发上层流程（刷新输入区、切换会话、重新读取、渲染侧栏与正文等）时，调用 `core/actions.js` 的同名转发函数，不直接 `import` 实现模块。

`core/actions.js` 为每个上层动作导出同名转发函数，并标注实现所在模块；实现由 `app.js` 在任何安装函数运行前用 `registerActions({...})` 一次注册。调用尚未注册的动作会抛出“上层动作尚未注册：动作名”，暴露装配遗漏。新增动作时，在 `core/actions.js` 添加同名转发函数，并在 `app.js` 的 `registerActions` 中加入实现；本来就依赖实现模块的模块可以继续直接导入实现，不必经转发。目前共 25 个动作，例如 `updateComposer`、`selectThread`、`reloadThread`、`renderSidebar`、`renderMessages`、`mutate`。

## 加载期规则

1. 模块顶层只做声明：函数、常量和状态初始值。页面事件监听、会话存储恢复、定时器、启动时应用外观等副作用都放在模块导出的 `installXxx()`、`restoreXxx()`、`startXxx()`、`applyXxx()` 函数中，由 `app.js` 按原有执行顺序显式调用。调整调用顺序前须核对监听注册次序与恢复依赖。
2. 静态 `import` 无环，被导入模块总是先于导入方求值完毕，所以模块顶层读取已导入的绑定不会遇到 `ReferenceError`（TDZ）。加载期用到的数据只能来自本模块或它导入的模块：例如 `theme.js` 加载时执行 `readAppearance()` 校验已保存的项目显示上限，`projectThreadLimits` 因此与它同在 `features/appearance/theme.js`，外观设置对话框 `dialog.js` 从 `theme.js` 导入。
3. 模块顶层不能调用 `core/actions.js` 的动作：实现由 `app.js` 在全部模块求值后才注册，加载期调用会抛错。`app.js` 中 `registerActions({...})` 必须位于全部 `installXxx()` 等启动函数之前，因为启动函数注册的监听器和定时器可能立即触发动作。
4. 通用组件通过注册解耦：`ui/popup.js` 打开弹层前调用的 `closeAppMenus` 由入口 `registerAppMenuCloser(closeComposerMenus)` 注册；Select 选项提交由 `ui/select.js` 加载时 `registerSelectCommitter(commitSelectValue)` 注册，弹层不反向依赖 Select。

## 状态归属

- 每个可变状态只属于一个模块。其他模块通过 `import` 读取（ES module 实时绑定，始终是最新值），写入必须调用归属模块导出的 setter：`setXxx(value)`，返回写入的值。个别 setter 为避免与既有函数重名改为 `assignCreationBackend`、`assignGoalEditPending`。
- 不能对导入的绑定直接赋值（ES module 导入为只读，运行时抛 `TypeError`）。
- 多个功能共用的连接与全局会话环境状态放在 `core/state.js`：`session`、`sidebar`、`connected`（主面板当前后端连接态投影）、`transportConnected`（浏览器 ↔ Harness 传输层在线态，与单个后端服务可用性解耦）、`busy`、`stopping`、`pageLeaving`、`nativeConnectionVersion`。多面板跨后端双开时，侧边面板、审批/问答、队列与压缩入口统一经 `features/session/capabilities.js` 的 `backendConnected(target)` / `approvalsAllowed(target)` 按目标会话后端独立判定在线与权限；全局壳层操作（`#new-chat` 与侧栏行菜单）仅受设备级只读 `session.readOnly`、`sidebarBusy` 与 `anyBackendConnected()` 约束，不因当前主会话局部只读（子智能体、缺失会话、外部占用或已过期临时侧边）连坐禁用。
- 模型目录在 `features/composer/options-state.js` 通过 `modelCatalogByKey` 按实例 `contextKey` 隔离维护，由 `features/composer/model-catalog.js` 的 `readModelCatalogForInstance(instanceId)` 与 `features/composer/models.js` 的 `loadModels(..., { context })` 供跨后端/跨实例侧边面板独立读取与加载，避免主侧双开时模型下拉与 Codex Fast 按钮串用主面板单槽状态；原有全局 `models`/`modelDefaults`/`modelsLoadedAt` 保留为主面板当前实例的实时镜像。
- 主会话、侧边会话与只读子智能体全部统一由 `createSessionPanel`（`features/conversation/conversation-pane.js`）+ `createSessionComposer`（`features/composer/session-composer.js`）单一内核实例化；每个面板独立持有自身线程状态（`threadId`、`bindingEpoch`、`bindingToken`、`creating`、`thread`、`turns`、`lifecycle` 等）、输入区状态及实例级附件控制器（`attachments.js` 的 `createComposerAttachmentsController`），差别仅在绑定方式（主面板可动态重绑，侧边/子智能体固定线程）与 `capabilities`。`core/state.js` 不再保存主会话镜像全局变量；外部模块只读访问主会话线程或输入区状态时，统一通过 `core/pane-registry.js` 的 `readMainSessionState()` / `readMainComposerState()`，主面板绑定变更直接调用 `getMainConversationPane()` 的实例方法（`rebind` / `bumpBinding` / `setThread` / `setTurns` / `clearBinding`）。
- 只在一个领域内共享的状态放在该领域的状态模块（见上一节），由视图与流程模块导入；页面骨架创建的会话菜单、会话工具等共享引用由 `shell()` 写入 `features/shell-state.js`，其他模块只读取。

## 统一导航与独立代理管理器

`features/main-navigation.js` 按[主导航规范](../core/product-behavior.md#统一左侧主导航)挂载 Harness 导航，切换时隐藏而不销毁会话 DOM。Harness 不创建管理 iframe，也不加载 `/management/` 资源；渠道管理、本地代理和上下文压缩由 `apps/elves-manager/src-tauri/` 的独立 Tauri 窗口提供。

[设置页](../core/product-behavior.md#远程设置分类与实例配置)由主导航在独立内容区挂载，和管理 iframe 分开；登录页使用同一个设置挂载函数，返回时显示原登录表单。离开设置清理当次页面的监听与读取结果订阅，各分类仍通过自身接口保存。

管理前端源码位于 `apps/elves-management/src/ManagementApp.tsx`，渠道管理、本地代理与上下文压缩页面实现位于 `management-screens.tsx`；公共按钮、单行/带单位/后置图标/多行输入框、开关与复选框、Select 与弹出菜单、确认与标准容器弹窗、状态徽章、分段切换器、双密度状态缺省块及顶部提示条通过 Vite 别名 `@harness-ui/*`（直连 `assets/harness/ui/*`）和虚拟样式模块 `virtual:harness-ui-components.css`（从 `assets/harness/style.css` 的 `@harness-shared-ui` 区块实时提取）复用 Harness 单一源码真源，React 薄适配层位于 `apps/elves-management/src/components/harness/`，旧同类独立组件（`ui/button.tsx`、`ui/input.tsx`、`ui/textarea.tsx`、`ui/badge.tsx`、`SelectMenu`、`SessionProjectSelect`、`SessionTimeRangePicker`、`NoticeToast`）已废弃移除。独立管理器命令桥位于 `apps/elves-manager/src-tauri/`，直接调用 `elves-core`。前端修改后运行 `npm --prefix apps/elves-management run check` 和 `run build:manager`，再执行 `cargo check -p elves-manager`。生成的 `apps/elves-management/dist/manager/` 只作为 Tauri 输入，不进入 Harness 资源清单。

管理器命令固定在 Tauri `manager_command` 白名单内，由独立管理器进程核对配置 revision；远程设备不参与管理器调用。代理服务使用单独的 `--proxy-service` 进程模式，管理器退出不会回收代理监听。

## 通用 UI 组件

| 模块 | 导出 | 说明 |
| --- | --- | --- |
| `ui/dom.js` | `$`、`element`、`button`、`escape` | DOM 查询与创建 |
| `ui/button.js` | `BUTTON_HEIGHTS`、`BUTTON_MIN_WIDTHS`、`BUTTON_SIZES`、`BUTTON_VARIANTS`、`createButton`、`applyButton`、`setButtonLabel`、`setButtonLoading` | 统一公共普通按钮组件：封装变体、高度档位（32/36/40px）、最小宽度（高度 1.5 倍）、紧凑内边距、图标间距、禁用/加载保护与宽度锁定加载态 |
| `ui/datetime.js` | `DATETIME_HEIGHTS`、`DATETIME_SIZES`、`DATETIME_MODES`、`DATETIME_TRIGGER_MODES`、`activeDateTimePicker`、`createDateTimePicker`、`setDateTimeValue`、`setDateTimeRange`、`setDateTimeBounds`、`setDateTimeInvalid`、`setDateTimePresets`、`openDateTimePicker`、`closeDateTimePicker`、`fitDateTimePicker`、`isDateTimeOwnedPopup` | 统一公共日期时间组件：支持 `datetime` / `date` / `date-range` 三模式、默认 `icon`（直接编辑时间 + 仅点图标展开）与 `trigger`（点击整块展开）双触发模式、三档高度与单圈内描边、左侧无标题快捷栏、宽格日历及复用 `ui/select.js` / `ui/button.js` 的底栏 |
| `ui/input.js` | `INPUT_HEIGHTS`、`INPUT_WIDTHS`、`INPUT_SIZES`、`createTextInput`、`applyTextInput`、`createActionInput`、`applyActionInput`、`createSearchInput`、`applySearchInput`、`createUnitInput`、`applyUnitInput`、`createTextarea`、`applyTextarea` | 统一单行输入（`.ui-input`）、带后置动作图标输入（`.ui-input-action-wrap`）、页面搜索输入（`.ui-input-search`，内置右侧清除按钮与 `Esc` 清空）、带单位后缀数字输入（`.ui-input-unit`）与多行文本框（`.ui-textarea` / `.ui-textarea--mono`）组件：三档高度（32/36/40px）、标准宽度档位、外层 Flex 容器、隐藏数字上下微调按钮与单圈内描边 |
| `ui/switch.js` | `createSwitch`、`applySwitch`、`setSwitchState` | 统一纯开关控件（`.ui-switch`，不内置描述文字）：34×20px 轨道、开启/关闭/原生默认三态（`indeterminate` 对应 `role="checkbox"` + `aria-checked="mixed"`）、加载脉冲（`aria-busy`）与 1px 内描边焦点 |
| `ui/checkbox.js` | `createCheckbox`、`applyCheckbox`、`setCheckboxState` | 统一纯复选框控件（`.ui-checkbox`，不内置描述文字）：16×16px、4px 圆角、支持已选/未选/半选与禁用态 |
| `ui/badge.js` | `BADGE_VARIANTS`、`BADGE_SIZES`、`createBadge`、`applyBadge`、`setBadgeVariant` | 统一状态徽章（`.ui-badge`）：6 种语义变体、`md`（22px）/`sm`（20px）两档高度与可选 6px 状态圆点 |
| `ui/segmented.js` | `SEGMENTED_SIZES`、`createSegmented`、`applySegmented`、`setSegmentedValue` | 统一分段切换器（`.ui-segmented`）：`md`（28px）/`sm`（22px）两档、`tablist`/`tab` 语义、漫游 `tabIndex` 与左右/Home/End 键盘切换 |
| `ui/state-block.js` | `STATE_BLOCK_KINDS`、`STATE_BLOCK_DENSITIES`、`createStateBlock`、`updateStateBlock` | 统一双密度状态缺省块（`.ui-state-block`，D+E 融合定稿）：支持 `empty`/`no-results`/`error`/`permission`/`loading` 五类与 `default`/`compact` 双密度、径向点阵与局部光晕 |
| `ui/icons.js` | `icon`、`installSessionActiveAnimationSync`、`syncSessionActiveAnimations` | 内置图标与全站星轨彗星相位同步（`animationstart` 与后台恢复精准重对齐） |
| `ui/file-icons.js` | `workspaceFileIconKind`、`applyWorkspaceFileIcon` | 文件列表与普通文件标签共用的类型图形、浅深配色及文件夹状态；不参与语法高亮或预览能力判断 |
| `ui/menu-parts.js` | `MODEL_MENU_MIN_WIDTH`、`MODEL_MENU_MAX_WIDTH`、`COMPACT_CONTEXT_MENU_MIN_WIDTH`、`configureModelMenuWidth`、`createMenuSurface`、`createMenuItem`、`createMenuSearch`、`createMenuGroup`、`createMenuDescription`、`createMenuTitle`、`createMenuGroupLabel`、`createMenuEmpty`、`createMenuSeparator`、`createMenuButton`、`createMenuHelp`、`shouldShowMenuSearch` | 公共菜单内容、统一模型与紧凑右键菜单宽度配置及搜索显示判断，不持有业务状态 |
| `ui/motion.js` | `MOTION_EXIT_RATIO`、`MOTION_EXIT_MIN_MS`、`MOTION_ENTER_MS`、`MOTION_EXIT_MS`、`MOTION_ENTER_FALLBACK_MS`、`MOTION_EXIT_FALLBACK_MS`、`computePanelExitDurationMs`、`prefersReducedMotion`、`canAnimateMotion`、`waitForMotionEnd` | 落地 [DESIGN.md 第 8.1 节](../../../DESIGN.md#81-统一进出动效规范) 的全站统一动效参数（与 `style.css` `@harness-shared-ui:start motion-tokens` 同步）及一次性过渡等待原语，供手机整页、PC 左右推栏、侧栏搜索框、弹窗、遮罩层与顶部 Toast 共用 |
| `ui/mobile-screen.js` | `MOBILE_SCREEN_VISIBLE_CLASS`、`MOBILE_SCREEN_ROUTE_KEYS`、`clearMobileScreenRoutes`、`stripRelatedReturnToParent`、`acquireWorkspaceInertLock`、`releaseWorkspaceInertLock`、`enterMobileScreen`、`exitMobileScreen`、`cancelMobileScreenExit`、`hasTopModalOrPopup`、`restoreMobileScreenFocus`、`trapMobileScreenTabFocus`（并保留原时长常量兼容别名） | 手机端独立整页统一过渡与宿主管理（工作区 `inert` 持有者锁、互斥路由键清理与 Tab 焦点环），仅服务手机端全屏页 |
| `ui/popup.js` | `openPopup`、`togglePopup`、`closePopup`、`renderPopup`、`fitPopup`、`activePopup`、`registerAppMenuCloser`、`registerSelectCommitter` | Select 与按钮菜单共用的弹层宿主：定位、搜索、键盘导航、选区保护、自适应子菜单、焦点恢复与 dialog 顶层规则 |
| `ui/select.js` | `selectControl`、`setSelectValue`、`setSelectOptions`、`commitSelectValue`、`createSelectComponent` | 主题化 Select；页面使用默认实例，`createSelectComponent` 保留依赖注入供测试替换 DOM |
| `ui/text-context-menu.js` | `installTextContextMenu`、`findEditableTarget`、`selectionContainsPoint`、`platformContextShortcuts` | PC 与桌面端正文选区及可编辑输入框的统一 HTML 方案 B 右键菜单（支持快捷键提示、选区保护与 `#prompt` 自定义粘贴钩子） |
| `ui/dialog.js` | `confirmAction`、`openSettingsPrompt`、`createModalDialog`、`bindDialogBackdropClose` | 确认对话框、提示词编辑弹窗与标准容器弹窗壳（固定头、滚动正文、可选右对齐底栏、完整遮罩指针序列防拖选误关、背景滚动锁定与回焦） |
| `ui/notice.js` | `notice` | 页面提示条 |
| `ui/clipboard.js` | `copyText`、`copyImage`、`readClipboardText`、`readClipboardContent` | 复制文本/图片与受控剪贴板读取 |
| `ui/tooltip.js` | `HOVER_POPUP_DELAY_MS`、`installComposerTooltips`、`composerTooltips`、`sideTooltipPoint`、`installRichHoverTooltip` | 输入区与悬停气泡统一延迟（300ms / 设置页富文本 350ms）及主题化工具提示 |
| `ui/position.js` | `menuHorizontalLeft` | Select、普通按钮菜单和模型菜单的共享水平对齐；会话主菜单与 Open in 采用[定位例外](../core/product-behavior.md#已有特殊定位规则) |

新增通用组件放在 `ui/`，只依赖 DOM 与其他 `ui/` 模块；需要业务行为时由调用方传入回调或通过注册函数接入。新增工作区普通操作按钮统一复用 `ui/button.js` 的 `createButton` / `applyButton`，不在业务模块内零散拼装按钮外观；显示及豁免见[公共 Button](../core/product-behavior.md#公共-button)。新增工作区日期/时间表单统一复用 `ui/datetime.js` 的 `createDateTimePicker`，不在业务模块内直接使用原生 `datetime-local` 或 `<select>`；显示及交互见[公共 DateTime](../core/product-behavior.md#公共-datetime)。新增工作区普通单行输入、带后置图标动作输入、页面级搜索框与带单位后缀数字输入统一复用 `ui/input.js` 的 `createTextInput` / `applyTextInput`、`createActionInput` / `applyActionInput`、`createSearchInput` / `applySearchInput` 与 `createUnitInput` / `applyUnitInput`，不在业务模块内零散手写输入外框、清除按钮或外置单位文案；显示及宽度档位见[公共单行与带单位输入框](../core/product-behavior.md#公共单行与带单位输入框)。新增工作区下拉表单复用 `selectControl`，通过 `setSelectValue` 和 `setSelectOptions` 同步程序状态，不另建原生下拉或独立弹层。显示及交互见[公共 Select](../core/product-behavior.md#公共-select)。

### 跨页面业务展示字典

通用 UI 组件只承载外观与交互，不内置业务枚举。跨 2 个及以上页面/入口共用的业务展示文案与格式化规则，统一收口在根目录零 DOM/零业务副作用模块中维护（单页私有文案仍就近保留，避免过度集中）：

- `display-labels.js`：统一维护思考深度字段名（`REASONING_EFFORT_FIELD_LABEL`）、标准顺序（`REASONING_EFFORT_ORDER`）、映射字典（`effortLabels`）、单值格式化（`formatReasoningEffortLabel`）与解耦过滤策略的选项构造器（`buildReasoningEffortOptions`）；显示规则与例外以[设置文案与状态口径](../core/product-behavior.md#设置文案与状态口径)为准。
- 既有专用根目录字典沿用原位置：数值与时间格式在 `format.js`、会话九态在 `session-status.js`、权限模式在 `permissions.js`。
- **新增功能一致维护要求**：新增页面或控件展示已有业务枚举前，先核对主规范[设置文案与状态口径](../core/product-behavior.md#设置文案与状态口径)及上述真源模块，直接复用导出函数，禁止在业务页面内重建重复映射表；需要差异化过滤可选范围时，通过显式参数传入而不修改共享字典。`node scripts/check-harness-assets.mjs` 静态门禁自动拦截重复思考深度字典、英文思考深度选项表及旧称回流。

### 菜单内容组件

菜单的适用范围、字号、尺寸、状态和业务例外统一遵循[统一菜单组件](../core/product-behavior.md#统一菜单组件)。`ui/menu-parts.js` 提供原生 DOM 内容组件，`style.css` 的 `.ui-menu`、`.menu-*` 类提供公共外观。常驻会话菜单保留独立结构和交互，尺寸直接复用 `--menu-padding`、`--menu-item-height`、`--menu-item-padding-block/inline`、`--menu-item-gap`；其他常驻分组菜单和信息浮层不受影响。

- `createMenuSurface` 创建菜单表面；`createMenuGroup`、`createMenuSeparator`、`createMenuTitle`、`createMenuGroupLabel`、`createMenuDescription`、`createMenuEmpty` 提供分组和文字结构。
- `createMenuItem` 接收主文字、说明、`icon` / `renderIcon`、禁用、危险语义、子菜单标记与动作回调。`descriptionPlacement` 默认为 `below`，“＋”定时发送、压缩与目标显式传 `inline`。`role` 与 `selected` 表达选择语义，勾选保留等宽占位；Slash 传 `showCheck: false`，活动项及 `aria-activedescendant` 仍由编辑器管理。
- `shouldShowMenuSearch(mode, candidateCount, wasVisible)` 是搜索显示的统一判断入口，参数值和数量规则见[菜单搜索框](../core/product-behavior.md#菜单搜索框)。调用方在触发器上显式设置 `searchMode`，普通 Select 默认 `off`；候选数使用查询过滤之前的列表，本次展开状态由弹层宿主管理。
- `createMenuSearch` 复用 `ui/input.js` 的 `createSearchInput`（`.menu-search-wrap`，`32px` 紧凑高度、方案 C 纯净透明无底框清除按钮与 `clearOnEscape: false`），不再渲染裸原生 `<input type="search">`；通过标准 `addEventListener("compositionend", ...)`（不依赖非标准 `oncompositionend` 属性）监听输入法组合完成并通知 `onQuery`，合并组合结束及随后的重复输入事件。Popup 在原列表/说明前动态插入搜索框容器，支持通过 `selectSearchLabelOnly` / 选项 `searchLabelOnly` 仅按选项主标签匹配（项目选择默认启用，不匹配路径 `description`），模型菜单复用相同显示判断；调用方仍须核对输入节点属于当前菜单，避免旧节点更新新的查询。
- `createMenuButton` 对独立按钮的图标与文字整体居中；`createMenuHelp` 提供说明字号的帮助链接。菜单图标统一使用 `.menu-icon`，保留 SVG、图片及彩色 Emoji 的原有图案。
- `features/appearance/apply.js` 的 `applyAppearance` 是字号计算入口，一次写入 `--control-font-size-lg`、`--control-font-size-md`、`--control-font-size-sm` 与 `--menu-font-size`、`--menu-description-font-size`、`--menu-search-font-size`。控件与菜单组件只引用计算结果，外观更新沿用现有菜单重定位和各页面同步机制。

`ui/popup.js` 管理弹层生命周期、宿主、键盘与焦点、主列表及子列表，保留 `selectOptions`、`menuOptions` 和专用定位回调。标题、帮助同时存在且设置 `popupHelpAfterTitle` 时，共用单行 `.popup-header`；其他帮助与说明位置按原配置排列。搜索框显隐与弹层宽度分开处理：未指定 `popupWidth` 时，声明 `auto` / `on` 的菜单沿用搜索菜单宽度，避免自动显隐导致宽度跳动；开启 `popupAutoWidth` 时按 `popupWidth` 为下限随内容扩展，并支持可选 `popupMaxWidth` 上限（设置与任务中的模型菜单通过 `configureModelMenuWidth` 统一为 `250px～350px`，与输入区模型菜单共用同一常量）。`ui/select.js` 负责选项、值和有效用户变更的单次 `change`；`ui/position.js` 提供通用水平定位。列表重绘按稳定标识恢复有效焦点，并保留选项区阅读位置。

各会话面板的模型菜单与 Slash 菜单统一由 `features/composer/session-menu-controller.js` 承载（复用 `features/composer/composer-rules.js`、`features/composer/skills.js`、`features/composer/skill-catalog.js` 及 `ui/menu-parts.js`），`features/composer/composer-menus.js` 通过 `core/actions.js` 协调跨面板菜单收起与视口适配，并经 `core/overlay-coordinator.js` 统一仲裁 Esc 与外部点击收起。Slash 的 Skill 描述限制单行省略，底部命令分组不收缩、不出独立滚动条并完整露出，高度收缩与滚动由上方 Skill 列表承担（极端低视口由外层菜单兜底滚动）；各实例在已有文字或文件内容后触发 `/` 均显示匹配 Skill 并在光标处原位插入。

业务模块提供真实数据、可用状态及回调，并校验会话、实例、授权和异步请求归属。公共内容组件不导入业务模块，不提交会话请求，也不替代原有失效检查。维护时运行下方[检查清单](#检查清单)，并在实际页面核对主规范中的字号、状态、焦点、滚动及定位要求；浏览器视口模拟不等同于 Windows 或 Android 实机验收。

## 网页资源登记

资源清单由同一条目录规则生成，新增、拆分或删除网页文件不需要逐处登记：

- `assets/harness/` 下（含子目录）扩展名为 `.html`、`.js`、`.mjs`、`.css`、`.json`、`.png`、`.svg`、`.webmanifest` 的文件都是版本壳资源，按扩展名确定 MIME，`index.html` 提供为 `/`。内置主题文件存放于 `assets/harness/themes/`（清单为 `index.json`，各主题为 `<id>.json`）。
- `cache-recovery.html`、`cache-recovery.js` 不进入版本清单，由服务端单独以 `no-store` 提供。
- 其他扩展名（资源版本号、许可证文本等）不作为网页资源。

该规则有以下实现，修改规则时须同步全部位置：

| 实现 | 用途 |
| --- | --- |
| `scripts/harness-resources.mjs` | 调试入口、资源检查、Windows 构建输入核对 |
| `crates/elves-assets/build.rs` | Harness 与 Windows 客户端共用的内嵌资源、静态路由和资源清单 |
| `apps/elves-android/app/build.gradle` 的 `bundledWebResources` | APK 内置网页包 |
| `scripts/update-remote-service.ps1` 的 `Get-RemoteUpdateSource` | 正式服务更新的目标清单与内嵌资源核对 |

服务端对清单内全部资源统一返回 `Cache-Control: no-cache` 并以 ETag 复验。`file-preview.html` 只进入本机客户端清单；远程服务、PWA 和 Android 不向网络或缓存开放这个独立预览页，`session-tools.js`、`session-files.js` 等页面内预览资源继续共享。缓存恢复页仍为 `no-store`；全站页面统一返回 `X-Frame-Options: DENY` 与 `frame-ancestors 'none'`，不再提供 `/side-thread` 嵌入路由。

新增模块的步骤：

1. 把文件放入对应层目录，从使用方 `import`。
2. 如果入口会静态依赖它，在 `index.html` 增加 `<link rel="modulepreload">`（检查脚本会提示缺漏或多余）。
3. 递增 `assets/harness/resource-revision.txt`。
4. 执行下方检查；调试入口需重启以重新扫描资源。

Service Worker 安装时下载清单中全部非延后资源；`ui/`、`core/`、`features/` 下的模块与 `themes/` 主题文件按目录规则排在入口 `app.js` 之后下载，无需写入 `criticalResourceOrder`。`sw.js`、`cache-recovery.js` 与 `apps/elves/src-tauri/src/resource_cache.rs` 同步维护允许缓存的 MIME 白名单（含 `application/json; charset=utf-8`）。

## 测试约定

- 前端单测遵循 ARCH-006 / ARCH-007 零 VM 规范：统一通过 `scripts/harness-esm-loader.mjs`（`createHarnessModuleLoader` / `withHarnessMocks`，基于 Node 22 原生 ESM Loader 与 `module.registerHooks`）直接加载真实 `assets/harness/` 模块，或直接静态 `import` 纯模块（如 `ui/select.js`、`core/action-guards.js`、`core/object-capabilities.js`）；不再使用 `node:vm` 源码切片。
- 样式静态测试统一经 `scripts/harness-css-helper.mjs` 按真实 `@import` / `@layer` 级联解析，禁止直接读取 `style.css` 或 `styles/*.css` 源码做文本或正则断言。
- `scripts/harness-test-hygiene.mjs`（接入 `scripts/check-harness-assets.mjs`）已将全仓 VM / `harness-source.mjs` 与 CSS 源码直读棘轮永久锁死为 `{}`，严禁回潮。
- 远程回归的源码指纹覆盖整个 `assets/harness/`；工作区已删除但尚未提交删除的跟踪文件不计入指纹。

## 检查清单

修改远程网页后至少执行：

```powershell
node scripts/check-harness-assets.mjs        # 语法、import 目标与具名导出、分层、无循环依赖、modulepreload、各端规则
node scripts/sync-harness-preloads.mjs --check
node scripts/check-harness-core-types.mjs
node --test scripts/harness-test-infra.test.mjs scripts/harness-core-primitives.test.mjs scripts/object-capabilities.test.mjs
node --test scripts/harness-ui-state.test.mjs
node --test scripts/session-model.test.mjs scripts/conversation-pane.test.mjs scripts/conversation-pane-dom.test.mjs "scripts/conversation-pane-parity-*.test.mjs" scripts/hidden-process.test.mjs
node --test scripts/workspace-tabs.test.mjs scripts/windows-remote-cache.test.mjs scripts/windows-remote-titlebar.test.mjs scripts/harness-undeclared-names.test.mjs
node --test scripts/harness-e2e-evidence.test.mjs scripts/harness-e2e-environment.test.mjs scripts/harness-e2e-receipt-driver.test.mjs
```

改动服务端资源内嵌或路由时，另执行 `cargo test -p elves-core --lib remote_access::tests::app_resource_` 与 `cargo test -p elves-core --test cdp_bridge remote_`。`remote_access::` 全量用例耗时较长，部分用例对运行负载敏感；出现失败时，先在改动前的代码上以相同参数复跑对比，再判断是否由改动引起。
