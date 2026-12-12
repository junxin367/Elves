// 设置 → 扩展 → Skills 跨实例统一管理独立页面（与 MCP、会话命名、权限同级，由 features/appearance/dialog.js 挂载）。
//
// 用户特定要求与规范对齐（与 MCP 统一矩阵完全一致）：
// 1. 表头采用方案 B+：≤3 实例且宽桌面时单行带名称，≥4 多实例及窄桌面（<680px / <=960px）与手机（<=760px）
//    自动只显示图标不显示名称；顶层环境图标分组条默认常驻，表头总高恒定 48px 零变化，绝不出现“本机/Ubuntu”文字；
// 2. 零位移状态承载（DESIGN.md #26/#30/#31/#31.1/#39.7）：绝不在标题与工具栏之间动态插入横幅，
//    所有状态（未导入发现角标 / 外部冲突 / 远程脱敏 / 只读）统一承载于既有固定槽位，切态 0px 挤压；
// 3. 用户要求（2026-12-07 & 2026-12-09）：唯一实体数据默认保存在 ~/.agents/skills/<id>/：
//    - 原生直读 ~/.agents/skills/ 的实例（本机 Codex、本机 Antigravity 及共享宿主机 .agents 的 WSL Antigravity）
//      均支持独立启停（分别通过 config.toml [[skills.config]] 与 skills.json 顶层 exclude），绝不锁定开关；
//    - 其余实例（本机/WSL Claude、独立 WSL Antigravity）通过目录链接接入（Windows Junction / WSL 软链），关闭仅移链不删源；
// 4. 写操作支持按实例并发调度（createInstanceMutationScheduler）：
//    - 不同实例的单格开关立即并发执行，同实例内按序衔接最新 expectedInstanceRevision 防假冲突；
//    - 「在全部实例开启 / 从全部实例关闭」走单次 toggleBatch 请求，后端按实例并发执行；
//    - upsert / import / delete 修改 ~/.agents/skills 源目录时独占互斥，写后自动失效并刷新输入区 `/` Skill 目录；
// 5. 用户要求（2026-12-10）：设置 → Skills 页按钮/勾选/保存/导入/删除操作完成后界面已有即时状态显示，
//    不再弹出正常信息通知（notice(..., false)），仅在写入/同步/读取失败或目录冲突时保留异常通知（notice(..., true)）。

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
import { refreshSkillCatalog } from "../../core/actions.js";
import { getConnected, session } from "../../core/state.js";
import { api } from "../api.js";
import { privateInputScope } from "../session/capabilities.js";
import {
  SKILL_NARROW_CONTAINER_PX,
  bulkToggleTargetInstances,
  createInstanceMutationScheduler,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForSkill,
  executeBatchToggle,
  filterSkills,
  formatSkillBytes,
  groupInstancesByEnv,
  instanceColumnWidth,
  instanceDisplayLabel,
  isIconOnlyHeader,
  nativePngIconData,
  shouldApplySnapshotSeq,
} from "./skills-header-model.js";
import { openSkillDetailModal, openSkillEditModal, openSkillImportModal } from "./skills-modals.js";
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
  const promise = api("/api/settings/skills", { action: "read", force: false }, undefined, undefined, { resourcePriority }).finally(() => {
    if (inflightRead === entry) inflightRead = null;
  });
  entry.promise = promise;
  inflightRead = entry;
  return promise;
}

