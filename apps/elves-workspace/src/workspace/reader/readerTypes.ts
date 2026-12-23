import type { StoreApi, UseBoundStore } from "zustand";

/*
 * Elves 右侧可调宽多标签工作区阅读面板完整类型契约：
 * - 覆盖全部 10 类右侧标签槽位（files / changes / file / diff / html-preview /
 *   side / side-creation / subagent / subagents / launcher / records / task）；
 * - 统一声明 sourceThreadId / sourceProjectId 作用域归属字段，防止侧边会话或跨项目引用误借主会话身份；
 * - 覆盖全格式文件预览（大文件分窗、图片、音视频、PDF/富文档、多 Sheet 表格、压缩包树、不可预览降级卡）与多仓库变更/图片 Diff。
 */

export type ReaderTabKind =
  "files" | "changes" | "file" | "diff" | "html-preview" | "side" | "side-creation" | "subagent" | "subagents" | "launcher" | "records" | "task";

export type ReaderDiffSection = "unstaged" | "staged" | "untracked" | (string & {});

export type ReaderFileViewMode = "preview" | "source";

export type ReaderTabLoadState = "idle" | "loading" | "ready" | "error";

export type ReaderFilePreviewKind =
  "text" | "text-window" | "markdown" | "image" | "audio" | "video" | "pdf" | "spreadsheet" | "document" | "archive" | "directory" | "unavailable";

export type ReaderTextWindowDirection = "head" | "prev" | "next" | "tail";

export interface ReaderFileWindowRequest {
  readonly direction: ReaderTextWindowDirection;
  readonly offset?: number;
  /** 文件版本指纹（由 controller 自动补齐，供服务端校验防读串） */
  readonly version?: string;
  /** 滚动自动加载模式：append 向下拼接、prepend 向上前置拼接、replace 整窗替换 */
  readonly mode?: "append" | "prepend" | "replace";
}

