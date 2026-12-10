// 跨实例统一扩展矩阵（MCP 与 Skills 共用）的纯函数表头与分组模型（零 DOM、零副作用）。
// 用户特定要求：
// - 表头采用方案 B+：≤3 实例且宽桌面时单行带名称，≥4 多实例及窄桌面/手机等窄尺寸下自动只显示图标不显示名称；
// - 方案 B 的顶层环境分组条必须默认常驻（不因无 WSL 而隐藏），确保表头总高恒定 48px 不变；
// - 多实例表头、窄尺寸及 WSL 分组不出现“本机”“Ubuntu”等文字描述，仅以环境图标 + 悬停 Tooltip 区分。

export const MATRIX_ICON_ONLY_THRESHOLD = 4;
// 矩阵卡片可用宽度低于 680px（或视口 <= 960px 窄桌面）时，即便 ≤3 实例也自动切换纯图标表头，
// 避免实例名称列挤压左侧名称列或过早触发横向滚动。
export const MATRIX_NARROW_CONTAINER_PX = 680;

export function isIconOnlyHeader(instances = [], { compact = false } = {}) {
  return Boolean(compact) || (Array.isArray(instances) && instances.length >= MATRIX_ICON_ONLY_THRESHOLD);
}

export function instanceColumnWidth(instance, iconOnly) {
  if (iconOnly) return 58;
  const name = String(instance?.name || "");
  return name.length >= 9 ? 128 : 104;
}

export function distroKey(distribution = "") {
  const lowered = String(distribution || "").toLowerCase();
  if (lowered.includes("ubuntu")) return "ubuntu";
  if (lowered.includes("debian")) return "debian";
  return "wsl";
}

export function distroIconName(distribution = "") {
  const key = distroKey(distribution);
  if (key === "ubuntu") return "ubuntu";
  if (key === "debian") return "debian";
  // 用户要求修复 WSL 环境图标：未命中 Ubuntu/Debian 名称的自定义发行版统一使用清晰的 WSL 企鹅图标，不再回退为终端框。
  return "wsl";
}

// 用户要求 MCP 与 Skills 分组里的 WSL 企鹅图标与 Open in 的原生 WSL 图标统一；
// 仅接受后端返回的安全 PNG data URL（与 open-in.js 口径一致），缺失或非法时回退内置矢量图标。
export function nativePngIconData(value) {
  return typeof value === "string" && value.length <= 200000
    && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
}

export function groupInstancesByEnv(instances = []) {
  const groups = [];
  for (const inst of instances) {
    const isWsl = Boolean(inst?.isWsl);
    const distro = String(inst?.distribution || "");
    const key = isWsl ? `wsl:${distro || "WSL"}` : "local";
    const last = groups.at(-1);
    if (last && last.key === key) {
      last.items.push(inst);
    } else {
      groups.push({ key, isWsl, distro, items: [inst] });
    }
  }
  return groups;
}

export function instanceDisplayLabel(instance) {
  if (!instance) return "";
  if (instance.label) return String(instance.label);
  return instance.distribution
    ? `${instance.name} · ${instance.distribution}`
    : String(instance.name || instance.id || "");
}

export function enabledCountForItem(item, instances = []) {
  const map = item?.enabled || {};
  return instances.reduce((acc, inst) => acc + (inst?.available && map[inst.id] ? 1 : 0), 0);
}

export function enabledCountForInstance(instance, items = []) {
  if (!instance?.available) return 0;
  return items.reduce((acc, item) => acc + (item?.enabled?.[instance.id] ? 1 : 0), 0);
}

// 返回需要一键批量开启（enabled=true）或批量关闭（enabled=false）的在线实例列表；
// 仅筛选 available=true 且当前状态与目标状态不同的实例（MCP 与 Skills 共用）。
export function bulkToggleTargetInstances(item, instances = [], enabled = true) {
  const targetState = Boolean(enabled);
  return instances.filter(inst => Boolean(inst?.available) && Boolean(item?.enabled?.[inst.id]) !== targetState);
}

