import { parsePierrePatchFiles } from "../../engines/diff/pierreDiff";
import { guardDiffTextLimit, isDiffContentMatchingTab } from "./changesModels";
import type { ReaderTab } from "./readerTypes";

/** 滑到位后分帧挂载的内容规模门槛：超大文本/差异按 16 KiB、文件/变更列表按 60 项切分首帧骨架与次帧视口行，避免单帧硬挂导致 >50ms 长任务。 */
export const STAGED_MOUNT_TEXT_THRESHOLD = 16 * 1024;
export const STAGED_MOUNT_LIST_THRESHOLD = 60;

export interface DesktopContentStageEntry {
  readonly scopeKey: string;
  readonly tab: ReaderTab;
}

export interface PlannedDesktopContentEntry extends DesktopContentStageEntry {
  readonly entryKey: string;
  readonly staged: boolean;
}

export interface PlanDesktopContentInput {
  readonly entries: ReadonlyArray<DesktopContentStageEntry>;
  readonly activeScopeKey: string | null;
  readonly activeTabId: string | null;
  readonly isDesktopOpeningSlide: boolean;
  readonly isPanelActive?: boolean;
  readonly reducedMotion: boolean;
  readonly canUseRaf: boolean;
  readonly committedStageTokens: ReadonlySet<string>;
}

export interface PlanDesktopContentResult {
  readonly entries: ReadonlyArray<PlannedDesktopContentEntry>;
  readonly pendingStageTokens: ReadonlyArray<string>;
  readonly showSlideLoadingPlaceholder: boolean;
}

export function resolveSlideLoadingTitle(tab: ReaderTab | null): string {
  if (!tab) return "正在加载…";
  if (tab.kind === "file") return "正在读取文件内容…";
  if (tab.kind === "diff") return "正在加载文件差异…";
  if (tab.kind === "files") return "正在加载文件列表…";
  if (tab.kind === "changes") return "正在加载变更列表…";
  if (tab.kind === "side") return "正在加载侧边会话…";
  if (tab.kind === "subagent") return "正在读取子智能体…";
  if (tab.kind === "subagents") return "正在加载子智能体…";
  if (tab.kind === "records" || tab.kind === "task") return "正在加载后台任务…";
  return "正在加载…";
}

/**
 * 计算非空重载荷的稳定签名（与标签外壳挂载严格解耦）：
 * - 仅当真实数据已到达且达到重型阈值（file/diff >= 16 KiB，files/changes >= 60 项）时返回非空签名；
 * - 首帧空数据（fileData/diffData/changesData === null）返回 null，避免误标“已挂载重载荷”导致异步返回或缓存回填时绕过分帧。
 */
export function resolveHeavyPayloadSignature(tab: ReaderTab): string | null {
  if (tab.kind === "file") {
    const len = tab.fileData?.text?.length ?? 0;
    if (len < STAGED_MOUNT_TEXT_THRESHOLD) return null;
    const rev = tab.fileData?.fileVersion ?? tab.fileData?.revision ?? "";
    return `file:${tab.path}:${rev}:${len}`;
  }
  if (tab.kind === "diff") {
    const len = tab.diffData?.diffText?.length ?? 0;
    if (len < STAGED_MOUNT_TEXT_THRESHOLD) return null;
    const rev = tab.diffData?.revision ?? "";
    return `diff:${tab.repository ?? ""}:${tab.section ?? ""}:${tab.path}:${rev}:${len}`;
  }
  if (tab.kind === "files") {
    const count = tab.filesData?.length ?? 0;
    if (count < STAGED_MOUNT_LIST_THRESHOLD) return null;
    const rev = tab.filesMeta?.revision ?? "";
    return `files:${tab.path}:${rev}:${count}`;
  }
  if (tab.kind === "changes") {
    const count = tab.changesData?.length ?? 0;
    if (count < STAGED_MOUNT_LIST_THRESHOLD) return null;
    const rev = tab.changesMeta?.revision ?? "";
    return `changes:${rev}:${count}`;
  }
  return null;
}

export function needsStagedContentMount(tab: ReaderTab): boolean {
  return resolveHeavyPayloadSignature(tab) !== null;
}

/**
 * 构造重型内容标签第 1 帧骨架态：仅挂载页头 + 控制栏 + 加载骨架，不挂载大文本/Diff/长列表 DOM，
 * 待次帧 rAF 提交令牌后再挂载虚拟列表视口行。
 */
