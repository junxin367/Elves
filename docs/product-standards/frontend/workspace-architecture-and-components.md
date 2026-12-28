# 工作区前端架构与公共组件

Elves 与 Harness 共用工作区网页，运行时资源输出并驻留于 `assets/harness/`。会话工作区采用 **React 19 + React Compiler 1.0 + TypeScript + Vite 8/Rolldown + Tailwind v4 + Zustand 5 + TanStack Virtual**（源码位于 `apps/elves-workspace/`），与独立代理管理器（`apps/elves-management/`）共同直连复用 monorepo 共享组件库 `@elves/ui`（`packages/elves-ui/`，基于 React 19 + Base UI + Tailwind v4）。代理管理器构建为独立 Tauri 资源 `apps/elves-management/dist/manager/`，不进入 Harness 资源清单；Harness、浏览器 PWA、Android APK 和 Elves Windows 客户端只内嵌 `assets/harness/` 会话工作区资源。

`session-status.js` 提供无页面副作用的九状态展示、提示文字与状态摘要校验，供主列表、侧边菜单和同文档侧边标签共用；优先级与图形配色遵循[会话正文阅读与未读](../sessions/conversation.md#会话正文阅读与未读)。内部执行保护仍保留统一等待分组，展示时区分审批和回复；后台状态复用 `background-tasks.js` 的原生任务规范化。业务入口仍负责读取身份、请求代次及写操作权限；图标状态不能授予操作能力。

远程会话只是 Harness 的网页和 Android 访问能力，不是项目或整体架构名称。本机和远程授权隔离见 [架构说明](../../harness-architecture.md)；产品行为和视觉要求由 [产品规范索引](../README.md) 指向对应章节。

## 目录与分层

| 层 | 位置 | 职责 | 允许依赖 |
| --- | --- | --- | --- |
| 共享组件库 | `packages/elves-ui/`（`@elves/ui`） | 不含会话业务的跨端基础原语与复合 UI 组件（基于 React 19 + Base UI + Tailwind v4），由会话工作区与独立代理管理器共同导入 | React、Base UI、CSS tokens |
| 工作区 React 应用 | `apps/elves-workspace/src/` | 完整会话工作区与独立文件预览页（`WorkspaceRootApp`、`FilePreviewStandaloneApp`），涵盖主导航与侧栏（`workspace/shell/`）、会话正文/输入区/队列/审批/目标/引用（`workspace/conversation/`）、右侧多标签文件与变更面板（`workspace/reader/`）、设置/远程会话（`pages/`）、增量 Markdown/虚拟列表/Diff/推栏引擎（`engines/`）、原样迁移的协议规则层（`protocol/`）、Zustand 状态投影与运行时（`stores/`、`workspace/runtime/`），构建产物输出至 `assets/harness/app/` | `@elves/ui`、`assets/harness/` 协议与纯逻辑基座 |
| 独立代理管理器 | `apps/elves-management/src/` | 独立 Tauri 窗口应用（渠道管理、本地代理、上下文压缩），由 `apps/elves-manager/src-tauri/` 承载 | `@elves/ui`、Tauri `manager_command` 桥 |
| 工作区引导入口 | `assets/harness/app.js`、`assets/harness/workspace-preview.js` | 严格 CSP 下启动外观恢复、Service Worker/缓存恢复与桌面壳初始化，按需加载 `assets/harness/app/workspace-islands.js` 挂载 `WorkspaceRootApp` / `FilePreviewStandaloneApp`，异常时呈现最小重试回退界面 | `assets/harness/` 基座模块、`assets/harness/app/` |
| 基座纯逻辑与核心模块 | `assets/harness/core/`、`assets/harness/features/` | 跨端共享的无 UI 副作用模块：`core/action-guards.js`（集中操作门禁）、`core/object-capabilities.js`（对象动作能力矩阵）、`core/request-scheduler.js`（请求优先级调度与去重）、`features/appearance/`（`theme-files.js`、`theme.js`、`apply.js`）、`features/composer/`（`file-mentions.js`、`prosemirror-prompt.js`）、`features/quotes/model.js` | 同层与根目录独立模块（零反向依赖、零循环） |
| 根目录传输与协议模块 | `assets/harness/*.js` | `channels.js`（双通道选路、Read-Over-WS 与 6 字节二进制 gzip 解码）、`events-client.js` / `events-worker.js`（`SharedWorker elves-events-v4` 事件与只读 RPC 多路复用）、`recovery-store.js`、`diagnostics.js`、`display-labels.js`（跨页共享业务展示字典与纯格式化，首期承载思考深度统一映射）、`session-id-copy.js`（统一封装会话 ID 复制格式与剪贴板写入）、`session-status.js`、`background-tasks.js`、`file-reference.js`、`format.js`、`local-inputs.js`、`permissions.js`、`platform.js`、`pwa.js`、`sha256.js`、`skill-path.js`、`transfer-inputs.js`、`sw.js`、`cache-recovery.js` | 仅依赖根目录独立模块 |

```mermaid
flowchart TB
    Boot["assets/harness/app.js & workspace-preview.js (严格 CSP 引导入口)"]
    WorkspaceApp["apps/elves-workspace -> assets/harness/app/ (WorkspaceRootApp / FilePreviewStandaloneApp)"]
    ElvesUi["packages/elves-ui (@elves/ui: React 19 + Base UI + Tailwind v4)"]
    ManagerApp["apps/elves-management -> dist/manager/ (独立代理管理器)"]
    HarnessCore["assets/harness/core & features (action-guards · object-capabilities · request-scheduler · appearance · quotes/model · prosemirror-prompt)"]
    RootTransport["assets/harness 根目录传输与存储 (channels.js · events-client.js · events-worker.js · recovery-store.js · format.js · display-labels.js)"]
    HarnessWs["Harness /api/events/ws?bin=1 (实时事件 + Read-Over-WS + 6 字节 gzip)"]
    HarnessHttp["Harness HTTP/2 & HTTP/1.1 (写操作 /api/action/* · 413 回落 · 4 MiB Range 媒体)"]

    Boot --> WorkspaceApp
    Boot --> HarnessCore
    Boot --> RootTransport
    WorkspaceApp --> ElvesUi
    WorkspaceApp --> HarnessCore
    WorkspaceApp --> RootTransport
    ManagerApp --> ElvesUi
    HarnessCore --> RootTransport
    RootTransport -->|"白名单只读 JSON + rpcCancel"| HarnessWs
    RootTransport -->|"写操作 / 回落 / 媒体流"| HarnessHttp
```

`apps/elves-workspace/src/` 按职责划分目录：

| 目录 | 内容 |
| --- | --- |
| `workspace/` | 整壳根组件 `WorkspaceRootApp.tsx`、主工作区骨架 `WorkspaceApp.tsx`、独立文件预览根 `FilePreviewStandaloneApp.tsx`、登录与本机恢复 `LoginScreen.tsx`、视图投影 `workspaceViewProjectors.ts` |
| `workspace/shell/` | 主导航 `MainNavigation.tsx`、移动端底栏 `MobileBottomNav.tsx`、侧栏 `WorkspaceSidebar.tsx` / `SidebarRecentView.tsx` / `SidebarRowBadges.tsx` / `SidebarRenameDialog.tsx`、顶栏控件 `WorkspaceHeaderControls.tsx`、共享图标 `ShellIcons.tsx` 与侧栏模型 `shellModel.ts` |
| `workspace/conversation/` | 主/侧/子智能体统一会话面板 `ConversationPane.tsx`、输入区 `PromptComposer.tsx` 与 ProseMirror 桥 `prosemirrorPromptBridge.ts`、排队区 `QueueSection.tsx`、审批与问答卡片 `ApprovalDock.tsx` / `QuestionDeckCard.tsx` / `ElicitationFormCard.tsx`、消息项与行内编辑 `MessageItemViews.tsx` / `MessageEditInline.tsx`、媒体灯箱 `MediaLightbox.tsx`、划词引用栏 `QuoteSelectionToolbar.tsx`、用户消息导航栏 `UserMessageNavRail.tsx` 及纯模型层 |
| `workspace/reader/` | 右侧多标签文件与变更面板 `WorkspaceReader.tsx`、`ReaderTabBar.tsx`、`ReaderListViews.tsx`、`ReaderContentViews.tsx`、`RichFilePreviewers.tsx`、`MediaAndImagePreviewers.tsx`、`SideSessionMenu.tsx` 及独立 `readerStore.ts` |
| `workspace/runtime/` | 运行时控制器 `useWorkspaceRuntime.ts` 与鉴权、侧栏、会话、输入区、目录、审批、阅读器、事件桥与传输控制模块 |
| `protocol/` | 原样迁为 TS 的协议与核心业务规则单一真源模块（队列门控、审批状态、回执登记、实时入流、侧栏列表/过滤/删除、窗口化对话、流式节拍、API 客户端、发送状态机、压缩与错误分类等） |
| `pages/` | 设置页（`pages/settings/`，含通用/外观/实例/单实例 API/会话命名/MCP/Skills 矩阵/Hooks/权限）、远程会话配置（`pages/remote-access/`） |
| `engines/` | 增量流式 Markdown（`marked@18.1.1` + `dompurify@3.4.17` + NSH 5 项增量算法）与共享 `shiki@4.6.1` 高亮引擎（`engines/markdown/`、`engines/highlight/`）、虚拟滚动列表（`engines/virtual/`）、`@pierre/diffs@1.7.3` 统一 Diff 视图（`engines/diff/`）、三列推栏控制器（`engines/panel/`） |
| `stores/` | Zustand 5 领域状态投影（会话、侧栏、队列、回执、实时流、流式节拍、主题、浮层仲裁 `overlayStore` 等），只订阅并投影协议层规则，不在 Store 复刻业务规则 |

`node scripts/check-harness-assets.mjs` 检查 `assets/harness/` 语法、具名导出、模块分层、无循环依赖、CSS 七层规范、安全边界、单源思考深度字典、零 VM/零 CSS 源码直读测试卫生以及 `modulepreload` 一致性。

## 状态归属与加载期规则

1. **零可变模块导出与单一状态投影**：`assets/harness/` 全部手写 ESM 模块禁止使用 `export let`（由 `scripts/check-arch-ratchets.mjs` 锁死为 `0`）。模块顶层只做声明，事件监听、会话存储恢复、定时器、启动外观应用等副作用由显式初始化函数按固定依赖顺序调用；业务规则与协议规则保留在 `protocol/` 与 `assets/harness/` 迁移后的单源模块中，Zustand Store（`apps/elves-workspace/src/stores/`）只订阅并投影为组件可读切片；浮层与 Esc 仲裁统一经 `useOverlayStore` 与 `@elves/ui` 的 `OverlayLayerContext`（`useOverlayRegistration` / `registerOverlayObserver`）协调，通用组件不反向依赖业务模块。
2. **连接双态分离与跨后端多面板独立裁决**：连接状态严格区分 `connected`（主面板当前后端连接态投影）与 `transportConnected`（浏览器 ↔ Harness 传输层在线态，与单个后端服务可用性解耦）。多面板跨后端双开时，侧边面板、审批/问答、队列与压缩入口按目标会话后端独立判定在线与权限（`backendConnected(target)` / `approvalsAllowed(target)`）；全局壳层操作（新建会话与侧栏行菜单）仅受设备级只读 `session.readOnly`、`sidebarBusy` 与 `anyBackendConnected()` 约束，不因当前主会话局部只读（子智能体、缺失会话、外部占用或已过期临时侧边）连坐禁用。
3. **模型目录按实例隔离**：模型目录按实例 `contextKey`（`backend:instanceId`）隔离维护，供跨后端/跨实例的侧边面板独立读取与加载，避免主侧双开时模型下拉与 Codex Fast 按钮串用主面板单槽状态。
4. **主/侧/子智能体单一内核多面板独立绑定**：主会话、侧边会话与只读子智能体全部统一由 `ConversationPane` + `PromptComposer` 单一内核实例化；每个面板独立持有自身线程状态（`threadId`、`bindingEpoch`、`bindingToken`、`creating`、`thread`、`turns`、`lifecycle` 等）、输入区草稿状态及实例级附件控制器，差别仅在绑定方式（主面板可动态重绑，侧边/子智能体固定线程）与 `capabilities`。
5. **严格 CSP 与懒加载拆包**：`apps/elves-workspace` 构建产物遵守严格脚本 CSP（`script-src 'self'`、`worker-src 'self'`、`object-src 'none'`、`base-uri 'none'`，无内联脚本、无 `eval`；样式侧按用户 D8 选项 A 决策放开 `style-src-attr 'unsafe-inline'` 与 `style-src-elem 'self' 'unsafe-inline'` 以支持 `@pierre/diffs@1.7.3` Shadow DOM 词法颜色变量，Markdown 侧仍只用类名加样式表而不输出行内 `style`），由 Vite/Rolldown 按需拆分为基础壳、会话、阅读器、设置、远程会话、Markdown、Diff、虚拟列表等分包；`assets/harness/index.html` 仅预加载首屏静态闭包的必要核心模块，重型功能与引擎（ProseMirror、Mermaid、Shiki 语言包、Diff Worker 池）均按需懒加载。
6. **单源样式令牌与 CSS 分层**：全站主题与基础令牌定义在 `assets/harness/styles/tokens.css` 与 `assets/harness/themes/*.json`，经 `assets/harness/features/appearance/apply.js` 写入派生变量；手写 CSS 遵循七层 `@layer`（`reset, tokens, base, components, layout, features, overrides`），保持手写样式零 `!important`。

## 工作区计算线程

`apps/elves-workspace/src/workers/runtime/` 只调度本地计算。桌面页最多 4 个线程，移动页最多 2 个；支持 Web Locks 时同源窗口共享编号槽位，否则仅限本页。无可用槽位或线程异常时使用原有本地路径。实时连接 `events-worker.js` 和静态资源 `sw.js` 独立管理，不接收计算任务。

| 类别 | 触发条件与约束 | 空闲回收 |
| --- | --- | --- |
| Highlight | Diff 使用 Pierre 自有队列，闭合且至少一个 256 行大桶的 Markdown 代码块可复用现有 Shiki 算法；两者合计桌面最多 2 个、移动最多 1 个。已有流式高亮状态继续增量处理 | 60 秒，Diff 从最后一个视图卸载起算 |
| Document | 非流式文件预览超过 32 Ki 字符时按整份文件分词，每页 30 块，主线程按视口净化、渲染；已加载文本达到 128 Ki 字符时返回行偏移。单线程只驻留一份 Markdown 索引 | 60 秒 |
| Image | 复制原图时单线程串行转换为 PNG；PNG 原样、SVG 沿用 Image 路径，不改上传与 Rust 缩略图 | 30 秒 |
| Data | 仅作为缓存序列化候选；当前不创建线程，不改变同步缓存语义 | 不适用 |

优先级从高到低为用户操作和首屏、当前视口、预读、后台缓存。任务绑定授权代次、原会话或新建项目、目标和版本。隐藏后停止预读，关闭标签释放文档，切换授权与关闭页面清理计算资源；指标只记次数和耗时，不记正文和路径。

## 统一导航与独立代理管理器

主导航由 `apps/elves-workspace/src/workspace/shell/MainNavigation.tsx` 与 `MobileBottomNav.tsx` 按[主导航规范](../core/product-behavior.md#统一左侧主导航)渲染，本机入口固定为会话、远程会话，网页/PWA/Android 仅显示会话入口；**主导航切换时通过 `hidden` + `inert` 隐藏而不销毁会话 DOM**（`WorkspaceApp.tsx`），保活草稿与侧边 HTML iframe。Harness 不创建管理 iframe，也不加载 `/management/` 资源；渠道管理、本地代理和上下文压缩由 `apps/elves-manager/src-tauri/` 的独立 Tauri 窗口提供。

[设置页](../core/settings.md#远程设置分类与实例配置)由主导航在独立内容区挂载；登录页（`LoginScreen.tsx`）复用同一个 `SettingsPage` 组件（`fromLogin={true}`），返回时显示原登录表单并恢复焦点。离开设置时清理当次页面的监听与读取结果订阅（中止在途读取），各分类仍通过自身接口保存。

管理前端源码位于 `apps/elves-management/src/ManagementApp.tsx` 与 `management-screens.tsx`，与工作区共同直连复用 `packages/elves-ui/`（`@elves/ui`）单一组件真源（已删除 `components/harness/` 反向适配包装层）。独立管理器命令桥位于 `apps/elves-manager/src-tauri/`，直接调用 `elves-core`，命令固定在 Tauri `manager_command` 白名单内并由独立管理器进程核对配置 revision；远程设备不参与管理器调用。代理服务使用单独的 `--proxy-service` 进程模式，管理器退出不会回收代理监听。前端修改后运行 `npm --prefix apps/elves-management run check` 和 `run build:manager`，再执行 `cargo check -p elves-manager`。生成的 `apps/elves-management/dist/manager/` 只作为 Tauri 输入，不进入 Harness 资源清单。

## 通用 UI 组件（`@elves/ui`）

公共组件统一维护于 `packages/elves-ui/src/`（`primitives/`、`components/`、`lib/`），由工作区与独立代理管理器共同导入。组件规格如下（交互、尺寸与视觉细节同时遵循根目录 [DESIGN.md](../../../DESIGN.md) 与 [公共控件规范](../core/components.md)）：

| 模块 / 组件 | 核心导出 | 必须满足的规格与行为约束 |
| --- | --- | --- |
| `primitives/Button.tsx` | `Button`、`buttonVariants` | 统一公共普通按钮组件：封装变体（`primary`/`secondary`/`accent`/`danger`/`danger-soft`/`ghost`/`text`）、高度档位（`sm` 32px / `md` 36px / `lg` 40px）、**最小宽度为高度的 1.5 倍（48px / 54px / 60px，图标按钮豁免）**、紧凑内边距（`compact` 固定 5px）、图标间距（5px）、禁用/加载保护与宽度锁定加载态 |
| `components/DateTimePicker.tsx` | `DateTimePicker` | 统一公共日期时间组件：支持 `datetime` / `date` / `date-range` 三模式、默认 `icon`（直接编辑时间 + 仅点图标展开）与 `trigger`（点击整块展开）双触发模式、三档高度（32/36/40px）与单圈 1px 内描边、左侧无标题快捷栏（118px，无预设自动隐藏）、宽格单月日历（38×28px 格、6px 列距 > 3px 行距、6×7 固定 42 格）及复用公共 Select / Button 的 32px 等高底栏 |
| `primitives/Input.tsx`、`ActionInput.tsx`、`DraftInput.tsx` | `Input`、`SearchInput`、`Textarea`、`ActionInput`、`ActionInputButton`、`UnitInput`、`DraftInput` | 统一单行输入、带后置动作图标输入（方案 C 透明按钮）、页面搜索输入（内置右侧清除按钮与 `Esc` 清空）、带单位后缀数字输入、多行文本框（含等宽 `mono` 变体）及统一草稿输入提交/取消控件（`focusedRef`、失焦/回车提交、Esc 回退）：三档高度（32/36/40px）、标准宽度档位（80/100/120/160/200/240px 与窄屏线性收缩）、外层 Flex 容器、隐藏数字上下微调按钮（spin button）与单圈 1px 内描边 |
| `primitives/Switch.tsx` | `Switch` | 统一纯开关控件（不内置描述文字）：`34×20px` 轨道、**开启 / 关闭 / 原生默认三态（`indeterminate` 对应 `role="checkbox"` + `aria-checked="mixed"`）**、加载脉冲（`aria-busy`）与 1px 内描边焦点 |
| `primitives/Checkbox.tsx` | `Checkbox` | 统一纯复选框控件（不内置描述文字）：`16×16px`、`4px` 圆角、支持已选 / 未选 / 半选（`indeterminate`）与禁用态 |
| `primitives/Badge.tsx` | `Badge`、`badgeVariants` | 统一状态徽章：6 种语义变体（`neutral`/`info`/`success`/`warning`/`danger`/`accent`）、`md`（22px）/`sm`（20px）两档高度与可选 `6px` 状态圆点 |
| `primitives/Segmented.tsx` | `Segmented` | 统一分段切换器：`md`（28px）/`sm`（22px）两档、`tablist`/`tab` 语义、漫游 `tabIndex` 与 `ArrowLeft`/`ArrowRight`/`Home`/`End` 键盘切换（自动跳过禁用项） |
| `primitives/StateBlock.tsx` | `StateBlock`、`StateStage` | 统一双密度极简无框状态缺省块：支持 `empty`/`no-results`/`error`/`permission`/`loading` 五类与 `default`（无底框图标与标题同行居中，说明与操作在下方居中）/`compact`（横向紧凑 `30px` 图标盒）双密度；无点阵底纹、无外层边框与底色（含自定义背景图下透明呈现），语义色仅作用于图标 |
| `primitives/Icon.tsx`、`Spinner.tsx` | `Icon`、`Spinner`、星轨相位同步原语 | 统一线性 SVG 图标（图标自身零内外边距）与全站星轨彗星加载指示器，包含**全站星轨彗星相位同步（`animationstart` 与后台恢复精准重对齐）** |
| `primitives/FileIcon.tsx` | `FileIcon`、`resolveFileIconSpec`、`fileIconBadge` | **文件列表与普通文件标签共用的文件类型图形、浅深配色及文件夹展开/收起状态**；不参与语法高亮或预览能力判断 |
| `lib/motion.ts` | `MOTION_EXIT_RATIO`、`MOTION_EXIT_MIN_MS`、`MOTION_ENTER_MS`、`MOTION_EXIT_MS`、`MOTION_ENTER_FALLBACK_MS`、`MOTION_EXIT_FALLBACK_MS`、`computePanelExitDurationMs`、`prefersReducedMotion`、`canAnimateMotion`、`waitForMotionEnd`、`pulseEnteringAttribute` | 落地 [DESIGN.md 第 8.1 节](../../../DESIGN.md#81-统一进出动效规范) 的全站统一动效参数（弹入 `220ms`、弹出 `max(150ms, round(弹入×75%))=165ms`、超时兜底 `+60ms`/`+40ms`）与一次性过渡等待/入场脉冲原语（由 `js-lock-ui-motion` 三语言锁保护，须从 `@elves/ui/lib/motion` 或本文件直接导入），供手机整页、PC 左右推栏、阅读器标签/视图、侧栏搜索框、弹窗、遮罩层与顶部 Toast 共用 |
| `primitives/MobileScreen.tsx` | `MobileScreen`、`acquireWorkspaceInertLock`、`releaseWorkspaceInertLock`、互斥路由键清理原语 | 手机端独立整页统一过渡与宿主管理（工作区 `inert` 持有者引用计数锁、`history.state` 互斥路由键清理与 Tab 焦点环、顶层模态避让、退场回焦），仅服务手机端全屏页 |
| `primitives/PopoverMenu.tsx`、`Select.tsx`、`OverlayLayerContext.tsx` | `PopoverMenu`、`Menu*`、`Popover*`、`Select`、`MODEL_MENU_MIN_WIDTH`、`MODEL_MENU_MAX_WIDTH`、`shouldShowMenuSearch`、`OverlayLayerProvider`、`useOverlayRegistration`、`useOverlayZIndex` | Select 与按钮菜单共用的弹层宿主与内容原语：定位、搜索、键盘导航、选区保护、自适应子菜单、焦点恢复、模态内顶层 z-index 规则与全局浮层栈注册；详情见下方[菜单与弹层规格](#菜单与弹层规格) |
| `components/ContextMenu.tsx`、`contextMenuUtils.ts`、`TextContextMenu.tsx` | `ContextMenu`、`CONTEXT_MENU_MIN_WIDTH`（`176px`）、`platformContextShortcuts`、`shouldYieldToNativeTouchMenu`、`installTextContextMenu`、`GlobalTextContextMenu` | PC 与桌面端正文选区及可编辑输入框的统一 HTML 方案 B 右键菜单（最小宽 `176px`、0ms 开 / 120ms 退场、快捷键提示、选区保护、二级子菜单、触屏退让原生选字气泡与 `#prompt` 自定义粘贴钩子） |
| `primitives/Dialog.tsx` 与 `pages/settings/shared/SettingsPromptDialog.tsx` | `DialogRoot`、`ConfirmDialog`、`ContainerDialog`、`SettingsPromptDialog` | 确认对话框（危险确认禁用遮罩关闭、初始焦点落取消按钮、提交中锁定关闭）、提示词编辑弹窗与标准容器弹窗壳（固定头、滚动正文、可选右对齐底栏、完整遮罩指针序列防拖选/多点触控误关、背景滚动锁定与回焦） |
| `primitives/Toast.tsx` | `ToastProvider`、`ToastViewport`、`showToast`、`dismissToast`、`clearToasts` | 页面顶部居中提示条（z-index 600 压过模态框、220ms 弹入 / 165ms 语义保真退场、默认 `6500ms` 自动收起、悬停/聚焦暂停计时） |
| `lib/clipboard.ts` | `ClipboardHtml`、`ClipboardWritePayload`、`isElvesClipboardHtml`、`mintClipboardHtml`、`writeClipboard`、`copyText`、`copyImage`、`copyRichContent`、`readClipboardText`、`readClipboardContent`、`serializeRichSkillSelection` | 全站唯一品牌剪贴板写入与受控读取实现（由 `js-lock-ui-clipboard` 三语言锁保护，纯 `.ts` 模块通过 `@elves/ui/lib/clipboard` 子路径导入）：`ClipboardHtml` 隔离行内芯片富文本 HTML、运行期剥离非法 HTML、HTTP 非安全上下文经临时 `<textarea>` 双格式 `execCommand("copy")` 降级并支持 `{ silent: true }` 静默失败不双弹 |
| `primitives/Tooltip.tsx` | `TooltipProvider`、`Tooltip`、`MIN_TOOLTIP_DELAY_MS`、`HOVER_POPUP_DELAY_MS` | 主题化悬停工具提示：输入区与普通悬停气泡统一延迟 **`300ms`**，**设置页富文本悬停提示延迟 `350ms`**；支持指针移入浮层保持可见 |
| `primitives/Skeleton.tsx` | `SkeletonBox`、`SkeletonLine`、`RevalidatingContainer` | 整行纯骨架与 0px 占高顶部 2px 后台刷新扫描线 |

新增通用组件放在 `packages/elves-ui/src/`，只依赖 React、Base UI 与 CSS 令牌；需要业务行为时由调用方通过 props 回调或注册观测器接入。新增工作区普通操作按钮统一复用 `@elves/ui` 的 `Button`，不在业务模块内零散拼装按钮外观；显示及豁免见[公共 Button](../core/components.md#公共-button)。新增工作区日期/时间表单统一复用 `@elves/ui` 的 `DateTimePicker`，**不在业务模块内直接使用原生 `datetime-local` 或 `<select>`**；显示及交互见[公共 DateTime](../core/components.md#公共-datetime)。新增工作区普通单行输入、带后置图标动作输入、页面级搜索框、草稿输入与带单位后缀数字输入统一复用 `@elves/ui` 的 `Input`、`ActionInput`、`SearchInput`、`DraftInput` 与 `UnitInput`，不在业务模块内零散手写输入外框、清除按钮、独立草稿回退或外置单位文案；显示及宽度档位见[公共单行与带单位输入框](../core/components.md#公共单行与带单位输入框)。新增工作区下拉表单复用 `@elves/ui` 的 `Select`，通过受控 `value` / `options` 同步程序状态，不另建原生下拉或独立弹层；显示及交互见[公共 Select](../core/components.md#公共-select)。

### 跨页面业务展示字典

通用 UI 组件只承载外观与交互，不内置业务枚举。跨 2 个及以上页面/入口共用的业务展示文案与格式化规则，统一收口在 `assets/harness/` 根目录零 DOM/零业务副作用模块中维护（单页私有文案仍就近保留，避免过度集中）：

- `display-labels.js`：统一维护思考深度字段名（`REASONING_EFFORT_FIELD_LABEL`）、标准顺序（`REASONING_EFFORT_ORDER`）、映射字典（`effortLabels`）、单值格式化（`formatReasoningEffortLabel`）与解耦过滤策略的选项构造器（`buildReasoningEffortOptions`）；显示规则与例外以[设置文案与状态口径](../core/settings.md#设置文案与状态口径)为准。
- 既有专用根目录字典沿用原位置：数值与时间格式在 `format.js`、会话九态在 `session-status.js`、权限模式在 `permissions.js`、工作区相对路径规范化在 `file-reference.js`、Skill 展示名在 `skill-path.js`。
- **新增功能一致维护要求**：新增页面或控件展示已有业务枚举前，先核对[设置文案与状态口径](../core/settings.md#设置文案与状态口径)及上述真源模块，直接复用导出函数，禁止在业务页面内重建重复映射表；需要差异化过滤可选范围时，通过显式参数传入而不修改共享字典。`node scripts/check-harness-assets.mjs` 与 `ast-grep` 三语言（JS/TS/TSX）锁定规则（见 [重复实现防控规则](../../agent-rules/duplicate-code.md)）自动拦截重复思考深度字典、英文思考深度选项表、旧称回流及重复函数实现。

### 菜单与弹层规格

菜单的适用范围、字号、尺寸、状态和业务例外统一遵循[统一菜单组件](../core/components.md#统一菜单组件)。`@elves/ui` 的 `Select`、`PopoverMenu`、`Menu*` 与 `ContextMenu` 提供公共菜单组件。常驻会话菜单（`SideSessionMenu.tsx`）保留独立结构和交互，**尺寸直接复用 `--menu-padding`、`--menu-item-height`、`--menu-item-padding-block/inline`、`--menu-item-gap`**；其他常驻分组菜单和信息浮层不受影响。

- **菜单内容结构与语义**：支持分组、分隔线、标题、分组标签、说明与空状态。菜单项接收主文字、说明、`icon`、禁用、危险语义、子菜单标记与动作回调。**`descriptionPlacement` 默认为 `below`，“＋”定时发送、压缩与目标显式传 `inline`**。`role` 与 `selected` 表达选择语义，勾选保留等宽占位；Slash 菜单不显示勾选占位（`showCheck: false`），**活动项及 `aria-activedescendant` 仍由编辑器管理**。独立菜单按钮（如动作按钮行）的图标与文字整体居中；帮助链接使用说明字号。菜单图标保留 SVG、图片及彩色 Emoji 的原有图案。
- **菜单搜索框显示与 IME 规则**：`shouldShowMenuSearch(mode, candidateCount, wasVisible)` 是搜索显示的统一判断入口，参数值和数量规则（`auto` 为 ≥9 项且本次展开期锁存不因筛选结果减少而消失）见[菜单搜索框](../core/components.md#菜单搜索框)。调用方显式设置 `searchMode`，普通 `Select` 默认 `off`；候选数使用查询过滤之前的列表，本次展开状态由弹层宿主管理。菜单搜索框复用 `@elves/ui` 的 `SearchInput`（`32px` 紧凑高度、方案 C 纯净透明无底框清除按钮与 `clearOnEscape: false`），不再渲染裸原生 `<input type="search">`；通过标准 `compositionend` 监听输入法组合完成并合并组合结束及随后的重复输入事件。弹层在原列表/说明前动态插入搜索框容器，支持通过 `searchLabelOnly`（及选项级 `searchLabelOnly`）仅按选项主标签匹配（**项目选择默认启用，不匹配路径 `description`**），模型菜单复用相同显示判断；调用方须防止旧输入节点更新新菜单查询。
- **字号计算唯一入口**：`assets/harness/features/appearance/apply.js` 的 `applyAppearance` 是字号计算入口，一次写入 `--control-font-size-lg`、`--control-font-size-md`、`--control-font-size-sm` 与 `--menu-font-size`、`--menu-description-font-size`、`--menu-search-font-size`。控件与菜单组件只引用计算结果，外观更新沿用现有菜单重定位和各页面同步机制。
- **弹层头部、宽度与重绘稳定规则**：
  - 标题与帮助同时存在且开启标题行后置帮助（`popupHelpAfterTitle`）时，共用单行头部（`.popup-header`）；其他帮助与说明位置按原配置排列。
  - **搜索框显隐与弹层宽度分开处理**：未指定固定宽度时，声明 `auto` / `on` 的菜单沿用搜索菜单宽度，避免自动显隐导致宽度跳动；开启按内容扩展时以最小宽度为下限随内容扩展，并支持最大宽度上限（设置与输入区的模型菜单统一为 **`250px～350px`**，共用 `MODEL_MENU_MIN_WIDTH` / `MODEL_MENU_MAX_WIDTH` 常量）。
  - `Select` 保证选项、值和有效用户变更的单次回调（同值不重复触发）；Select、普通按钮菜单和模型菜单采用统一水平对齐，会话主菜单与 Open in 采用[定位例外](../core/components.md#已有特殊定位规则)。
  - **列表动态重绘按稳定标识恢复有效焦点，并保留选项区阅读位置（`scrollTop`）**。
- **模型菜单与 Slash 菜单**：各会话面板的模型菜单与 Slash 菜单统一由输入区组件与 `ComposerAutocompleteMenu` 承载，并经全局浮层协调器统一仲裁 Esc 与外部点击收起。**Slash 的 Skill 描述限制单行省略，底部命令分组不收缩、不出独立滚动条并完整露出，高度收缩与滚动由上方 Skill 列表承担（极端低视口由外层菜单兜底滚动）；各实例在已有文字或文件内容后触发 `/` 均显示匹配 Skill 并在光标处原位插入。**
- **业务与安全边界**：业务模块提供真实数据、可用状态及回调，并校验会话、实例、授权和异步请求归属。公共组件不导入业务模块，不提交会话请求，也不替代原有失效检查。维护时运行下方[检查清单](#检查清单)，并在实际页面核对[公共控件规范](../core/components.md)中的字号、状态、焦点、滚动及定位要求；**浏览器视口模拟不等同于 Windows 或 Android 实机验收**。

## 网页资源登记

资源清单由同一条目录规则生成，新增、拆分或删除网页文件不需要逐处登记：

- `assets/harness/` 下（含子目录，包括 `app/` 构建产物与 `themes/` 主题目录）扩展名为 `.html`、`.js`、`.mjs`、`.css`、`.json`、`.png`、`.svg`、`.webmanifest` 的文件都是版本壳资源，按扩展名确定 MIME，`index.html` 提供为 `/`。内置主题文件存放于 `assets/harness/themes/`（清单为 `index.json`，各主题为 `<id>.json`）。
- `cache-recovery.html`、`cache-recovery.js` 不进入版本清单，由服务端单独以 `no-store` 提供。
- 其他扩展名（资源版本号、许可证文本等）不作为网页资源。

该规则有以下实现，修改规则时须同步全部位置：

| 实现 | 用途 |
| --- | --- |
| `scripts/harness-resources.mjs` | 调试入口、资源检查、Windows 构建输入核对 |
| `crates/elves-assets/build.rs` | Harness 与 Windows 客户端共用的内嵌资源、静态路由和资源清单 |
| `apps/elves-android/app/build.gradle` 的 `bundledWebResources` | APK 内置网页包 |
| `scripts/update-remote-service.ps1` 的 `Get-RemoteUpdateSource` | 正式服务更新的目标清单与内嵌资源核对 |

服务端对清单内全部资源统一返回 `Cache-Control: no-cache` 并以 ETag 复验。`file-preview.html` 只进入本机客户端清单；远程服务、PWA 和 Android 不向网络或缓存开放这个独立预览页，工作区主包内的页面内预览能力继续共享。缓存恢复页仍为 `no-store`；全站页面统一返回 `X-Frame-Options: DENY` 与 `frame-ancestors 'none'`，不再提供 `/side-thread` 嵌入路由。

修改工作区前端源码后的标准步骤：

1. 修改 `packages/elves-ui/`、`apps/elves-workspace/` 或 `assets/harness/` 源码。
2. 运行 `npm run workspace:check` 与 `npm run workspace:build` 生成 `assets/harness/app/` 产物。
3. 若首屏静态闭包有变化，运行 `node scripts/sync-harness-preloads.mjs --write` 同步 `assets/harness/index.html` 预加载区。
4. 递增 `assets/harness/resource-revision.txt`。
5. 运行下方检查清单与格式化命令；调试入口需重启以重新扫描资源。

Service Worker 安装时下载清单中全部非延后资源；`core/`、`features/` 下的模块与 `themes/` 主题文件按目录规则排在入口 `app.js` 之后下载、`styles/` 排在 `style.css` 之后下载，无需写入 `criticalResourceOrder`；`/app/` 构建产物按延后资源处理以避免阻塞首屏安装。`sw.js`、`cache-recovery.js` 与 `apps/elves/src-tauri/src/resource_cache.rs` 同步维护允许缓存的 MIME 白名单（含 `application/json; charset=utf-8`）。

## 测试约定

- **真实浏览器整壳、视觉对拍与模块验收**：使用 `scripts/harness-browser-launcher.mjs` + `scripts/harness-browser-cdp.mjs` + `scripts/workspace-ts-test-loader.mjs` 驱动无头 Chromium 验证真实构建产物、与基线的像素/计算样式对拍以及独立代理管理器行为回归。
- **零 VM 原生 ESM 单测**：基座纯逻辑单测遵循 ARCH-006 / ARCH-007 零 VM 规范，统一通过 `scripts/harness-esm-loader.mjs`（`createHarnessModuleLoader` / `withHarnessMocks`，基于 Node 22 原生 ESM Loader 与 `module.registerHooks`）或直接静态 `import` 加载真实 `assets/harness/` 模块，不再使用 `node:vm` 源码切片。
- **样式静态测试**：统一经 `scripts/harness-css-helper.mjs` 按真实 `@import` / `@layer` 级联解析，禁止直接读取 `style.css` 或 `styles/*.css` 源码做文本或正则断言。
- **静态门禁**：`scripts/harness-test-hygiene.mjs`（接入 `scripts/check-harness-assets.mjs`）已将全仓 VM / `harness-source.mjs` 与 CSS 源码直读棘轮永久锁死为 `{}`；`scripts/check-arch-ratchets.mjs` 执行架构棘轮、jscpd（含 TS/TSX 生产范围）、ast-grep 锁定规则与格式硬门禁。
- 远程回归的源码指纹覆盖整个 `assets/harness/`；工作区已删除但尚未提交删除的跟踪文件不计入指纹。

## 检查清单

修改工作区或代理管理器前端后，按需执行最小受影响范围或完整验证（完整测试文件清单以 `.github/workflows/main-tests.yml` 为准）：

```powershell
npm --prefix apps/elves-management run format:changed
npm run workspace:check
npm run workspace:build
npm --prefix apps/elves-management run check
npm --prefix apps/elves-management run build:manager
node scripts/check-harness-assets.mjs
node scripts/sync-harness-preloads.mjs --check
node scripts/check-arch-ratchets.mjs
```

改动服务端资源内嵌或路由时，另执行 `cargo test -p elves-core --lib remote_access::tests::app_resource_` 与 `cargo test -p elves-core --test cdp_bridge remote_`。`remote_access::` 全量用例耗时较长，部分用例对运行负载敏感；出现失败时，先在改动前的代码上以相同参数复跑对比，再判断是否由改动引起。