// 并发开关响应防回滚判断：后端每次写入递增 snapshotSeq，仅当新快照序号不小于已应用序号时才覆盖前端状态。
// 旧版服务端未返回有效 snapshotSeq 时默认放行兼容。
export function shouldApplySnapshotSeq(currentSeq, incomingSeq) {
  const cur = Number(currentSeq);
  const next = Number(incomingSeq);
  if (!Number.isFinite(next) || next <= 0) return true;
  if (!Number.isFinite(cur) || cur <= 0) return true;
  return next >= cur;
}

// 用户要求（2026-12-10）：MCP 与 Skills 设置开关支持跨实例并发处理，替代原先单一全局串行队列：
// - enqueueInstance(instanceId, task)：不同实例立即并发执行，同一实例内按序执行以衔接最新 expectedInstanceRevision；
// - enqueueBatch(instanceIds, task)：等待所涉实例的前序任务汇合后单次并发批量执行，并占住这些实例队尾，不阻塞无关实例；
// - enqueueExclusive(task)：供 upsert / import / delete / sync 等涉及仓库/多实例结构性变更的操作使用，等待在途任务排空后独占执行。
export function createInstanceMutationScheduler({ onStart, onFinish } = {}) {
  let exclusiveTail = Promise.resolve();
  const instanceTails = new Map();
  let pending = 0;

  function begin() {
    pending += 1;
    onStart?.();
  }

  function end() {
    pending = Math.max(0, pending - 1);
    onFinish?.();
  }

  function enqueueInstance(instanceId, task) {
    const key = String(instanceId || "");
    if (!key) return enqueueExclusive(task);
    begin();
    const prevInst = instanceTails.get(key) || Promise.resolve();
    const barrier = exclusiveTail;
    const run = Promise.all([barrier, prevInst])
      .catch(() => {})
      .then(() => task())
      .finally(() => end());
    const settled = run.catch(() => {});
    const tracked = settled.finally(() => {
      if (instanceTails.get(key) === tracked) instanceTails.delete(key);
    });
    instanceTails.set(key, tracked);
    return run;
  }

  function enqueueBatch(instanceIds, task) {
    const keys = [...new Set((instanceIds || []).map(id => String(id || "")).filter(Boolean))];
    if (!keys.length) return enqueueExclusive(task);
    begin();
    const waits = [exclusiveTail];
    for (const key of keys) {
      const prev = instanceTails.get(key);
      if (prev) waits.push(prev);
    }
    const run = Promise.all(waits)
      .catch(() => {})
      .then(() => task())
      .finally(() => end());
    const settled = run.catch(() => {});
    const tracked = settled.finally(() => {
      for (const key of keys) {
        if (instanceTails.get(key) === tracked) instanceTails.delete(key);
      }
    });
    for (const key of keys) {
      instanceTails.set(key, tracked);
    }
    return run;
  }

  function enqueueExclusive(task) {
    begin();
    const waits = [exclusiveTail, ...instanceTails.values()];
    const run = Promise.all(waits)
      .catch(() => {})
      .then(() => task())
      .finally(() => end());
    exclusiveTail = run.catch(() => {});
    return run;
  }

  return {
    enqueueInstance,
    enqueueBatch,
    enqueueExclusive,
    pendingCount: () => pending,
  };
}