export function buildStagedMountTab(tab: ReaderTab): ReaderTab {
  if (tab.kind === "file") return { ...tab, fileData: null, loadState: "loading" };
  if (tab.kind === "diff") return { ...tab, diffData: null, loadState: "loading" };
  if (tab.kind === "files") return { ...tab, filesData: undefined, loadState: "loading" };
  if (tab.kind === "changes") return { ...tab, changesData: undefined, loadState: "loading" };
  return tab;
}

export function buildStageToken(entryKey: string, payloadSignature: string, authEpoch = 0): string {
  return `${entryKey}\u0000${authEpoch}\u0000${payloadSignature}`;
}

export function extractStageTokenEntryKey(token: string): string {
  const sep = token.indexOf("\u0000");
  return sep >= 0 ? token.slice(0, sep) : token;
}

/** 关签或开启减少动态效果时同步清理已失效/不再需要的阶段令牌，防止重开复用旧令牌。 */
export function pruneStageTokenSet(tokens: ReadonlySet<string>, liveContentKeys: ReadonlySet<string>, reducedMotion: boolean): ReadonlySet<string> {
  if (tokens.size === 0) return tokens;
  if (reducedMotion) return new Set<string>();
  let changed = false;
  const next = new Set<string>();
  for (const token of tokens) {
    if (liveContentKeys.has(extractStageTokenEntryKey(token))) {
      next.add(token);
    } else {
      changed = true;
    }
  }
  return changed ? next : tokens;
}

export interface ReaderStageMachine {
  syncAuthEpoch(authEpoch: number): boolean;
  pruneContentKeys(liveKeys: ReadonlySet<string>): void;
  planDesktopContent(input: PlanDesktopContentInput): PlanDesktopContentResult;
  hasStagedDiffEntries(entries: ReadonlyArray<DesktopContentStageEntry>, tokens: ReadonlyArray<string>): boolean;
  prewarmStagedDiffs(entries: ReadonlyArray<DesktopContentStageEntry>, tokens: ReadonlyArray<string>): void;
  reset(): void;
}

/**
 * 桌面右侧阅读器分帧挂载状态机（阶段 3.7 / 3.7-1）：
 * 1. `shellMountedKeys` 仅追踪标签外壳是否已跨过首次滑入动画（保障 E10 滑到位前新增元素 <= 60 且已保活标签重开不卸载）；
 * 2. `heavyMountedPayloads` 独立追踪已完成重载荷全量挂载的 `entryKey -> payloadSignature`，修复首帧空数据提前写入导致异步到达或缓存回填单帧硬挂的问题；
 * 3. 已完成重载荷挂载的标签后续静默刷新/增量分窗直接更新，不倒退回骨架；若重载荷被清空或关签，则同步清除对应键，重开时重新走两帧渐进挂载。
 */
