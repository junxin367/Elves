// 统一目录资源内核：为模型目录与 Skill/命令目录提供共享的二级缓存单调写、
// 驱逐代数防慢盘覆写、单飞去重与多消费者保护、强刷替换链跟随、P3→P2 优先级提权及多键指数退避原语。
// 本模块保持零业务依赖，可被 thread-cache.js、models.js、skills.js 及独立单元测试直接复用。

function normalizeKeys(keys?: any): any {
  const list: any = Array.isArray(keys) ? keys : [keys];
  const unique: any = [];
  for (const key of list) {
    if (typeof key === "string" && key && !unique.includes(key)) unique.push(key);
  }
  return unique;
}

// 统一跟随强刷/升级替换链（replacedBy）：
// 仅在旧请求因同上下文强刷或场景升级被中止且存在有效替代请求时继续等待新请求；
// 替代请求自身的真实业务异常原样向上抛出，绝不被外层旧 abort 误吞。
export async function awaitCatalogReplacement(
  initialRequest?: any,
  { isCurrent = () => true, getLatest = null, fallbackValue = null }: any = {},
): Promise<any> {
  let active: any = initialRequest;
  const resolveNext = (prev: any) => {
    const candidate: any = prev?.replacedBy || (typeof getLatest === "function" ? getLatest(prev) : null);
    return candidate && candidate !== prev && isCurrent() ? candidate : null;
  };
  while (active) {
    try {
      const result = await active;
      if (active.controller?.signal?.aborted) {
        const next: any = resolveNext(active);
        if (next) {
          active = next;
          continue;
        }
      }
      return result;
    } catch (error: any) {
      if (active.controller?.signal?.aborted || error?.name === "AbortError") {
        const next: any = resolveNext(active);
        if (next) {
          active = next;
          continue;
        }
        return fallbackValue;
      }
      throw error;
    }
  }
  return fallbackValue;
}

// L1 内存缓存原语：统一处理时间戳单调防回滚（慢盘旧快照不得覆写内存新鲜网络数据）、
// 驱逐代数防并发读盘写回脏数据，以及 LRU 容量淘汰。
export function createTimestampedMemoryCache({ store = new Map<any, any>(), evictVersions = new Map<any, any>(), maxEntries = 0 }: any = {}): any {
  let globalEvictVersion: any = 0;

  function peek(key?: any, validator: any = null): any {
    if (typeof key !== "string" || !key) return null;
    const saved: any = store.get(key);
    if (!saved) return null;
    if (typeof validator === "function" && !validator(saved)) {
      store.delete(key);
      return null;
    }
    return saved;
  }

  function put(key?: any, record?: any, { force = false, maxEntries: limit = maxEntries, onEvict = null }: any = {}): any {
    if (typeof key !== "string" || !key || !record) return null;
    if (!force) {
      const existing: any = store.get(key);
      if (existing && Number.isFinite(existing.loadedAt) && Number.isFinite(record.loadedAt) && existing.loadedAt >= record.loadedAt) {
        return existing;
      }
    }
    store.delete(key);
    store.set(key, record);
    if (Number.isFinite(limit) && limit > 0) {
      while (store.size > limit) {
        const oldestKey: any = store.keys().next().value;
        store.delete(oldestKey);
        if (typeof onEvict === "function") onEvict(oldestKey);
      }
    }
    return record;
  }

  async function readThroughDisk(
    key?: any,
    readDisk?: any,
    { validator = null, isCurrent = () => true, force = false, maxEntries: limit = maxEntries, onEvict = null }: any = {},
  ): Promise<any> {
    if (typeof key !== "string" || !key) return null;
    const cached: any = peek(key, validator);
    if (cached) return cached;
    const evictVersion: any = evictVersions.get(key) || 0;
    const globalVersion = globalEvictVersion;
    const saved = await readDisk();
    if (
      !isCurrent() ||
      (evictVersions.get(key) || 0) !== evictVersion ||
      globalEvictVersion !== globalVersion ||
      (typeof validator === "function" && !validator(saved))
    ) {
      return null;
    }
    return put(key, saved, { force, maxEntries: limit, onEvict });
  }

  function evict(key?: any): any {
    if (typeof key !== "string" || !key) return;
    evictVersions.set(key, (evictVersions.get(key) || 0) + 1);
    store.delete(key);
  }

  function evictByPredicate(predicate?: any): any {
    globalEvictVersion += 1;
    if (typeof predicate !== "function") return;
    for (const key of [...store.keys()]) {
      if (predicate(key)) store.delete(key);
    }
  }

  function clear(): any {
    globalEvictVersion += 1;
    store.clear();
    evictVersions.clear();
  }

  return {
    store,
    peek,
    put,
    readThroughDisk,
    evict,
    evictByPredicate,
    clear,
    getGlobalEvictVersion: () => globalEvictVersion,
    getEvictVersion: (key: any) => evictVersions.get(key) || 0,
    snapshotEvictVersions: () => new Map<any, any>(evictVersions),
  };
}

