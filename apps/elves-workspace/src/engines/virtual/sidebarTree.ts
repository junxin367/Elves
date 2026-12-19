import type { SidebarThreadSummary } from "../../stores/sessionStore";

/**
 * 侧栏树扁平化纯函数模块（零 DOM / React 依赖，保证 1,000+ 会话 < 3ms 确定性扁平化）。
 *
 * 将置顶分组、项目分组标题行与会话行展平为 `@tanstack/react-virtual` 可直接消费的确定性虚拟行序列，
 * 支持置顶优先、每项目独立折叠/展开、多条件搜索与实例筛选。
 */

// 对齐 6072e9be6 layout.css:204,220,234,267：分组头 36px、项目行 32px、项目子会话行 32px（置顶会话行额外含上下各 1px 间距）。
export const SIDEBAR_SECTION_ROW_HEIGHT_PX = 36;
export const SIDEBAR_PROJECT_ROW_HEIGHT_PX = 32;
export const SIDEBAR_THREAD_ROW_HEIGHT_PX = 32;
// 按 v0.1.3 基线还原（UIP-0092 / UIP-0093）：项目「查看更多」高 24px（padding 4px 8px 4px 32px），空项目占位行约 28px（padding 7px 24px）。
export const SIDEBAR_LOAD_MORE_ROW_HEIGHT_PX = 24;
export const SIDEBAR_EMPTY_PROJECT_ROW_HEIGHT_PX = 28;

export interface VirtualSidebarThread extends SidebarThreadSummary {
  readonly id: string;
  readonly projectId?: string | null;
  readonly pinned?: boolean;
  readonly subtitle?: string;
}

export interface VirtualSidebarProjectGroup {
  readonly id: string;
  readonly name?: string;
  readonly path?: string;
  readonly cwd?: string;
  readonly pinned?: boolean;
  readonly instanceId?: string;
  readonly backend?: string;
  readonly threads?: readonly VirtualSidebarThread[];
}

export interface SidebarTreeFilter {
  /** 搜索关键词（忽略首尾空白与大小写，匹配会话标题、ID、nativeId、工作目录） */
  readonly query?: string;
  /** 允许的会话实例 ID：`"all"` 或集合/数组 */
  readonly instanceIds?: "all" | ReadonlySet<string> | readonly string[] | null;
  /** 允许的后端类型：`"all"` 或集合/数组 */
  readonly backends?: "all" | ReadonlySet<string> | readonly string[] | null;
  /** 自定义会话过滤谓词 */
  readonly predicate?: (thread: VirtualSidebarThread, group: VirtualSidebarProjectGroup | null) => boolean;
  /**
   * 过滤后项目下无匹配会话时是否仍保留该项目标题行：
   * - 未指定时：无搜索关键词且无自定义谓词/后端/实例收敛掉全部会话时默认保留空项目（遵循产品规范第 25 行“全部 Codex 项目均可见，包括空项目”）；
   * - 输入搜索关键词时默认隐藏无匹配会话的项目，避免检索结果被大量空项目淹没。
   */
  readonly keepEmptyProjects?: boolean;
}

