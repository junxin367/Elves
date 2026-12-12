// 设置 → 扩展 → MCP 跨实例统一管理独立页面（与会话命名、权限同级，由 features/appearance/dialog.js 挂载）。
//
// 用户特定要求与规范对齐：
// 1. 表头采用方案 B+：≤3 实例单行带名称，≥4 多实例自动切纯图标；顶层环境图标分组条默认常驻，
//    无论 1～3 实例、多 WSL 实例还是骨架屏加载态，表头总高恒定 48px 零变化，表头不出现“本机/Ubuntu”文字；
// 2. 零位移状态承载（DESIGN.md #26/#30/#31/#31.1/#39.7）：绝不在标题与工具栏之间动态插入横幅，
//    所有状态（未导入发现 / 外部冲突 / 远程脱敏 / 只读）统一承载于既有固定槽位（标题旁静态徽章、
//    按钮绝对定位悬浮角标、单行副标题与底部 .settings-page-footer），切态 0px 挤压；
// 3. 远程网页端严格脱敏（不显示命令/URL/env/headers/导入/新增/操作列），仅允许切换已纳管开关；
// 4. 统一 MCP 数据包含凭据，仅保留按授权 scope 隔离的内存热缓存，严禁写入浏览器 IndexedDB/localStorage；
// 5. 用户要求（2026-12-10）：MCP 开关与行级「在全部实例开启 / 从全部实例关闭」按实例并发调度
//    （createInstanceMutationScheduler + 后端 toggleBatch 并发执行），单实例内按序衔接最新 revision 防假 409。

import { createBadge, setBadgeVariant } from "../../ui/badge.js";
import { createButton, setButtonLoading } from "../../ui/button.js";
import { createCheckbox } from "../../ui/checkbox.js";
import { confirmAction } from "../../ui/dialog.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createSearchInput } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup, togglePopup } from "../../ui/popup.js";
import { createSegmented } from "../../ui/segmented.js";
import { createStateBlock } from "../../ui/state-block.js";
import { installRichHoverTooltip } from "../../ui/tooltip.js";
import { getConnected, session } from "../../core/state.js";
import { api } from "../api.js";
import { privateInputScope } from "../session/capabilities.js";
import {
  MCP_NARROW_CONTAINER_PX,
  bulkToggleTargetInstances,
  createInstanceMutationScheduler,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForServer,
  executeBatchToggle,
  filterMcpServers,
  formatServerTargetPreview,
  groupInstancesByEnv,
  instanceColumnWidth,
  instanceDisplayLabel,
  isIconOnlyHeader,
  nativePngIconData,
  shouldApplySnapshotSeq,
} from "./mcp-header-model.js";
import { openMcpEditModal, openMcpImportModal, openMcpPreviewModal } from "./mcp-modals.js";
import { subscribeSharedSettings } from "./shared-state.js";

const HOT_CACHE_TTL_MS = 60_000;
let hotCache = { scopeKey: "", loadedAt: 0, snapshot: null };
let hotCacheEpoch = 0;
let activePendingMutations = 0;
let moduleCacheSubscribed = false;
// 悬停预读（preload）与点击进入（show）共享同一在途读取 Promise，避免短时间内双发同一请求。
let inflightRead = null;

function bumpHotCacheEpoch() {
  hotCacheEpoch += 1;
  inflightRead = null;
  return hotCacheEpoch;
}

function ensureModuleCacheSubscription() {
  if (moduleCacheSubscribed) return;
  moduleCacheSubscribed = true;
  // 模块级监听（与 instance-settings-cache.js 一致）：即使设置弹窗已关闭，收到其他窗口的
  // MCP 变更、实例变更或只读态切换也立即失效模块热缓存，避免 60 秒内重开命中旧版本。
  subscribeSharedSettings(change => {
    if (!change) return;
    if (change.readOnlyChanged || change.instance || (change.mcpChanged && activePendingMutations === 0)) {
      clearHotCache();
    }
  });
}

function currentScopeKey() {
  const scope = privateInputScope(session);
  if (!scope) return "";
  return JSON.stringify([
    scope,
    Boolean(session?.readOnly),
    Boolean(session?.capabilities?.desktopMcpManagement),
    Boolean(session?.capabilities?.unifiedMcp),
  ]);
}

function readHotCache() {
  const key = currentScopeKey();
  if (!key || hotCache.scopeKey !== key || !hotCache.snapshot) return null;
  const fresh = Date.now() - hotCache.loadedAt < HOT_CACHE_TTL_MS;
  return { snapshot: hotCache.snapshot, fresh };
}

function writeHotCache(snapshot) {
  const key = currentScopeKey();
  if (!key || !snapshot) return;
  hotCache = { scopeKey: key, loadedAt: Date.now(), snapshot };
}

function clearHotCache() {
  hotCacheEpoch += 1;
  inflightRead = null;
  hotCache = { scopeKey: "", loadedAt: 0, snapshot: null };
}

function awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      val => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      err => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function startOrJoinSharedRead(scopeKey, startEpoch, resourcePriority) {
  if (inflightRead && inflightRead.scopeKey === scopeKey && inflightRead.epoch === startEpoch) {
    return inflightRead.promise;
  }
  const entry = { scopeKey, epoch: startEpoch, promise: null };
  const promise = api("/api/settings/mcp", { action: "read", force: false }, undefined, undefined, { resourcePriority }).finally(() => {
    if (inflightRead === entry) inflightRead = null;
  });
  entry.promise = promise;
  inflightRead = entry;
  return promise;
}

function formatSyncReportSuffix(report) {
  if (!report) return "";
  const parts = [];
  if (report.skippedOffline?.length) {
    parts.push(`${report.skippedOffline.length} 个离线实例已跳过`);
  }
  if (report.failed?.length) {
    parts.push(`${report.failed.length} 个实例同步失败`);
  }
  return parts.length ? `（${parts.join("，")}）` : "";
}

function renderEnvGroupIcon(group) {
  const iconName = group.isWsl ? distroIconName(group.distro) : "win";
  // 用户要求 MCP 与 Skills 分组里的 WSL 企鹅图标统一使用与 Open in 一致的原生 WSL 图标，且不染成蓝色；
  // Ubuntu/Debian 保留各自发行版图标，原生 PNG 缺失或加载失败时回退中性色内置企鹅矢量图标。
  if (iconName === "wsl") {
    const nativeSrc = nativePngIconData(session?.wslIcon);
    if (nativeSrc) {
      const image = element("img", "mcp-env-native-icon");
      image.alt = "";
      image.setAttribute("aria-hidden", "true");
      image.addEventListener(
        "error",
        () => {
          if (typeof image.replaceWith === "function") image.replaceWith(icon("wsl"));
          else image.parentElement?.replaceChildren(icon("wsl"));
        },
        { once: true },
      );
      image.src = nativeSrc;
      return image;
    }
  }
  return icon(iconName);
}