export function createReaderStageMachine(initialAuthEpoch?: number): ReaderStageMachine {
  const shellMountedKeys = new Set<string>();
  const heavyMountedPayloads = new Map<string, string>();
  let trackedAuthEpoch: number | null = initialAuthEpoch ?? null;

  const reset = () => {
    shellMountedKeys.clear();
    heavyMountedPayloads.clear();
  };

  return {
    syncAuthEpoch(authEpoch: number): boolean {
      if (trackedAuthEpoch === authEpoch) return false;
      trackedAuthEpoch = authEpoch;
      reset();
      return true;
    },

    pruneContentKeys(liveKeys: ReadonlySet<string>): void {
      for (const key of shellMountedKeys) {
        if (!liveKeys.has(key)) shellMountedKeys.delete(key);
      }
      for (const key of heavyMountedPayloads.keys()) {
        if (!liveKeys.has(key)) heavyMountedPayloads.delete(key);
      }
    },

    planDesktopContent({
      entries,
      activeScopeKey,
      activeTabId,
      isDesktopOpeningSlide,
      isPanelActive = true,
      reducedMotion,
      canUseRaf,
      committedStageTokens,
    }: PlanDesktopContentInput): PlanDesktopContentResult {
      const planned: PlannedDesktopContentEntry[] = [];
      const pendingStageTokens: string[] = [];
      let showSlideLoadingPlaceholder = false;

      for (const entry of entries) {
        const entryKey = `${entry.scopeKey}::${entry.tab.id}`;
        const shellMounted = shellMountedKeys.has(entryKey);
        const isCurrentTab = entry.scopeKey === activeScopeKey && entry.tab.id === activeTabId;

        if (!shellMounted && isDesktopOpeningSlide) {
          if (isCurrentTab) showSlideLoadingPlaceholder = true;
          continue;
        }
        shellMountedKeys.add(entryKey);

        const heavySig = resolveHeavyPayloadSignature(entry.tab);
        if (!heavySig) {
          // 空数据或轻载荷：不登记重载荷已挂载，若原重载荷被清空（如失效报错重置）同步移除以便后续重载继续分帧。
          heavyMountedPayloads.delete(entryKey);
          planned.push({ scopeKey: entry.scopeKey, tab: entry.tab, entryKey, staged: false });
          continue;
        }

        if (heavyMountedPayloads.has(entryKey)) {
          // 已完成重载荷挂载的保活标签：增量更新或隐藏再展开直接放行，绝不退回骨架闪烁。
          heavyMountedPayloads.set(entryKey, heavySig);
          planned.push({ scopeKey: entry.scopeKey, tab: entry.tab, entryKey, staged: false });
          continue;
        }

        if (reducedMotion || !canUseRaf) {
          heavyMountedPayloads.set(entryKey, heavySig);
          planned.push({ scopeKey: entry.scopeKey, tab: entry.tab, entryKey, staged: false });
          continue;
        }

        const token = buildStageToken(entryKey, heavySig, trackedAuthEpoch ?? 0);
        if (committedStageTokens.has(token)) {
          heavyMountedPayloads.set(entryKey, heavySig);
          planned.push({ scopeKey: entry.scopeKey, tab: entry.tab, entryKey, staged: false });
          continue;
        }

        if (isPanelActive && isCurrentTab) {
          pendingStageTokens.push(token);
        }
        planned.push({
          scopeKey: entry.scopeKey,
          tab: buildStagedMountTab(entry.tab),
          entryKey,
          staged: true,
        });
      }

      return {
        entries: planned,
        pendingStageTokens,
        showSlideLoadingPlaceholder,
      };
    },

    hasStagedDiffEntries(entries: ReadonlyArray<DesktopContentStageEntry>, tokens: ReadonlyArray<string>): boolean {
      if (tokens.length === 0) return false;
      const pendingKeys = new Set(tokens.map(extractStageTokenEntryKey));
      return entries.some(entry => entry.tab.kind === "diff" && pendingKeys.has(`${entry.scopeKey}::${entry.tab.id}`) && Boolean(entry.tab.diffData));
    },

    // 阶段 3.7 [MUST-6]：在骨架帧（Frame 1）提交后提前预热待挂载大 Diff 的 parsePierrePatchFiles 共享缓存，
    // 将补丁解析与次帧（Frame 2）<diffs-container> Shadow DOM 挂载错开到不同帧，防止合并形成 >50ms 主线程长任务。
    prewarmStagedDiffs(entries: ReadonlyArray<DesktopContentStageEntry>, tokens: ReadonlyArray<string>): void {
      if (tokens.length === 0) return;
      const pendingKeys = new Set(tokens.map(extractStageTokenEntryKey));
      for (const entry of entries) {
        if (entry.tab.kind !== "diff") continue;
        const entryKey = `${entry.scopeKey}::${entry.tab.id}`;
        if (!pendingKeys.has(entryKey)) continue;
        const rawDiff = entry.tab.diffData;
        if (!rawDiff || !isDiffContentMatchingTab(entry.tab, rawDiff)) continue;
        const isImageOrBinary = Boolean(
          rawDiff.kind === "image" ||
            rawDiff.binary ||
            rawDiff.kind === "binary" ||
            rawDiff.kind === "unsupported" ||
            rawDiff.before?.dataUrl ||
            rawDiff.after?.dataUrl ||
            rawDiff.before?.url ||
            rawDiff.after?.url,
        );
        if (isImageOrBinary) continue;
        const guarded = guardDiffTextLimit(rawDiff);
        if (!guarded?.diffText) continue;
        try {
          parsePierrePatchFiles(guarded.diffText, entry.tab.path || rawDiff.path || "");
        } catch {
          // 预热遇到异常补丁时静默跳过，由 DiffDetailView 自身错误边界按单标签承接报错。
        }
      }
    },

    reset,
  };
}

/** 阶段 3.7（A-06）：浏览器桌面端同会话展开（false -> true）在 useLayoutEffect 触发 onLockAnchor 前延迟解除 display:none，避免强制重排 400+ 后代与双渲染。 */
export function shouldDeferDesktopVisibleBeforeLayoutTransition(params: {
  readonly hasWindow: boolean;
  readonly effectiveIsMobile: boolean;
  readonly isScopeSwitching: boolean;
  readonly sessionOpen: boolean;
  readonly prevSessionOpen: boolean;
  readonly panelOpen: boolean;
  readonly panelTransitioning: boolean;
}): boolean {
  return (
    params.hasWindow &&
    !params.effectiveIsMobile &&
    !params.isScopeSwitching &&
    params.sessionOpen &&
    !params.prevSessionOpen &&
    !params.panelOpen &&
    !params.panelTransitioning
  );
}