export interface FlattenSidebarTreeOptions {
  /** 外部置顶会话列表（优先于分组顺序输出，并自动合并分组中 `pinned: true` 的会话去重） */
  readonly pinnedThreads?: readonly VirtualSidebarThread[];
  /** 按 6072e9be6 恢复（LP-0005）：旧位置 assets/harness/features/sidebar/list.js:1854-1862；项目视图底部无项目归属且未置顶的「最近」会话列表 */
  readonly recentThreads?: readonly VirtualSidebarThread[];
  /** 折叠的项目 ID 集合 */
  readonly collapsedProjectIds?: ReadonlySet<string> | readonly string[] | null;
  /** 搜索关键词字符串或完整筛选条件对象 */
  readonly filter?: string | SidebarTreeFilter | null;
  /** 是否处于搜索态（外部已预过滤而未传 filter.query 时显式声明，强制展开置顶/项目/最近分区与折叠项目） */
  readonly searchActive?: boolean;
  /** 置顶分区标题，默认“置顶” */
  readonly pinnedSectionLabel?: string;
  /** 是否折叠置顶分区，默认 `false` */
  readonly pinnedSectionCollapsed?: boolean;
  /** 项目视图底部「最近」分区标题，默认“最近” */
  readonly recentSectionLabel?: string;
  /** 项目视图底部「最近」分区是否折叠，默认 `false` */
  readonly recentSectionCollapsed?: boolean;
  /** 置顶会话是否从所属项目行下去重隐藏（默认 `true`，保证唯一焦点与 `aria-current`） */
  readonly deduplicatePinnedFromProjects?: boolean;
  /** 按 v0.1.3 基线还原（UIP-0092）：项目视图每组默认展示条数（非搜索态生效，如 5/10/20/50） */
  readonly projectThreadLimit?: number | null;
  /** 单组已展开条数覆盖表（projectId -> 当前展示上限） */
  readonly expandedProjectLimits?: Readonly<Record<string, number>> | null;
  /** 按 v0.1.3 基线还原（UIP-0093）：展开态空项目占位提示文案或求值函数（非搜索态输出 empty-project 行） */
  readonly emptyProjectHint?: string | ((group: VirtualSidebarProjectGroup) => string | null | undefined) | null;
}

export interface FlattenedSidebarSectionRow {
  readonly kind: "section";
  readonly key: string;
  readonly sectionId: "pinned" | "recent";
  readonly label: string;
  readonly count: number;
  readonly collapsed: boolean;
  readonly estimatedHeight: number;
}

export interface FlattenedSidebarProjectRow {
  readonly kind: "project";
  readonly key: string;
  readonly projectId: string;
  readonly group: VirtualSidebarProjectGroup;
  readonly label: string;
  readonly threadCount: number;
  readonly collapsed: boolean;
  readonly pinned: boolean;
  readonly estimatedHeight: number;
}

export interface FlattenedSidebarThreadRow {
  readonly kind: "thread";
  readonly key: string;
  readonly threadId: string;
  readonly thread: VirtualSidebarThread;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly isPinnedSection: boolean;
  readonly depth: 0 | 1;
  readonly estimatedHeight: number;
}

export interface FlattenedSidebarLoadMoreRow {
  readonly kind: "project-load-more";
  readonly key: string;
  readonly projectId: string;
  readonly hiddenCount: number;
  readonly totalCount: number;
  readonly estimatedHeight: number;
}

export interface FlattenedSidebarEmptyProjectRow {
  readonly kind: "empty-project";
  readonly key: string;
  readonly projectId: string;
  readonly text: string;
  readonly estimatedHeight: number;
}

export type FlattenedSidebarItem =
  FlattenedSidebarSectionRow | FlattenedSidebarProjectRow | FlattenedSidebarThreadRow | FlattenedSidebarLoadMoreRow | FlattenedSidebarEmptyProjectRow;

interface NormalizedFilter {
  readonly queryLower: string;
  readonly hasActiveFilter: boolean;
  readonly instanceIdSet: ReadonlySet<string> | null;
  readonly backendSet: ReadonlySet<string> | null;
  readonly predicate: ((thread: VirtualSidebarThread, group: VirtualSidebarProjectGroup | null) => boolean) | null;
  readonly keepEmptyProjects: boolean;
}

function toStringSet(source: "all" | ReadonlySet<string> | readonly string[] | null | undefined): ReadonlySet<string> | null {
  if (!source || source === "all") return null;
  if (source instanceof Set) {
    return source.size > 0 ? source : null;
  }
  const arr = source as readonly string[];
  if (arr.length === 0) return null;
  return new Set(arr);
}

function toCollapsedSet(source: ReadonlySet<string> | readonly string[] | null | undefined): ReadonlySet<string> | null {
  if (!source) return null;
  if (source instanceof Set) {
    return source.size > 0 ? source : null;
  }
  const arr = source as readonly string[];
  return arr.length > 0 ? new Set(arr) : null;
}