// 统一执行 Skills / MCP 行级「在全部实例开启 / 从全部实例关闭」批量并发请求：
// 1) 按最新快照过滤仍在线且状态未达目标的实例；
// 2) 优先发送单次 toggleBatch（后端跨实例并发）；
// 3) 兼容旧版服务端未实现 toggleBatch（且无 snapshotSeq）时自动降级为按序串行单次 toggle，
//    实时应用每步快照并在遇外部冲突/结果未知时立即中止，避免无 snapshotSeq 时快照反序覆盖；
// 4) 统一归并 succeeded / failed、检出首个需暂停写入的冲突项并格式化失败提示文案。
export async function executeBatchToggle({
  request,
  id,
  itemLabel,
  enabled,
  targetIds,
  latestItem,
  latestInstances,
  registryRevision,
  unsupportedPattern,
  isPauseWriteError,
  applySnapshot,
  isStale,
}) {
  const targetState = Boolean(enabled);
  const verb = targetState ? "开启" : "关闭";
  const label = String(itemLabel || id || "");
  if (!latestItem) return { skipped: true, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };

  const latestById = new Map((latestInstances || []).map(i => [i.id, i]));
  const pendingTargets = [];
  for (const instId of targetIds || []) {
    const latestInst = latestById.get(instId);
    if (!latestInst || !latestInst.available) continue;
    // 排队期间若前序操作已将目标实例切换到预期状态，跳过冗余写入。
    if (Boolean(latestItem.enabled?.[latestInst.id]) === targetState) continue;
    pendingTargets.push({
      instanceId: latestInst.id,
      expectedInstanceRevision: latestInst.revision || "",
      inst: latestInst,
    });
  }
  if (!pendingTargets.length) {
    return { skipped: true, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };
  }

  let succeeded = [];
  let failed = [];
  try {
    const res = await request({
      action: "toggleBatch",
      id,
      enabled: targetState,
      targets: pendingTargets.map(({ instanceId, expectedInstanceRevision }) => ({
        instanceId,
        expectedInstanceRevision,
      })),
      expectedRegistryRevision: registryRevision || "",
    });
    if (isStale?.()) return { stale: true, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };
    applySnapshot?.(res);
    succeeded = Array.isArray(res?.batchReport?.succeeded) ? res.batchReport.succeeded : [];
    failed = Array.isArray(res?.batchReport?.failed) ? res.batchReport.failed : [];
  } catch (error) {
    const unsupportedBatch = error?.code === 400
      && unsupportedPattern instanceof RegExp
      && unsupportedPattern.test(String(error?.message || ""));
    if (!unsupportedBatch) throw error;
    // 旧版服务端同时缺少 toggleBatch 与 snapshotSeq（且后端本身全局串行写）：
    // 按序串行逐个 toggle 并实时应用快照，彻底避免无 snapshotSeq 时先写完的旧快照反序覆盖后写完的新快照；
    // 遇到外部冲突或结果未知立即中止后续写入。
    for (const target of pendingTargets) {
      if (isStale?.()) return { stale: true, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };
      try {
        const itemRes = await request({
          action: "toggle",
          id,
          instanceId: target.instanceId,
          enabled: targetState,
          expectedRegistryRevision: registryRevision || "",
          expectedInstanceRevision: target.expectedInstanceRevision,
        });
        if (isStale?.()) return { stale: true, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };
        succeeded.push(target.instanceId);
        applySnapshot?.(itemRes);
      } catch (err) {
        if (isStale?.()) return { stale: true, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };
        const failItem = {
          instanceId: target.instanceId,
          label: instanceDisplayLabel(target.inst),
          code: err?.code,
          errorCode: err?.errorCode,
          outcomeUnknown: err?.outcomeUnknown,
          conflictInstanceId: err?.conflictInstanceId,
          message: err?.message || `${verb} ${instanceDisplayLabel(target.inst)} 的「${label}」失败`,
        };
        failed.push(failItem);
        if (isPauseWriteError?.(failItem, { allowPlain409: true })) break;
      }
    }
  }

  let conflictItem = null;
  let errorMessage = "";
  if (failed.length > 0) {
    conflictItem = failed.find(item => isPauseWriteError?.(item, { allowPlain409: true })) || null;
    const first = failed[0];
    const reason = first?.message || `${verb}「${label}」失败`;
    const prefix = succeeded.length > 0
      ? `已${verb} ${succeeded.length} 个实例，${failed.length} 个失败：`
      : failed.length > 1
        ? `${failed.length} 个实例${verb}失败：`
        : "";
    errorMessage = `${prefix}${reason}`;
  }
  return { skipped: false, stale: false, succeeded, failed, conflictItem, errorMessage };
}
