import { measurementsExcludingOrigin, requestReadOverWs, requestRemote } from "../channels.js";
import {
  cacheSchema,
  detailKey,
  listResponse,
  memoryLimit,
  missingChangeMessage,
  node,
  responseBytes,
  responseVersion,
  status,
  summary,
  uiState,
  validRoot,
  validStored,
} from "./changes-protocol.js";

// 变更存储与实时同步状态机：负责多项目 5-LRU / 16 MiB 内存与 IDB 串行缓存、Read-Over-WS 传输降级，
// 以及显式 Live 轮询状态机（livePhase: "idle" | "scheduled" | "running" | "suspended" | "offline"）。
export function createChangesStore({
  workspace,
  getContext,
  onUnauthorized,
  cache,
  embedded = null,
  isAvailable = () => true,
  transport = requestRemote,
  dom,
  hooks,
}) {
  const { changesStatus, fileList, detail, fileSearch, refreshListButton, refreshDetailButton, rootLocation } = dom;

  const { clearDetailControls } = hooks;

  let contextKey = "";
  let changesEpoch = 0,
    detailEpoch = 0,
    changesController = null,
    detailController = null;
  let files = [],
    selectedFile = null,
    changesLoaded = false,
    openingChange = null;
  let project = null,
    displayedProject = null,
    detailRecord = null,
    authorized = true,
    projectSequence = 0;
  let legacyChangesUntil = 0;
  let visible = !embedded,
    online = getContext()?.connected !== false,
    suspended = false;
  // 显式 Live 轮询状态机：idle（静止）| scheduled（已排期定时器）| running（拉取中）| suspended（pagehide 挂起）| offline（断网防抖生效或离线）
  let livePhase = !online || globalThis.navigator?.onLine === false ? "offline" : "idle";
  let liveTimer = null,
    livePending = false,
    liveFresh = false,
    liveManual = false,
    liveVersion = 0;
  let liveInterval = 5000,
    watchId = "",
    deferredList = null,
    deferredDetail = null;
  let offlineStopTimer = null;

  const projects = new Map(),
    cacheReads = new Set(),
    cacheMutations = new Map();
  const controllers = new Set();

  function resolveRestPhase() {
    if (suspended) return "suspended";
    if (!online || globalThis.navigator?.onLine === false) return "offline";
    return "idle";
  }

  function liveActive() {
    return (
      !hooks.isDisposed() &&
      authorized &&
      hooks.isOpened() &&
      visible &&
      online &&
      !suspended &&
      !document.hidden &&
      globalThis.navigator?.onLine !== false &&
      isAvailable() &&
      !workspace.closest?.("[hidden],[inert]") &&
      !!project
    );
  }

  function readingSelection(host = hooks.isDetailVisible() ? detail : fileList) {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed) return false;
    if (host.contains(selection.anchorNode) || host.contains(selection.focusNode)) return true;
    try {
      return selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(host);
    } catch {
      return false;
    }
  }

  function stopLive(nextPhase = null) {
    clearTimeout(liveTimer);
    liveTimer = null;
    ++liveVersion;
    ++changesEpoch;
    ++detailEpoch;
    changesController?.abort();
    detailController?.abort();
    changesController = null;
    detailController = null;
    deferredList = null;
    deferredDetail = null;
    if (livePhase !== "running") {
      livePhase = nextPhase || resolveRestPhase();
    }
  }

  function scheduleLive(delay = 350, fresh = false, manual = false) {
    livePending = true;
    liveFresh ||= fresh;
    liveManual ||= manual;
    if (!liveActive() || livePhase === "running") {
      if (livePhase !== "running") livePhase = resolveRestPhase();
      return;
    }
    clearTimeout(liveTimer);
    livePhase = "scheduled";
    liveTimer = setTimeout(() => {
      liveTimer = null;
      if (livePhase === "scheduled") livePhase = resolveRestPhase();
      void refreshLive();
    }, delay);
  }

  function observeLive(result) {
    if (typeof result?.watchId === "string") watchId = result.watchId;
    if ([5000, 15000].includes(result?.watchIntervalMs)) liveInterval = result.watchIntervalMs;
    if (result?.watchDirty === true) livePending = true;
  }

  function livePayload(fresh = false) {
    return getContext()?.workspaceChangesLive === true ? { live: true, ...(fresh ? { fresh: true } : {}) } : {};
  }

  async function refreshLive() {
    if (!liveActive() || livePhase === "running") return;
    // 正在选中文字时保留原 DOM；选区结束后再更新，不打断复制和阅读。
    if (readingSelection()) {
      scheduleLive(liveInterval);
      return;
    }
    const version = liveVersion,
      p = project,
      fresh = liveFresh,
      manual = liveManual;
    livePending = false;
    liveFresh = false;
    liveManual = false;
    livePhase = "running";
    // 仅用户主动点击刷新时禁用刷新按钮并提示忙碌；后台 5s/15s 静默轮询不反复禁用按钮，避免触发 150ms 透明度周期暗闪。
    if (manual) {
      for (const button of [refreshListButton, refreshDetailButton]) {
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
      }
    }
    try {
      const updated = await refreshChanges({ fresh });
      if (version !== liveVersion || !liveActive() || project !== p) return;
      if (readingSelection()) {
        livePending = true;
        return;
      }
      if (!updated && hooks.isDetailVisible()) hooks.setDetailNotice(changesStatus.textContent || "未能核对变更，请刷新后重试。", true);
      // 文件集合与差异正文分别核对版本，不能以列表仍为 M 推定正文未变。
      if (updated && hooks.isDetailVisible() && selectedFile && p.list?.files.some(file => detailKey(file) === detailKey(selectedFile)))
        await hooks.loadDetail(selectedFile, { recordHistory: false, background: true, fresh });
    } finally {
      livePhase = resolveRestPhase();
      if (manual) {
        for (const button of [refreshListButton, refreshDetailButton]) {
          button.disabled = false;
          button.removeAttribute("aria-busy");
        }
      }
      if (liveActive()) scheduleLive(livePending ? 350 : liveInterval);
    }
  }

  function clearOfflineStopTimer() {
    if (offlineStopTimer !== null) {
      clearTimeout(offlineStopTimer);
      offlineStopTimer = null;
    }
  }

  function resumeLive() {
    clearOfflineStopTimer();
    suspended = false;
    if (liveActive()) scheduleLive(0, true);
    else stopLive();
  }

  function visibilityChanged() {
    if (document.hidden) stopLive();
    else resumeLive();
  }

  function pageHidden() {
    clearOfflineStopTimer();
    suspended = true;
    stopLive("suspended");
  }

  // 手机端 Wi-Fi 切换常触发短于 1s 的瞬时 offline；防抖 1.2s，避免正在查看文件变更时被立即中止读取。
  function networkOffline() {
    if (offlineStopTimer !== null) return;
    offlineStopTimer = setTimeout(() => {
      offlineStopTimer = null;
      if (!hooks.isDisposed() && globalThis.navigator?.onLine === false) stopLive("offline");
    }, 1200);
  }

  function selectionChanged() {
    if (!liveActive() || readingSelection()) return;
    if (deferredList) {
      const pending = deferredList;
      deferredList = null;
      if (pending.p === project && pending.generation === project.generation) acceptList(project, pending.response);
    }
    if (deferredDetail) {
      const pending = deferredDetail;
      deferredDetail = null;
      if (
        hooks.isDetailVisible() &&
        pending.p === project &&
        selectedFile &&
        detailKey(selectedFile) === detailKey(pending.file) &&
        project.details.get(detailKey(pending.file)) === pending.record
      ) {
        hooks.paintDetail(pending.record, pending.file);
        hooks.setDetailNotice("");
      }
    }
    if (livePending) scheduleLive();
  }

  function currentContext(source = getContext()) {
    const value = source || {};
    return {
      deviceId: value.deviceId || "",
      threadId: value.threadId || "",
      projectId: value.creating ? value.projectId || "" : "",
      readOnly: !!value.readOnly,
      cacheScope: typeof value.cacheScope === "string" ? value.cacheScope : "",
    };
  }

  function targetIdentity(value = currentContext()) {
    if (value.threadId) return ["thread", value.threadId];
    if (value.projectId) return ["project", value.projectId];
    return null;
  }

  function contextKeyFor(source = getContext()) {
    const value = currentContext(source);
    return JSON.stringify([value.deviceId, value.cacheScope, targetIdentity(value)]);
  }

  function changeTarget() {
    const value = currentContext();
    if (value.threadId) return { threadId: value.threadId };
    if (value.projectId) return { projectId: value.projectId };
    return null;
  }

  function unavailableChanges() {
    return currentContext().projectId || currentContext().threadId ? "" : "请选择一个已有会话，或为新建会话选择项目后查看变更。";
  }

  function authorizationKey(value = currentContext()) {
    return JSON.stringify([value.deviceId, value.cacheScope]);
  }

  function ownsAuthorization(owner, value = currentContext()) {
    return !hooks.isDisposed() && authorized && owner === authorizationKey(value);
  }

  function ownsProject(p) {
    const value = currentContext(),
      identity = targetIdentity(value);
    return (
      ownsAuthorization(p.owner, value) &&
      project === p &&
      identity !== null &&
      p.key === JSON.stringify([value.deviceId, value.cacheScope, ...identity])
    );
  }

  async function request(path, body, signal) {
    const owner = authorizationKey();
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("服务响应超时", "TimeoutError"));
    }, 45000);
    const ensureCurrent = () => {
      if (controller.signal.aborted || !ownsAuthorization(owner)) {
        controller.abort();
        const error = new Error("请求已取消。");
        error.name = "AbortError";
        throw error;
      }
    };
    try {
      ensureCurrent();
      let wsFallbackOrigin = null;
      const wsAction = ["/api/workspace/changes", "/api/workspace/change"].includes(path) ? path.slice("/api/".length) : null;
      // 变更列表与差异读取（默认走 requestRemote 或经 shell.js 显式标记 readOverWs 时）优先复用 /api/events/ws 快车道，避免与聊天及媒体争抢 HTTP/1.1 连接池。
      if (wsAction && (transport === requestRemote || transport?.readOverWs === true)) {
        try {
          const rpc = await requestReadOverWs(wsAction, body, controller.signal);
          ensureCurrent();
          if (rpc) {
            if (rpc.status >= 200 && rpc.status < 300) {
              if (rpc.body?.ok === false) {
                throw Object.assign(new Error(rpc.body?.message || rpc.body?.error || `请求失败（HTTP ${rpc.status}）`), {
                  code: rpc.status,
                  ...(rpc.secondaryChannel ? { secondaryChannel: true } : {}),
                });
              }
              return rpc.body;
            }
            const wsLargePayload = rpc.status === 413 && rpc.body?.wsPayloadTooLarge === true;
            const wsChannelFailure =
              (rpc.status === 401 && rpc.secondaryChannel) ||
              ([502, 503, 504].includes(rpc.status) && rpc.secondaryChannel && rpc.body?.ok !== false);
            if (wsChannelFailure && rpc.origin) wsFallbackOrigin = rpc.origin;
            if (rpc.status !== 429 && !wsLargePayload && !wsChannelFailure) {
              throw Object.assign(new Error(rpc.body?.message || rpc.body?.error || `请求失败（HTTP ${rpc.status}）`), {
                code: rpc.status,
                ...(rpc.secondaryChannel ? { secondaryChannel: true } : {}),
              });
            }
          }
        } catch (wsError) {
          if (!wsError?.wsTransportUnavailable || controller.signal.aborted) throw wsError;
          if (wsError.secondaryChannel && wsError.origin) wsFallbackOrigin = wsError.origin;
        }
      }
      // WS 断连或返回 null 回落 HTTP 前再次核对当前授权归属，防止切换授权瞬间沿旧上下文发起 HTTP 请求。
      ensureCurrent();
      const httpMeasurements = wsFallbackOrigin ? measurementsExcludingOrigin(wsFallbackOrigin) : undefined;
      return await transport(
        path,
        {
          method: "POST",
          credentials: "same-origin",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
        async response => {
          ensureCurrent();
          let result;
          try {
            result = await response.json();
          } catch (error) {
            if (error?.name === "AbortError") throw error;
            ensureCurrent();
            result = { message: `无法读取服务响应（HTTP ${response.status}）` };
          }
          ensureCurrent();
          if (!response.ok || result?.ok === false)
            throw Object.assign(new Error(result?.message || result?.error || `请求失败（HTTP ${response.status}）`), {
              code: response.status,
            });
          return result;
        },
        httpMeasurements,
      );
    } catch (error) {
      if (error.code === 401 && !error.secondaryChannel) {
        forgetAuthorization();
        onUnauthorized?.();
      }
      if (timedOut) throw new Error("服务响应超时，请检查电脑端服务后重试。");
      if (error instanceof TypeError) throw new Error("无法连接电脑端服务，请检查远程连接后重试。");
      throw error;
    } finally {
      clearTimeout(timeout);
      controllers.delete(controller);
      signal?.removeEventListener("abort", abort);
    }
  }

  async function requestChanges(payload, signal) {
    const path = "/api/workspace/changes";
    if (Date.now() < legacyChangesUntil) return request(path, payload, signal);
    try {
      return await request(path, { ...payload, allRepositories: true }, signal);
    } catch (error) {
      // 手机网页可能先于电脑后台更新；仅对旧版白名单拒绝回退单仓库读取，不吞掉授权及真实读取错误。
      if (error.code !== 400 || error.message !== "只能通过会话或项目标识读取变更") throw error;
      legacyChangesUntil = Date.now() + 30000;
      return request(path, payload, signal);
    }
  }

  function mutation(p, kind, id, operation, value) {
    if (!cache || !p.scope || typeof cache[operation] !== "function" || (hooks.isDisposed() && operation === "put")) return;
    const key = JSON.stringify([p.scope, kind, id]);
    let queue = cacheMutations.get(key);
    if (!queue) {
      queue = { next: null, running: false };
      cacheMutations.set(key, queue);
    }
    queue.next = { p, kind, id, operation, value, generation: p.generation };
    if (queue.running) return;
    const drain = () => {
      queue.running = true;
      void Promise.resolve()
        .then(async () => {
          while (queue.next) {
            const next = queue.next;
            queue.next = null;
            if (
              next.p.scope !== currentContext().cacheScope ||
              (next.operation === "put" && (!authorized || next.p.generation !== next.generation))
            )
              continue;
            try {
              if (next.operation === "put") await cache.put(next.p.scope, next.kind, next.id, next.value);
              else await cache.remove(next.p.scope, next.kind, next.id);
            } catch {}
          }
        })
        .finally(() => {
          queue.running = false;
          if (queue.next) drain();
          else if (cacheMutations.get(key) === queue) cacheMutations.delete(key);
        });
    };
    drain();
  }

  function readStore(p, kind, id, onResult) {
    if (!cache || !p.scope || !authorized || typeof cache.get !== "function") {
      onResult?.(null, false);
      return Promise.resolve(null);
    }
    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        cacheReads.delete(finish);
        resolve(value);
      };
      const timeout = setTimeout(() => finish(null), 750);
      cacheReads.add(finish);
      const receive = (value, failed = false) => {
        // 读取预算只限制首屏等待；迟到值仍交由调用方按 owner/generation 判断是否可合并。
        if (!hooks.isDisposed() && ownsAuthorization(p.owner)) {
          try {
            onResult?.(value, failed);
          } catch {}
        }
        finish(value);
      };
      Promise.resolve()
        .then(() => cache.get(p.scope, kind, id))
        .then(receive, () => receive(null, true));
    });
  }

  function persistList(p) {
    clearTimeout(p.saveTimer);
    p.saveTimer = null;
    if (!p.list || (!p.uiReady && p.uiVersion === 0)) return;
    mutation(p, "workspace-list", p.id, "put", {
      schema: cacheSchema,
      responseVersion,
      kind: "workspace-list",
      target: p.id,
      root: p.list.root,
      response: p.list,
      ui: uiState(p.ui),
      detailIds: [...p.detailIds],
    });
  }

  function markViewChanged(p) {
    ++p.uiVersion;
    scheduleViewSave(p);
  }

  function scheduleViewSave(p) {
    clearTimeout(p.saveTimer);
    p.saveTimer = setTimeout(() => persistList(p), 500);
  }

  function saveCurrentView(immediate = false) {
    if (!project) return;
    if (displayedProject === project) {
      project.ui.query = fileSearch.value;
      project.ui.scrollTop = fileList.scrollTop;
    }
    project.ui.wrap = hooks.getWrapDiff();
    hooks.saveDetailScroll();
    if (immediate) persistList(project);
    else scheduleViewSave(project);
  }

  function createProject(value, identity) {
    const key = JSON.stringify([value.deviceId, value.cacheScope, ...identity]);
    let p = projects.get(key);
    if (!p) {
      p = {
        key,
        id: JSON.stringify(identity),
        scope: value.cacheScope,
        owner: authorizationKey(value),
        target: identity[0] === "thread" ? { threadId: identity[1] } : { projectId: identity[1] },
        number: ++projectSequence,
        generation: 0,
        networkVersion: 0,
        uiVersion: 0,
        uiReady: !cache || !value.cacheScope || typeof cache.get !== "function",
        uiRead: null,
        list: null,
        listBytes: 0,
        ui: uiState(),
        details: new Map(),
        detailIds: new Set(),
        listView: node("div", "session-tools-file-content"),
        buttons: new Map(),
        groups: new Map(),
        rendered: "",
        searchCollapsed: new Set(),
        allowRestore: true,
        saveTimer: null,
        used: Date.now(),
      };
      projects.set(key, p);
    }
    p.used = Date.now();
    return p;
  }

  function evictProject(p) {
    persistList(p);
    clearTimeout(p.saveTimer);
    projects.delete(p.key);
    p.details.clear();
    p.listView.replaceChildren();
    p.buttons.clear();
    p.groups.clear();
    p.repos?.clear();
    p.list = null;
    p.listBytes = 0;
  }

  function trimMemory() {
    while (projects.size > 5) {
      const candidate = [...projects.values()].filter(p => p !== project).sort((a, b) => a.used - b.used)[0];
      if (!candidate) break;
      evictProject(candidate);
    }
    const records = () => [...projects.values()].flatMap(p => [...p.details.entries()].map(([id, record]) => ({ p, id, record })));
    let entries = records();
    let bytes =
      [...projects.values()].reduce((sum, p) => sum + p.listBytes, 0) + entries.reduce((sum, entry) => sum + entry.record.bytes, 0);
    for (const entry of entries.sort((a, b) => a.record.used - b.record.used)) {
      if (entries.length <= 20 && bytes <= memoryLimit) break;
      if (entry.record === detailRecord) continue;
      entry.p.details.delete(entry.id);
      bytes -= entry.record.bytes;
      entries = entries.filter(value => value !== entry);
    }
    for (const candidate of [...projects.values()].filter(p => p !== project).sort((a, b) => a.used - b.used)) {
      if (bytes <= memoryLimit) break;
      bytes -= candidate.listBytes + [...candidate.details.values()].reduce((sum, record) => sum + record.bytes, 0);
      evictProject(candidate);
    }
    const views = records()
      .filter(entry => entry.record.view)
      .sort((a, b) => b.record.used - a.record.used);
    let kept = detailRecord?.view ? 1 : 0;
    for (const { record } of views) {
      if (record === detailRecord) continue;
      if (kept++ >= 3) {
        record.view = null;
        record.stats = null;
      }
    }
  }

  function rememberDetail(p, file, response, persist = true) {
    const id = detailKey(file),
      previous = p.details.get(id);
    if (previous?.response.revision === response.revision && previous.response.root === response.root) return previous;
    const record = {
      response,
      bytes: responseBytes(response),
      view: null,
      stats: null,
      used: Date.now(),
      scrollTop: previous?.scrollTop || 0,
      scrollLeft: previous?.scrollLeft || 0,
    };
    p.details.set(id, record);
    p.detailIds.add(id);
    if (persist) {
      mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "put", {
        schema: cacheSchema,
        responseVersion,
        kind: "workspace-detail",
        target: p.id,
        id,
        root: response.root,
        response,
      });
      scheduleViewSave(p);
    }
    while (p.detailIds.size > 64) {
      const oldest = p.detailIds.values().next().value;
      p.detailIds.delete(oldest);
      mutation(p, "workspace-detail", JSON.stringify([p.id, oldest]), "remove");
    }
    return record;
  }

  function forgetDetail(p, id, message = "", { keepSelectedEpoch = false } = {}) {
    const record = p.details.get(id);
    if (project === p && selectedFile && detailKey(selectedFile) === id && !keepSelectedEpoch) {
      ++detailEpoch;
      detailController?.abort();
      detailController = null;
      detailRecord = null;
      detail.replaceChildren();
      clearDetailControls();
      deferredDetail = null;
      hooks.setDetailNotice(message || "当前范围已无差异。", !!message);
    } else if (detailRecord === record) detailRecord = null;
    p.details.delete(id);
    p.detailIds.delete(id);
    mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "remove");
  }

  function forgetDetails(p, message) {
    for (const id of new Set([...p.detailIds, ...p.details.keys()])) forgetDetail(p, id, message);
    p.details.clear();
    p.detailIds.clear();
    if (project === p && hooks.isDetailVisible()) {
      ++detailEpoch;
      detailController?.abort();
      detailController = null;
      detailRecord = null;
      detail.replaceChildren();
      clearDetailControls();
      hooks.setDetailNotice(message || "文件变更已失效，请返回列表。", true);
    }
  }

  function invalidateProject(p, message) {
    ++p.generation;
    p.allowRestore = false;
    p.uiReady = true;
    p.uiRead = null;
    forgetDetails(p, message);
    p.list = null;
    p.listBytes = 0;
    p.rendered = "";
    clearTimeout(p.saveTimer);
    p.saveTimer = null;
    p.listView.replaceChildren();
    p.buttons.clear();
    p.groups.clear();
    p.repos?.clear();
    mutation(p, "workspace-list", p.id, "remove");
    if (project === p) {
      files = [];
      changesLoaded = false;
      hooks.clearFileTriggers();
      rootLocation.set("当前会话工作目录");
      status(changesStatus, message, true);
    }
  }

  function forgetAuthorization() {
    stopLive();
    hooks.closeImagePreview();
    authorized = false;
    ++changesEpoch;
    ++detailEpoch;
    changesController?.abort();
    detailController?.abort();
    for (const finish of [...cacheReads]) finish(null);
    for (const p of projects.values()) invalidateProject(p, "登录已失效，请重新登录。");
    projects.clear();
    files = [];
    detailRecord = null;
    selectedFile = null;
    fileList.replaceChildren();
    detail.replaceChildren();
    clearDetailControls();
    hooks.setDetailNotice("登录已失效，请重新登录。", true);
  }

  async function restoreList(p, current) {
    if (!p.allowRestore || p.uiRead || (p.list && p.uiReady)) return;
    const token = { uiVersion: p.uiVersion, networkVersion: p.networkVersion, generation: p.generation };
    p.uiRead = token;
    await readStore(p, "workspace-list", p.id, (saved, failed) => {
      if (p.uiRead !== token) return;
      p.uiRead = null;
      if (failed || projects.get(p.key) !== p || p.generation !== token.generation || !p.allowRestore) return;
      p.uiReady = true;
      const response = saved && validStored(saved, p, "workspace-list") && listResponse(saved.response);
      if (!response) {
        if (saved && p.networkVersion === token.networkVersion) mutation(p, "workspace-list", p.id, "remove");
        persistList(p);
        return;
      }
      const restoreData = current() && p.networkVersion === token.networkVersion && !p.list;
      const restoreUi = p.uiVersion === token.uiVersion && (!p.list || p.list.root === response.root);
      if (restoreUi) p.ui = uiState(saved.ui);
      if (restoreData) {
        p.list = response;
        p.listBytes = responseBytes(response);
        if (Array.isArray(saved.detailIds))
          for (const id of saved.detailIds.slice(0, 64)) {
            try {
              const [repository, section, path] = JSON.parse(id);
              if (detailKey({ repository, section, path }) === id) {
                if (response.files.some(file => detailKey(file) === id)) p.detailIds.add(id);
                else mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "remove");
              }
            } catch {}
          }
      }
      if (restoreUi || restoreData) {
        if (ownsProject(p)) {
          const failure = changesStatus.classList.contains("error-text") ? changesStatus.textContent : "";
          hooks.renderFiles(p, true);
          hooks.attachList(p);
          if (failure)
            status(
              changesStatus,
              restoreData && !failure.includes("正在显示上次缓存") ? `${summary(p)}\n正在显示上次缓存：${failure}` : failure,
              true,
            );
        } else if (project !== p) hooks.renderFiles(p, true);
        else p.rendered = "";
        trimMemory();
      }
      if (p.networkVersion !== token.networkVersion || p.uiVersion !== token.uiVersion) persistList(p);
    });
  }

  function acceptList(p, response) {
    if (
      project === p &&
      (!p.list || p.list.root === response.root) &&
      (readingSelection(fileList) || (hooks.isDetailVisible() && readingSelection(detail)))
    ) {
      deferredList = { p, response, generation: p.generation };
      return;
    }
    deferredList = null;
    const previous = p.list;
    ++p.networkVersion;
    if (previous?.root !== undefined && previous.root !== response.root) {
      ++p.generation;
      p.uiReady = true;
      p.uiRead = null;
      forgetDetails(p, "工作目录已变化，请返回列表后重新打开文件。");
    }
    const ids = new Set(response.files.map(detailKey));
    // 回归防护（W5-4）：openChange 刷新列表期间若原分区未命中但新列表中存在同 (path, repository) 的跨分区变更，
    // 须暂缓因旧分区缺席而提前递增 detailEpoch，避免误杀 openChange 后续跨分区回退匹配；
    // 确认所有分区均无匹配时再正常走 forgetDetail 递增代次并清空详情。
    const deferSelectedMissing = Boolean(
      openingChange &&
        openingChange.project === p &&
        project === p &&
        selectedFile &&
        detailKey(selectedFile) === openingChange.key &&
        detailEpoch === openingChange.epoch &&
        response.files.some(entry => entry.path === openingChange.path && (entry.repository || "") === openingChange.repository),
    );
    for (const id of new Set([...p.detailIds, ...p.details.keys()]))
      if (!ids.has(id)) {
        const file = previous?.files.find(file => detailKey(file) === id) || selectedFile || {};
        forgetDetail(p, id, missingChangeMessage(response, file), {
          keepSelectedEpoch: deferSelectedMissing && id === openingChange.key,
        });
      }
    if (project === p && selectedFile && !ids.has(detailKey(selectedFile)) && !deferSelectedMissing)
      forgetDetail(p, detailKey(selectedFile), missingChangeMessage(response, selectedFile));
    const unchanged = previous?.revision === response.revision && previous.root === response.root;
    p.list = response;
    p.listBytes = responseBytes(response);
    p.allowRestore = true;
    if (selectedFile && project === p)
      selectedFile = response.files.find(file => detailKey(file) === detailKey(selectedFile)) || selectedFile;
    if (!unchanged) hooks.renderFiles(p);
    hooks.attachList(p);
    if (!unchanged) persistList(p);
    trimMemory();
  }

  async function refreshChanges({ fresh = false } = {}) {
    const p = project;
    if (hooks.isDisposed() || !authorized || !p) {
      status(changesStatus, unavailableChanges());
      return;
    }
    const epoch = ++changesEpoch,
      generation = p.generation;
    changesController?.abort();
    const controller = new AbortController();
    changesController = controller;
    const current = () => ownsProject(p) && p.generation === generation && changesEpoch === epoch && !controller.signal.aborted;
    if (p.list) hooks.attachList(p);
    else status(changesStatus, "正在读取当前项目变更…");
    try {
      await restoreList(p, current);
      if (!current()) return;
      const cached = p.list;
      const payload = { ...p.target, ...livePayload(fresh), ...(cached ? { ifRevision: cached.revision } : {}) };
      let result = await requestChanges(payload, controller.signal);
      if (!current()) return;
      observeLive(result);
      if (result?.notModified === true) {
        if (cached && validRoot(result.root) && result.root !== cached.root) {
          invalidateProject(p, "工作目录已变化，正在重新读取变更。");
          void refreshChanges();
          return;
        }
        if (cached && result.revision === cached.revision && result.root === cached.root && p.list === cached) {
          ++p.networkVersion;
          status(changesStatus, summary(p));
          return true;
        }
        result = await requestChanges({ ...p.target, ...livePayload(fresh) }, controller.signal);
        if (!current()) return;
      }
      const response = listResponse(result);
      if (!response) throw new Error("变更列表响应无效，请重新打开变更页。");
      acceptList(p, response);
      return true;
    } catch (error) {
      if (error?.name === "AbortError" || !current()) return;
      if ([403, 404, 409, 422].includes(error.code)) invalidateProject(p, `读取变更失败：${error.message}`);
      else
        status(
          changesStatus,
          p.list
            ? `${summary(p)}
正在显示上次缓存：${error.message}`
            : `读取变更失败：${error.message}`,
          true,
        );
    } finally {
      if (!hooks.isDisposed() && changesEpoch === epoch) {
        if (changesController === controller) changesController = null;
      }
    }
  }

  function switchContext(value, identity, key) {
    ++changesEpoch;
    ++detailEpoch;
    changesController?.abort();
    detailController?.abort();
    changesController = null;
    detailController = null;
    const oldScope = project?.scope;
    if (oldScope !== undefined && oldScope !== value.cacheScope) {
      for (const p of projects.values()) {
        clearTimeout(p.saveTimer);
        p.listView.replaceChildren();
        p.buttons.clear();
        p.groups.clear();
        p.repos?.clear();
        for (const record of p.details.values()) {
          record.view = null;
          record.stats = null;
        }
        p.details.clear();
      }
      projects.clear();
    }
    contextKey = key;
    authorized = true;
    project = identity ? createProject(value, identity) : null;
    files = [];
    selectedFile = null;
    detailRecord = null;
    return project;
  }

  function getCachedChanges(target = null) {
    if (hooks.isDisposed()) return [];
    const targetThreadId = typeof target?.threadId === "string" ? target.threadId : "";
    const targetProjectId = !targetThreadId && typeof target?.projectId === "string" ? target.projectId : "";
    let matched = null;
    if (targetThreadId || targetProjectId) {
      for (const candidate of projects.values()) {
        if (!candidate?.list?.files?.length) continue;
        if (targetThreadId && candidate.target?.threadId === targetThreadId) {
          matched = candidate;
          break;
        }
        if (targetProjectId && candidate.target?.projectId === targetProjectId) {
          matched = candidate;
          break;
        }
      }
    } else if (project?.list?.files?.length) {
      matched = project;
    }
    if (!matched?.list?.files?.length) return [];
    const seen = new Set();
    const result = [];
    for (const file of matched.list.files) {
      if (!file?.path) continue;
      const full = (file.repository ? `${file.repository}/${file.path}` : file.path).replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
      if (!full || seen.has(full)) continue;
      seen.add(full);
      result.push({ path: full, status: typeof file.status === "string" && file.status ? file.status : "M" });
    }
    return result;
  }

  function setVisible(value) {
    if (visible === value) return false;
    visible = value;
    if (value) scheduleLive(0, true);
    else stopLive();
    return true;
  }

  function setConnection(value) {
    if (online === value) return;
    online = value;
    if (value) scheduleLive(0, true);
    else stopLive("offline");
  }

  function workspaceChanged(id) {
    if (id && id !== watchId) return;
    scheduleLive();
  }

  function beginDetailRequest() {
    const epoch = ++detailEpoch;
    detailController?.abort();
    const controller = new AbortController();
    detailController = controller;
    return { epoch, controller };
  }

  function finishDetailRequest(controller) {
    if (detailController === controller) detailController = null;
    if (livePhase !== "running" && liveActive()) scheduleLive(liveInterval);
  }

  function abortDetailRequest() {
    ++detailEpoch;
    detailController?.abort();
    detailController = null;
  }

  function abortChangesAndDetail() {
    ++changesEpoch;
    changesController?.abort();
    detailController?.abort();
    changesController = null;
    detailController = null;
  }

  function resetWatchState() {
    watchId = "";
    liveInterval = 5000;
  }

  function dispose() {
    if (liveTimer) {
      clearTimeout(liveTimer);
      liveTimer = null;
    }
    ++liveVersion;
    openingChange = null;
    ++changesEpoch;
    ++detailEpoch;
    clearOfflineStopTimer();
    changesController?.abort();
    detailController?.abort();
    changesController = null;
    detailController = null;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    for (const finish of [...cacheReads]) finish(null);
    cacheReads.clear();
    for (const p of projects.values()) {
      clearTimeout(p.saveTimer);
      p.listView.replaceChildren();
      p.buttons.clear();
      p.groups.clear();
      p.repos?.clear();
      for (const record of p.details.values()) {
        record.view = null;
        record.stats = null;
      }
      p.details.clear();
    }
    projects.clear();
    files = [];
    project = null;
    displayedProject = null;
    detailRecord = null;
    selectedFile = null;
    deferredList = null;
    deferredDetail = null;
    livePhase = "idle";
  }

  const state = {
    get project() {
      return project;
    },
    set project(value) {
      project = value;
    },
    get displayedProject() {
      return displayedProject;
    },
    set displayedProject(value) {
      displayedProject = value;
    },
    get detailRecord() {
      return detailRecord;
    },
    set detailRecord(value) {
      detailRecord = value;
    },
    get selectedFile() {
      return selectedFile;
    },
    set selectedFile(value) {
      selectedFile = value;
    },
    get files() {
      return files;
    },
    set files(value) {
      files = value;
    },
    get changesLoaded() {
      return changesLoaded;
    },
    set changesLoaded(value) {
      changesLoaded = value;
    },
    get authorized() {
      return authorized;
    },
    get contextKey() {
      return contextKey;
    },
    get detailEpoch() {
      return detailEpoch;
    },
    set detailEpoch(value) {
      detailEpoch = value;
    },
    get liveInterval() {
      return liveInterval;
    },
    get livePhase() {
      return livePhase;
    },
    get openingChange() {
      return openingChange;
    },
    set openingChange(value) {
      openingChange = value;
    },
    get deferredDetail() {
      return deferredDetail;
    },
    set deferredDetail(value) {
      deferredDetail = value;
    },
  };

  return {
    state,
    liveActive,
    readingSelection,
    stopLive,
    scheduleLive,
    observeLive,
    livePayload,
    resumeLive,
    visibilityChanged,
    pageHidden,
    networkOffline,
    selectionChanged,
    currentContext,
    targetIdentity,
    contextKeyFor,
    changeTarget,
    unavailableChanges,
    ownsProject,
    request,
    mutation,
    readStore,
    markViewChanged,
    scheduleViewSave,
    saveCurrentView,
    trimMemory,
    rememberDetail,
    forgetDetail,
    invalidateProject,
    acceptList,
    refreshChanges,
    switchContext,
    getCachedChanges,
    setVisible,
    setConnection,
    workspaceChanged,
    beginDetailRequest,
    finishDetailRequest,
    abortDetailRequest,
    abortChangesAndDetail,
    resetWatchState,
    dispose,
  };
}