function ensureModuleCacheSubscription() {
  if (moduleCacheSubscribed) return;
  moduleCacheSubscribed = true;
  // 模块级监听：即使设置弹窗已关闭，收到其他窗口的 Skills 变更、实例变更或只读态切换也立即失效模块热缓存。
  subscribeSharedSettings(change => {
    if (!change) return;
    if (change.readOnlyChanged || change.instance || (change.skillsChanged && activePendingMutations === 0)) {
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
    Boolean(session?.capabilities?.desktopSkillsManagement),
    Boolean(session?.capabilities?.unifiedSkills),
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

export function mountSkillsSettings(host) {
  ensureModuleCacheSubscription();
  const root = element("div", "mcp-settings-root skills-settings-root");
  const tooltipHandle = installRichHoverTooltip(root, { delayMs: 350 });

  // 1. 顶部标题区（与 MCP 页保持 100% 一致的视觉顺序与零位移固定槽）
  const header = element("header", "mcp-page-header");
  const heading = element("div", "mcp-page-heading");
  const titleRow = element("div", "mcp-title-row");
  const titleEl = element("h3", "appearance-panel-title", "Skills");
  const infoTrigger = element("span", "mcp-title-info");
  infoTrigger.tabIndex = 0;
  infoTrigger.setAttribute("role", "button");
  infoTrigger.setAttribute("aria-expanded", "false");
  infoTrigger.setAttribute("aria-label", "Skills 统一管理规则说明");
  infoTrigger.setAttribute("data-tip-toggle", "click");
  infoTrigger.setAttribute("data-tip-title", "单一源目录与独立启停规则");
  infoTrigger.setAttribute(
    "data-tip-text",
    "全部 Skill 唯一实体保存在 ~/.agents/skills/：原生直读该目录的实例（如本机 Codex、Antigravity 及共享该目录的 WSL Antigravity）通过各自原生配置（config.toml / skills.json）独立启停；其余实例通过软链接（Windows Junction / WSL 软链）按需启停，关闭均不删除源文件。",
  );
  infoTrigger.append(icon("info"));

  const titleBadge = createBadge({ label: "", variant: "warning", size: "sm", className: "mcp-title-badge" });
  titleBadge.hidden = true;
  titleRow.append(titleEl, infoTrigger, titleBadge);

  const subtitleEl = element(
    "p",
    "appearance-hint mcp-page-subtitle",
    "统一管理已接入实例的用户级 Skills，勾选对应实例即同步写入并立即生效。",
  );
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
    label: "添加 Skill",
    icon: icon("plus"),
    variant: "primary",
    size: "md",
    onClick: () => openEditFlow("create", null, { trigger: addBtn }),
  });
  headerActions.append(importBtn, addBtn);
  header.append(heading, headerActions);

  // 2. 筛选工具栏（240px 搜索框 + 三态分段筛选 + 右侧计数与覆盖提示，全行 36px 等高对齐）
  const toolbar = element("div", "mcp-toolbar");
  const searchHandle = createSearchInput({
    placeholder: "搜索名称、标识或说明",
    ariaLabel: "搜索 Skills",
    clearLabel: "清除 Skills 搜索",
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
    ariaLabel: "按开关状态筛选 Skills",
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
  const filterCountNodes = {};
  for (const btn of filterSeg.items) {
    const val = btn.dataset.segmentedValue;
    const countSpan = element("span", "mcp-seg-count", "0");
    btn.append(countSpan);
    filterCountNodes[val] = countSpan;
  }

  const toolbarMeta = element("div", "mcp-toolbar-meta");
  const countLabel = element("span", "mcp-count-text", "");
  const overwriteNote = element("span", "mcp-overwrite-note", "同步将覆盖实例同名目录");
  overwriteNote.setAttribute("data-tip-title", "同名覆盖提示");
  overwriteNote.setAttribute("data-tip-text", "勾选实例同步写入时，会覆盖该实例用户级 Skills 目录中同名的 Skill 目录。");
  toolbarMeta.append(countLabel, overwriteNote);
  toolbar.append(searchHandle.wrap, filterSeg.root, toolbarMeta);

  // 3. 主矩阵卡片宿主（内含 0 占高 2px 静默重读扫描线）
  const cardHost = element("div", "mcp-card-host");
  const revalidatingBar = element("div", "ui-revalidating-bar");
  revalidatingBar.setAttribute("aria-hidden", "true");
  const cardBody = element("div", "mcp-card-body");
  cardHost.append(revalidatingBar, cardBody);

  // 4. 卡片外既有底部状态与重读栏（0 位移承载状态、冲突与未导入提醒）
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
    return Boolean(narrowMedia?.matches) || (width > 0 && width < SKILL_NARROW_CONTAINER_PX);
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
    return session?.capabilities?.desktopSkillsManagement !== true && session?.transport === "remote";
  }

  function isReadOnlyMode() {
    if (!getConnected() || !session || session.readOnly) return true;
    return Boolean(localState.snapshot?.readOnly);
  }

  function canDesktopManage() {
    if (isReadOnlyMode() || isRemoteMasked()) return false;
    if (localState.snapshot) return Boolean(localState.snapshot.desktopManagement);
    return session?.capabilities?.desktopSkillsManagement === true;
  }

  function currentInstances() {
    return Array.isArray(localState.snapshot?.instances) ? localState.snapshot.instances : [];
  }

  function currentSkills() {
    return Array.isArray(localState.snapshot?.skills) ? localState.snapshot.skills : [];
  }

  function currentDiscovered() {
    return Array.isArray(localState.snapshot?.discovered) ? localState.snapshot.discovered : [];
  }

  function expectedInstanceRevisions() {
    const map = {};
    for (const inst of currentInstances()) {
      if (inst.available && inst.revision) map[inst.id] = inst.revision;
    }
    return map;
  }

  function renderHeaderAndFooter() {
    const remote = isRemoteMasked();
    const readOnly = isReadOnlyMode();
    const conflict = localState.conflictPending;
    const loadingInitial = localState.loading && !localState.snapshot;
    const hasError = Boolean(localState.error) && !localState.snapshot;

    headerActions.hidden = remote;
    overwriteNote.hidden = remote;

    const disableActions = readOnly || conflict || loadingInitial || hasError;
    importBtn.disabled = disableActions;
    addBtn.disabled = disableActions;
    importBtn.title = readOnly ? "只读访问无法导入" : conflict ? "外部 Skills 目录已变化，请先点击底部「重新读取」核对" : "";
    addBtn.title = readOnly ? "只读访问无法添加" : conflict ? "外部 Skills 目录已变化，请先点击底部「重新读取」核对" : "";

    const discovered = currentDiscovered();
    const showImportDot = !remote && !loadingInitial && !hasError && discovered.length > 0;
    importDot.hidden = !showImportDot;
    if (showImportDot) {
      importDot.textContent = String(discovered.length);
      importDot.setAttribute("aria-label", `发现 ${discovered.length} 个未纳管或存在差异的 Skill`);
    }

    titleBadge.removeAttribute("data-tip-title");
    titleBadge.removeAttribute("data-tip-text");
    if (readOnly) {
      titleBadge.hidden = false;
      titleBadge.textContent = "只读";
      setBadgeVariant(titleBadge, { variant: "warning", size: "sm", className: "mcp-title-badge" });
      titleBadge.setAttribute("data-tip-title", "只读访问");
      titleBadge.setAttribute("data-tip-text", "当前仅可查看各实例 Skills 同步状态，无法新增、编辑或切换开关。");
    } else if (conflict) {
      titleBadge.hidden = false;
      titleBadge.textContent = "目录冲突";
      setBadgeVariant(titleBadge, { variant: "warning", size: "sm", className: "mcp-title-badge" });
      titleBadge.setAttribute("data-tip-title", "外部 Skills 目录已变化");
      titleBadge.setAttribute("data-tip-text", localState.conflictMessage || "实例 Skills 目录已在外部修改，请点击底部「重新读取」核对。");
    } else if (remote) {
      titleBadge.hidden = false;
      titleBadge.textContent = "远程脱敏";
      setBadgeVariant(titleBadge, { variant: "neutral", size: "sm", className: "mcp-title-badge" });
      titleBadge.setAttribute("data-tip-title", "远程脱敏视图");
      titleBadge.setAttribute("data-tip-text", "远程访问不传输本机目录路径、SKILL.md 原文与未纳管目录，仅允许切换已纳管 Skill 开关。");
    } else {
      titleBadge.hidden = true;
    }

    subtitleEl.textContent = remote
      ? "远程访问仅展示已纳管 Skill 与实例开关，不传输本机路径与源码；编辑请在本机完成。"
      : "统一管理已接入实例的用户级 Skills，勾选对应实例即同步写入并立即生效。";

    const skills = currentSkills();
    const instances = currentInstances();
    const allCount = loadingInitial || hasError ? 0 : skills.length;
    const enabledCount = loadingInitial || hasError ? 0 : skills.filter(s => enabledCountForSkill(s, instances) > 0).length;
    const disabledCount = allCount - enabledCount;
    if (filterCountNodes.all) filterCountNodes.all.textContent = String(allCount);
    if (filterCountNodes.enabled) filterCountNodes.enabled.textContent = String(enabledCount);
    if (filterCountNodes.disabled) filterCountNodes.disabled.textContent = String(disabledCount);
    filterSeg.setValue(localState.filter);
    const controlsDisabled = loadingInitial || hasError;
    searchHandle.input.disabled = controlsDisabled;
    searchHandle.input.placeholder = "搜索名称、标识或说明";
    filterSeg.setDisabled(controlsDisabled);

    cardHost.classList.toggle("is-revalidating", localState.revalidating && Boolean(localState.snapshot));
    setButtonLoading(reloadBtn, localState.loading || localState.revalidating, { busyLabel: "正在读取" });

    footerStatus.replaceChildren();
    if (loadingInitial) return;
    if (conflict) {
      const wrap = element("span", "mcp-footer-status-inline is-warning");
      wrap.append(
        icon("warning"),
        element("span", "", localState.conflictMessage || "实例 Skills 目录已在外部变化，已暂停写入，请点击右侧「重新读取」核对。"),
      );
      footerStatus.append(wrap);
    } else if (showImportDot) {
      const wrap = element("span", "mcp-footer-status-inline is-info");
      wrap.append(
        icon("info"),
        element("span", "", `在各实例用户目录中发现 ${discovered.length} 个未纳管或存在差异的 Skill，点击右上角「从实例导入」查看。`),
      );
      footerStatus.append(wrap);
    } else if (readOnly) {
      const wrap = element("span", "mcp-footer-status-inline is-warning");
      wrap.append(icon("lock"), element("span", "", "当前为只读访问，仅可查看各实例开关状态，无法修改同步配置。"));
      footerStatus.append(wrap);
    } else {
      footerStatus.textContent = "同步写入已勾选实例的用户级 Skills 目录并刷新 / 菜单；项目、插件与组织策略 Skill 仍由原生 CLI 管理。";
    }
  }

  function findFocusTarget(focusKey) {
    if (!focusKey) return null;
    return [...cardBody.querySelectorAll("[data-mcp-focus]")].find(el => el.getAttribute("data-mcp-focus") === focusKey) || null;
  }

  function resolveReturnFocus(trigger, focusKey = "") {
    return () => {
      if (focusKey) {
        const current = findFocusTarget(focusKey);
        if (current && !current.disabled) return current;
      }
      return trigger?.isConnected ? trigger : null;
    };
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
    const colName = document.createElement("col");
    colName.style.width = "auto";
    colgroup.append(colName);
    for (const inst of instances) {
      const col = document.createElement("col");
      col.style.width = `${instanceColumnWidth(inst, iconOnly)}px`;
      colgroup.append(col);
    }
    if (showActionsCol) {
      const colAct = document.createElement("col");
      colAct.style.width = `${actionsWidth}px`;
      colgroup.append(colAct);
    }

    // 骨架屏复用完全相同的方案 B+ 双层 48px 表头，确保加载完成后 0px 跳动
    const thead = document.createElement("thead");
    const groupRow = document.createElement("tr");
    const thName = element("th", "mcp-col-name is-sticky-left");
    thName.rowSpan = 2;
    const skName = element("span", "ui-skel");
    skName.style.cssText = "width:32px;height:12px";
    thName.append(skName);
    groupRow.append(thName);

    groups.forEach((g, idx) => {
      const th = element("th", `mcp-col-group${idx > 0 ? " mcp-group-start" : ""}`);
      th.colSpan = g.items.length;
      const bar = element("span", "ui-skel");
      bar.style.cssText = "display:block;width:100%;height:16px;border-radius:4px";
      th.append(bar);
      groupRow.append(th);
    });
    if (showActionsCol) {
      const thAct = element("th", "mcp-col-actions is-sticky-right");
      thAct.rowSpan = 2;
      const skAct = element("span", "ui-skel");
      skAct.style.cssText = "width:32px;height:12px";
      thAct.append(skAct);
      groupRow.append(thAct);
    }

    const instRow = document.createElement("tr");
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
      instRow.append(th);
    }
    thead.append(groupRow, instRow);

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
      sTag.style.cssText = "width:46px;height:18px";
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
      for (const pw of [52, 52, 52]) {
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
    const allSkills = currentSkills();
    const remote = isRemoteMasked();
    const readOnly = isReadOnlyMode();
    const showActionsCol = !remote;
    const iconOnly = isIconOnlyHeader(instances, { compact: localState.compactHeader });
    const groups = groupInstancesByEnv(instances);
    const groupStarts = new Set(groups.slice(1).map(g => g.items[0].id));
    const actionsWidth = showActionsCol ? 88 : 0;
    const minWidth = 240 + instances.reduce((sum, inst) => sum + instanceColumnWidth(inst, iconOnly), 0) + actionsWidth;

    const scroller = element("div", "mcp-table-scroll");
    const table = element("table", "mcp-table");
    table.style.minWidth = `${minWidth}px`;
    const colgroup = document.createElement("colgroup");
    const colName = document.createElement("col");
    colName.style.width = "auto";
    colgroup.append(colName);
    for (const inst of instances) {
      const col = document.createElement("col");
      col.style.width = `${instanceColumnWidth(inst, iconOnly)}px`;
      colgroup.append(col);
    }
    if (showActionsCol) {
      const colAct = document.createElement("col");
      colAct.style.width = `${actionsWidth}px`;
      colgroup.append(colAct);
    }

    // 方案 B+ 恒定 48px 表头（顶层环境图形分组条默认常驻，零环境文字）
    const thead = document.createElement("thead");
    const groupRow = document.createElement("tr");
    const thName = element("th", "mcp-col-name is-sticky-left", "Skill");
    thName.rowSpan = 2;
    groupRow.append(thName);

    groups.forEach((group, idx) => {
      const th = element("th", `mcp-col-group${idx > 0 ? " mcp-group-start" : ""}`);
      th.colSpan = group.items.length;
      const pill = element("span", "mcp-group-pill");
      pill.dataset.env = group.isWsl ? "wsl" : "local";
      if (group.isWsl) pill.dataset.distro = distroKey(group.distro);
      pill.setAttribute("data-tip-title", group.isWsl ? `WSL · ${group.distro}` : "Windows");
      pill.setAttribute("data-tip-text", group.items.map(i => i.name).join(" / "));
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
      const th = element("th", `mcp-col-inst${groupStarts.has(inst.id) ? " mcp-group-start" : ""}`);
      const count = enabledCountForInstance(inst, allSkills);
      const head = element("div", `mcp-inst-head${iconOnly ? " is-icon-only" : ""}${inst.available ? "" : " is-error"}`);
      head.setAttribute("data-tip-title", instanceDisplayLabel(inst));
      if (!remote && inst.skillsDirPath) head.setAttribute("data-tip-mono", inst.skillsDirPath);
      const tipLines = [];
      if (!inst.available) {
        tipLines.push(inst.error || "实例当前不可访问");
      } else if (inst.readsAgentsSkills) {
        const cfgName = inst.backend === "codex" ? "config.toml" : "skills.json";
        tipLines.push(`直读 ~/.agents/skills/ · 已开启 ${count} / ${allSkills.length} 个 Skill（经 ${cfgName} 独立启停）`);
        if (inst.hiddenInSidebar) tipLines.push("侧边栏已隐藏，仍支持独立管理开关");
      } else {
        tipLines.push(`已链接开启 ${count} / ${allSkills.length} 个 Skill`);
        if (inst.hiddenInSidebar) tipLines.push("侧边栏已隐藏，仍支持独立管理软链接");
      }
      head.setAttribute("data-tip-text", tipLines.join(" · "));

      head.append(icon(inst.backend));
      if (!iconOnly) {
        head.append(element("span", "mcp-inst-head-name", inst.name));
      }
      const cnt = element(
        "span",
        `mcp-inst-head-count${!inst.available ? " is-err" : count > 0 ? " has-active" : ""}`,
        inst.available ? String(count) : "!",
      );
      head.append(cnt);
      th.append(head);
      instRow.append(th);
    }
    thead.append(groupRow, instRow);

    const describeCellTooltip = (inst, { checked }) => {
      if (!inst.available) return inst.error || "实例不可访问";
      if (localState.conflictPending) return "Skills 目录已在外部变化，请先重新读取核对";
      if (readOnly) return "当前为只读访问，无法修改开关";
      if (inst.readsAgentsSkills) {
        const isCodex = inst.backend === "codex";
        if (checked) {
          if (remote) return "已开启 · 点击关闭";
          return isCodex
            ? "已开启（直读 ~/.agents/skills/）· 点击在 config.toml 写入禁用项（不删除源文件）"
            : "已开启（直读 ~/.agents/skills/）· 点击在 skills.json 写入 exclude 关闭（不删除源文件）";
        }
        if (remote) return "已关闭 · 点击开启";
        return isCodex ? "已关闭（config.toml 已禁用）· 点击移除禁用项并开启" : "已关闭（skills.json 已排除）· 点击移除 exclude 并开启";
      }
      const linkKind = inst.isWsl ? "WSL 软链接" : "Junction 链接";
      if (checked) {
        if (remote) return "已开启 · 点击取消链接并关闭";
        return `已开启（${linkKind}）· 点击移除 ${inst.skillsDirPath || "目标目录"} 中的链接（保留源文件）`;
      }
      return remote
        ? "已关闭 · 点击建立软链接并开启"
        : `已关闭 · 点击在 ${inst.skillsDirPath || "目标目录"} 创建指向 ~/.agents/skills 的${linkKind}`;
    };

    // 表格数据行
    const tbody = document.createElement("tbody");
    for (const skill of list) {
      const activeCount = enabledCountForSkill(skill, instances);
      const isConflictRow =
        localState.conflictPending && (!localState.conflictInstanceId || Boolean(skill.enabled?.[localState.conflictInstanceId]));

      const tr = element("tr", activeCount === 0 ? "is-inactive" : "");

      const tdName = element("td", "mcp-cell-name is-sticky-left");
      const mainLine = element("div", "mcp-name-main");
      // 用户要求（2026-12-07）：主列表不展示「原生差异」徽章及对应行首黄点，已开启即显示绿点，仅外部修改冲突标黄。
      const dotClass = isConflictRow ? "is-conflict" : activeCount > 0 ? "is-active" : "";
      const dot = element("span", `mcp-status-dot ${dotClass}`.trim());
      dot.setAttribute("aria-hidden", "true");
      mainLine.append(dot, element("span", "mcp-server-name", skill.name || skill.id));
      if (skill.name && skill.name !== skill.id) {
        const idBadge = createBadge({ label: skill.id, variant: "neutral", size: "sm", className: "mcp-badge-mono skill-id-badge" });
        idBadge.setAttribute("data-tip-title", "Skill 目录标识");
        idBadge.setAttribute("data-tip-mono", skill.id);
        mainLine.append(idBadge);
      }
      if ((skill.fileCount || 1) > 1) {
        const filesBadge = createBadge({ label: `${skill.fileCount} 文件`, variant: "neutral", size: "sm" });
        filesBadge.setAttribute("data-tip-title", `${skill.name || skill.id} 目录包`);
        filesBadge.setAttribute(
          "data-tip-text",
          `共 ${skill.fileCount} 个文件（${formatSkillBytes(skill.totalBytes || 0)}），保存在 ~/.agents/skills/ 并由各实例原生直读或软链接共享。`,
        );
        mainLine.append(filesBadge);
      }
      if (activeCount === 0) {
        mainLine.append(createBadge({ label: "已关闭", variant: "neutral", size: "sm" }));
      }
      tdName.append(mainLine);
      if (skill.description) {
        const sub = element("div", "mcp-target-sub skill-desc-sub", skill.description);
        sub.setAttribute("data-tip-title", skill.name || skill.id);
        sub.setAttribute("data-tip-text", skill.description);
        tdName.append(sub);
      }
      tr.append(tdName);

      for (const inst of instances) {
        const cellKey = `${skill.id}::${inst.id}`;
        const busy = localState.busyCells.has(cellKey);
        const checked = Boolean(skill.enabled?.[inst.id]);
        // 用户要求（2026-12-09）：即使实例直接读取 ~/.agents/skills/，也必须允许在矩阵中独立开关，不再因直读而锁定。
        const disabled = readOnly || !inst.available || busy || localState.conflictPending;
        const instLabel = instanceDisplayLabel(inst);
        const tipText = describeCellTooltip(inst, { checked });

        const td = element("td", `mcp-cell-toggle${groupStarts.has(inst.id) ? " mcp-group-start" : ""}`);
        const hit = element("label", `mcp-check-hit${disabled ? " is-disabled" : ""}`);
        hit.setAttribute("data-tip-title", `${skill.name || skill.id} · ${instLabel}`);
        hit.setAttribute("data-tip-text", tipText);
        if (busy) {
          const spin = element("span", "mcp-cell-spinner");
          spin.setAttribute("aria-label", "正在更新开关状态");
          spin.append(icon("sessionActive"));
          hit.append(spin);
        } else {
          const focusKey = `cell:${skill.id}::${inst.id}`;
          const cb = createCheckbox({
            checked,
            disabled,
            ariaLabel: `为 ${instLabel} ${checked ? "关闭" : "开启"} ${skill.name || skill.id}`,
            onChange: nextChecked => void handleToggleCell(skill, inst, nextChecked, cb, focusKey),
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
          readOnly ? "只读访问无法编辑" : localState.conflictPending ? "请先重新读取核对目录" : "编辑 Skill",
        );
        const editBtn = button(
          "",
          `编辑 ${skill.name || skill.id}`,
          () => {
            openEditFlow("update", skill, { trigger: editBtn, focusKey: `edit:${skill.id}` });
          },
          "icon-button",
        );
        editBtn.removeAttribute("title");
        editBtn.setAttribute("data-mcp-focus", `edit:${skill.id}`);
        editBtn.disabled = editDisabled;
        editBtn.append(icon("edit"));
        editWrap.append(editBtn);

        const moreBtn = button(
          "",
          `${skill.name || skill.id} 更多操作`,
          () => {
            openRowMenu(moreBtn, skill, `more:${skill.id}`);
          },
          "icon-button",
        );
        moreBtn.setAttribute("data-mcp-focus", `more:${skill.id}`);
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

    // 移动端卡片流（<=760px 自动切换；用户特定要求：窄桌面与手机只显示图标不显示实例名称）
    const mobileList = element("div", "mcp-mobile-list");
    for (const skill of list) {
      const activeCount = enabledCountForSkill(skill, instances);
      const isConflictRow =
        localState.conflictPending && (!localState.conflictInstanceId || Boolean(skill.enabled?.[localState.conflictInstanceId]));
      const card = element("div", "mcp-mobile-item");
      const head = element("div", "mcp-mobile-head");
      const info = element("div", "mcp-mobile-info");
      const mainLine = element("div", "mcp-name-main");
      const dotClass = isConflictRow ? "is-conflict" : activeCount > 0 ? "is-active" : "";
      const dot = element("span", `mcp-status-dot ${dotClass}`.trim());
      dot.setAttribute("aria-hidden", "true");
      mainLine.append(dot, element("span", "mcp-server-name", skill.name || skill.id));
      if ((skill.fileCount || 1) > 1) {
        mainLine.append(createBadge({ label: `${skill.fileCount} 文件`, variant: "neutral", size: "sm" }));
      }
      if (activeCount === 0) {
        mainLine.append(createBadge({ label: "已关闭", variant: "neutral", size: "sm" }));
      }
      info.append(mainLine);
      if (skill.description) info.append(element("div", "mcp-target-sub skill-desc-sub", skill.description));
      head.append(info);
      if (showActionsCol) {
        const actWrap = element("div", "mcp-row-actions");
        const editWrap = element("span", "mcp-tip-wrap");
        editWrap.setAttribute(
          "data-tip-text",
          readOnly ? "只读访问无法编辑" : localState.conflictPending ? "请先重新读取核对目录" : "编辑 Skill",
        );
        const editBtn = button(
          "",
          `编辑 ${skill.name || skill.id}`,
          () => openEditFlow("update", skill, { trigger: editBtn, focusKey: `medit:${skill.id}` }),
          "icon-button",
        );
        editBtn.removeAttribute("title");
        editBtn.setAttribute("data-mcp-focus", `medit:${skill.id}`);
        editBtn.disabled = readOnly || localState.conflictPending;
        editBtn.append(icon("edit"));
        editWrap.append(editBtn);
        const moreBtn = button(
          "",
          `${skill.name || skill.id} 更多操作`,
          () => openRowMenu(moreBtn, skill, `mmore:${skill.id}`),
          "icon-button",
        );
        moreBtn.setAttribute("data-mcp-focus", `mmore:${skill.id}`);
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
          const cellKey = `${skill.id}::${inst.id}`;
          const busy = localState.busyCells.has(cellKey);
          const checked = Boolean(skill.enabled?.[inst.id]);
          const disabled = readOnly || !inst.available || busy || localState.conflictPending;
          const label = instanceDisplayLabel(inst);
          const focusKey = `pill:${skill.id}::${inst.id}`;
          const pillWrap = element("span", "mcp-tip-wrap");
          pillWrap.setAttribute("data-tip-title", `${skill.name || skill.id} · ${label}`);
          pillWrap.setAttribute("data-tip-text", describeCellTooltip(inst, { checked }));
          const pill = button(
            "",
            `${label}：${checked ? "已开启" : "已关闭"}`,
            () => {
              void handleToggleCell(skill, inst, !checked, null, focusKey, pill);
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
        title: "无法读取统一 Skills 配置",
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
    const skills = currentSkills();
    if (!instances.length) {
      countLabel.textContent = "0 个 Skill";
      const block = createStateBlock({
        kind: "empty",
        // 用户要求设置里 Skills 图标统一为双层技能卡 skillCard（与左侧设置菜单及会话技能行保持一致）。
        iconName: "skillCard",
        title: "暂无可同步的会话实例",
        description: "请先在「设置 → 会话实例」确认至少已安装并就绪 Codex、Claude 或 Antigravity 实例。",
      });
      cardBody.replaceChildren(block.root);
      return;
    }

    if (!skills.length) {
      countLabel.textContent = "0 个 Skill";
      const actions = [];
      if (canDesktopManage() && !localState.conflictPending) {
        if (currentDiscovered().length > 0) {
          actions.push(
            createButton({
              label: `从实例导入（${currentDiscovered().length}）`,
              icon: icon("download"),
              variant: "primary",
              size: "sm",
              onClick: () => openImportFlow(importBtn),
            }),
          );
        }
        actions.push(
          createButton({
            label: "添加 Skill",
            icon: icon("plus"),
            variant: currentDiscovered().length > 0 ? "secondary" : "primary",
            size: "sm",
            onClick: () => openEditFlow("create", null, { trigger: addBtn }),
          }),
        );
      }
      const block = createStateBlock({
        kind: "empty",
        iconName: "skillCard",
        title: "还没有统一纳管的 Skill",
        description: isRemoteMasked()
          ? "请在 Elves 本机端导入或添加 Skill 到 ~/.agents/skills/，之后即可在远程端快速切换实例开关。"
          : "可以从已接入实例将独立目录汇入 ~/.agents/skills/，或直接新建 Skill。",
        actions,
      });
      cardBody.replaceChildren(block.root);
      return;
    }

    const list = filterSkills(skills, instances, {
      query: localState.query,
      filter: localState.filter,
    });
    countLabel.textContent =
      localState.query || localState.filter !== "all" ? `匹配 ${list.length} / ${skills.length} 个 Skill` : `${skills.length} 个 Skill`;

    if (!list.length) {
      const block = createStateBlock({
        kind: "no-results",
        iconName: "search",
        title: "没有匹配的 Skill",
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

  function openRowMenu(trigger, skill, focusKey = "") {
    const readOnly = isReadOnlyMode();
    const conflict = localState.conflictPending;
    const instances = currentInstances();
    // 用户要求（2026-12-10）：Skill 行级更多操作菜单同时提供「在全部实例开启」与「从全部实例关闭」，
    // 覆盖全部在线实例（含直读 ~/.agents/skills/ 的 Codex 与 Antigravity）；无待切换在线实例时置灰。
    const inactiveInstances = bulkToggleTargetInstances(skill, instances, true);
    const activeInstances = bulkToggleTargetInstances(skill, instances, false);

    trigger.popupAutoWidth = true;
    trigger.popupLabel = `${skill.name || skill.id} 操作菜单`;
    trigger.menuOptions = [
      {
        label: "编辑 Skill",
        icon: "edit",
        disabled: readOnly || conflict,
        action: () => openEditFlow("update", skill, { trigger, focusKey }),
      },
      {
        label: "查看 SKILL.md 与文件",
        icon: "code",
        action: () => {
          const modal = openSkillDetailModal({
            skill,
            returnFocus: resolveReturnFocus(trigger, focusKey),
            onClose: () => releaseModal(modal),
            fetchDetail: (id, signal) => api("/api/settings/skills", { action: "detail", id }, undefined, signal),
          });
          trackModal(modal);
        },
      },
      {
        label: "在全部实例开启",
        icon: "check",
        disabled: readOnly || conflict || inactiveInstances.length === 0,
        action: () => void setSkillEverywhere(skill, inactiveInstances, true),
      },
      {
        label: "从全部实例关闭",
        icon: "close",
        disabled: readOnly || conflict || activeInstances.length === 0,
        action: () => void setSkillEverywhere(skill, activeInstances, false),
      },
      {
        label: "删除 Skill",
        icon: "trash",
        danger: true,
        separatorBefore: true,
        disabled: readOnly || conflict,
        action: () => void handleDeleteSkill(skill),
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

  function markConflictFromError(error, fallbackInstanceId = "", fallbackMsg = "Skills 目录已在外部变化，请先重新读取核对。") {
    clearHotCache();
    localState.conflictPending = true;
    localState.conflictInstanceId = error?.conflictInstanceId || fallbackInstanceId;
    localState.conflictMessage = error?.message || fallbackMsg;
  }

  function notifyComposerSkillsRefreshed() {
    try {
      void Promise.resolve(refreshSkillCatalog({ reload: true })).catch(() => {});
    } catch {}
  }

  function openEditFlow(mode, skill, { trigger = null, focusKey = "" } = {}) {
    if (!canDesktopManage() || localState.conflictPending) return;
    const existingIds = new Set(currentSkills().map(s => s.id));
    const expectedScope = currentScopeKey();
    const modal = openSkillEditModal({
      mode,
      skill,
      instances: currentInstances(),
      existingIds,
      returnFocus: resolveReturnFocus(trigger, focusKey),
      fetchDetail: (id, signal) => api("/api/settings/skills", { action: "detail", id }, undefined, signal),
      onClose: () => releaseModal(modal),
      onSave: ({ mode: saveMode, skill: payloadSkill, enabledInstances }) =>
        enqueueMutation(async () => {
          if (localState.disposed) return;
          if (localState.conflictPending) {
            throw new Error(localState.conflictMessage || "外部变化或结果待核对，已暂停写入，请关闭弹窗并点击「重新读取」核对");
          }
          if (currentScopeKey() !== expectedScope) {
            throw new Error("当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再保存");
          }
          try {
            const res = await api("/api/settings/skills", {
              action: "upsert",
              mode: saveMode,
              skill: payloadSkill,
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
            notifyComposerSkillsRefreshed();
            // 用户要求（2026-12-10）：保存/添加成功后列表已有即时状态反馈，关闭正常信息通知，仅同步失败时保留异常通知。
            if (res.syncReport?.failed?.length) {
              const suffix = formatSyncReportSuffix(res.syncReport);
              notice(
                saveMode === "create"
                  ? `已添加「${payloadSkill.name || payloadSkill.id}」${suffix}`
                  : `已保存并同步「${payloadSkill.name || payloadSkill.id}」${suffix}`,
                true,
              );
            }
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

  function openImportFlow(trigger = null) {
    if (!canDesktopManage() || localState.conflictPending) return;
    const expectedScope = currentScopeKey();
    const modal = openSkillImportModal({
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
            const res = await api("/api/settings/skills", {
              action: "import",
              items,
              expectedRegistryRevision: localState.snapshot?.registryRevision || "",
            });
            if (localState.disposed) return;
            if (currentScopeKey() !== expectedScope) {
              throw new Error("当前访问权限或会话状态已变化，请重新读取核对");
            }
            applyServerSnapshot(res);
            renderBody();
            notifyComposerSkillsRefreshed();
            // 用户要求（2026-12-10）：导入成功后弹窗关闭且列表即已刷新，不再弹出正常信息通知（失败仍由弹窗错误槽与冲突状态提示）。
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

  async function handleToggleCell(skill, inst, nextChecked, checkboxEl, focusKey = "", triggerEl = checkboxEl) {
    if (isReadOnlyMode() || localState.conflictPending || !inst.available) {
      if (checkboxEl) checkboxEl.checked = Boolean(skill.enabled?.[inst.id]);
      return;
    }
    const cellKey = `${skill.id}::${inst.id}`;
    if (localState.busyCells.has(cellKey)) return;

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
        const latestSkill = currentSkills().find(s => s.id === skill.id);
        if (!latestInst.available || !latestSkill) return;
        if (Boolean(latestSkill.enabled?.[latestInst.id]) === Boolean(nextChecked)) return;
        const res = await api("/api/settings/skills", {
          action: "toggle",
          id: latestSkill.id,
          instanceId: latestInst.id,
          enabled: Boolean(nextChecked),
          expectedRegistryRevision: localState.snapshot?.registryRevision || "",
          expectedInstanceRevision: latestInst.revision || "",
        });
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        applyServerSnapshot(res);
        notifyComposerSkillsRefreshed();
        // 用户要求（2026-12-10）：勾选框/胶囊按钮切换后界面已有明确状态显示，不再弹出正常开启/关闭通知；
        // 仅在下方 catch 捕获目录冲突或切换失败时保留异常通知（notice(..., true)）。
      } catch (error) {
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        if (isPauseWriteError(error, { allowPlain409: true })) {
          markConflictFromError(
            error,
            inst.id,
            `${instanceDisplayLabel(inst)} Skills 目录已在外部变化，已暂停写入，请点击右侧「重新读取」核对。`,
          );
          notice(localState.conflictMessage, true);
        } else {
          notice(error?.message || "切换 Skill 开关失败，请重试", true);
        }
      } finally {
        unmarkBusyCell(cellKey);
        if (!localState.disposed) renderBody();
      }
    });
  }

  async function setSkillEverywhere(skill, targetInstances, enabled) {
    if (!targetInstances.length || isReadOnlyMode() || localState.conflictPending) return;
    const expectedScope = currentScopeKey();
    const targetState = Boolean(enabled);
    const verb = targetState ? "开启" : "关闭";
    const targetIds = [...new Set(targetInstances.map(i => i.id).filter(Boolean))];
    if (!targetIds.length) return;

    // 立即将本行所有待切换实例置为处理中，用户点击后即刻可见整行并发切换状态。
    const markedCellKeys = targetIds.map(id => `${skill.id}::${id}`);
    for (const key of markedCellKeys) markBusyCell(key);
    renderBody();

    // 用户要求（2026-12-10）：「在全部实例开启 / 从全部实例关闭」走单次 toggleBatch 并发写入全部目标实例，
    // 队列仅汇合所涉实例、不阻塞无关实例操作；统一复用 extension-matrix-model.js 的 executeBatchToggle。
    await enqueueBatchToggle(targetIds, async () => {
      try {
        if (localState.disposed || currentScopeKey() !== expectedScope || localState.conflictPending) return;
        const latestSkill = currentSkills().find(s => s.id === skill.id);
        const outcome = await executeBatchToggle({
          request: body => api("/api/settings/skills", body),
          id: latestSkill?.id || skill.id,
          itemLabel: latestSkill?.name || skill.name || skill.id,
          enabled: targetState,
          targetIds,
          latestItem: latestSkill,
          latestInstances: currentInstances(),
          registryRevision: localState.snapshot?.registryRevision || "",
          unsupportedPattern: /不支持的 Skills 操作类型/,
          isPauseWriteError,
          applySnapshot: res => applyServerSnapshot(res),
          isStale: () => localState.disposed || currentScopeKey() !== expectedScope,
        });
        if (outcome.skipped || outcome.stale) return;
        if (outcome.succeeded.length > 0) notifyComposerSkillsRefreshed();
        if (outcome.failed.length > 0) {
          if (outcome.conflictItem) {
            markConflictFromError(outcome.conflictItem, outcome.conflictItem.conflictInstanceId || outcome.conflictItem.instanceId);
          }
          notice(outcome.errorMessage, true);
        }
        // 用户要求（2026-12-10）：批量开启/关闭完成后矩阵勾选与计数已即时更新，不再弹出正常信息通知；中途失败仍保留上方异常通知。
      } catch (error) {
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        if (isPauseWriteError(error, { allowPlain409: true })) {
          markConflictFromError(error);
        }
        const label = skill.name || skill.id;
        notice(error?.message || `批量${verb}「${label}」失败，请重试`, true);
      } finally {
        for (const key of markedCellKeys) unmarkBusyCell(key);
        if (!localState.disposed) renderBody();
      }
    });
  }

  async function handleDeleteSkill(skill) {
    if (!canDesktopManage() || localState.conflictPending) return;
    const expectedScope = currentScopeKey();
    const activeCount = enabledCountForSkill(skill, currentInstances());
    const label = skill.name || skill.id;
    const desc = skill.isExternalLink
      ? "仅移除此 Skill 的链接与实例引用，不会删除外部原始目录。"
      : activeCount > 0
        ? "将永久删除源目录（含附带文件）并移除各实例引用，无法撤销。"
        : "将永久删除此 Skill 源目录及附带文件，无法撤销。";
    const ok = await confirmAction(`删除 Skill「${label}」？`, desc, "删除", true);
    if (!ok || localState.disposed || currentScopeKey() !== expectedScope) return;

    await enqueueMutation(async () => {
      if (localState.disposed || currentScopeKey() !== expectedScope || localState.conflictPending) return;
      try {
        const res = await api("/api/settings/skills", {
          action: "delete",
          id: skill.id,
          expectedRegistryRevision: localState.snapshot?.registryRevision || "",
          expectedInstanceRevisions: expectedInstanceRevisions(),
        });
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        applyServerSnapshot(res);
        renderBody();
        notifyComposerSkillsRefreshed();
        // 用户要求（2026-12-10）：正常删除后列表已即时移除该项，不再弹出正常信息通知；仅实例清理失败时保留异常通知。
        if (res.syncReport?.failed?.length) {
          notice(`已删除「${label}」${formatSyncReportSuffix(res.syncReport)}`, true);
        }
      } catch (error) {
        if (localState.disposed || currentScopeKey() !== expectedScope) return;
        if (isPauseWriteError(error, { allowPlain409: true })) {
          markConflictFromError(error);
        }
        notice(error?.message || "删除 Skill 失败，请重试", true);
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
    if (session?.capabilities?.unifiedSkills !== true) {
      localState.loading = false;
      localState.revalidating = false;
      localState.snapshot = null;
      localState.error = "当前 Harness 服务版本暂不支持跨实例统一 Skills 管理，请更新服务后重试。";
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
            : await api("/api/settings/skills", { action: "read", force: true }, undefined, controller.signal, {
                resourcePriority: silent ? "background" : "foreground",
              });
      if (localState.disposed || token !== localState.requestToken || startEpoch !== hotCacheEpoch || currentScopeKey() !== scopeKey)
        return;
      if (res?.ok !== true) throw new Error(res?.message || "读取统一 Skills 配置失败");
      applyServerSnapshot(res, { clearConflict: true, forceSeq: true });
    } catch (error) {
      if (error?.name === "AbortError" || localState.disposed || token !== localState.requestToken || startEpoch !== hotCacheEpoch) return;
      if (!localState.snapshot) {
        localState.error = error?.message || "读取统一 Skills 配置失败，请稍后重试。";
      } else if (!silent) {
        notice(error?.message || "重新读取统一 Skills 配置失败", true);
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
    if (change?.skillsChanged) {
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
      if (!getConnected() || session?.capabilities?.unifiedSkills !== true) return;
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