function normalizePathSeparatorsLower(text: string): string {
  return text.toLowerCase().replace(/[\\/]+/g, " ");
}

function normalizeFilter(raw: string | SidebarTreeFilter | null | undefined): NormalizedFilter {
  if (typeof raw === "string") {
    const queryLower = normalizePathSeparatorsLower(raw.trim());
    return {
      queryLower,
      hasActiveFilter: queryLower.length > 0,
      instanceIdSet: null,
      backendSet: null,
      predicate: null,
      keepEmptyProjects: queryLower.length === 0,
    };
  }
  if (!raw) {
    return {
      queryLower: "",
      hasActiveFilter: false,
      instanceIdSet: null,
      backendSet: null,
      predicate: null,
      keepEmptyProjects: true,
    };
  }
  const queryLower = typeof raw.query === "string" ? normalizePathSeparatorsLower(raw.query.trim()) : "";
  const instanceIdSet = toStringSet(raw.instanceIds);
  const backendSet = toStringSet(raw.backends);
  const predicate = typeof raw.predicate === "function" ? raw.predicate : null;
  const hasActiveFilter = queryLower.length > 0 || instanceIdSet !== null || backendSet !== null || predicate !== null;
  const keepEmptyProjects = typeof raw.keepEmptyProjects === "boolean" ? raw.keepEmptyProjects : queryLower.length === 0 && predicate === null;

  return {
    queryLower,
    hasActiveFilter,
    instanceIdSet,
    backendSet,
    predicate,
    keepEmptyProjects,
  };
}

function matchesThreadFilter(thread: VirtualSidebarThread, group: VirtualSidebarProjectGroup | null, filter: NormalizedFilter): boolean {
  if (!filter.hasActiveFilter) return true;

  if (filter.instanceIdSet !== null) {
    const instanceId = thread.instanceId ?? group?.instanceId;
    if (!instanceId || !filter.instanceIdSet.has(instanceId)) return false;
  }

  if (filter.backendSet !== null) {
    const backend = thread.backend ?? group?.backend;
    if (!backend || !filter.backendSet.has(backend)) return false;
  }

  if (filter.queryLower.length > 0) {
    const q = filter.queryLower;
    const titleMatch = typeof thread.title === "string" && normalizePathSeparatorsLower(thread.title).includes(q);
    if (!titleMatch) {
      const idMatch = normalizePathSeparatorsLower(thread.id).includes(q);
      const nativeMatch = typeof thread.nativeId === "string" && normalizePathSeparatorsLower(thread.nativeId).includes(q);
      const cwdMatch = typeof thread.cwd === "string" && normalizePathSeparatorsLower(thread.cwd).includes(q);
      if (!idMatch && !nativeMatch && !cwdMatch) {
        return false;
      }
    }
  }

  if (filter.predicate && !filter.predicate(thread, group)) {
    return false;
  }

  return true;
}

function matchesProjectScopeFilter(group: VirtualSidebarProjectGroup, filter: NormalizedFilter): boolean {
  if (filter.instanceIdSet !== null) {
    if (!group.instanceId || !filter.instanceIdSet.has(group.instanceId)) return false;
  }
  if (filter.backendSet !== null) {
    if (!group.backend || !filter.backendSet.has(group.backend)) return false;
  }
  return true;
}

function resolveProjectLabel(group: VirtualSidebarProjectGroup): string {
  const name = group.name?.trim();
  if (name) return name;
  const path = group.path?.trim() || group.cwd?.trim();
  if (path) return path;
  return group.id;
}

/**
 * 将置顶分组、项目分组标题行与会话行扁平化为确定性虚拟条目列表。
 *
 * 顺序规则：
 * 1. 置顶分区（存在至少 1 条匹配过滤条件的置顶会话时输出分区标题行；未折叠时按序输出置顶会话行）；
 * 2. 项目分组（置顶项目排在普通项目之前，各自保持原输入顺序）：
 *    - 输出项目标题行；
 *    - 若项目未折叠，紧随输出该项目下匹配过滤条件的会话行（默认排除已显示在置顶区的会话以保证唯一行键）。
 */
