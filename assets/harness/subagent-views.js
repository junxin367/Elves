// 子智能体列表视图（PC 右侧标签页与手机独立整页共用）。
// 只接受所属主会话身份；页面关闭、切换或隐藏只取消读取，绝不借用新会话身份，也不修改现有只读子智能体详情页。
import { createButton } from "./ui/button.js";
import { icon } from "./ui/icons.js";
import { element } from "./ui/dom.js";
import { prefersReducedMotion } from "./ui/motion.js";
import {
  MOBILE_SCREEN_ENTER_FALLBACK_MS,
  acquireWorkspaceInertLock,
  clearMobileScreenRoutes,
  enterMobileScreen,
  exitMobileScreen,
  hasTopModalOrPopup,
  releaseWorkspaceInertLock,
  trapMobileScreenTabFocus,
} from "./ui/mobile-screen.js";
import { formatDurationMs } from "./format.js";

const nonempty = value => typeof value === "string" && value.trim().length > 0;
const finiteTime = value => Number.isFinite(value) && value >= 0;

function duration(ms) {
  return formatDurationMs(Math.max(0, Number(ms) || 0), { precision: "seconds", fallback: "0s" });
}

function normalizeSnapshot(value, threadId) {
  const validItem = item => item && nonempty(item.id);
  if (
    !value ||
    value.ok !== true ||
    value.threadId !== threadId ||
    !Array.isArray(value.subagents) ||
    !value.subagents.every(validItem) ||
    (value.completedSubagents != null && (!Array.isArray(value.completedSubagents) || !value.completedSubagents.every(validItem)))
  ) {
    throw new Error("子智能体列表响应身份或内容无效");
  }
  const completedSubagents = Array.isArray(value.completedSubagents) ? [...value.completedSubagents] : [];
  return {
    ...value,
    subagents: [...value.subagents],
    completedSubagents,
    completedSubagentCount: Number.isInteger(value.completedSubagentCount) ? value.completedSubagentCount : completedSubagents.length,
  };
}

function statusPresentation(item, isCompleted, now, loadedAtMs) {
  if (isCompleted) {
    if (item.outcome === "failed") return { cls: "is-failed", text: "执行失败", dot: false };
    if (["interrupted", "cancelled", "canceled", "stopped"].includes(item.outcome)) {
      return { cls: "is-stopped", text: "已停止", dot: false };
    }
    return { cls: "is-completed", text: "已完成", dot: false };
  }
  if (item.status === "unknown") return { cls: "is-unknown", text: "状态暂不可用", dot: false };
  const elapsed = finiteTime(item.elapsedMs)
    ? item.elapsedMs + Math.max(0, now - loadedAtMs)
    : finiteTime(item.startedAtMs)
      ? Math.max(0, now - item.startedAtMs)
      : 0;
  if (item.status === "waiting") {
    return { cls: "is-waiting", text: `等待 · ${duration(elapsed)}`, dot: true };
  }
  return { cls: "is-active", text: `执行中 · ${duration(elapsed)}`, dot: true };
}

function formatSummary(activeCount, completedCount) {
  if (!activeCount && !completedCount) return "";
  return [activeCount ? `${activeCount} 执行中` : "", completedCount ? `${completedCount} 已完成` : ""].filter(Boolean).join(" · ");
}

function reconcileChildren(parent, desired) {
  if (typeof parent.insertBefore !== "function" || typeof parent.removeChild !== "function") {
    parent.replaceChildren(...desired);
    return;
  }
  const keep = new Set(desired);
  for (const child of [...parent.children]) {
    if (!keep.has(child)) parent.removeChild(child);
  }
  for (let index = 0; index < desired.length; index++) {
    const next = desired[index];
    const current = parent.children[index] || null;
    if (current !== next) parent.insertBefore(next, current);
  }
}

function makeSkeletonBox(width, height) {
  const node = element("span", "ui-skel");
  if (node.style) {
    node.style.width = width;
    node.style.height = height;
  }
  node.setAttribute("aria-hidden", "true");
  return node;
}