export interface ReaderTextWindowChunk {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface ReaderFileFormatRequest {
  readonly page?: number;
  readonly sheet?: number;
  readonly representation?: "default" | "text";
}

export interface ReaderFileRepositoryInfo {
  readonly name?: string;
  readonly git?: ReaderGitBranchInfo | null;
}

export interface ReaderFileEntry {
  path: string;
  name: string;
  isDirectory: boolean;
  /** 后端返回的条目类型（如 directory / file / unsupported），用于文件列表右侧元信息展示 */
  kind?: string;
  size?: number;
  /** 条目是否来自 .gitignore / .git/info/exclude 忽略层（用于搜索结果分层标识与弱化展示） */
  ignored?: boolean;
  /** 子仓库目录的 Git 信息（用于文件夹行右侧紧凑分支胶囊） */
  repository?: ReaderFileRepositoryInfo | null;
  /** 可选原始绝对路径（用于本机右键复制绝对路径/定位文件夹） */
  absolutePath?: string;
  children?: ReadonlyArray<ReaderFileEntry>;
}

export interface ReaderGitBranchInfo {
  branch?: string | null;
  detached?: boolean;
  /** 按 v0.1.3 基线还原（UIP-0324 / UIP-0346 / UIP-0347）：后端返回的分离 HEAD 提交哈希 */
  detachedHead?: string | null;
  /** 按 v0.1.3 基线还原（UIP-0347）：后端 Git 读取不可用标记 */
  unavailable?: boolean;
  head?: string | null;
  ahead?: number;
  behind?: number;
}

/** 按 v0.1.3 基线还原（UIP-0324）：项目文件树顶部 52px 页头所需工作区路径与 Git 分支元数据 */
export interface ReaderFilesMeta {
  root?: string;
  path?: string;
  revision?: string;
  truncated?: boolean;
  git?: ReaderGitBranchInfo | null;
  includeIgnored?: boolean;
  autoIncludedIgnored?: boolean;
  ignoredMatchCount?: number;
}

export interface ReaderFilesPayload extends ReaderFilesMeta {
  files: ReadonlyArray<ReaderFileEntry>;
}

export interface ReaderChangeRepository {
  /** 相对工作区根目录的仓库路径；根仓库为空字符串 "" */
  path: string;
  /** 仓库完整路径（用于悬浮提示与定位） */
  root: string;
  name?: string;
  fileCount?: number;
  truncated?: boolean;
  error?: string | null;
  git?: ReaderGitBranchInfo | null;
}

export interface ReaderChangeEntry {
  path: string;
  oldPath?: string;
  repository?: string;
  section: ReaderDiffSection;
  /** Git 状态码，如 A / M / D / R / C / U / ? */
  status: string;
  additions?: number;
  deletions?: number;
  binary?: boolean;
}

export interface ReaderChangesPayload {
  root?: string;
  revision?: string;
  truncated?: boolean;
  message?: string | null;
  git?: ReaderGitBranchInfo | null;
  repositories?: ReadonlyArray<ReaderChangeRepository>;
  files: ReadonlyArray<ReaderChangeEntry>;
}

export interface ReaderSpreadsheetStyle {
  color?: string | null;
  background?: string | null;
  fontSize?: number | null;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  wrap?: boolean;
  horizontal?: "left" | "center" | "right" | "justify";
  vertical?: "top" | "middle" | "bottom";
}

export interface ReaderSpreadsheetMerge {
  startRow: number;
  endRow: number;
  startColumn: number;
  endColumn: number;
}

export interface ReaderSpreadsheetRow {
  /** 1-based 原始行号 */
  number: number;
  height?: number | null;
  cells: ReadonlyArray<string>;
  styleIds?: ReadonlyArray<number>;
}

export interface ReaderSpreadsheetSheet {
  name: string;
  columnCount: number;
  rows: ReadonlyArray<ReaderSpreadsheetRow>;
  truncated?: boolean;
  defaultRowHeight?: number | null;
  columnWidths?: ReadonlyArray<number>;
  styles?: ReadonlyArray<ReaderSpreadsheetStyle>;
  merges?: ReadonlyArray<ReaderSpreadsheetMerge>;
}

export interface ReaderSpreadsheetData {
  sheets: ReadonlyArray<ReaderSpreadsheetSheet>;
  activeSheetIndex?: number;
}

export type ReaderDocumentBlock =
  | { readonly kind: "heading"; readonly text: string }
  | { readonly kind: "paragraph"; readonly text: string }
  | { readonly kind: "table"; readonly rows: ReadonlyArray<ReadonlyArray<string>> };

export interface ReaderDocumentSection {
  title?: string;
  blocks: ReadonlyArray<ReaderDocumentBlock>;
}

export interface ReaderRichDocumentData {
  format?: "pdf" | "docx" | "document" | (string & {});
  sections?: ReadonlyArray<ReaderDocumentSection>;
  /** 0-based 当前页码（用于 PDF / 分页提取文本） */
  page?: number;
  totalPages?: number;
  wordCount?: number;
  /** 可选 PDF 栅格页安全 data URL 或同源图片 URL */
  pageImageUrl?: string;
  pdfTextAvailable?: boolean;
  pdfTextMode?: boolean;
  truncated?: boolean;
}

export interface ReaderArchiveEntry {
  name: string;
  size: number;
  compressedSize?: number;
  directory: boolean;
}

export interface ReaderArchiveData {
  items: ReadonlyArray<ReaderArchiveEntry>;
  count: number;
  page?: number;
  pages?: number;
  totalUncompressedBytes?: number;
  totalCompressedBytes?: number;
  format?: string;
}

export interface ReaderFileContent {
  path: string;
  fileVersion?: string;
  text: string;
  size?: number;
  truncated?: boolean;
  language?: string;
  revision?: string;
  outsideWorkspace?: boolean;
  /** 显式预览类型（省略时自动按字段与扩展名推导） */
  previewKind?: ReaderFilePreviewKind;
  /** 大文件分窗字节范围（[windowStart, windowEnd) / totalBytes） */
  windowStart?: number;
  windowEnd?: number;
  windowFirst?: number;
  /** 滚动自动加载保留的有序字节分段（按字节滑动裁剪，上限 2 MiB） */
  windowChunks?: readonly ReaderTextWindowChunk[];
  totalBytes?: number;
  /** 图片预览字段 */
  imageUrl?: string;
  dataUrl?: string;
  thumbnailUrl?: string;
  mime?: string;
  width?: number;
  height?: number;
  /** 音视频流式播放字段 */
  mediaUrl?: string;
  posterUrl?: string;
  duration?: number;
  /** 表格 / 富文档 / PDF / 压缩包 / 目录结构化预览字段 */
  spreadsheet?: ReaderSpreadsheetData | null;
  document?: ReaderRichDocumentData | null;
  archive?: ReaderArchiveData | null;
  directoryEntries?: ReadonlyArray<ReaderFileEntry> | null;
  /** 文件所属真实根目录（用于 harness 文件或符号链接目录的相对链接解析） */
  root?: string;
  /** 服务端附加状态说明 */
  message?: string;
  /** 不可预览 / 二进制降级提示字段 */
  binary?: boolean;
  format?: string;
  unavailableReason?: string;
  unavailableHint?: string;
  /** 旧版 Harness 不支持 workspaceFilePreview 且文件超 4 MiB 被截断时标记（LP-0745 按 6072e9be6 恢复） */
  legacyLargeFile?: boolean;
  pdfTextAvailable?: boolean;
  absolutePath?: string;
}

export interface ReaderImageDiffSide {
  exists: boolean;
  size?: number;
  mime?: string | null;
  dataUrl?: string | null;
  url?: string | null;
  width?: number;
  height?: number;
}

export interface ReaderDiffContent {
  path: string;
  section: ReaderDiffSection;
  repository?: string;
  diffText: string;
  additions?: number;
  deletions?: number;
  binary?: boolean;
  truncated?: boolean;
  kind?: "text" | "image" | "binary" | "unsupported";
  before?: ReaderImageDiffSide | null;
  after?: ReaderImageDiffSide | null;
  message?: string | null;
  root?: string;
  revision?: string;
  git?: ReaderGitBranchInfo | null;
}

export interface ReaderHtmlPreviewContent {
  path: string;
  revision?: string;
  /** 内联 HTML 源码，经严格沙盒 iframe srcDoc 隔离渲染 */
  html?: string;
  /** 可选受检本机隔离预览地址（必须通过 isSafeHtmlPreviewUrl 校验） */
  previewUrl?: string;
  leaseId?: string;
  outsideWorkspace?: boolean;
  size?: number;
  reloadSeq?: number;
}

/** 侧边会话 9 态展示状态（与 session-status.js 优先级对齐） */
export type ReaderSessionDisplayState = "idle" | "occupied" | "waiting" | "approval" | "reply" | "active" | "error" | "background" | "scheduled" | "unread";

export interface ReaderSideSessionPresence {
  leaseId?: string;
  holder?: string;
  updatedAtMs?: number;
  expiresAtMs?: number;
  readOnly?: boolean;
}

export interface ReaderSideSessionData {
  threadId: string;
  parentThreadId?: string | null;
  title?: string;
  ephemeral?: boolean;
  /** 后端声明该临时侧边会话支持原地升级为持久侧边（能力位驱动，不硬编码后端）。 */
  canPersist?: boolean;
  running?: boolean;
  unread?: boolean;
  /** 侧边会话 9 态展示状态（与 session-status.js 优先级对齐） */
  displayState?: ReaderSessionDisplayState;
  displayLabel?: string;
  /** 可选完整原生会话状态对象（用于直接交由 assets/harness/session-status.js 计算九态优先级） */
  externalWriter?: boolean | null;
  status?: unknown;
  waiting?: boolean;
  requests?: ReadonlyArray<{ readonly method?: string }>;
  lastTurnOutcome?: { readonly status?: string; readonly kind?: string } | null;
  hasUnreadTurn?: boolean | null;
  priority?: { readonly attentionState?: string } | null;
  backgroundTaskItems?: ReadonlyArray<unknown>;
  backgroundTasks?: string | ReadonlyArray<unknown>;
  displayStatus?: { readonly state?: unknown; readonly label?: unknown } | null;
  presence?: ReaderSideSessionPresence | null;
  scheduledMessageSummary?: string | { readonly count?: number; readonly nextSendAtMs?: number } | null;
  scheduledMessageRevision?: number;
  closed?: boolean;
}

export interface ReaderSideCreationData {
  requestId: string;
  unknown?: boolean;
  terminalUnknown?: boolean;
  message?: string;
}

export type ReaderSubagentStatus = "active" | "waiting" | "unknown" | "completed";
export type ReaderSubagentOutcome = "completed" | "failed" | "interrupted" | "cancelled" | "canceled" | "stopped";

export interface ReaderSubagentItem {
  id: string;
  name?: string;
  title?: string;
  status?: ReaderSubagentStatus;
  outcome?: ReaderSubagentOutcome;
  elapsedMs?: number;
  startedAtMs?: number;
  updatedAtMs?: number;
  completedAtMs?: number;
  ephemeral?: boolean;
  colorToken?: string;
}

export interface ReaderSubagentData {
  threadId: string;
  parentThreadId?: string | null;
  name?: string;
  status?: ReaderSubagentStatus;
  outcome?: ReaderSubagentOutcome;
  elapsedMs?: number;
  startedAtMs?: number;
  updatedAtMs?: number;
  completedAtMs?: number;
  ephemeral?: boolean;
  colorToken?: string;
}

export interface ReaderSubagentsSnapshot {
  threadId: string;
  subagents: ReadonlyArray<ReaderSubagentItem>;
  completedSubagents: ReadonlyArray<ReaderSubagentItem>;
  completedSubagentCount: number;
  subagentsComplete?: boolean;
  subagentsLoading?: boolean;
  subagentsStale?: boolean;
  subagentsError?: string | null;
  loadedAtMs: number;
  connected?: boolean;
  readReason?: string | null;
  // 按 6072e9be6 恢复（LP-0794）：旧位置 assets/harness/subagent-views.js:400-446，承载子智能体能力与离线冻结时刻状态。
  subagentsEnabled?: boolean;
  subagentsPending?: boolean;
  subagentsCapabilityUnknown?: boolean;
  frozenNowMs?: number | null;
}

export type ReaderBackgroundTaskStatus = "running" | "completed" | "failed" | "stopped" | "cancelled" | "unknown";

export interface ReaderBackgroundTaskItem {
  id: string;
  name?: string;
  command?: string;
  kind?: string;
  status: ReaderBackgroundTaskStatus;
  elapsedMs?: number;
  startedAtMs?: number;
  completedAtMs?: number;
  exitCode?: number | null;
  output?: string;
  outputKind?: "live" | "final" | "recent";
  outputTruncated?: boolean;
  outputPending?: boolean;
  outputError?: string | null;
  summary?: string;
  canStop?: boolean;
  stopRequested?: boolean;
  stopState?: "none" | "requesting" | "requested" | "unknown";
  stopError?: string | null;
  token?: string;
  reason?: string | null;
  /** 客户端接收该任务详情快照的本地毫秒时间戳，供运行中耗时按秒平滑推进而不受跨端时钟偏移影响。 */
  loadedAtMs?: number;
}

export interface ReaderTaskRecordsSnapshot {
  threadId: string;
  records: ReadonlyArray<ReaderBackgroundTaskItem>;
  supported?: boolean;
  reason?: string | null;
  loadedAtMs?: number;
}

export interface ReaderLauncherCapabilities {
  hasTarget?: boolean;
  // 按 6072e9be6 恢复（LP-0799）：旧位置 assets/harness/task-views.js:395-428 & features/shell.js:818-852
  hasThread?: boolean;
  threadId?: string | null;
  projectId?: string | null;
  creating?: boolean;
  relatedViewKind?: string | null;
  canCreateSide?: boolean;
  subagentsEnabled?: boolean;
  subagentsPending?: boolean;
  subagentsCapabilityUnknown?: boolean;
  taskScopeSupported?: boolean;
  connected?: boolean;
}

export interface OpenInAppTarget {
  readonly target: string;
  readonly label: string;
  /** 可选后端返回的安全 PNG data URL */
  readonly icon?: string;
  readonly available?: boolean;
  readonly occupancy?: "free" | "harnessIdle" | "harnessBusy" | "external";
}

export interface ReaderFileContextTarget {
  readonly kind: "file" | "directory" | "change";
  readonly path: string;
  readonly absolutePath?: string;
  readonly repository?: string;
  readonly section?: ReaderDiffSection;
  readonly status?: string;
  readonly sourceThreadId?: string;
  readonly sourceProjectId?: string;
  readonly changeEntry?: ReaderChangeEntry;
  /** 文件面板搜索态行右键时携带所属文件树标签 ID，用于提供「在文件树中定位」闭环 */
  readonly revealTabId?: string;
  // 按 6072e9be6 恢复（LP-0611）：透传权威文件能力（目录判定）与移动端全屏标记。
  readonly capabilities?: Readonly<Record<string, unknown>> | null;
  readonly inMobileFullScreen?: boolean;
}

export type HtmlPreviewLeaseRevokeReason =
  "tab-closed" | "tabs-batch-closed" | "all-tabs-closed" | "session-disposed" | "auth-changed" | "page-dispose" | "lease-replaced";

export type HtmlPreviewLeaseRevokeHandler = (leaseId: string, previewUrl?: string, reason?: HtmlPreviewLeaseRevokeReason) => void;

export interface ReaderTab {
  id: string;
  kind: ReaderTabKind;
  scopeKey: string;
  dedupeKey: string;
  title: string;
  /** 标准化路径；文件列表可绑定子目录，其他列表、会话、任务和启动器标签为空字符串 */
  path: string;
  /** 归属来源会话 ID（从侧边/子智能体会话打开文件或 Diff 时绑定原会话，绝不误借主会话身份） */
  sourceThreadId?: string;
  /** 归属来源项目 ID（跨项目 @file 引用或独立项目作用域绑定，绝不误借主会话项目） */
  sourceProjectId?: string;
  /** 手机端整页返回路径记忆：null 表示从会话页直达（返回会话），string 表示来源标签 ID，undefined 仅兼容未走 openTab 的旧合成对象 */
  mobileParentTabId?: string | null;
  /** 侧边会话 / 子智能体目标线程 ID（side / subagent） */
  threadId?: string;
  /** 新建侧边会话请求 ID（side-creation） */
  requestId?: string;
  /** 后台任务 ID（task） */
  taskId?: string;
  /** 新建标签启动器唯一序号（launcher） */
  launcherNonce?: number;
  repository?: string;
  section?: ReaderDiffSection;
  /** 可选跳转行号（正整数） */
  line?: number | null;
  /** 该标签独立阅读滚动位置（px） */
  scrollTop: number;
  /** 文件视图模式（preview / source；Markdown 与本机桌面端 HTML 均在同一个 file 标签内原地切换） */
  viewMode: ReaderFileViewMode;
  /** 无行号且无用户手动偏好时的默认视图模式（用于本机桌面端 HTML 默认预览，避免行号临时源码后无法恢复预览） */
  defaultViewMode?: ReaderFileViewMode;
  /** OPT-018：标签页/独立预览窗打开 Markdown（以及本机桌面端 HTML）默认以预览模式展示；仅显式正整数行号或用户手动切换偏好才进入源码。（LP-0764 按 6072e9be6 恢复） */
  preferredSourceMode?: boolean | null;
  /** 最近一次由打开/复核流程计算出的视图模式，用于识别外部手动切换 viewMode（LP-0764 按 6072e9be6 恢复） */
  computedViewMode?: ReaderFileViewMode;
  /** 行号跳转进入临时源码态前保存的原预览滚动位置，避免被源码滚动污染（LP-0764 按 6072e9be6 恢复） */
  previewScrollTop?: number;
  wrapLines: boolean;
  /** 代码视图是否显示行号列（默认 true） */
  showLineNumbers?: boolean;
  /** 电子表格布局模式（默认 compact，对齐用户要求的紧凑布局默认+手动切换） */
  spreadsheetLayout?: "compact" | "original";
  /** 列表标签筛选词（files / changes 各自独立保存） */
  filterQuery: string;
  /** 文件搜索是否显式包含 .gitignore 忽略层条目 */
  includeIgnored?: boolean;
  /** 从搜索结果执行「在文件树中定位」时的待聚焦高亮相对路径 */
  revealTargetPath?: string | null;
  /** 文件树已展开目录路径列表 */
  expandedDirs: ReadonlyArray<string>;
  loadState: ReaderTabLoadState;
  errorMessage: string | null;
  filesData?: ReadonlyArray<ReaderFileEntry>;
  /** 项目文件树元数据（工作区根路径、当前子目录与 Git 分支信息，供 52px 页头展示） */
  filesMeta?: ReaderFilesMeta | null;
  changesData?: ReadonlyArray<ReaderChangeEntry>;
  /** 多仓库变更元数据（repositories、git 分支、截断提示、root/revision） */
  changesMeta?: Omit<ReaderChangesPayload, "files"> | null;
  fileData?: ReaderFileContent | null;
  diffData?: ReaderDiffContent | null;
  htmlPreviewData?: ReaderHtmlPreviewContent | null;
  sideSessionData?: ReaderSideSessionData | null;
  sideCreationData?: ReaderSideCreationData | null;
  subagentData?: ReaderSubagentData | null;
  subagentsData?: ReaderSubagentsSnapshot | null;
  taskRecordsData?: ReaderTaskRecordsSnapshot | null;
  taskDetailData?: ReaderBackgroundTaskItem | null;
  launcherData?: ReaderLauncherCapabilities | null;
  createdAt: number;
  lastActiveAt: number;
}

export interface ReaderSessionState {
  scopeKey: string;
  open: boolean;
  width: number;
  tabs: ReadonlyArray<ReaderTab>;
  activeTabId: string | null;
  /** 该会话标签栏横向滚动位置（px） */
  tabBarScrollLeft: number;
}

export interface OpenReaderTabInput {
  kind: ReaderTabKind;
  path?: string;
  title?: string;
  sourceThreadId?: string;
  sourceProjectId?: string;
  mobileParentTabId?: string | null;
  threadId?: string;
  requestId?: string;
  taskId?: string;
  launcherNonce?: number;
  repository?: string;
  section?: ReaderDiffSection;
  line?: number | null;
  viewMode?: ReaderFileViewMode;
  defaultViewMode?: ReaderFileViewMode;
  preferredSourceMode?: boolean | null;
  computedViewMode?: ReaderFileViewMode;
  previewScrollTop?: number;
  wrapLines?: boolean;
  showLineNumbers?: boolean;
  spreadsheetLayout?: "compact" | "original";
  filterQuery?: string;
  expandedDirs?: ReadonlyArray<string>;
  loadState?: ReaderTabLoadState;
  errorMessage?: string | null;
  filesData?: ReadonlyArray<ReaderFileEntry>;
  /** 项目文件树元数据（工作区根路径、当前子目录与 Git 分支信息，供 52px 页头展示） */
  filesMeta?: ReaderFilesMeta | null;
  changesData?: ReadonlyArray<ReaderChangeEntry>;
  changesMeta?: Omit<ReaderChangesPayload, "files"> | null;
  fileData?: ReaderFileContent | null;
  diffData?: ReaderDiffContent | null;
  htmlPreviewData?: ReaderHtmlPreviewContent | null;
  sideSessionData?: ReaderSideSessionData | null;
  sideCreationData?: ReaderSideCreationData | null;
  subagentData?: ReaderSubagentData | null;
  subagentsData?: ReaderSubagentsSnapshot | null;
  taskRecordsData?: ReaderTaskRecordsSnapshot | null;
  taskDetailData?: ReaderBackgroundTaskItem | null;
  launcherData?: ReaderLauncherCapabilities | null;
  /** 可选待原地替换的 launcher 标签 ID */
  replaceTabId?: string;
  /** 默认 true：打开或复用标签时将其设为当前激活标签 */
  activate?: boolean;
  /** 默认 true：打开或复用标签时自动展开右侧面板 */
  autoOpen?: boolean;
}

export type ReaderTabPatch = Partial<
  Pick<
    ReaderTab,
    | "title"
    | "sourceThreadId"
    | "sourceProjectId"
    | "mobileParentTabId"
    | "line"
    | "scrollTop"
    | "viewMode"
    | "defaultViewMode"
    | "preferredSourceMode"
    | "computedViewMode"
    | "previewScrollTop"
    | "wrapLines"
    | "showLineNumbers"
    | "spreadsheetLayout"
    | "filterQuery"
    | "includeIgnored"
    | "revealTargetPath"
    | "expandedDirs"
    | "loadState"
    | "errorMessage"
    | "filesData"
    | "filesMeta"
    | "changesData"
    | "changesMeta"
    | "fileData"
    | "diffData"
    | "htmlPreviewData"
    | "sideSessionData"
    | "sideCreationData"
    | "subagentData"
    | "subagentsData"
    | "taskRecordsData"
    | "taskDetailData"
    | "launcherData"
  >
>;

export interface OpenReaderTabResult {
  tab: ReaderTab;
  reused: boolean;
}

export interface ScopedRequestToken {
  readonly requestId: number;
  readonly scopeKey: string;
  readonly authEpoch: number;
  readonly scopeGeneration: number;
  readonly tabId: string | null;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  /** 请求正常收尾后反注册，不触发 abort */
  readonly dispose: () => void;
}

export interface KeptAliveHtmlPreviewEntry {
  scopeKey: string;
  tab: ReaderTab;
}

export interface ReaderStoreState {
  /** 单调授权纪元：每次更换授权 / 撤销设备 / 注销递增，立即作废旧授权下全部在途请求与状态 */
  authEpoch: number;
  /** 当前活动会话或新建项目作用域键（thread:<id> 或 new:<projectId>） */
  activeScopeKey: string | null;
  /** 用户最近一次主动调整的面板宽度（320–960px），作为后续新会话的默认宽度 */
  preferredWidth: number;
  /** 按 sessionScopeKey 隔离保存的全部会话阅读面板状态 */
  sessions: Readonly<Record<string, ReaderSessionState>>;