export function mountMcpSettings(host) {
  ensureModuleCacheSubscription();
  const root = element("div", "mcp-settings-root");
  const tooltipHandle = installRichHoverTooltip(root, { delayMs: 350 });

  // 1. 顶部标题区（左侧标题 + 静态信息图标 + 固定槽状态徽章 + 固定单行副标题；右侧主次按钮）
  const header = element("header", "mcp-page-header");
  const heading = element("div", "mcp-page-heading");
  const titleRow = element("div", "mcp-title-row");
  const titleEl = element("h3", "appearance-panel-title", "MCP");
  const infoTrigger = element("span", "mcp-title-info");
  infoTrigger.tabIndex = 0;
  infoTrigger.setAttribute("role", "button");
  infoTrigger.setAttribute("aria-expanded", "false");
  infoTrigger.setAttribute("aria-label", "MCP 同步规则说明");
  infoTrigger.setAttribute("data-tip-toggle", "click");
  infoTrigger.setAttribute("data-tip-title", "同步与覆盖规则");
  infoTrigger.setAttribute(
    "data-tip-text",
    "勾选实例即将该 MCP 同步写入对应实例的用户级配置文件，取消勾选则从该实例移除并保留在 Elves 统一列表；项目、插件与组织策略继续由原生 CLI 管理。",
  );
  infoTrigger.append(icon("info"));

  const titleBadge = createBadge({ label: "", variant: "warning", size: "sm", className: "mcp-title-badge" });
  titleBadge.hidden = true;
  titleRow.append(titleEl, infoTrigger, titleBadge);

  const subtitleEl = element("p", "appearance-hint mcp-page-subtitle", "统一管理已接入实例的 MCP 服务，勾选对应实例即同步写入用户级配置。");
  heading.append(titleRow, subtitleEl);

  const headerActions = element("div", "mcp-header-actions");
  const importBtn = createButton({
    label: "从实例导入",
    icon: icon("download"),
    variant: "secondary",
    size: "md",
    className: "mcp-import-btn",
    onClick: () => openImportFlow(importBtn),
  });
  const importDot = element("span", "mcp-button-dot");
  importDot.hidden = true;
  importBtn.append(importDot);

  const addBtn = createButton({
    label: "添加 MCP",
    icon: icon("plus"),
    variant: "primary",
    size: "md",
    onClick: () => openEditFlow("create", null, { trigger: addBtn }),
  });
  headerActions.append(importBtn, addBtn);
  header.append(heading, headerActions);

  // 2. 工具栏（搜索框 + 三态分段筛选 + 右侧统计与覆盖提示，全行 36px 等高对齐）
  const toolbar = element("div", "mcp-toolbar");
  const searchHandle = createSearchInput({
    placeholder: "搜索名称、命令或地址",
    ariaLabel: "搜索 MCP 服务",
    clearLabel: "清除 MCP 搜索",
    leadingIcon: true,
    className: "mcp-search-box",
    onInput: value => {
      localState.query = value;
      renderBody();
    },
    onClear: () => {
      localState.query = "";
      renderBody();
    },
  });

  const filterSeg = createSegmented({
    value: "all",
    ariaLabel: "按开关状态筛选 MCP",
    className: "mcp-filter-segmented",
    options: [
      { value: "all", label: "全部" },
      { value: "enabled", label: "已开启" },
      { value: "disabled", label: "已关闭" },
    ],
    onChange: next => {
      localState.filter = next;
      renderBody();
    },
  });
  // 为分段项挂载计数徽标节点，更新数字时原位替换文本而不重建 DOM
  const filterCountNodes = {};
  for (const btn of filterSeg.items) {
    const val = btn.dataset.segmentedValue;
    const countSpan = element("span", "mcp-seg-count", "0");
    btn.append(countSpan);
    filterCountNodes[val] = countSpan;
  }

  const toolbarMeta = element("div", "mcp-toolbar-meta");
  const countLabel = element("span", "mcp-count-text", "");
  const overwriteNote = element("span", "mcp-overwrite-note", "同步将覆盖实例同名配置");
  overwriteNote.setAttribute("data-tip-title", "同名覆盖提示");
  overwriteNote.setAttribute("data-tip-text", "勾选实例同步写入时，会覆盖该实例原生用户级配置中同名的 MCP 条目。");
  toolbarMeta.append(countLabel, overwriteNote);
  toolbar.append(searchHandle.wrap, filterSeg.root, toolbarMeta);

  // 3. 主矩阵卡片宿主（内含 0 占高 2px 静默重读扫描线）
  const cardHost = element("div", "mcp-card-host");
  const revalidatingBar = element("div", "ui-revalidating-bar");
  revalidatingBar.setAttribute("aria-hidden", "true");
  const cardBody = element("div", "mcp-card-body");
  cardHost.append(revalidatingBar, cardBody);

  // 4. 卡片外既有底部状态与重读栏（DESIGN.md #28/#31.1：0 位移承载状态、冲突与未导入提醒）
  const footer = element("footer", "settings-page-footer mcp-page-footer");
  const footerStatus = element("p", "appearance-hint mcp-footer-status");
  footerStatus.setAttribute("role", "status");
  footerStatus.setAttribute("aria-live", "polite");
  const footerActions = element("div", "appearance-action-buttons");
  const reloadBtn = createButton({
    label: "重新读取",
    variant: "secondary",
    size: "md",
    onClick: () => void loadSnapshot({ force: true, silent: false }),
  });
  footerActions.append(reloadBtn);
  footer.append(footerStatus, footerActions);

  root.append(header, toolbar, cardHost, footer);
  host.replaceChildren(root);

  const narrowMedia =
    typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 960px)") : null;
  const detectCompactHeader = () => {
    const width = cardHost.getBoundingClientRect?.().width || 0;
    return Boolean(narrowMedia?.matches) || (width > 0 && width < MCP_NARROW_CONTAINER_PX);
  };

  const localState = {
    visible: false,
    disposed: false,
    loading: false,
    revalidating: false,
    error: "",
    snapshot: null,
    snapshotSeq: 0,
    query: "",
    filter: "all",
    // 引用计数 Map（key -> count）：防止同格单点与批量并发操作重叠时误提前清除 spinner。
    busyCells: new Map(),
    conflictPending: false,
    conflictInstanceId: "",
    conflictMessage: "",
    compactHeader: detectCompactHeader(),
    requestToken: 0,
    abortController: null,
  };

  let syncTableShadows = null;
  let activeModal = null;
  let pendingMutations = 0;
  let pendingFocusKey = "";

  const mutationScheduler = createInstanceMutationScheduler({
    onStart: () => {
      pendingMutations += 1;
      activePendingMutations += 1;
      clearAbortedReadState();
    },
    onFinish: () => {
      pendingMutations = Math.max(0, pendingMutations - 1);
      activePendingMutations = Math.max(0, activePendingMutations - 1);
    },
  });

  function markBusyCell(cellKey) {
    localState.busyCells.set(cellKey, (localState.busyCells.get(cellKey) || 0) + 1);
  }

  function unmarkBusyCell(cellKey) {
    const prev = localState.busyCells.get(cellKey) || 0;
    if (prev <= 1) localState.busyCells.delete(cellKey);
    else localState.busyCells.set(cellKey, prev - 1);
  }

  function trackModal(modal) {
    activeModal = modal;
    return modal;
  }

  function releaseModal(modal) {
    if (!modal || activeModal === modal) activeModal = null;
  }

  function closeOwnedPopup() {
    if (activePopup?.trigger && root.contains(activePopup.trigger)) {
      closePopup(false);
    }
  }

  function clearAbortedReadState() {
    localState.abortController?.abort();
    const hadBusyRead = localState.revalidating || localState.loading;
    localState.revalidating = false;
    localState.loading = false;
    localState.requestToken += 1;
    bumpHotCacheEpoch();
    if (hadBusyRead && !localState.disposed) renderHeaderAndFooter();
  }

  function enqueueMutation(task) {
    // upsert / import / delete / sync 涉及仓库或多实例结构性同步，独占等待全部在途开关完成再执行。
    return mutationScheduler.enqueueExclusive(() => {
      clearAbortedReadState();
      return task();
    });
  }

  function enqueueInstanceToggle(instanceId, task) {
    return mutationScheduler.enqueueInstance(instanceId, () => {
      clearAbortedReadState();
      return task();
    });
  }

  function enqueueBatchToggle(instanceIds, task) {
    return mutationScheduler.enqueueBatch(instanceIds, () => {
      clearAbortedReadState();
      return task();
    });
  }

  const syncCompactHeader = () => {
    if (localState.disposed) return;
    const next = detectCompactHeader();
    if (next !== localState.compactHeader) {
      localState.compactHeader = next;
      if (localState.visible) renderBody();
    } else {
      syncTableShadows?.();
    }
  };
  const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => syncCompactHeader()) : null;
  resizeObserver?.observe(cardHost);
  narrowMedia?.addEventListener?.("change", syncCompactHeader);

  function isRemoteMasked() {
    if (localState.snapshot) return Boolean(localState.snapshot.remoteMasked);
    return session?.capabilities?.desktopMcpManagement !== true && session?.transport === "remote";
  }

  function isReadOnlyMode() {
    if (!getConnected() || !session || session.readOnly) return true;
    return Boolean(localState.snapshot?.readOnly);
  }

  function canDesktopManage() {
    if (isReadOnlyMode() || isRemoteMasked()) return false;
    if (localState.snapshot) return Boolean(localState.snapshot.desktopManagement);
    return session?.capabilities?.desktopMcpManagement === true;
  }

  function currentInstances() {
    return Array.isArray(localState.snapshot?.instances) ? localState.snapshot.instances : [];
  }

  function currentServers() {
    return Array.isArray(localState.snapshot?.servers) ? localState.snapshot.servers : [];
  }

  function currentDiscovered() {
    return Array.isArray(localState.snapshot?.discovered) ? localState.snapshot.discovered : [];
  }

  function expectedInstanceRevisions() {
    const out = {};
    for (const inst of currentInstances()) {
      if (inst.available && inst.revision) out[inst.id] = inst.revision;
    }
    return out;
  }

  function renderHeaderAndFooter() {
    const remote = isRemoteMasked();
    const readOnly = isReadOnlyMode();
    const conflict = localState.conflictPending;
    const hasError = Boolean(localState.error) && !localState.snapshot;
    const loadingInitial = localState.loading && !localState.snapshot;

    importBtn.hidden = remote;
    addBtn.hidden = remote;
    const writeBlocked = readOnly || conflict || loadingInitial || hasError;
    importBtn.disabled = writeBlocked;
    addBtn.disabled = writeBlocked;
    importBtn.title = readOnly ? "只读访问无法导入配置" : conflict ? "外部配置文件已变化，请先点击底部「重新读取」核对" : "";
    addBtn.title = readOnly ? "只读访问无法添加 MCP" : conflict ? "外部配置文件已变化，请先点击底部「重新读取」核对" : "";

    const discovered = currentDiscovered();
    const showImportDot = !remote && !loadingInitial && !hasError && discovered.length > 0;
    importDot.hidden = !showImportDot;
    if (showImportDot) {
      importDot.textContent = String(discovered.length);
      importDot.setAttribute("aria-label", `发现 ${discovered.length} 个未纳管的 MCP`);
    }

    // 标题行固定槽静态徽章（0px 纵向位移）
    titleBadge.removeAttribute("data-tip-title");
    titleBadge.removeAttribute("data-tip-text");
    if (readOnly) {
      titleBadge.hidden = false;
      titleBadge.textContent = "只读";
      setBadgeVariant(titleBadge, { variant: "warning", size: "sm", className: "mcp-title-badge" });
      titleBadge.setAttribute("data-tip-title", "只读访问");
      titleBadge.setAttribute("data-tip-text", "当前仅可查看各实例同步状态，无法新增、编辑或切换开关。");
    } else if (conflict) {
      titleBadge.hidden = false;
      titleBadge.textContent = "配置冲突";
      setBadgeVariant(titleBadge, { variant: "warning", size: "sm", className: "mcp-title-badge" });
      titleBadge.setAttribute("data-tip-title", "外部配置文件已变化");
      titleBadge.setAttribute("data-tip-text", localState.conflictMessage || "原生配置文件已在外部修改，请点击底部「重新读取」核对。");
    } else if (remote) {
      titleBadge.hidden = false;
      titleBadge.textContent = "远程脱敏";
      setBadgeVariant(titleBadge, { variant: "neutral", size: "sm", className: "mcp-title-badge" });
      titleBadge.setAttribute("data-tip-title", "远程脱敏视图");
      titleBadge.setAttribute("data-tip-text", "远程访问不传输命令、地址、环境变量与 Header，仅允许切换已纳管实例开关。");
    } else {
      titleBadge.hidden = true;
    }

    subtitleEl.textContent = remote
      ? "远程访问仅展示名称与实例开关，不传输命令、地址与凭据；编辑请在本机完成。"
      : "统一管理已接入实例的 MCP 服务，勾选对应实例即同步写入用户级配置。";

    // 工具栏状态
    const servers = currentServers();
    const instances = currentInstances();
    const allCount = loadingInitial || hasError ? 0 : servers.length;
    const enabledCount = loadingInitial || hasError ? 0 : servers.filter(s => enabledCountForServer(s, instances) > 0).length;
    const disabledCount = allCount - enabledCount;
    if (filterCountNodes.all) filterCountNodes.all.textContent = String(allCount);
    if (filterCountNodes.enabled) filterCountNodes.enabled.textContent = String(enabledCount);
    if (filterCountNodes.disabled) filterCountNodes.disabled.textContent = String(disabledCount);
    filterSeg.setValue(localState.filter);
    const controlsDisabled = loadingInitial || hasError;
    searchHandle.input.disabled = controlsDisabled;
    searchHandle.input.placeholder = remote ? "搜索 MCP 名称或传输类型" : "搜索名称、命令或地址";
    filterSeg.setDisabled(controlsDisabled);

    cardHost.classList.toggle("is-revalidating", localState.revalidating && Boolean(localState.snapshot));
    setButtonLoading(reloadBtn, localState.loading || localState.revalidating, { busyLabel: "正在读取" });

    // 底部既有状态槽（0 位移承载冲突 / 未导入发现 / 只读 / 常态说明）
    footerStatus.replaceChildren();
    if (loadingInitial) return;
    if (conflict) {
      const wrap = element("span", "mcp-footer-status-inline is-warning");
      wrap.append(
        icon("warning"),
        element("span", "", localState.conflictMessage || "实例原生配置文件已在外部变化，已暂停写入，请点击右侧「重新读取」核对。"),
      );
      footerStatus.append(wrap);
    } else if (showImportDot) {
      const wrap = element("span", "mcp-footer-status-inline is-info");
      wrap.append(
        icon("info"),
        element("span", "", `在各实例原生配置中发现 ${discovered.length} 个未纳管的 MCP，点击右上角「从实例导入」查看。`),
      );
      footerStatus.append(wrap);
    } else if (readOnly) {
      const wrap = element("span", "mcp-footer-status-inline is-warning");
      wrap.append(icon("lock"), element("span", "", "当前为只读访问，仅可查看各实例开关状态，无法修改同步配置。"));
      footerStatus.append(wrap);
    } else {
      footerStatus.textContent = "同步写入已勾选实例的用户级配置，新会话生效；项目、插件与组织策略仍由原生 CLI 管理。";
    }
  }

  function renderSkeleton() {
    const instances = currentInstances().length
      ? currentInstances()
      : [
          { id: "codex:local", name: "Codex", isWsl: false, distribution: "" },
          { id: "claude:local", name: "Claude", isWsl: false, distribution: "" },
          { id: "antigravity:local", name: "Antigravity", isWsl: false, distribution: "" },
        ];
    const iconOnly = isIconOnlyHeader(instances, { compact: localState.compactHeader });
    const showActionsCol = !isRemoteMasked();
    const groups = groupInstancesByEnv(instances);
    const groupStarts = new Set(groups.slice(1).map(g => g.items[0].id));
    const actionsWidth = showActionsCol ? 88 : 0;
    const minWidth = 240 + instances.reduce((sum, inst) => sum + instanceColumnWidth(inst, iconOnly), 0) + actionsWidth;

    const scroller = element("div", "mcp-table-scroll");
    scroller.setAttribute("aria-hidden", "true");
    const table = element("table", "mcp-table");
    table.style.minWidth = `${minWidth}px`;

    const colgroup = document.createElement("colgroup");
    const nameCol = document.createElement("col");
    nameCol.style.width = "auto";
    colgroup.append(nameCol);
    for (const inst of instances) {
      const c = document.createElement("col");
      c.style.width = `${instanceColumnWidth(inst, iconOnly)}px`;
      colgroup.append(c);
    }
    if (showActionsCol) {
      const ac = document.createElement("col");
      ac.style.width = `${actionsWidth}px`;
      colgroup.append(ac);
    }

    // 骨架屏复用完全相同的方案 B+ 双层 48px 表头，确保加载完成后 0px 跳动
    const thead = document.createElement("thead");
    const row1 = document.createElement("tr");
    const thName = element("th", "mcp-col-name is-sticky-left");
    thName.rowSpan = 2;
    const skName = element("span", "ui-skel");
    skName.style.cssText = "width:32px;height:12px";
    thName.append(skName);
    row1.append(thName);

    groups.forEach((g, gi) => {
      const th = element("th", `mcp-col-group${gi > 0 ? " mcp-group-start" : ""}`);
      th.colSpan = g.items.length;
      const bar = element("span", "ui-skel");
      bar.style.cssText = "display:block;width:100%;height:16px;border-radius:4px";
      th.append(bar);
      row1.append(th);
    });

    if (showActionsCol) {
      const thAct = element("th", "mcp-col-actions is-sticky-right");
      thAct.rowSpan = 2;
      const skAct = element("span", "ui-skel");
      skAct.style.cssText = "width:32px;height:12px";
      thAct.append(skAct);
      row1.append(thAct);
    }

    const row2 = document.createElement("tr");
    for (const inst of instances) {
      const th = element("th", `mcp-col-inst${groupStarts.has(inst.id) ? " mcp-group-start" : ""}`);
      const head = element("div", `mcp-inst-head${iconOnly ? " is-icon-only" : ""}`);
      const skIco = element("span", "ui-skel");
      skIco.style.cssText = "width:16px;height:16px";
      head.append(skIco);
      if (!iconOnly) {
        const skTxt = element("span", "ui-skel");
        skTxt.style.cssText = `width:${String(inst.name || "").length >= 9 ? 62 : 40}px;height:12px`;
        head.append(skTxt);
      }
      const skCnt = element("span", "ui-skel");
      skCnt.style.cssText = `width:${iconOnly ? 12 : 18}px;height:${iconOnly ? 12 : 16}px;border-radius:999px`;
      head.append(skCnt);
      th.append(head);
      row2.append(th);
    }
    thead.append(row1, row2);

    const tbody = document.createElement("tbody");
    for (const width of [148, 176, 124, 162, 138]) {
      const tr = element("tr", "mcp-skel-row");
      const tdName = element("td", "mcp-cell-name is-sticky-left");
      const line1 = element("div", "mcp-skel-line");
      const sDot = element("span", "ui-skel");
      sDot.style.cssText = "width:6px;height:6px;border-radius:50%";
      const sTitle = element("span", "ui-skel");
      sTitle.style.cssText = `width:${width}px;height:14px`;
      const sTag = element("span", "ui-skel");
      sTag.style.cssText = "width:38px;height:18px";
      line1.append(sDot, sTitle, sTag);
      const line2 = element("div", "mcp-skel-sub");
      const sSub = element("span", "ui-skel");
      sSub.style.cssText = `width:${width + 64}px;height:12px`;
      line2.append(sSub);
      tdName.append(line1, line2);
      tr.append(tdName);

      for (const inst of instances) {
        const td = element("td", `mcp-cell-toggle${groupStarts.has(inst.id) ? " mcp-group-start" : ""}`);
        const sBox = element("span", "ui-skel");
        sBox.style.cssText = "width:16px;height:16px;border-radius:4px";
        td.append(sBox);
        tr.append(td);
      }
      if (showActionsCol) {
        const tdAct = element("td", "mcp-cell-actions is-sticky-right");
        const actWrap = element("div", "mcp-row-actions");
        for (let i = 0; i < 2; i += 1) {
          const sBtn = element("span", "ui-skel");
          sBtn.style.cssText = "width:28px;height:28px;border-radius:8px";
          actWrap.append(sBtn);
        }
        tdAct.append(actWrap);
        tr.append(tdAct);
      }
      tbody.append(tr);
    }

    table.append(colgroup, thead, tbody);
    scroller.append(table);

    const mobileList = element("div", "mcp-mobile-list");
    mobileList.setAttribute("aria-hidden", "true");
    for (const width of [132, 160, 120]) {
      const card = element("div", "mcp-mobile-item");
      const s1 = element("span", "ui-skel");
      s1.style.cssText = `display:block;width:${width}px;height:14px`;
      const s2 = element("span", "ui-skel");
      s2.style.cssText = `display:block;width:${width + 56}px;height:12px;margin-top:6px`;
      const pills = element("div", "mcp-mobile-pills");
      for (const pw of [82, 82, 96]) {
        const sp = element("span", "ui-skel");
        sp.style.cssText = `width:${pw}px;height:32px;border-radius:8px`;
        pills.append(sp);
      }
      card.append(s1, s2, pills);
      mobileList.append(card);
    }

    cardBody.replaceChildren(scroller, mobileList);
  }

  function renderMatrix(list, { prevScrollLeft = 0 } = {}) {
    const instances = currentInstances();
    const allServers = currentServers();
    const iconOnly = isIconOnlyHeader(instances, { compact: localState.compactHeader });
    const remote = isRemoteMasked();
    const readOnly = isReadOnlyMode();
    const showActionsCol = !remote;
    const groups = groupInstancesByEnv(instances);
    const groupStarts = new Set(groups.slice(1).map(g => g.items[0].id));
    const actionsWidth = showActionsCol ? 88 : 0;
    const minWidth = 240 + instances.reduce((sum, inst) => sum + instanceColumnWidth(inst, iconOnly), 0) + actionsWidth;

    const scroller = element("div", "mcp-table-scroll");
    const table = element("table", "mcp-table");
    table.style.minWidth = `${minWidth}px`;

    const colgroup = document.createElement("colgroup");
    const nameCol = document.createElement("col");
    nameCol.style.width = "auto";
    colgroup.append(nameCol);
    for (const inst of instances) {
      const c = document.createElement("col");
      c.style.width = `${instanceColumnWidth(inst, iconOnly)}px`;
      colgroup.append(c);
    }
    if (showActionsCol) {
      const ac = document.createElement("col");
      ac.style.width = `${actionsWidth}px`;
      colgroup.append(ac);
    }

    // 方案 B+ 表头：Row 1 环境图标分组条默认常驻，Row 2 按 ≤3/≥4 自适应，总高恒定 48px
    const thead = document.createElement("thead");
    const groupRow = document.createElement("tr");
    const thName = element("th", "mcp-col-name is-sticky-left", "名称");
    thName.rowSpan = 2;
    groupRow.append(thName);

    groups.forEach((group, gi) => {
      const th = element("th", `mcp-col-group${gi > 0 ? " mcp-group-start" : ""}`);
      th.colSpan = group.items.length;
      const pill = element("span", "mcp-group-pill");
      pill.dataset.env = group.isWsl ? "wsl" : "local";
      if (group.isWsl) pill.dataset.distro = distroKey(group.distro);
      pill.setAttribute("data-tip-title", group.isWsl ? `WSL · ${group.distro}` : "Windows");
      pill.setAttribute("data-tip-text", `该环境下共 ${group.items.length} 个已接入实例`);
      pill.append(renderEnvGroupIcon(group));
      th.append(pill);
      groupRow.append(th);
    });

    if (showActionsCol) {
      const thAct = element("th", "mcp-col-actions is-sticky-right", "操作");
      thAct.rowSpan = 2;
      groupRow.append(thAct);
    }

    const instRow = document.createElement("tr");
    for (const inst of instances) {
      const count = enabledCountForInstance(inst, allServers);
      const label = instanceDisplayLabel(inst);
      const sidebarNote = inst.hiddenInSidebar ? " · 侧栏已隐藏" : "";
      const tipText = inst.available
        ? `已开启 ${count} / ${allServers.length} 个 MCP${sidebarNote}`
        : `不可同步：${inst.error || "实例离线或配置文件不可访问"}`;

      const th = element("th", `mcp-col-inst${groupStarts.has(inst.id) ? " mcp-group-start" : ""}`);
      const head = element("div", `mcp-inst-head${iconOnly ? " is-icon-only" : ""}${inst.available ? "" : " is-error"}`);
      head.setAttribute("data-tip-title", label);
      if (!remote && inst.configPath) head.setAttribute("data-tip-mono", inst.configPath);
      head.setAttribute("data-tip-text", tipText);

      const glyph = icon(inst.backend);
      head.append(glyph);
      if (!iconOnly) {
        head.append(element("span", "mcp-inst-head-name", inst.name));
      }
      const countClass = !inst.available ? " is-err" : count > 0 ? " has-active" : "";
      head.append(element("span", `mcp-inst-head-count${countClass}`, inst.available ? String(count) : "—"));
      th.append(head);
      instRow.append(th);
    }
    thead.append(groupRow, instRow);

    const describeCellTooltip = (inst, { checked }) => {
      if (!inst.available) return inst.error || "实例不可同步";
      if (localState.conflictPending) return "配置文件已在外部变化，请先重新读取核对";
      if (readOnly) return "当前为只读访问，无法修改开关";
      if (checked) {
        return remote ? "已开启 · 点击关闭同步" : `已开启 · 点击取消并从 ${inst.configPath || "原生配置"} 移除`;
      }
      return remote ? "已关闭 · 点击开启同步" : `已关闭 · 点击勾选并同步写入 ${inst.configPath || "原生配置"}`;
    };

    // 表格数据行
    const tbody = document.createElement("tbody");
    for (const server of list) {
      const activeCount = enabledCountForServer(server, instances);
      const preview = formatServerTargetPreview(server, remote);
      const isConflictRow =
        localState.conflictPending && (!localState.conflictInstanceId || Boolean(server.enabled?.[localState.conflictInstanceId]));

      const tr = element("tr", activeCount === 0 ? "is-inactive" : "");

      const tdName = element("td", "mcp-cell-name is-sticky-left");
      const mainLine = element("div", "mcp-name-main");
      // 用户要求（2026-12-07）：主列表不展示「原生差异」徽章及对应行首黄点，已开启即显示绿点，仅外部修改冲突标黄。
      const dotClass = isConflictRow ? "is-conflict" : activeCount > 0 ? "is-active" : "";
      const dot = element("span", `mcp-status-dot ${dotClass}`.trim());
      dot.setAttribute("aria-hidden", "true");
      mainLine.append(
        dot,
        element("span", "mcp-server-name", server.id),
        createBadge({ label: server.transport, variant: "neutral", size: "sm", className: "mcp-badge-mono" }),
      );
      if (activeCount === 0) {
        mainLine.append(createBadge({ label: "已关闭", variant: "neutral", size: "sm" }));
      }
      tdName.append(mainLine);
      if (preview) {
        const sub = element("div", "mcp-target-sub", preview);
        sub.setAttribute("data-tip-title", server.id);
        sub.setAttribute("data-tip-mono", preview);
        tdName.append(sub);
      }
      tr.append(tdName);

      for (const inst of instances) {
        const cellKey = `${server.id}::${inst.id}`;
        const busy = localState.busyCells.has(cellKey);
        const checked = Boolean(server.enabled?.[inst.id]);
        const disabled = readOnly || !inst.available || busy || localState.conflictPending;
        const instLabel = instanceDisplayLabel(inst);
        const tipText = describeCellTooltip(inst, { checked });

        const td = element("td", `mcp-cell-toggle${groupStarts.has(inst.id) ? " mcp-group-start" : ""}`);
        const hit = element("label", `mcp-check-hit${disabled ? " is-disabled" : ""}`);
        hit.setAttribute("data-tip-title", `${server.id} · ${instLabel}`);
        hit.setAttribute("data-tip-text", tipText);
        if (busy) {
          const spin = element("span", "mcp-cell-spinner");
          spin.setAttribute("aria-label", "正在同步");
          spin.append(icon("sessionActive"));
          hit.append(spin);
        } else {
          const focusKey = `cell:${server.id}::${inst.id}`;
          const cb = createCheckbox({
            checked,
            disabled,
            ariaLabel: `为 ${instLabel} ${checked ? "关闭" : "开启"} ${server.id}`,
            onChange: nextChecked => void handleToggleCell(server, inst, nextChecked, cb, focusKey),
          });
          cb.setAttribute("data-mcp-focus", focusKey);
          hit.append(cb);
        }
        td.append(hit);
        tr.append(td);
      }

      if (showActionsCol) {
        const tdAct = element("td", "mcp-cell-actions is-sticky-right");
        const actWrap = element("div", "mcp-row-actions");
        const editDisabled = readOnly || localState.conflictPending;
        const editWrap = element("span", "mcp-tip-wrap");
        editWrap.setAttribute(
          "data-tip-text",
          readOnly ? "只读访问无法编辑" : localState.conflictPending ? "请先重新读取核对配置" : "编辑配置",
        );
        const editBtn = button(
          "",
          `编辑 ${server.id}`,
          () => {
            openEditFlow("update", server, { trigger: editBtn });
          },
          "icon-button",
        );
        editBtn.removeAttribute("title");
        editBtn.setAttribute("data-mcp-focus", `edit:${server.id}`);
        editBtn.disabled = editDisabled;
        editBtn.append(icon("edit"));
        editWrap.append(editBtn);

        const moreBtn = button(
          "",
          `${server.id} 更多操作`,
          () => {
            openRowMenu(moreBtn, server);
          },
          "icon-button",
        );
        moreBtn.setAttribute("data-mcp-focus", `more:${server.id}`);
        moreBtn.setAttribute("aria-haspopup", "menu");
        moreBtn.setAttribute("aria-expanded", "false");
        moreBtn.append(icon("more"));
        actWrap.append(editWrap, moreBtn);
        tdAct.append(actWrap);
        tr.append(tdAct);
      }

      tbody.append(tr);
    }

    table.append(colgroup, thead, tbody);
    scroller.append(table);
    const syncShadows = () => {
      if (!scroller.isConnected) return;
      scroller.classList.toggle("is-scrolled-left", scroller.scrollLeft > 2);
      scroller.classList.toggle("is-scrolled-right", scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2);
    };
    syncTableShadows = syncShadows;
    scroller.addEventListener("scroll", syncShadows, { passive: true });

    // 移动端卡片流（<=760px 自动切换；用户特定要求：窄桌面与手机只显示图标不显示实例名称，
    // 按环境图标分组，完整实例名与状态保留在 aria-label 与悬停提示中）
    const mobileList = element("div", "mcp-mobile-list");
    for (const server of list) {
      const activeCount = enabledCountForServer(server, instances);
      const preview = formatServerTargetPreview(server, remote);
      const isConflictRow =
        localState.conflictPending && (!localState.conflictInstanceId || Boolean(server.enabled?.[localState.conflictInstanceId]));
      const card = element("div", "mcp-mobile-item");
      const head = element("div", "mcp-mobile-head");
      const info = element("div", "mcp-mobile-info");
      const mainLine = element("div", "mcp-name-main");
      const dotClass = isConflictRow ? "is-conflict" : activeCount > 0 ? "is-active" : "";
      const dot = element("span", `mcp-status-dot ${dotClass}`.trim());
      dot.setAttribute("aria-hidden", "true");
      mainLine.append(
        dot,
        element("span", "mcp-server-name", server.id),
        createBadge({ label: server.transport, variant: "neutral", size: "sm", className: "mcp-badge-mono" }),
      );
      if (activeCount === 0) {
        mainLine.append(createBadge({ label: "已关闭", variant: "neutral", size: "sm" }));
      }
      info.append(mainLine);
      if (preview) info.append(element("div", "mcp-target-sub", preview));
      head.append(info);
      if (showActionsCol) {
        const actWrap = element("div", "mcp-row-actions");
        const editWrap = element("span", "mcp-tip-wrap");
        editWrap.setAttribute(
          "data-tip-text",
          readOnly ? "只读访问无法编辑" : localState.conflictPending ? "请先重新读取核对配置" : "编辑配置",
        );
        const editBtn = button("", `编辑 ${server.id}`, () => openEditFlow("update", server, { trigger: editBtn }), "icon-button");
        editBtn.removeAttribute("title");
        editBtn.setAttribute("data-mcp-focus", `medit:${server.id}`);
        editBtn.disabled = readOnly || localState.conflictPending;
        editBtn.append(icon("edit"));
        editWrap.append(editBtn);
        const moreBtn = button("", `${server.id} 更多操作`, () => openRowMenu(moreBtn, server), "icon-button");
        moreBtn.setAttribute("data-mcp-focus", `mmore:${server.id}`);
        moreBtn.setAttribute("aria-haspopup", "menu");
        moreBtn.setAttribute("aria-expanded", "false");
        moreBtn.append(icon("more"));
        actWrap.append(editWrap, moreBtn);
        head.append(actWrap);
      }

      const pillsWrap = element("div", "mcp-mobile-pills");
      for (const group of groups) {
        const envGroup = element("div", "mcp-mobile-env-group");
        const envGlyph = element("span", "mcp-mobile-env-glyph");
        envGlyph.dataset.env = group.isWsl ? "wsl" : "local";
        if (group.isWsl) envGlyph.dataset.distro = distroKey(group.distro);
        envGlyph.setAttribute("aria-hidden", "true");
        envGlyph.setAttribute("data-tip-title", group.isWsl ? `WSL · ${group.distro}` : "Windows");
        envGlyph.append(renderEnvGroupIcon(group));
        envGroup.append(envGlyph);

        for (const inst of group.items) {
          const cellKey = `${server.id}::${inst.id}`;
          const busy = localState.busyCells.has(cellKey);
          const checked = Boolean(server.enabled?.[inst.id]);
          const disabled = readOnly || !inst.available || busy || localState.conflictPending;
          const label = instanceDisplayLabel(inst);
          const focusKey = `pill:${server.id}::${inst.id}`;
          const pillWrap = element("span", "mcp-tip-wrap");
          pillWrap.setAttribute("data-tip-title", `${server.id} · ${label}`);
          pillWrap.setAttribute("data-tip-text", describeCellTooltip(inst, { checked }));
          const pill = button(
            "",
            `${label}：${checked ? "已开启" : "已关闭"}`,
            () => {
              void handleToggleCell(server, inst, !checked, null, focusKey, pill);
            },
            "mcp-inst-pill is-icon-only",
          );
          pill.removeAttribute("title");
          pill.setAttribute("data-mcp-focus", focusKey);
          pill.setAttribute("aria-pressed", String(checked));
          pill.disabled = disabled;
          if (busy) {
            const pillSpin = element("span", "mcp-cell-spinner mcp-cell-spinner--sm");
            pillSpin.setAttribute("aria-hidden", "true");
            pillSpin.append(icon("sessionActive"));
            pill.append(pillSpin);
          } else {
            pill.append(element("span", "mcp-pill-box"));
          }
          pill.append(icon(inst.backend));
          pillWrap.append(pill);
          envGroup.append(pillWrap);
        }
        pillsWrap.append(envGroup);
      }
      card.append(head, pillsWrap);
      mobileList.append(card);
    }

    cardBody.replaceChildren(scroller, mobileList);
    if (prevScrollLeft > 0) scroller.scrollLeft = prevScrollLeft;
    requestAnimationFrame(syncShadows);
  }

  function renderBody() {
    const prevScrollLeft = cardBody.querySelector(".mcp-table-scroll")?.scrollLeft || 0;
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const activeFocusKey = activeEl && cardBody.contains(activeEl) ? activeEl.getAttribute?.("data-mcp-focus") || "" : "";
    const restoreFocusKey = activeFocusKey || (activeEl === document.body ? pendingFocusKey : "");

    closeOwnedPopup();
    tooltipHandle.close();
    syncTableShadows = null;
    renderHeaderAndFooter();
    if (localState.loading && !localState.snapshot) {
      countLabel.textContent = "";
      renderSkeleton();
      return;
    }
    if (localState.error && !localState.snapshot) {
      countLabel.textContent = "读取失败";
      const block = createStateBlock({
        kind: "error",
        iconName: "errorCircle",
        title: "无法读取统一 MCP 配置",
        description: localState.error,
        actions: [
          createButton({
            label: "重新读取",
            icon: icon("retry"),
            variant: "secondary",
            size: "sm",
            onClick: () => void loadSnapshot({ force: true, silent: false }),
          }),
        ],
      });
      cardBody.replaceChildren(block.root);
      return;
    }

    const instances = currentInstances();
    const servers = currentServers();
    if (!instances.length) {
      countLabel.textContent = "0 个实例";
      const block = createStateBlock({
        kind: "empty",
        iconName: "network",
        title: "暂无已接入的会话实例",
        description: "请先在「设置 → 会话实例」安装或接入至少一个 Codex、Claude 或 Antigravity 实例后再管理统一 MCP。",
      });
      cardBody.replaceChildren(block.root);
      return;
    }

    if (!servers.length) {
      countLabel.textContent = "0 个 MCP";
      const actions = [];
      if (canDesktopManage() && !localState.conflictPending) {
        actions.push(
          createButton({
            label: "从实例导入",
            icon: icon("download"),
            variant: "secondary",
            size: "sm",
            onClick: () => openImportFlow(importBtn),
          }),
          createButton({
            label: "添加 MCP",
            icon: icon("plus"),
            variant: "primary",
            size: "sm",
            onClick: () => openEditFlow("create", null, { trigger: addBtn }),
          }),
        );
      }
      const block = createStateBlock({
        kind: "empty",
        iconName: "network",
        title: "还没有统一纳管的 MCP 服务",
        description: isRemoteMasked()
          ? "请在 Elves 本机端导入或添加 MCP 服务，之后即可在远程端快速切换实例开关。"
          : "可以从已接入的 Codex、Claude、Antigravity 实例一键导入现有配置，或直接添加新的 MCP 服务并勾选生效实例。",
        actions,
      });
      cardBody.replaceChildren(block.root);
      return;
    }

    const list = filterMcpServers(servers, instances, {
      query: localState.query,
      filter: localState.filter,
      remoteMasked: isRemoteMasked(),
    });
    countLabel.textContent =
      localState.query || localState.filter !== "all" ? `匹配 ${list.length} / ${servers.length} 个 MCP` : `${servers.length} 个 MCP`;

    if (!list.length) {
      const block = createStateBlock({
        kind: "no-results",
        iconName: "search",
        title: "没有匹配的 MCP 服务",
        description: "当前关键词或状态筛选未匹配到结果，请修改条件或清除筛选。",
        actions: [
          createButton({
            label: "清除筛选条件",
            variant: "secondary",
            size: "sm",
            onClick: () => {
              localState.query = "";
              localState.filter = "all";
              searchHandle.input.value = "";
              searchHandle.sync();
              filterSeg.setValue("all");
              renderBody();
            },
          }),
        ],
      });
      cardBody.replaceChildren(block.root);
      return;
    }

    renderMatrix(list, { prevScrollLeft });
    if (restoreFocusKey) {
      const target = [...cardBody.querySelectorAll("[data-mcp-focus]")].find(el => el.getAttribute("data-mcp-focus") === restoreFocusKey);
      if (target && !target.disabled) {
        target.focus({ preventScroll: true });
        if (restoreFocusKey === pendingFocusKey) pendingFocusKey = "";
      }
    }
  }

  function openRowMenu(trigger, server) {
    const readOnly = isReadOnlyMode();
    const conflict = localState.conflictPending;
    const instances = currentInstances();
    // 用户要求（2026-12-10）：MCP 行级更多操作菜单与 Skills 保持一致，同时提供「在全部实例开启」与「从全部实例关闭」，
    // 仅作用于当前在线且未处于目标状态的实例，无待切换在线实例时置灰。
    const inactiveInstances = bulkToggleTargetInstances(server, instances, true);
    const activeInstances = bulkToggleTargetInstances(server, instances, false);
    const hasWsl = instances.some(i => i.isWsl);

    trigger.popupAutoWidth = true;
    trigger.popupLabel = `${server.id} 操作菜单`;
    trigger.menuOptions = [
      {
        label: "编辑配置",
        icon: "edit",
        disabled: readOnly || conflict,
        action: () => openEditFlow("update", server, { trigger }),
      },
      {
        label: "查看原生配置映射",
        icon: "code",
        action: () => {
          const modal = openMcpPreviewModal({
            serverId: server.id,
            server,
            instances,
            hasWsl,
            canSync: canDesktopManage() && !conflict,
            onSync: () => handleSyncServer(server),
            returnFocus: focusResolverForTrigger(trigger),
            onClose: () => releaseModal(modal),
            fetchPreview: (id, wsl, signal) => api("/api/settings/mcp", { action: "preview", id, wsl }, undefined, signal),
          });
          trackModal(modal);
        },
      },
      {
        label: "在全部实例开启",
        icon: "check",
        disabled: readOnly || conflict || inactiveInstances.length === 0,
        action: () => void setServerEverywhere(server, inactiveInstances, true),
      },
      {
        label: "从全部实例关闭",
        icon: "close",
        disabled: readOnly || conflict || activeInstances.length === 0,
        action: () => void setServerEverywhere(server, activeInstances, false),
      },
      {
        label: "删除 MCP",
        icon: "trash",
        danger: true,
        separatorBefore: true,
        disabled: readOnly || conflict,
        action: () => void handleDeleteServer(server),
      },
    ];
    togglePopup(trigger);
  }

  function isPauseWriteError(error, { allowPlain409 = false } = {}) {
    return (
      error?.errorCode === "revisionConflict" ||
      error?.outcomeUnknown === true ||
      error?.errorCode === "outcomeUnknown" ||
      (allowPlain409 && error?.code === 409)
    );
  }

  function markConflictFromError(error, fallbackInstanceId = "", fallbackMsg = "配置文件已在外部变化，请先重新读取核对。") {
    // 发生外部冲突或写入结果未知时立即清空模块热缓存并暂停继续写入（product-behavior.md 规范），
    // 防止关闭重开设置页在 60 秒 TTL 内继续命中已知脏快照。
    clearHotCache();
    localState.conflictPending = true;
    localState.conflictInstanceId = error?.conflictInstanceId || fallbackInstanceId;
    localState.conflictMessage = error?.message || fallbackMsg;
  }

  function focusResolverForTrigger(trigger) {
    const focusKey = trigger?.getAttribute?.("data-mcp-focus") || "";
    if (!focusKey) return trigger;
    return () => [...cardBody.querySelectorAll("[data-mcp-focus]")].find(el => el.getAttribute("data-mcp-focus") === focusKey) || trigger;
  }

  function openEditFlow(mode, server, { trigger = null } = {}) {
    if (!canDesktopManage() || localState.conflictPending) return;
    const existingIds = new Set(currentServers().map(s => s.id));
    const expectedScope = currentScopeKey();
    const modal = openMcpEditModal({
      mode,
      server,
      instances: currentInstances(),
      existingIds,
      returnFocus: focusResolverForTrigger(trigger),
      onClose: () => releaseModal(modal),
      onSave: ({ mode: saveMode, server: payloadServer, enabledInstances }) =>
        enqueueMutation(async () => {
          if (localState.disposed) return;
          if (localState.conflictPending) {
            throw new Error(localState.conflictMessage || "外部变化或结果待核对，已暂停写入，请关闭弹窗并点击「重新读取」核对");
          }
          if (currentScopeKey() !== expectedScope) {
            throw new Error("当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再保存");
          }
          try {
            const res = await api("/api/settings/mcp", {
              action: "upsert",
              mode: saveMode,
              server: payloadServer,
              enabledInstances,
              expectedRegistryRevision: localState.snapshot?.registryRevision || "",
              expectedInstanceRevisions: expectedInstanceRevisions(),
            });
            if (localState.disposed) return;
            if (currentScopeKey() !== expectedScope) {
              throw new Error("当前访问权限或会话状态已变化，请重新读取核对");
            }
            applyServerSnapshot(res);
            renderBody();
            const suffix = formatSyncReportSuffix(res.syncReport);
            notice(
              saveMode === "create" ? `已添加「${payloadServer.id}」${suffix}` : `已保存并同步「${payloadServer.id}」${suffix}`,
              Boolean(res.syncReport?.failed?.length),
            );
          } catch (error) {
            if (!localState.disposed && currentScopeKey() === expectedScope && isPauseWriteError(error)) {
              markConflictFromError(error);
              renderBody();
            }
            throw error;
          }
        }),
    });
    trackModal(modal);
  }

  function handleSyncServer(server) {
    if (!canDesktopManage() || localState.conflictPending) {
      return Promise.reject(new Error(localState.conflictMessage || "当前无法同步，请先重新读取核对"));
    }
    const expectedScope = currentScopeKey();
    return enqueueMutation(async () => {
      if (localState.disposed) return null;
      if (localState.conflictPending) {
        throw new Error(localState.conflictMessage || "外部变化或结果待核对，已暂停写入，请关闭弹窗并点击「重新读取」核对");
      }
      if (currentScopeKey() !== expectedScope) {
        throw new Error("当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再同步");
      }
      try {
        const res = await api("/api/settings/mcp", {
          action: "sync",
          id: server.id,
          expectedRegistryRevision: localState.snapshot?.registryRevision || "",
          expectedInstanceRevisions: expectedInstanceRevisions(),
        });
        if (localState.disposed) return null;
        if (currentScopeKey() !== expectedScope) {
          throw new Error("当前访问权限或会话状态已变化，请重新读取核对");
        }
        applyServerSnapshot(res);
        renderBody();
        const suffix = formatSyncReportSuffix(res.syncReport);
        const syncedCount = res.syncReport?.synced?.length || 0;
        const failedCount = res.syncReport?.failed?.length || 0;
        if (syncedCount === 0 && !failedCount && res.syncReport?.skippedOffline?.length) {
          notice(`「${server.id}」暂无在线差异实例可同步${suffix}`);
        } else {
          notice(`已将「${server.id}」统一配置同步至已开启实例${suffix}`, Boolean(failedCount));
        }
        return currentServers().find(s => s.id === server.id) || null;
      } catch (error) {
        if (!localState.disposed && currentScopeKey() === expectedScope && isPauseWriteError(error)) {
          markConflictFromError(error);
          renderBody();
        }
        throw error;
      }
    });
  }

  function openImportFlow(trigger = null) {
    if (!canDesktopManage() || localState.conflictPending) return;
    const expectedScope = currentScopeKey();
    const modal = openMcpImportModal({
      discovered: currentDiscovered(),
      instances: currentInstances(),
      returnFocus: trigger,
      onClose: () => releaseModal(modal),
      onImport: items =>
        enqueueMutation(async () => {
          if (localState.disposed) return;
          if (localState.conflictPending) {
            throw new Error(localState.conflictMessage || "外部变化或结果待核对，已暂停写入，请关闭弹窗并点击「重新读取」核对");
          }
          if (currentScopeKey() !== expectedScope) {
            throw new Error("当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再导入");
          }
          try {
            const res = await api("/api/settings/mcp", {
              action: "import",
              items,
              expectedRegistryRevision: localState.snapshot?.registryRevision || "",
              expectedInstanceRevisions: expectedInstanceRevisions(),
            });
            if (localState.disposed) return;
            if (currentScopeKey() !== expectedScope) {
              throw new Error("当前访问权限或会话状态已变化，请重新读取核对");
            }
            applyServerSnapshot(res);
            renderBody();
            const suffix = formatSyncReportSuffix(res.syncReport);
            notice(`已导入 ${res.importedCount ?? items.length} 个 MCP 服务${suffix}`, Boolean(res.syncReport?.failed?.length));
          } catch (error) {
            if (!localState.disposed && currentScopeKey() === expectedScope && isPauseWriteError(error)) {
              markConflictFromError(error);
              renderBody();
            }
            throw error;
          }
        }),
    });
    trackModal(modal);
  }

  async function handleToggleCell(server, inst, nextChecked, checkboxEl, focusKey = "", triggerEl = checkboxEl) {
    if (isReadOnlyMode() || localState.conflictPending || !inst.available) {
      if (checkboxEl) checkboxEl.checked = Boolean(server.enabled?.[inst.id]);
      return;
    }
    const cellKey = `${server.id}::${inst.id}`;
    if (localState.busyCells.has(cellKey)) return;

    // 用户要求（2026-12-07）：Windows ↔ WSL 跨系统命令由服务端自动适配，勾选 WSL 实例直接同步，不再拦截弹窗。
    if (focusKey && typeof document !== "undefined" && document.activeElement === triggerEl) {
      pendingFocusKey = focusKey;
    }
    markBusyCell(cellKey);
    renderBody();
    const expectedScope = currentScopeKey();

    // 用户要求（2026-12-10）：不同实例的开关切换并发处理，同一实例内按序衔接最新 expectedInstanceRevision。
    await enqueueInstanceToggle(inst.id, async () => {
      try {
        if (localState.disposed || currentScopeKey() !== expectedScope || localState.conflictPending) return;
        const latestInst = currentInstances().find(i => i.id === inst.id) || inst;
        const latestServer = currentServers().find(s => s.id === server.id);
        if (!latestInst.available || !latestServer) return;
        if (Boolean(latestServer.enabled?.[latestInst.id]) === Boolean(nextChecked)) return;
        const res = await api("/api/settings/mcp", {
          action: "toggle",
          id: latestServer.id,
          instanceId: latestInst.id,
          enabled: Boolean(nextChecked),
          expectedRegistryRevision: localState.snapshot?.registryRevision || "",
          expectedInstanceRevision: latestInst.revision || "",
        });
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        applyServerSnapshot(res);
        notice(
          nextChecked
            ? `已为 ${instanceDisplayLabel(latestInst)} 开启「${latestServer.id}」`
            : `已为 ${instanceDisplayLabel(latestInst)} 关闭「${latestServer.id}」`,
        );
      } catch (error) {
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        if (isPauseWriteError(error, { allowPlain409: true })) {
          markConflictFromError(
            error,
            inst.id,
            `${instanceDisplayLabel(inst)} 配置文件已在外部变化，已暂停写入，请点击右侧「重新读取」核对。`,
          );
          notice(localState.conflictMessage, true);
        } else {
          notice(error?.message || "切换 MCP 开关失败，请重试", true);
        }
      } finally {
        unmarkBusyCell(cellKey);
        if (!localState.disposed) renderBody();
      }
    });
  }

  async function setServerEverywhere(server, targetInstances, enabled) {
    if (!targetInstances.length || isReadOnlyMode() || localState.conflictPending) return;
    const expectedScope = currentScopeKey();
    const targetState = Boolean(enabled);
    const verb = targetState ? "开启" : "关闭";
    const targetIds = [...new Set(targetInstances.map(i => i.id).filter(Boolean))];
    if (!targetIds.length) return;

    // 立即点亮整行待切换实例 spinner，用户点击后即刻可见并发切换状态。
    const markedCellKeys = targetIds.map(id => `${server.id}::${id}`);
    for (const key of markedCellKeys) markBusyCell(key);
    renderBody();

    // 用户要求（2026-12-10）：「在全部实例开启 / 从全部实例关闭」走单次 toggleBatch 并发写入全部目标实例，
    // 队列仅汇合所涉实例、不阻塞无关实例操作；统一复用 extension-matrix-model.js 的 executeBatchToggle。
    await enqueueBatchToggle(targetIds, async () => {
      try {
        if (localState.disposed || currentScopeKey() !== expectedScope || localState.conflictPending) return;
        const latestServer = currentServers().find(s => s.id === server.id);
        const outcome = await executeBatchToggle({
          request: body => api("/api/settings/mcp", body),
          id: latestServer?.id || server.id,
          itemLabel: latestServer?.id || server.id,
          enabled: targetState,
          targetIds,
          latestItem: latestServer,
          latestInstances: currentInstances(),
          registryRevision: localState.snapshot?.registryRevision || "",
          unsupportedPattern: /不支持的 MCP 操作类型/,
          isPauseWriteError,
          applySnapshot: res => applyServerSnapshot(res),
          isStale: () => localState.disposed || currentScopeKey() !== expectedScope,
        });
        if (outcome.skipped || outcome.stale) return;
        if (outcome.failed.length > 0) {
          if (outcome.conflictItem) {
            markConflictFromError(outcome.conflictItem, outcome.conflictItem.conflictInstanceId || outcome.conflictItem.instanceId);
          }
          notice(outcome.errorMessage, true);
        } else if (outcome.succeeded.length > 0) {
          notice(
            targetState
              ? `已在 ${outcome.succeeded.length} 个实例开启「${latestServer.id}」`
              : `已从 ${outcome.succeeded.length} 个实例关闭「${latestServer.id}」`,
          );
        }
      } catch (error) {
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        if (isPauseWriteError(error, { allowPlain409: true })) {
          markConflictFromError(error);
        }
        notice(error?.message || `批量${verb}「${server.id}」失败，请重试`, true);
      } finally {
        for (const key of markedCellKeys) unmarkBusyCell(key);
        if (!localState.disposed) renderBody();
      }
    });
  }

  async function handleDeleteServer(server) {
    if (!canDesktopManage() || localState.conflictPending) return;
    const expectedScope = currentScopeKey();
    const activeCount = enabledCountForServer(server, currentInstances());
    const desc =
      activeCount > 0 ? `将永久删除并从 ${activeCount} 个已启用实例的配置中移除，无法撤销。` : "将永久删除此 MCP 配置，无法撤销。";
    const ok = await confirmAction(`删除 MCP「${server.id}」？`, desc, "删除", true);
    if (!ok || localState.disposed || currentScopeKey() !== expectedScope) return;

    await enqueueMutation(async () => {
      if (localState.disposed || currentScopeKey() !== expectedScope || localState.conflictPending) return;
      try {
        const res = await api("/api/settings/mcp", {
          action: "delete",
          id: server.id,
          expectedRegistryRevision: localState.snapshot?.registryRevision || "",
          expectedInstanceRevisions: expectedInstanceRevisions(),
        });
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        applyServerSnapshot(res);
        renderBody();
        notice(`已删除「${server.id}」${formatSyncReportSuffix(res.syncReport)}`, Boolean(res.syncReport?.failed?.length));
      } catch (error) {
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        if (isPauseWriteError(error, { allowPlain409: true })) {
          markConflictFromError(error);
        }
        notice(error?.message || "删除 MCP 失败，请重试", true);
        renderBody();
      }
    });
  }

  function applyServerSnapshot(snapshot, { clearConflict = false, forceSeq = false } = {}) {
    bumpHotCacheEpoch();
    localState.loading = false;
    localState.revalidating = false;
    const incomingSeq = Number(snapshot?.snapshotSeq) || 0;
    if (!forceSeq && !shouldApplySnapshotSeq(localState.snapshotSeq, incomingSeq)) {
      return;
    }
    localState.snapshot = snapshot;
    if (forceSeq) {
      localState.snapshotSeq = incomingSeq;
    } else if (incomingSeq > 0) {
      localState.snapshotSeq = incomingSeq;
    }
    localState.error = "";
    if (clearConflict) {
      localState.conflictPending = false;
      localState.conflictInstanceId = "";
      localState.conflictMessage = "";
    }
    if (!localState.conflictPending) {
      writeHotCache(snapshot);
    }
  }

  async function loadSnapshot({ force = false, silent = false } = {}) {
    if (localState.disposed) return;
    const scopeKey = currentScopeKey();
    if (!scopeKey || !getConnected()) {
      localState.loading = false;
      localState.revalidating = false;
      if (!localState.snapshot) localState.error = "当前未连接到 Harness 服务。";
      renderBody();
      return;
    }
    if (session?.capabilities?.unifiedMcp !== true) {
      localState.loading = false;
      localState.revalidating = false;
      localState.snapshot = null;
      localState.error = "当前 Harness 服务版本暂不支持跨实例统一 MCP 管理，请更新服务后重试。";
      renderBody();
      return;
    }

    const cached = !force ? readHotCache() : null;
    if (cached?.snapshot) {
      localState.snapshot = cached.snapshot;
      localState.snapshotSeq = Number(cached.snapshot?.snapshotSeq) || 0;
      localState.error = "";
      if (cached.fresh && !silent) {
        localState.loading = false;
        localState.revalidating = false;
        renderBody();
        return;
      }
    }

    localState.abortController?.abort();
    const controller = new AbortController();
    localState.abortController = controller;
    const token = ++localState.requestToken;
    const startEpoch = hotCacheEpoch;

    if (localState.snapshot) {
      localState.revalidating = true;
      localState.loading = false;
    } else {
      localState.loading = true;
      localState.revalidating = false;
      localState.error = "";
    }
    renderBody();

    try {
      const res =
        !force && inflightRead && inflightRead.scopeKey === scopeKey && inflightRead.epoch === startEpoch
          ? await awaitWithAbort(inflightRead.promise, controller.signal)
          : !force
            ? await awaitWithAbort(startOrJoinSharedRead(scopeKey, startEpoch, silent ? "background" : "foreground"), controller.signal)
            : await api("/api/settings/mcp", { action: "read", force: true }, undefined, controller.signal, {
                resourcePriority: silent ? "background" : "foreground",
              });
      if (localState.disposed || token !== localState.requestToken || startEpoch !== hotCacheEpoch || currentScopeKey() !== scopeKey)
        return;
      if (res?.ok !== true) throw new Error(res?.message || "读取统一 MCP 配置失败");
      applyServerSnapshot(res, { clearConflict: true, forceSeq: true });
    } catch (error) {
      if (error?.name === "AbortError" || localState.disposed || token !== localState.requestToken || startEpoch !== hotCacheEpoch) return;
      if (!localState.snapshot) {
        localState.error = error?.message || "读取统一 MCP 配置失败，请稍后重试。";
      } else if (!silent) {
        notice(error?.message || "重新读取统一 MCP 配置失败", true);
      }
    } finally {
      if (!localState.disposed && token === localState.requestToken) {
        localState.loading = false;
        localState.revalidating = false;
        renderBody();
      }
    }
  }

  const unsubscribeShared = subscribeSharedSettings(change => {
    if (localState.disposed) return;
    if (change?.readOnlyChanged) {
      clearHotCache();
      if (localState.visible) void loadSnapshot({ force: true, silent: true });
      else renderHeaderAndFooter();
      return;
    }
    if (change?.mcpChanged) {
      if (pendingMutations > 0 || localState.busyCells.size > 0 || localState.conflictPending) return;
      clearHotCache();
      if (localState.visible) {
        void loadSnapshot({ force: false, silent: true });
      }
    }
  });

  return {
    show() {
      localState.visible = true;
      localState.compactHeader = detectCompactHeader();
      if (localState.conflictPending && localState.snapshot) {
        // 冲突锁定时保留既有快照与禁用告警，避免切换页面后被热缓存绕过重新读取核对。
        renderBody();
        return;
      }
      const cached = readHotCache();
      if (cached?.snapshot) {
        localState.snapshot = cached.snapshot;
        localState.snapshotSeq = Number(cached.snapshot?.snapshotSeq) || 0;
        localState.error = "";
        renderBody();
        if (!cached.fresh) void loadSnapshot({ force: false, silent: true });
        return;
      }
      void loadSnapshot({ force: false, silent: false });
    },
    preload() {
      if (
        localState.disposed ||
        localState.conflictPending ||
        pendingMutations > 0 ||
        readHotCache()?.fresh ||
        localState.loading ||
        localState.revalidating
      )
        return;
      if (!getConnected() || session?.capabilities?.unifiedMcp !== true) return;
      const scopeKey = currentScopeKey();
      const startEpoch = hotCacheEpoch;
      if (inflightRead && inflightRead.scopeKey === scopeKey && inflightRead.epoch === startEpoch) return;
      void startOrJoinSharedRead(scopeKey, startEpoch, "background")
        .then(res => {
          if (!localState.disposed && startEpoch === hotCacheEpoch && res?.ok === true && currentScopeKey() === scopeKey) {
            writeHotCache(res);
          }
        })
        .catch(() => {});
    },
    hide() {
      localState.visible = false;
      pendingFocusKey = "";
      closeOwnedPopup();
      tooltipHandle.close();
    },
    dispose() {
      localState.disposed = true;
      localState.visible = false;
      pendingFocusKey = "";
      localState.abortController?.abort();
      closeOwnedPopup();
      activeModal?.close("dispose");
      activeModal = null;
      syncTableShadows = null;
      resizeObserver?.disconnect();
      narrowMedia?.removeEventListener?.("change", syncCompactHeader);
      searchHandle.dispose?.();
      unsubscribeShared?.();
      tooltipHandle.dispose();
    },
  };
}