export function flattenSidebarTree(groups: readonly VirtualSidebarProjectGroup[], options: FlattenSidebarTreeOptions = {}): FlattenedSidebarItem[] {
  const filter = normalizeFilter(options.filter);
  const effectiveSearchActive = options.searchActive === true || filter.queryLower.length > 0;
  const collapsedSet = toCollapsedSet(options.collapsedProjectIds);
  const pinnedSectionLabel = options.pinnedSectionLabel ?? "置顶";
  // 按 6072e9be6 恢复（LP-0738）：旧位置 assets/harness/features/sidebar/list.js:1689；搜索态强制展开置顶分区。
  const pinnedSectionCollapsed = !effectiveSearchActive && options.pinnedSectionCollapsed === true;
  const recentSectionLabel = options.recentSectionLabel ?? "最近";
  const recentSectionCollapsed = !effectiveSearchActive && options.recentSectionCollapsed === true;
  const deduplicatePinned = options.deduplicatePinnedFromProjects !== false;
  const normalizedProjectLimit =
    typeof options.projectThreadLimit === "number" && Number.isInteger(options.projectThreadLimit) && options.projectThreadLimit > 0
      ? options.projectThreadLimit
      : null;
  const expandedProjectLimits = options.expandedProjectLimits ?? null;
  const emptyProjectHint = options.emptyProjectHint ?? null;

  // 建立项目索引表以便为置顶会话回填所属项目名称
  const groupCount = groups.length;
  const groupById = groupCount > 0 ? new Map<string, VirtualSidebarProjectGroup>() : null;
  const orderedPinnedGroups: VirtualSidebarProjectGroup[] = [];
  const orderedRegularGroups: VirtualSidebarProjectGroup[] = [];

  for (let i = 0; i < groupCount; i++) {
    const group = groups[i];
    if (!group) continue;
    groupById?.set(group.id, group);
    if (group.pinned) {
      orderedPinnedGroups.push(group);
    } else {
      orderedRegularGroups.push(group);
    }
  }

  // 1. 收集并去重全部置顶会话（显式 pinnedThreads 优先，其次分组内标记 pinned: true 的会话）
  const seenPinnedIds = new Set<string>();
  const matchedPinnedRows: FlattenedSidebarThreadRow[] = [];
  const explicitPinned = options.pinnedThreads;

  if (explicitPinned && explicitPinned.length > 0) {
    for (let i = 0; i < explicitPinned.length; i++) {
      const thread = explicitPinned[i];
      if (!thread || seenPinnedIds.has(thread.id)) continue;
      seenPinnedIds.add(thread.id);
      const ownerGroup = thread.projectId ? (groupById?.get(thread.projectId) ?? null) : null;
      if (!matchesThreadFilter(thread, ownerGroup, filter)) continue;
      matchedPinnedRows.push({
        kind: "thread",
        key: `pinned:${thread.id}`,
        threadId: thread.id,
        thread,
        projectId: ownerGroup?.id ?? thread.projectId ?? null,
        projectName: ownerGroup ? resolveProjectLabel(ownerGroup) : null,
        isPinnedSection: true,
        depth: 0,
        estimatedHeight: SIDEBAR_THREAD_ROW_HEIGHT_PX,
      });
    }
  }

  // 扫描分组内标记 pinned: true 的会话并补齐到置顶区
  const scanGroupsForPinned = (list: readonly VirtualSidebarProjectGroup[]) => {
    for (let i = 0; i < list.length; i++) {
      const group = list[i];
      if (!group) continue;
      const threads = group.threads;
      if (!threads || threads.length === 0) continue;
      for (let j = 0; j < threads.length; j++) {
        const thread = threads[j];
        if (!thread || thread.pinned !== true || seenPinnedIds.has(thread.id)) continue;
        seenPinnedIds.add(thread.id);
        if (!matchesThreadFilter(thread, group, filter)) continue;
        matchedPinnedRows.push({
          kind: "thread",
          key: `pinned:${thread.id}`,
          threadId: thread.id,
          thread,
          projectId: group.id,
          projectName: resolveProjectLabel(group),
          isPinnedSection: true,
          depth: 0,
          estimatedHeight: SIDEBAR_THREAD_ROW_HEIGHT_PX,
        });
      }
    }
  };
  scanGroupsForPinned(orderedPinnedGroups);
  scanGroupsForPinned(orderedRegularGroups);

  const result: FlattenedSidebarItem[] = [];

  if (matchedPinnedRows.length > 0) {
    result.push({
      kind: "section",
      key: "section:pinned",
      sectionId: "pinned",
      label: pinnedSectionLabel,
      count: matchedPinnedRows.length,
      collapsed: pinnedSectionCollapsed,
      estimatedHeight: SIDEBAR_SECTION_ROW_HEIGHT_PX,
    });
    if (!pinnedSectionCollapsed) {
      for (let i = 0; i < matchedPinnedRows.length; i++) {
        const row = matchedPinnedRows[i];
        if (row) result.push(row);
      }
    }
  }

  // 2. 扁平化项目分组（置顶项目优先，随后普通项目，各自保持输入顺序）
  const appendProjectGroups = (list: readonly VirtualSidebarProjectGroup[]) => {
    for (let i = 0; i < list.length; i++) {
      const group = list[i];
      if (!group) continue;
      const threads = group.threads;
      // 按 6072e9be6 恢复（LP-0739）：旧位置 assets/harness/features/sidebar/list.js:1737；搜索态强制展开已折叠的匹配项目。
      const isCollapsed = !effectiveSearchActive && collapsedSet !== null && collapsedSet.has(group.id);
      const label = resolveProjectLabel(group);

      let visibleThreads: VirtualSidebarThread[] | null = null;
      let visibleCount = 0;

      if (threads && threads.length > 0) {
        if (!isCollapsed) {
          visibleThreads = [];
        }
        for (let j = 0; j < threads.length; j++) {
          const thread = threads[j];
          if (!thread) continue;
          if (deduplicatePinned && seenPinnedIds.has(thread.id)) continue;
          if (!matchesThreadFilter(thread, group, filter)) continue;
          visibleCount += 1;
          if (visibleThreads !== null) {
            visibleThreads.push(thread);
          }
        }
      }

      if (visibleCount === 0) {
        if (!filter.keepEmptyProjects || !matchesProjectScopeFilter(group, filter)) {
          continue;
        }
      }

      result.push({
        kind: "project",
        key: `project:${group.id}`,
        projectId: group.id,
        group,
        label,
        threadCount: visibleCount,
        collapsed: isCollapsed,
        pinned: group.pinned === true,
        estimatedHeight: SIDEBAR_PROJECT_ROW_HEIGHT_PX,
      });

      if (visibleThreads !== null && visibleThreads.length > 0) {
        // 按 v0.1.3 基线还原（UIP-0092 / list.js:1586-1591）：非搜索态按每组展示上限截断并追加独立 project-load-more 行。
        const groupLimit = normalizedProjectLimit !== null && !effectiveSearchActive ? (expandedProjectLimits?.[group.id] ?? normalizedProjectLimit) : null;
        const displayedThreads = groupLimit !== null && visibleThreads.length > groupLimit ? visibleThreads.slice(0, groupLimit) : visibleThreads;
        for (let j = 0; j < displayedThreads.length; j++) {
          const thread = displayedThreads[j];
          if (!thread) continue;
          result.push({
            kind: "thread",
            key: `thread:${group.id}:${thread.id}`,
            threadId: thread.id,
            thread,
            projectId: group.id,
            projectName: label,
            isPinnedSection: false,
            depth: 1,
            estimatedHeight: SIDEBAR_THREAD_ROW_HEIGHT_PX,
          });
        }
        if (displayedThreads.length < visibleThreads.length) {
          result.push({
            kind: "project-load-more",
            key: `load-more:${group.id}`,
            projectId: group.id,
            hiddenCount: visibleThreads.length - displayedThreads.length,
            totalCount: visibleThreads.length,
            estimatedHeight: SIDEBAR_LOAD_MORE_ROW_HEIGHT_PX,
          });
        }
      } else if (!isCollapsed && visibleCount === 0 && emptyProjectHint && !effectiveSearchActive) {
        // 按 v0.1.3 基线还原（UIP-0093 / list.js:1592-1593）：展开态空项目下方追加不可交互 empty-project 占位提示行。
        const resolvedHint = typeof emptyProjectHint === "function" ? emptyProjectHint(group) : emptyProjectHint;
        const hintText = typeof resolvedHint === "string" ? resolvedHint.trim() : "";
        if (hintText) {
          result.push({
            kind: "empty-project",
            key: `empty:${group.id}`,
            projectId: group.id,
            text: hintText,
            estimatedHeight: SIDEBAR_EMPTY_PROJECT_ROW_HEIGHT_PX,
          });
        }
      }
    }
  };

  appendProjectGroups(orderedPinnedGroups);
  appendProjectGroups(orderedRegularGroups);

  // 3. 按 6072e9be6 恢复（LP-0005 / LP-0738）：旧位置 assets/harness/features/sidebar/list.js:1854-1862
  // 项目视图底部渲染可折叠「最近」分区（project:recent），承载不属于任何项目且未置顶的会话；无匹配会话时不渲染该分区。
  const explicitRecent = options.recentThreads;
  if (explicitRecent && explicitRecent.length > 0) {
    const seenRecentIds = new Set<string>();
    const matchedRecentRows: FlattenedSidebarThreadRow[] = [];
    for (let i = 0; i < explicitRecent.length; i++) {
      const thread = explicitRecent[i];
      if (!thread || thread.projectId || seenPinnedIds.has(thread.id) || seenRecentIds.has(thread.id)) continue;
      seenRecentIds.add(thread.id);
      if (!matchesThreadFilter(thread, null, filter)) continue;
      matchedRecentRows.push({
        kind: "thread",
        key: `recent:${thread.id}`,
        threadId: thread.id,
        thread,
        projectId: null,
        projectName: null,
        isPinnedSection: false,
        depth: 0,
        estimatedHeight: SIDEBAR_THREAD_ROW_HEIGHT_PX,
      });
    }
    if (matchedRecentRows.length > 0) {
      result.push({
        kind: "section",
        key: "section:recent",
        sectionId: "recent",
        label: recentSectionLabel,
        count: matchedRecentRows.length,
        collapsed: recentSectionCollapsed,
        estimatedHeight: SIDEBAR_SECTION_ROW_HEIGHT_PX,
      });
      if (!recentSectionCollapsed) {
        for (let i = 0; i < matchedRecentRows.length; i++) {
          const row = matchedRecentRows[i];
          if (row) result.push(row);
        }
      }
    }
  }

  return result;
}

export interface PressFreezeGate<T> {
  /** 按压期间返回冻结的预按压快照，松手/click 解锁后立即提交并返回最新值。 */
  resolve: (liveValue: T, pressing: boolean) => T;
  /** 按压期间是否收到过被延后的后台快照变更。 */
  hasDeferredUpdate: () => boolean;
  reset: () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0044）：旧位置 assets/harness/features/sidebar/list.js:1265-1335。
 * 点击会话行或分组头期间（pointerdown 至 pointerup/click）冻结后台侧栏列表重排，
 * 避免 mousedown 到 click 之间 DOM 移位吞掉点击；松手或 click 解锁后立即补绘最新快照。
 */
export function createPressFreezeGate<T>(): PressFreezeGate<T> {
  let hasCommitted = false;
  let committed!: T;
  let deferred = false;
  return {
    resolve(liveValue: T, pressing: boolean): T {
      if (!pressing || !hasCommitted) {
        committed = liveValue;
        hasCommitted = true;
        deferred = false;
        return liveValue;
      }
      if (!Object.is(committed, liveValue)) {
        deferred = true;
      }
      return committed;
    },
    hasDeferredUpdate: () => deferred,
    reset() {
      hasCommitted = false;
      deferred = false;
    },
  };
}