export function mountSubagentsView(
  host,
  { getContext, read, getCachedSnapshot, renderSubagentIcon, openSubagent, showHeading = true, onSummaryChange = null },
) {
  // 用户要求点击“xxx 完成”或新标签页“子智能体”入口后，在标签页/手机整页展示全部执行中与已完成的子智能体；
  // 条目采用紧凑单行布局，左侧为同源彩色子智能体图标与名称，右侧展示“执行中/等待/已完成/执行失败/已停止”状态。
  const threadId = getContext()?.threadId || "";
  const section = element("div", "task-view subagents-view");
  let headingStatus = null;
  let headingSummary = null;
  if (showHeading) {
    const heading = element("div", "subagents-view-heading");
    const titleWrap = element("div", "subagents-view-title-wrap");
    headingStatus = element("span", "task-heading-status");
    headingStatus.setAttribute("aria-hidden", "true");
    const headingComet = element("span", "ui-mini-spinner");
    headingComet.append(icon("sessionActive"));
    headingStatus.append(headingComet);
    titleWrap.append(element("h2", "", "子智能体"), headingStatus);
    headingSummary = element("span", "subagents-view-summary");
    heading.append(titleWrap, headingSummary);
    section.append(heading);
  }
  const note = element("p", "task-view-note muted");
  note.setAttribute("role", "status");
  note.hidden = true;
  const body = element("div", "subagents-view-body");
  section.append(note, body);
  host.append(section);

  let visible = false;
  let disposed = false;
  let controller = null;
  let pollTimer = null;
  let tickTimer = null;
  let epoch = 0;
  let inFlight = false;
  let snapshot = null;
  let loadedAtMs = 0;
  let frozenNowMs = null;
  let lastScope = null;
  let lastIdentity = null;
  let readReason = "";
  let attempted = false;

  const rowEntries = new Map();
  let activeEntries = [];
  let activeSection = null;
  let activeCountNode = null;
  let activeListNode = null;
  let completedSection = null;
  let completedCountNode = null;
  let completedListNode = null;

  // 区分“会话/授权身份”与“连接代次”：断线/重连递增 connectionVersion 时仅中止在途请求并重新核对，
  // 不得误判为会话切换而清空已展示列表或闪现骨架。
  const identity = () => {
    const c = getContext() || {};
    return JSON.stringify([c.deviceId || "", c.cacheScope || "", c.threadId || ""]);
  };
  const scope = () => {
    const c = getContext() || {};
    return JSON.stringify([c.deviceId || "", c.cacheScope || "", c.threadId || "", c.connectionVersion ?? 0]);
  };
  const ancestorHidden = () => Boolean(section.closest?.("[hidden],[inert]"));
  const owned = () => !disposed && visible && !document.hidden && !ancestorHidden() && (getContext()?.threadId || "") === threadId;

  function setHeadingSync(active) {
    headingStatus?.classList?.toggle?.("is-visible", Boolean(active));
  }

  function noteText(value) {
    const text = value || "";
    if (note.textContent !== text) note.textContent = text;
    note.hidden = !text;
  }

  function emitSummary(text, { activeCount = 0, completedCount = 0, loading = false } = {}) {
    if (headingSummary && headingSummary.textContent !== text) headingSummary.textContent = text;
    onSummaryChange?.({ text, activeCount, completedCount, loading });
  }

  function stopTicker() {
    if (tickTimer != null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function updateLiveTimes() {
    if (!activeEntries.length || frozenNowMs != null) {
      stopTicker();
      return;
    }
    const now = Date.now();
    for (const entry of activeEntries) {
      const next = statusPresentation(entry.item, false, now, loadedAtMs);
      if (entry.statusTextNode.textContent !== next.text) entry.statusTextNode.textContent = next.text;
    }
  }

  function syncTicker() {
    const c = getContext() || {};
    if (
      owned() &&
      activeEntries.length > 0 &&
      c.connected !== false &&
      c.subagentsCapabilityUnknown !== true &&
      c.subagentsPending !== true
    ) {
      if (tickTimer == null) tickTimer = setInterval(updateLiveTimes, 1000);
    } else {
      stopTicker();
    }
  }

  function clearList() {
    rowEntries.clear();
    activeEntries = [];
    activeSection = null;
    activeCountNode = null;
    activeListNode = null;
    completedSection = null;
    completedCountNode = null;
    completedListNode = null;
    stopTicker();
    body.replaceChildren();
  }

  function showSkeleton() {
    if (snapshot || body.children.length) return;
    // 遵循 DESIGN.md 第 28/101/102 条：首读无快照时展示与正式列表行严格等高的纯骨架，不显示“正在读取…”文字顶推列表。
    const list = element("div", "subagents-list subagents-skeleton-list");
    list.setAttribute("aria-hidden", "true");
    for (const width of ["62%", "48%", "70%", "54%"]) {
      const row = element("div", "subagents-skeleton-row");
      const statusBox = makeSkeletonBox("54px", "11px");
      if (statusBox.style) statusBox.style.marginInlineStart = "auto";
      row.append(makeSkeletonBox("16px", "16px"), makeSkeletonBox(width, "13px"), statusBox);
      list.append(row);
    }
    body.replaceChildren(list);
    emitSummary("", { loading: true });
  }

  function ensureSection(kind, titleLabel) {
    const isActive = kind === "active";
    let sec = isActive ? activeSection : completedSection;
    let countNode = isActive ? activeCountNode : completedCountNode;
    let listNode = isActive ? activeListNode : completedListNode;
    if (!sec) {
      sec = element("section", "subagents-section");
      sec.setAttribute("aria-label", titleLabel);
      const head = element("div", "subagents-section-head");
      countNode = element("span", "subagents-section-count", "0");
      head.append(element("span", "", titleLabel), countNode);
      listNode = element("div", "subagents-list");
      sec.append(head, listNode);
      if (isActive) {
        activeSection = sec;
        activeCountNode = countNode;
        activeListNode = listNode;
      } else {
        completedSection = sec;
        completedCountNode = countNode;
        completedListNode = listNode;
      }
    }
    return { sec, countNode, listNode };
  }

  function upsertRow(item, isCompleted, now) {
    const name = nonempty(item.name) ? item.name.trim() : "子智能体";
    const status = statusPresentation(item, isCompleted, now, loadedAtMs);
    let entry = rowEntries.get(item.id);
    if (!entry) {
      const row = element("button", "subagent-list-row");
      row.type = "button";
      row.dataset.subagentId = item.id;
      const iconSlot = element("span", "subagent-list-row-icon");
      iconSlot.setAttribute("aria-hidden", "true");
      const nameNode = element("span", "subagent-list-row-name", name);
      const statusNode = element("span", `subagent-list-row-status ${status.cls}`);
      const dotNode = element("span", "subagent-status-dot");
      dotNode.setAttribute("aria-hidden", "true");
      dotNode.hidden = !status.dot;
      const statusTextNode = element("span", "subagent-status-text", status.text);
      statusNode.append(dotNode, statusTextNode);
      row.append(iconSlot, nameNode, statusNode);
      entry = {
        id: item.id,
        item,
        iconName: null,
        row,
        iconSlot,
        nameNode,
        statusNode,
        dotNode,
        statusTextNode,
      };
      row.addEventListener("click", () => {
        if (!owned() || typeof openSubagent !== "function") return;
        openSubagent(entry.item, threadId);
      });
      rowEntries.set(item.id, entry);
    } else {
      entry.item = item;
    }

    if (entry.iconName !== (nonempty(item.name) ? item.name.trim() : "")) {
      entry.iconName = nonempty(item.name) ? item.name.trim() : "";
      // 直接传原始 item 与 session-menu.js 保持同一图标哈希种子，确保无名条目在菜单与列表配色形状一致。
      const glyph = renderSubagentIcon?.(item) || icon("subagents");
      entry.iconSlot.replaceChildren(glyph);
    }
    if (entry.nameNode.textContent !== name) entry.nameNode.textContent = name;
    if (entry.row.title !== name) entry.row.title = name;
    const nextStatusClass = `subagent-list-row-status ${status.cls}`;
    if (entry.statusNode.className !== nextStatusClass) entry.statusNode.className = nextStatusClass;
    if (entry.dotNode.hidden !== !status.dot) entry.dotNode.hidden = !status.dot;
    if (entry.statusTextNode.textContent !== status.text) entry.statusTextNode.textContent = status.text;
    const aria = `${name}，${status.text}`;
    if (entry.row.getAttribute("aria-label") !== aria) entry.row.setAttribute("aria-label", aria);
    return entry;
  }

  function mergeWithPrevious(normalized, stampMs) {
    // 遵循规范：后端部分读取失败返回 subagentsError 且空数组时，仅在既有快照实际拥有条目时保留旧快照与计时基准并标明上次结果；
    // 旧快照本身为空时不误标 subagentsStale，避免页面空主体却显示“当前显示上次结果”。
    if (
      normalized.subagentsError &&
      snapshot &&
      (snapshot.subagents.length > 0 || snapshot.completedSubagentCount > 0) &&
      !normalized.subagents.length &&
      !normalized.completedSubagentCount
    ) {
      return {
        data: {
          ...normalized,
          subagents: snapshot.subagents,
          completedSubagents: snapshot.completedSubagents,
          completedSubagentCount: snapshot.completedSubagentCount,
          subagentsStale: true,
        },
        stampMs: loadedAtMs,
      };
    }
    return { data: normalized, stampMs };
  }

  function renderSnapshot(data, stampMs, nowOverride = null) {
    snapshot = data;
    loadedAtMs = stampMs;
    const activeItems = data.subagents || [];
    const completedItems = data.completedSubagents || [];
    const completedCount = Math.max(completedItems.length, Number.isInteger(data.completedSubagentCount) ? data.completedSubagentCount : 0);
    const now = finiteTime(nowOverride) ? nowOverride : frozenNowMs != null ? frozenNowMs : Date.now();

    const statusNotes = [];
    if (readReason) statusNotes.push(readReason);
    if (data.subagentsError) {
      statusNotes.push(`子智能体读取失败${data.subagentsStale ? "，当前显示上次结果" : ""}：${data.subagentsError}`);
    } else if (data.subagentsStale) {
      statusNotes.push("当前显示上次子智能体记录，等待同步…");
    } else if (data.subagentsLoading) {
      statusNotes.push("正在读取子智能体…");
    } else if (data.subagentsComplete === false || completedCount > completedItems.length) {
      statusNotes.push("子智能体列表尚未完整，正在同步…");
    }
    noteText(statusNotes.join("\n"));

    const summary = formatSummary(activeItems.length, completedCount);
    emitSummary(summary, { activeCount: activeItems.length, completedCount, loading: false });

    if (!activeItems.length && !completedItems.length) {
      clearList();
      // 读取失败、未完整或仅有 completedSubagentCount 未返回明细时不得显示“暂无子智能体”，避免把未知态伪装为空列表。
      if (statusNotes.length || completedCount > 0) return;
      const empty = element("div", "subagents-empty");
      empty.append(
        icon("subagents"),
        element("strong", "", "暂无子智能体"),
        element("span", "", "当前会话尚未派发子智能体；主会话调用子代理后会实时显示在这里。"),
      );
      body.replaceChildren(empty);
      return;
    }

    const seenIds = new Set();
    const nextActiveRows = [];
    const nextActiveEntries = [];
    for (const item of activeItems) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      const entry = upsertRow(item, false, now);
      nextActiveRows.push(entry.row);
      nextActiveEntries.push(entry);
    }

    const nextCompletedRows = [];
    for (const item of completedItems) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      const entry = upsertRow(item, true, now);
      nextCompletedRows.push(entry.row);
    }

    for (const key of [...rowEntries.keys()]) {
      if (!seenIds.has(key)) rowEntries.delete(key);
    }
    activeEntries = nextActiveEntries;

    const sections = [];
    if (nextActiveRows.length) {
      const { sec, countNode, listNode } = ensureSection("active", "执行中");
      const countText = String(nextActiveRows.length);
      if (countNode.textContent !== countText) countNode.textContent = countText;
      reconcileChildren(listNode, nextActiveRows);
      sections.push(sec);
    }
    if (nextCompletedRows.length) {
      const { sec, countNode, listNode } = ensureSection("completed", "已完成");
      const countText = String(nextCompletedRows.length);
      if (countNode.textContent !== countText) countNode.textContent = countText;
      reconcileChildren(listNode, nextCompletedRows);
      sections.push(sec);
    }
    reconcileChildren(body, sections);
    syncTicker();
  }

  function schedule(ms) {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (owned()) pollTimer = setTimeout(() => void refresh(), ms);
  }

  function pause() {
    ++epoch;
    controller?.abort();
    controller = null;
    inFlight = false;
    setHeadingSync(false);
    clearTimeout(pollTimer);
    pollTimer = null;
    stopTicker();
  }

  function primeFromCache() {
    if (snapshot || !threadId || typeof getCachedSnapshot !== "function") return;
    try {
      const cached = getCachedSnapshot(threadId);
      if (!cached?.data) return;
      const normalized = normalizeSnapshot(cached.data, threadId);
      renderSnapshot(normalized, finiteTime(cached.loadedAtMs) ? cached.loadedAtMs : Date.now());
    } catch {}
  }

  async function refresh() {
    if (!owned() || inFlight) return;
    clearTimeout(pollTimer);
    pollTimer = null;
    const c = getContext() || {};
    // 1) 在线且正在等待主会话 thread 读回能力时：保留既有列表不清空、不闪烁“不支持”提示。
    if (c.subagentsPending === true) return;
    // 2) 离线态优先复用同作用域既有缓存并标明离线，即使 Claude/AGY thread 尚未读回也不误报“不支持”。
    // 离线期间锁定冻结时间戳 frozenNowMs，防止切前后台或重复刷新时继续把墙钟时间叠加到已冻结耗时上。
    if (c.connected === false) {
      const hadSnapshot = Boolean(snapshot);
      primeFromCache();
      if (snapshot && frozenNowMs == null) {
        frozenNowMs = hadSnapshot ? Date.now() : finiteTime(loadedAtMs) ? loadedAtMs : Date.now();
      }
      readReason = snapshot ? "连接已断开，当前显示上次记录" : "连接已断开，子智能体状态待核对";
      if (snapshot) renderSnapshot(snapshot, loadedAtMs, frozenNowMs);
      else {
        clearList();
        noteText(readReason);
        emitSummary("", { loading: false });
      }
      stopTicker();
      return;
    }
    // 3) 主会话设置冷加载失败导致能力未知时，保留既有缓存并提示读取失败，避免卡在 pending 或误清列表。
    if (c.subagentsCapabilityUnknown === true) {
      const hadSnapshot = Boolean(snapshot);
      primeFromCache();
      if (snapshot && frozenNowMs == null) {
        frozenNowMs = hadSnapshot ? Date.now() : finiteTime(loadedAtMs) ? loadedAtMs : Date.now();
      }
      readReason = snapshot ? "会话读取失败，当前显示上次记录" : "会话读取失败，子智能体能力待核对";
      if (snapshot) renderSnapshot(snapshot, loadedAtMs, frozenNowMs);
      else {
        clearList();
        noteText(readReason);
        emitSummary("", { loading: false });
      }
      stopTicker();
      return;
    }
    if (c.subagentsEnabled === false) {
      snapshot = null;
      frozenNowMs = null;
      readReason = "";
      attempted = false;
      clearList();
      noteText("当前会话不支持子智能体");
      emitSummary("", { loading: false });
      return;
    }
    frozenNowMs = null;
    primeFromCache();
    if (!threadId || typeof read !== "function") {
      noteText("当前会话无法读取子智能体");
      return;
    }
    const seq = ++epoch;
    const identity = scope();
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    controller = abort;
    inFlight = true;
    // 仅真正首次冷读取（无快照且尚未失败过）显示等高纯骨架；失败后的后台重试保持原错误提示并点亮标题微旋转环，避免闪烁。
    if (!snapshot && !attempted) {
      noteText("");
      showSkeleton();
    } else {
      setHeadingSync(true);
      // 在途静默刷新或慢网络期间保持已有活动子智能体的 1 秒实时计时不中断。
      if (snapshot && activeEntries.length > 0) {
        updateLiveTimes();
        syncTicker();
      }
    }
    attempted = true;
    try {
      const result = await read(threadId, abort?.signal);
      if (!owned() || seq !== epoch || scope() !== identity) return;
      const normalized = normalizeSnapshot(result, threadId);
      const merged = mergeWithPrevious(normalized, Date.now());
      readReason = "";
      renderSnapshot(merged.data, merged.stampMs);
      const busy = merged.data.subagents.length > 0 || merged.data.subagentsLoading === true || merged.data.subagentsComplete === false;
      schedule(busy ? 2000 : 5000);
    } catch (error) {
      if (!owned() || seq !== epoch || abort?.signal?.aborted || error?.name === "AbortError") return;
      readReason = error?.message || "子智能体列表读取失败";
      if (snapshot) {
        renderSnapshot(snapshot, loadedAtMs);
      } else {
        clearList();
        noteText(readReason);
        emitSummary("", { loading: false });
      }
      schedule(5000);
    } finally {
      if (seq === epoch) {
        inFlight = false;
        controller = null;
        setHeadingSync(false);
      }
    }
  }

  function applySnapshot(data, stampMs = Date.now()) {
    if (disposed || !data || data.threadId !== threadId) return;
    const c = getContext() || {};
    if (
      c.subagentsPending === true ||
      c.subagentsCapabilityUnknown === true ||
      c.subagentsEnabled === false ||
      (c.threadId || "") !== threadId
    )
      return;
    const nextStamp = finiteTime(stampMs) ? stampMs : Date.now();
    // 拒绝更早时间戳的迟到推送，防止旧缓存覆写较新的实时快照。
    if (snapshot && nextStamp < loadedAtMs) return;
    try {
      const normalized = normalizeSnapshot(data, threadId);
      const merged = mergeWithPrevious(normalized, nextStamp);
      // 外部同步推入较新快照时推进代次并中止在途旧请求，避免早发的 refresh() 滞后覆写新快照。
      ++epoch;
      controller?.abort();
      controller = null;
      inFlight = false;
      setHeadingSync(false);
      clearTimeout(pollTimer);
      pollTimer = null;
      readReason = c.connected === false ? "连接已断开，当前显示上次记录" : "";
      attempted = true;
      if (c.connected === false) {
        // 已冻结期间收到同基准戳的陈旧/错误回推时保留较晚的冻结时刻，防止活跃耗时倒退。
        frozenNowMs = finiteTime(merged.stampMs)
          ? frozenNowMs != null
            ? Math.max(frozenNowMs, merged.stampMs)
            : merged.stampMs
          : (frozenNowMs ?? Date.now());
        renderSnapshot(merged.data, merged.stampMs, frozenNowMs);
      } else {
        frozenNowMs = null;
        renderSnapshot(merged.data, merged.stampMs);
      }
      if (owned() && c.connected !== false) {
        const busy = merged.data.subagents.length > 0 || merged.data.subagentsLoading === true || merged.data.subagentsComplete === false;
        schedule(busy ? 2000 : 5000);
      }
    } catch {}
  }

  function updateContext() {
    if (disposed) return;
    const c = getContext() || {};
    // 视图绑定固定主会话 threadId：若当前全局上下文处于其他会话或 H2 -> H1 popstate 捕获期过渡态，
    // 仅暂停轮询与计时，不更新 lastIdentity 也不清空本会话已渲染快照和行节点。
    if ((c.threadId || "") !== threadId) {
      pause();
      return;
    }
    const id = identity();
    const s = scope();
    const next = JSON.stringify([
      s,
      c.connected !== false,
      c.subagentsEnabled !== false,
      c.subagentsPending === true,
      c.subagentsCapabilityUnknown === true,
    ]);
    if (lastScope !== next) {
      const identityChanged = lastIdentity !== null && lastIdentity !== id;
      lastScope = next;
      pause();
      if (identityChanged) {
        snapshot = null;
        loadedAtMs = 0;
        frozenNowMs = null;
        readReason = "";
        attempted = false;
        clearList();
        noteText("");
      }
      lastIdentity = id;
      const canTick = c.connected !== false && c.subagentsCapabilityUnknown !== true && c.subagentsPending !== true;
      if (canTick) {
        frozenNowMs = null;
      } else if ((c.connected === false || c.subagentsCapabilityUnknown === true) && snapshot && frozenNowMs == null) {
        frozenNowMs = Date.now();
      }
      if (owned()) {
        if (snapshot && activeEntries.length > 0 && canTick) {
          updateLiveTimes();
          syncTicker();
        }
        if (c.subagentsPending !== true) void refresh();
      }
    } else if (
      owned() &&
      snapshot &&
      activeEntries.length > 0 &&
      c.connected !== false &&
      c.subagentsCapabilityUnknown !== true &&
      c.subagentsPending !== true
    ) {
      frozenNowMs = null;
      updateLiveTimes();
      syncTicker();
    }
  }

  function visibility() {
    pause();
    if (owned()) {
      const c = getContext() || {};
      if (
        snapshot &&
        activeEntries.length > 0 &&
        c.connected !== false &&
        c.subagentsCapabilityUnknown !== true &&
        c.subagentsPending !== true
      ) {
        updateLiveTimes();
        syncTicker();
      }
      if (c.subagentsPending !== true) void refresh();
    }
  }
  document.addEventListener("visibilitychange", visibility);
  // 独立客户端主导航切离“会话”页时会通过 workspace.hidden / workspace.inert 隐藏工作区，
  // 需参照 session-tools.js 监听祖先可见性：切走立即暂停轮询与 1 秒计时，切回后立即同步并补刷。
  let ancestorVisible = !ancestorHidden();
  const observedAncestors = new Set();
  const ancestorObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver(() => {
          const next = !ancestorHidden();
          if (next === ancestorVisible) return;
          ancestorVisible = next;
          visibility();
        })
      : null;
  function observeAncestors() {
    if (!ancestorObserver || disposed) return;
    for (let parent = section; parent; parent = parent.parentElement) {
      if (observedAncestors.has(parent)) continue;
      observedAncestors.add(parent);
      try {
        ancestorObserver.observe(parent, { attributes: true, attributeFilter: ["hidden", "inert"] });
      } catch {}
    }
    ancestorVisible = !ancestorHidden();
  }
  observeAncestors();

  return {
    open() {
      if (owned() && !inFlight) void refresh();
    },
    updateContext,
    applySnapshot,
    setVisible(nextVisible) {
      if (nextVisible === visible) return;
      visible = nextVisible;
      pause();
      if (nextVisible) {
        observeAncestors();
        lastScope = null;
        updateContext();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      pause();
      document.removeEventListener("visibilitychange", visibility);
      ancestorObserver?.disconnect();
      observedAncestors.clear();
      clearList();
      section.remove();
    },
  };
}

export function mountMobileSubagentsView(workspace, options) {
  // 手机与 Android 容器沿用整页导航：从会话菜单“xxx 完成”滑入独立列表整页；
  // 点击列表条目进入现有只读子智能体详情整页时挂起自身并释放下层 inert，
  // 详情页点返回后通过 popstate 恢复列表整页，再点返回才退回主会话并露出保持展开的原菜单。
  const parentThreadId = options.getContext?.()?.threadId || "";
  const owner = globalThis.crypto?.randomUUID?.() || `subagents-${Math.random()}`;
  const route = "elvesSubagentsView";
  const lockOwner = Symbol("mobile-subagents-view");

  const panel = element("section", "session-tools-screen subagents-mobile");
  panel.setAttribute("aria-label", "子智能体");
  const head = element("header", "session-tools-heading");
  const headingCopy = element("div", "session-tools-heading-copy");
  const titleNode = element("h1", "", "子智能体");
  const subNode = element("span", "session-tools-heading-path", "");
  subNode.hidden = true;
  headingCopy.append(titleNode, subNode);
  const backButton = createButton({
    label: "返回",
    ariaLabel: "返回会话",
    variant: "text",
    size: "md",
    className: "session-tools-back",
    onClick: back,
  });
  head.append(headingCopy, backButton);
  const body = element("div", "task-mobile-body");
  panel.append(head, body);

  let suspended = false;
  let closing = false;
  let gone = false;
  let backPending = false;
  let pendingFocusRestore = false;
  let pendingCloseRestoreFocus = false;
  let ignoringFocusIn = false;
  let suspendHideTimer = null;
  let suspendEnterNode = null;
  let suspendEnterListener = null;
  let exitHandle = null;
  const handledPopEvents = typeof WeakSet === "function" ? new WeakSet() : null;

  const findConversationNode = () =>
    [...(workspace.children || [])].find(node => node?.classList?.contains?.("conversation")) ||
    workspace.querySelector?.(":scope > .conversation") ||
    workspace.querySelector?.(".conversation") ||
    null;

  const isInertBlocked = () => Boolean(workspace.inert || panel.inert || panel.closest?.("[inert]"));
  const currentHashThreadId = () => {
    try {
      const rawHash =
        typeof location?.hash === "string" ? location.hash : typeof location?.href === "string" ? new URL(location.href).hash : "";
      return new URLSearchParams(rawHash.slice(1)).get("thread") || "";
    } catch {
      return "";
    }
  };
  const focusBackSilently = () => {
    ignoringFocusIn = true;
    try {
      backButton.focus?.({ preventScroll: true });
    } finally {
      ignoringFocusIn = false;
    }
  };
  const hasTopOverlay = () => {
    if (hasTopModalOrPopup()) return true;
    // 排除挂载在 .workspace-reader-view 或 [hidden]/[inert] 祖先内的桌面标签页（缩窄窗口后外层 dock 隐藏，内部 screen 仍保留原状）。
    const screens = document.querySelectorAll?.(".session-tools-screen:not(.subagents-mobile):not([hidden])") || [];
    for (const screen of screens) {
      if (screen !== panel && !screen.closest?.(".workspace-reader-view, [hidden], [inert]")) return true;
    }
    return false;
  };

  function lockWorkspace() {
    // 统一通过 ui/mobile-screen.js 的引用计数锁排除 .workspace-reader 并锁定同级 .main-navigation，
    // 避免窄屏打开列表后再拉宽窗口或与其他手机整页 165ms 退场交叉时回写脏 inert。
    acquireWorkspaceInertLock(workspace, lockOwner, { exclude: [panel] });
  }

  function unlockWorkspace() {
    releaseWorkspaceInertLock(lockOwner);
  }

  function restoreBackFocus() {
    if (gone || closing || suspended || isInertBlocked()) {
      if (!gone && !closing && !suspended) pendingFocusRestore = true;
      return;
    }
    pendingFocusRestore = false;
    focusBackSilently();
  }

  function cancelPendingSuspendHide() {
    if (suspendHideTimer != null) {
      clearTimeout(suspendHideTimer);
      suspendHideTimer = null;
    }
    if (suspendEnterNode && suspendEnterListener) {
      suspendEnterNode.removeEventListener?.("animationend", suspendEnterListener);
      suspendEnterNode.removeEventListener?.("animationcancel", suspendEnterListener);
    }
    suspendEnterNode = null;
    suspendEnterListener = null;
  }

  function finishSuspendHide() {
    cancelPendingSuspendHide();
    if (gone || closing || !suspended) return;
    panel.classList.remove("session-tools-visible", "subagents-mobile-suspended");
    panel.hidden = true;
  }

  function scheduleSuspendHide() {
    cancelPendingSuspendHide();
    const reducedMotion = prefersReducedMotion();
    const conversation = findConversationNode();
    // 用户要求手机端从子代理列表进入子代理详情时不得先隐藏列表露出下层主会话，且全手机端整页动效统一为 220ms：
    // 保留 z-index:200 的列表页作入场底衬（置 inert + aria-hidden 禁用交互），等待详情页（z-index:201）
    // 220ms related-session-enter 滑入结束后再隐藏（280ms 兜底覆盖首帧调度抖动，减少动效时立即隐藏）。
    // 需同步核对 style.css（.subagents-mobile-suspended 与 .workspace.related-session-view>.conversation 220ms）、
    // global-input.js、quotes/toolbar.js 与 session-menu.js 对挂起态覆盖层的排除逻辑。
    if (reducedMotion || !conversation || typeof conversation.addEventListener !== "function") {
      finishSuspendHide();
      return;
    }
    const onAnimationDone = event => {
      if (event?.target && event.target !== conversation) return;
      if (event?.animationName && event.animationName !== "related-session-enter") return;
      finishSuspendHide();
    };
    suspendEnterNode = conversation;
    suspendEnterListener = onAnimationDone;
    conversation.addEventListener("animationend", onAnimationDone);
    conversation.addEventListener("animationcancel", onAnimationDone);
    suspendHideTimer = setTimeout(finishSuspendHide, MOBILE_SCREEN_ENTER_FALLBACK_MS);
  }

  function suspendForDetail({ notifyOverlay = false } = {}) {
    if (gone || closing || suspended) return;
    suspended = true;
    pendingFocusRestore = false;
    view.setVisible(false);
    panel.inert = true;
    panel.setAttribute?.("aria-hidden", "true");
    panel.classList.add("subagents-mobile-suspended");
    unlockWorkspace();
    // 挂起进入只读详情页时仅关闭自身覆盖标记、不立即唤醒下层会话菜单，由紧随其后的详情页同步接管 covered，避免瞬间抖动。
    options.onOverlayChange?.(false, { notify: notifyOverlay });
    scheduleSuspendHide();
  }

  function resumeFromDetail() {
    if (gone || closing || !suspended) return;
    cancelPendingSuspendHide();
    suspended = false;
    // 在锁定工作区前先冲刷可能仍在 165ms 退出动画中的文件/变更/后台任务整页，避免残留层遮挡与焦点被抢。
    options.beforeResume?.();
    lockWorkspace();
    panel.classList.remove("subagents-mobile-suspended");
    panel.removeAttribute?.("aria-hidden");
    panel.inert = false;
    panel.hidden = false;
    panel.classList.add("session-tools-visible");
    options.onOverlayChange?.(true, { notify: true });
    view.setVisible(true);
    // 捕获期恢复时，随后紧接的详情退出动画（165ms）可能把 workspace.inert 置 true 踢掉焦点；
    // 先用 focusBackSilently 聚焦（避免同步派发的 focusin 误清 pendingFocusRestore），再置待补焦标记，
    // 由退出动画结束或无动画的 syncRelatedSessionLayout 回调统一消费一次。
    if (!isInertBlocked()) focusBackSilently();
    pendingFocusRestore = true;
  }

  function handleOpenSubagent(item, sourceThreadId) {
    if (gone || closing || suspended || backPending || isInertBlocked() || typeof options.openSubagent !== "function") return;
    suspendForDetail({ notifyOverlay: false });
    const restoreIfUnchanged = () => {
      const ctx = options.getContext?.() || {};
      if (!gone && !closing && suspended && ctx.threadId === parentThreadId && !ctx.relatedViewKind) {
        resumeFromDetail();
      }
    };
    try {
      Promise.resolve(options.openSubagent(item, sourceThreadId)).then(restoreIfUnchanged, restoreIfUnchanged);
    } catch {
      restoreIfUnchanged();
    }
  }

  const onPanelFocusIn = () => {
    if (!ignoringFocusIn) pendingFocusRestore = false;
  };
  panel.addEventListener?.("focusin", onPanelFocusIn);

  const view = mountSubagentsView(body, {
    ...options,
    showHeading: false,
    openSubagent: handleOpenSubagent,
    onSummaryChange({ text }) {
      subNode.textContent = text;
      subNode.hidden = !text;
    },
  });

  lockWorkspace();
  workspace.append(panel);
  enterMobileScreen(panel, { animate: true });
  const nextRouteState = clearMobileScreenRoutes(history.state);
  nextRouteState[route] = { owner, parentThreadId };
  history.pushState(nextRouteState, "", location.href);
  options.onOverlayChange?.(true, { notify: true });
  view.setVisible(true);
  backButton.focus?.({ preventScroll: true });

  function back() {
    if (gone || closing || suspended || backPending || isInertBlocked() || hasTopOverlay()) return;
    if (history.state?.[route]?.owner === owner) {
      // 同步加锁防重入：避免异步 popstate 尚未派发前快速连点返回或连按 Escape 触发多次 history.back() 穿透退出主会话。
      backPending = true;
      panel.inert = true;
      backButton.disabled = true;
      history.back();
    } else {
      close({ restoreFocus: true, animate: true });
    }
  }

  function onPopState(event) {
    if (gone || closing) return;
    const target = event.state?.[route];
    if (target?.owner === owner && target?.parentThreadId === parentThreadId) {
      if (backPending) {
        backPending = false;
        panel.inert = false;
        backButton.disabled = false;
      }
      if (suspended) {
        // 窄屏在子智能体详情 H2 拉宽到桌面后再点返回：桌面端不瞬时挂载移动端列表整页，直接清理。
        if (options.canResume?.() === false) {
          dispose({ restoreFocus: false });
          return;
        }
        resumeFromDetail();
      }
      return;
    }
    // 从列表页点浏览器“前进”回到本父会话所属只读子智能体详情（H1 -> H2）时挂起而非销毁，
    // 保证随后点“返回”仍能无缝回到原列表整页（路由键与 related-state.js 的 relatedHistoryKey 保持一致）。
    // 同时校验 URL hash 与 related.threadId 一致，并在微任务兜底：若冒泡阶段 selectThread 未能进入详情，
    // 自动恢复或销毁并解除下层 sessionMenu 覆盖，防止永久死锁。
    const related = event.state?.elvesRelatedSession;
    const hashThreadId = currentHashThreadId();
    if (
      related?.kind === "subagent" &&
      nonempty(related.threadId) &&
      hashThreadId === related.threadId &&
      (related.openedFromThreadId === parentThreadId || related.parentThreadId === parentThreadId)
    ) {
      suspendForDetail({ notifyOverlay: false });
      queueMicrotask(() => {
        if (gone || closing || !suspended) return;
        const ctx = options.getContext?.() || {};
        if (ctx.relatedViewKind === "subagent" && ctx.threadId === related.threadId) return;
        if (history.state?.[route]?.owner === owner) resumeFromDetail();
        else dispose({ restoreFocus: false });
      });
      return;
    }
    // 用户要求（2026-12-09）：从子代理列表退回主会话时统一播放 165ms（220ms 弹入的 75%，不低于 150ms）右滑退出动画；
    // 若当前处于挂起不可见态则直接同步销毁，不播多余退场动画。
    close({ restoreFocus: !suspended, animate: !suspended });
  }

  function onNativeBack(event) {
    if (gone || closing || suspended || backPending || isInertBlocked() || hasTopOverlay() || event.defaultPrevented) return;
    event.preventDefault();
    back();
  }

  function onKeyDown(event) {
    if (gone || closing || suspended || backPending || isInertBlocked() || hasTopOverlay() || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      back();
      return;
    }
    if (event.key === "Tab") {
      // 约束键盘 Tab 焦点环留在当前全屏列表页内，防止穿透到底层工作区或窄窗口独立客户端左侧主导航。
      trapMobileScreenTabFocus(panel, event);
    }
  }

  function handlePopState(event) {
    if (gone || closing) return;
    if (event && typeof event === "object" && handledPopEvents) {
      if (handledPopEvents.has(event)) return;
      handledPopEvents.add(event);
    }
    onPopState(event);
  }

  function detachListeners() {
    panel.removeEventListener?.("focusin", onPanelFocusIn);
    window.removeEventListener("popstate", handlePopState, true);
    window.removeEventListener("elves-native-back", onNativeBack);
    document.removeEventListener("keydown", onKeyDown, true);
  }

  function finalizeDispose() {
    if (gone) return;
    gone = true;
    closing = false;
    exitHandle = null;
    cancelPendingSuspendHide();
    suspended = false;
    backPending = false;
    pendingFocusRestore = false;
    detachListeners();
    view.dispose();
    panel.remove();
    unlockWorkspace();
    // 非 popstate 被动销毁（切换会话、授权变化、拉宽等）同步清除当前历史路由键，防止残留无效路由项。
    if (history.state?.[route]?.owner === owner) {
      const nextState = { ...history.state };
      delete nextState[route];
      try {
        history.replaceState(nextState, "", location.href);
      } catch {}
    }
    options.onOverlayChange?.(false, { notify: true });
    options.onClose?.({ restoreFocus: pendingCloseRestoreFocus });
  }

  function close({ restoreFocus = false, animate = false } = {}) {
    if (gone) return;
    if (closing) {
      if (!animate) {
        pendingCloseRestoreFocus = Boolean(restoreFocus);
        exitHandle?.flush?.();
      }
      return;
    }
    closing = true;
    pendingCloseRestoreFocus = Boolean(restoreFocus);
    cancelPendingSuspendHide();
    suspended = false;
    backPending = false;
    pendingFocusRestore = false;
    detachListeners();
    view.setVisible(false);
    if (!animate) {
      finalizeDispose();
      return;
    }
    exitHandle = exitMobileScreen(panel, {
      animate: true,
      remove: true,
      onFinish: finalizeDispose,
    });
  }

  function dispose({ restoreFocus = false } = {}) {
    close({ restoreFocus, animate: false });
  }

  // popstate 的事件目标即为 window（AT_TARGET 阶段按注册顺序执行，capture:true 无法反超启动时已注册的 page-lifecycle.js）；
  // 除保留独立监听器外，由 page-lifecycle.js 经 sessionTools.preparePopState(event) 在 selectThread 之前显式先调用 handlePopState 并按事件对象去重，
  // 确保 H2 -> H1 返回与 H1 -> H2 前进都在主会话切换前完成挂起/恢复（UI-008）。
  window.addEventListener("popstate", handlePopState, true);
  window.addEventListener("elves-native-back", onNativeBack);
  document.addEventListener("keydown", onKeyDown, true);

  return {
    parentThreadId,
    isSuspended: () => suspended,
    isClosing: () => closing,
    handlePopState,
    onExitTransitionFinished() {
      if (!gone && !closing && !suspended && pendingFocusRestore) restoreBackFocus();
    },
    updateContext() {
      if (!gone && !closing && !suspended) view.updateContext();
    },
    applySnapshot(data, stampMs) {
      if (!gone && !closing) view.applySnapshot(data, stampMs);
    },
    back,
    dispose,
  };
}