  /** 切换当前活动会话/新建项目作用域（仅切换可见状态，不销毁旧作用域标签与 HTML iframe） */
  setActiveSessionScope: (nextScopeKey: string | null) => void;
  /** 打开或按 dedupeKey 复用标签；列表与多详情共存 */
  openTab: (input: OpenReaderTabInput, targetScopeKey?: string, requestToken?: ScopedRequestToken) => OpenReaderTabResult | null;
  selectTab: (tabId: string, scopeKey?: string) => void;
  /** 定位并激活当前作用域内已打开的 side / subagent 标签并展开面板 */
  activateThreadTab: (threadId: string, scopeKey?: string) => boolean;
  /** 更新已打开 side 标签的状态元数据（不重建标签与滚动） */
  updateSideTabState: (threadId: string, patch: Partial<ReaderSideSessionData>, scopeKey?: string, source?: "pane" | "related" | "event") => boolean;
  /** 跨全部会话作用域按 threadId 更新已打开 side 标签标题（不改变当前激活会话与选中项） */
  updateThreadTitleAcrossSessions: (threadId: string, title: string, source?: "pane" | "related" | "event", authEpoch?: number) => number;
  /** 按 threadId 关闭匹配侧边或子智能体标签（含后台会话；不改变其他会话与当前焦点） */
  closeThreadTab: (threadId: string, scopeKey?: string, kind?: "side" | "subagent" | "any", authEpoch?: number) => number;
  closeTab: (tabId: string, scopeKey?: string) => void;
  closeOtherTabs: (tabId: string, scopeKey?: string) => void;
  closeTabsToRight: (tabId: string, scopeKey?: string) => void;
  closeTabsToLeft: (tabId: string, scopeKey?: string) => void;
  closeAllTabs: (scopeKey?: string) => void;
  setPanelOpen: (open: boolean, scopeKey?: string) => void;
  togglePanelOpen: (scopeKey?: string) => void;
  setPanelWidth: (width: number, scopeKey?: string, options?: { persistPreferred?: boolean; maxAvailableWidth?: number }) => number;
  setTabScrollTop: (tabId: string, scrollTop: number, scopeKey?: string) => void;
  setTabBarScrollLeft: (scrollLeft: number, scopeKey?: string) => void;
  /** 更新标签数据或状态；若传入 requestToken，必须通过 (scopeKey, authEpoch) 归属与有效性校验，否则丢弃返回 false */
  updateTab: (tabId: string, patch: ReaderTabPatch, scopeKey?: string, requestToken?: ScopedRequestToken) => boolean;
  /** 绑定或替换 HTML 预览租约撤销回调（单关/批量关/换授权/卸载时显式触发） */
  setRevokeHtmlPreviewLeaseHandler: (handler: HtmlPreviewLeaseRevokeHandler | null) => void;
  /** 发起绑定原始 (scopeKey, authEpoch) 的后台请求令牌，绝不借用当前活动会话身份 */
  beginScopedRequest: (scopeKey: string, authEpoch?: number, tabId?: string | null) => ScopedRequestToken;
  /** 校验异步请求令牌在当前授权纪元与原作用域生命周期内是否仍有效 */
  isScopedRequestValid: (token: ScopedRequestToken | null | undefined) => boolean;
  /** 正常完成并反注册在途请求 */
  completeScopedRequest: (token: ScopedRequestToken | null | undefined) => void;
  /** 销毁单个会话作用域并中止该作用域全部在途请求 */
  disposeSession: (scopeKey: string) => number;
  /** 更换授权时立即清空全部会话标签状态、撤销全部 HTML 预览租约并中止全部在途请求 */
  resetForAuthChange: (nextAuthEpoch?: number) => { authEpoch: number; abortedRequests: number; revokedLeases: number };
  /** resetForAuthChange 别名（显式清空全部会话、撤销全部预览租约并中止在途请求） */
  resetAllSessions: (nextAuthEpoch?: number) => { authEpoch: number; abortedRequests: number; revokedLeases: number };
  /** 关闭页面/组件卸载时彻底清空全部会话标签状态、撤销全部 HTML 预览租约并中止全部在途请求 */
  disposeAllSessions: () => { abortedRequests: number; revokedLeases: number };
  /** 返回当前仍在途的受控请求计数（供诊断与测试核验零泄漏） */
  getInFlightRequestCount: () => number;
}

export type ReaderStoreHook = UseBoundStore<StoreApi<ReaderStoreState>>;

/**
 * 标记本次阅读器标签加载已由 ReaderController 写入 store（含精确错误文案、缓存保留警告或选区暂缓重绘），
 * 外层 useScopedTabLoader 收到此哨兵后不得再覆盖 tab 的 loadState / errorMessage / data。（LP-0268 / LP-0404 / LP-0763 / LP-0764 / LP-0778 / LP-0779）
 */
export const CONTROLLER_HANDLED_LOAD_TAG = Symbol.for("elves.reader.controllerHandledLoad");

export interface ControllerHandledLoadResult {
  readonly [CONTROLLER_HANDLED_LOAD_TAG]: true;
}

export const CONTROLLER_HANDLED_LOAD: ControllerHandledLoadResult = Object.freeze({
  [CONTROLLER_HANDLED_LOAD_TAG]: true as const,
});

export function isControllerHandledLoadResult(value: unknown): value is ControllerHandledLoadResult {
  return Boolean(value && typeof value === "object" && (value as Record<PropertyKey, unknown>)[CONTROLLER_HANDLED_LOAD_TAG] === true);
}