// 多键同步指数退避原语：请求在途期间若 cwd 补齐导致缓存键由 context: 漂移到 cwd:，
// 失败退避与成功清零同步覆盖全部等价键，防止后台预热按新键绕过退避反复请求。
export function createCatalogBackoff({
  retryAtMap = new Map<any, any>(),
  failuresMap = new Map<any, any>(),
  baseMs = 60 * 1000,
  maxMs = 30 * 60 * 1000,
  maxExponent = 16,
}: any = {}): any {
  function recordFailure(keys?: any, now: any = Date.now()): any {
    const targets: any = normalizeKeys(keys);
    if (!targets.length) return { failures: 0, retryAt: 0 };
    let prevFailures: any = 0;
    for (const key of targets) {
      prevFailures = Math.max(prevFailures, failuresMap.get(key) || 0);
    }
    const failures: any = Math.min(prevFailures + 1, maxExponent);
    const retryAt = now + Math.min(baseMs * 2 ** (failures - 1), maxMs);
    for (const key of targets) {
      failuresMap.set(key, failures);
      retryAtMap.set(key, retryAt);
    }
    return { failures, retryAt };
  }

  function clear(keys?: any): any {
    for (const key of normalizeKeys(keys)) {
      retryAtMap.delete(key);
      failuresMap.delete(key);
    }
  }

  function nextRetryAt(keys?: any): any {
    let latest: any = 0;
    for (const key of normalizeKeys(keys)) {
      latest = Math.max(latest, retryAtMap.get(key) || 0);
    }
    return latest;
  }

  function canAutoRetry(keys?: any, now: any = Date.now()): any {
    return now >= nextRetryAt(keys);
  }

  function clearAll(): any {
    retryAtMap.clear();
    failuresMap.clear();
  }

  return {
    recordFailure,
    clear,
    nextRetryAt,
    canAutoRetry,
    clearAll,
  };
}

// 单飞与读盘协调原语：统一管理 hydrating 计数、同键请求复用、多面板消费者共享保护、
// 强刷替换链继承（paneScope 与前台优先级），以及查盘/网络双阶段的 P3→P2 提权。
export function createSingleFlightTracker({
  requestsMap = new Map<any, any>(),
  hydratingMap = new Map<any, any>(),
  pendingPromotionsSet = new Set<any>(),
  promotePriority = null,
}: any = {}): any {
  const pendingPromotions: any = pendingPromotionsSet instanceof Set ? pendingPromotionsSet : new Set<any>();

  function beginHydrating(key?: any): any {
    if (typeof key !== "string" || !key) return () => {};
    const token: any = Symbol("catalog-hydrating");
    let tokens: any = hydratingMap.get(key);
    if (!(tokens instanceof Set)) {
      tokens = new Set<any>();
      hydratingMap.set(key, tokens);
    }
    tokens.add(token);
    let released: any = false;
    return () => {
      if (released) return;
      released = true;
      const currentTokens: any = hydratingMap.get(key);
      if (currentTokens instanceof Set) {
        currentTokens.delete(token);
        if (currentTokens.size === 0) {
          hydratingMap.delete(key);
        }
      }
    };
  }

  function clearPendingPromotion(keys?: any): any {
    for (const key of normalizeKeys(keys)) pendingPromotions.delete(key);
  }

  function isHydrating(keys?: any): any {
    return normalizeKeys(keys).some((key: any) => hydratingMap.has(key));
  }

  function isPending(keys?: any): any {
    return normalizeKeys(keys).some((key: any) => requestsMap.has(key) || hydratingMap.has(key));
  }

  function get(key?: any): any {
    return typeof key === "string" && key ? requestsMap.get(key) || null : null;
  }

  function promote(keys?: any, priority: any = "foreground"): any {
    let promoted: any = false;
    for (const key of normalizeKeys(keys)) {
      const req: any = requestsMap.get(key);
      if (req) {
        if (priority !== "background" && req.resourcePriority === "background") {
          if (typeof promotePriority === "function") promotePriority(req, priority);
          else req.resourcePriority = priority;
          promoted = true;
        }
        continue;
      }
      if (hydratingMap.has(key) && priority !== "background") {
        pendingPromotions.add(key);
        promoted = true;
      }
    }
    return promoted;
  }

  function consumePromotedForeground(keys?: any): any {
    let promoted: any = false;
    // 遍历并清理全部等价键（如 initialKey / cwdKey / context:scope），避免逻辑或短路留下陈旧提权标记。
    for (const key of normalizeKeys(keys)) {
      if (pendingPromotions.has(key)) {
        pendingPromotions.delete(key);
        promoted = true;
      }
    }
    return promoted;
  }

  function resolveEffectiveBackground(keys?: any, { background = false, replacedRequest = null }: any = {}): any {
    const promoted: any = consumePromotedForeground(keys);
    return Boolean(background && !promoted && replacedRequest?.resourcePriority !== "foreground");
  }

  function attachConsumer(request?: any, { paneScope = false, foreground = false }: any = {}): any {
    if (!request) return;
    if (paneScope) request.paneScope = true;
    if (foreground && request.resourcePriority === "background") {
      if (typeof promotePriority === "function") promotePriority(request, "foreground");
      else request.resourcePriority = "foreground";
    }
  }

  function abortStaleMainRequests(keepKeys: any = []): any {
    const keep = new Set<any>(normalizeKeys(keepKeys));
    for (const [otherKey, otherReq] of [...requestsMap.entries()]) {
      if (!keep.has(otherKey) && !otherReq?.paneScope) {
        otherReq?.controller?.abort();
        requestsMap.delete(otherKey);
      }
    }
  }

  function register(
    key?: any,
    request?: any,
    { controller = null, force = false, paneScope = false, background = false, replacedRequest = null }: any = {},
  ): any {
    const effectiveBackground: any = Boolean(background && replacedRequest?.resourcePriority !== "foreground");
    request.controller = controller;
    // 继承被替换请求的侧边共享标记与前景优先级，避免强刷替换后主面板切走误杀侧边共享请求或优先级回退。
    request.paneScope = Boolean(paneScope || replacedRequest?.paneScope);
    request.force = force;
    request.resourcePriority = effectiveBackground ? "background" : "foreground";
    if (replacedRequest) replacedRequest.replacedBy = request;
    requestsMap.set(key, request);
    return { effectiveBackground };
  }

  function settle(key?: any, request?: any): any {
    if (requestsMap.get(key) === request) {
      requestsMap.delete(key);
      return true;
    }
    return false;
  }

  function abortAll({ clearHydrating = false }: any = {}): any {
    for (const request of requestsMap.values()) request?.controller?.abort();
    requestsMap.clear();
    pendingPromotions.clear();
    if (clearHydrating) hydratingMap.clear();
  }

  return {
    beginHydrating,
    clearPendingPromotion,
    isHydrating,
    isPending,
    get,
    promote,
    consumePromotedForeground,
    resolveEffectiveBackground,
    attachConsumer,
    abortStaleMainRequests,
    register,
    settle,
    abortAll,
  };
}

// 用户要求由独立服务按实例决定 Ultra 可见性；网页不能绕过服务返回的关闭状态。
// 兼容旧版缓存降级期间默认保守过滤 Ultra（allowUltra=false），待后台强刷回包后按服务返回的开关恢复精确值。
export function filterModelUltraReasoningEfforts(models?: any, { allowUltra = false, defaultEmptyArray = false }: any = {}): any {
  if (!Array.isArray(models)) return [];
  return models.map((model: any) => {
    const efforts: any = Array.isArray(model?.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts
      : defaultEmptyArray
        ? []
        : model?.supportedReasoningEfforts;
    return {
      ...model,
      supportedReasoningEfforts: Array.isArray(efforts) ? efforts.filter((effort: any) => allowUltra || effort?.reasoningEffort !== "ultra") : efforts,
    };
  });
}
