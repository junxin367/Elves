// 提示词优化运行态注册表（无上层业务依赖，避免循环引用）：
// 用户要求切换会话、新建会话、切换侧边标签或导航页等操作不能中断正在进行的提示词优化，
// 也不能阻止优化结果写回原会话草稿（含后台草稿与排队消息编辑草稿）或丢失“恢复原提示词”状态。
// 按 [ownerScope, draftKey, queuedEditId] 独立追踪每个草稿的优化任务，并与活动输入区宿主解耦同步。

const MAX_RETAINED_OPTIMIZED_RECORDS = 64;

export const promptOptimizations = new Map();
export const promptOptimizationHosts = new Set();
let activeSettingsDialog = null;

export function getPromptOptimizationSettingsDialog() {
  return activeSettingsDialog;
}

export function setPromptOptimizationSettingsDialog(dialog) {
  activeSettingsDialog = dialog || null;
}

export function normalizePromptOptimizationText(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

export function clampPromptOptimizationSkills(text, skills) {
  const maxOffset = normalizePromptOptimizationText(text).length;
  return (Array.isArray(skills) ? skills : []).map(skill => {
    if (!skill || typeof skill !== "object") return skill;
    const next = { ...skill };
    if (Number.isFinite(skill._offset)) {
      next._offset = Math.min(maxOffset, Math.max(0, skill._offset));
    }
    if (Number.isFinite(skill._order)) {
      next._order = skill._order;
    }
    return next;
  });
}

export function clampPromptOptimizationFileMentions(text, fileMentions) {
  const maxOffset = normalizePromptOptimizationText(text).length;
  return (Array.isArray(fileMentions) ? fileMentions : []).map(item => {
    if (!item || typeof item !== "object") return item;
    const next = { ...item };
    if (Number.isFinite(item._offset)) {
      next._offset = Math.min(maxOffset, Math.max(0, item._offset));
    }
    if (Number.isFinite(item._order)) {
      next._order = item._order;
    }
    return next;
  });
}

export function clampPromptOptimizationInlineQuotes(text, inlineQuotes) {
  const maxOffset = normalizePromptOptimizationText(text).length;
  return (Array.isArray(inlineQuotes) ? inlineQuotes : []).map(item => {
    if (!item || typeof item !== "object") return item;
    const next = { ...item };
    if (Number.isFinite(item._offset)) {
      next._offset = Math.min(maxOffset, Math.max(0, item._offset));
    }
    if (Number.isFinite(item._order)) {
      next._order = item._order;
    }
    return next;
  });
}

// 统一正文换行、Skill、工作区文件提及与行内短引用偏移（及存在时的内联顺序 _order）签名，确保前景 ProseMirror 文档与后台 storedDraft / queuedEdit 之间比对完全一致。
export function promptOptimizationSignature(text, skills, fileMentions = [], inlineQuotes = []) {
  const normalized = normalizePromptOptimizationText(text);
  const maxOffset = normalized.length;
  const normalizedSkills = (Array.isArray(skills) ? skills : []).map(skill => {
    if (!skill || typeof skill !== "object") return null;
    const name = String(skill.name || "").trim();
    const path = typeof skill.path === "string" ? skill.path.trim() : "";
    const rawDisplay = typeof skill.displayName === "string" ? skill.displayName.trim() : "";
    const displayName = rawDisplay && rawDisplay !== name ? rawDisplay : "";
    const offset = Number.isFinite(skill._offset) ? Math.min(maxOffset, Math.max(0, skill._offset)) : 0;
    return Number.isFinite(skill._order)
      ? [name, path, displayName, offset, skill._order]
      : [name, path, displayName, offset];
  });
  const normalizedFileMentions = (Array.isArray(fileMentions) ? fileMentions : [])
    .filter(item => item && typeof item === "object" && typeof item.path === "string" && item.path.trim())
    .map(item => {
      const path = item.path.trim();
      const isDir = item.isDir === true;
      const offset = Number.isFinite(item._offset) ? Math.min(maxOffset, Math.max(0, item._offset)) : 0;
      return Number.isFinite(item._order)
        ? [path, isDir, offset, item._order]
        : [path, isDir, offset];
    });
  const normalizedInlineQuotes = (Array.isArray(inlineQuotes) ? inlineQuotes : [])
    .filter(item => item && typeof item === "object" && typeof item.text === "string" && item.text.trim())
    .map(item => {
      const kind = item.kind === "code" ? "code" : "message";
      const quoteText = item.text.trim();
      const offset = Number.isFinite(item._offset) ? Math.min(maxOffset, Math.max(0, item._offset)) : 0;
      return Number.isFinite(item._order)
        ? [kind, quoteText, offset, item._order]
        : [kind, quoteText, offset];
    });
  if (normalizedInlineQuotes.length) {
    return JSON.stringify([normalized, normalizedSkills, normalizedFileMentions, normalizedInlineQuotes]);
  }
  return normalizedFileMentions.length
    ? JSON.stringify([normalized, normalizedSkills, normalizedFileMentions])
    : JSON.stringify([normalized, normalizedSkills]);
}

export function promptOptimizationScopeKey(ownerScope, draftKey, queuedEditId = null) {
  if (typeof draftKey !== "string" || !draftKey) return "";
  return JSON.stringify([ownerScope || "", draftKey, queuedEditId || null]);
}

export function prunePromptOptimizations() {
  if (promptOptimizations.size <= MAX_RETAINED_OPTIMIZED_RECORDS) return;
  for (const [key, record] of promptOptimizations) {
    if (promptOptimizations.size <= MAX_RETAINED_OPTIMIZED_RECORDS) break;
    if (record?.state !== "pending") promptOptimizations.delete(key);
  }
}

export function registerPromptOptimizationHost(host) {
  if (!host) return () => {};
  promptOptimizationHosts.add(host);
  return () => { promptOptimizationHosts.delete(host); };
}

export function cancelPromptOptimizationForScope(scopeKey, { notifyServer = true, clearOptimized = false } = {}) {
  if (!scopeKey) return false;
  const record = promptOptimizations.get(scopeKey);
  if (!record) return false;
  if (record.state === "pending") {
    if (typeof record.cancel === "function") record.cancel({ notifyServer });
    else {
      record.state = "cancelled";
      promptOptimizations.delete(scopeKey);
    }
    return true;
  }
  if (clearOptimized) {
    promptOptimizations.delete(scopeKey);
    return true;
  }
  return false;
}

export function cancelPromptOptimizationsForThread(threadId, { notifyServer = true } = {}) {
  if (typeof threadId !== "string" || !threadId) return 0;
  let count = 0;
  for (const [scopeKey, record] of [...promptOptimizations.entries()]) {
    if (record?.draftKey !== threadId) continue;
    if (record.state === "pending" && typeof record.cancel === "function") {
      record.cancel({ notifyServer });
    } else {
      if (record) record.state = "cancelled";
      promptOptimizations.delete(scopeKey);
    }
    count++;
  }
  if (count > 0) {
    for (const host of promptOptimizationHosts) {
      try { host.syncButton?.(); } catch {}
    }
  }
  return count;
}

export function clearPromptOptimizations({ notifyServer = false } = {}) {
  for (const [scopeKey, record] of [...promptOptimizations.entries()]) {
    if (record?.state === "pending" && typeof record.cancel === "function") {
      record.cancel({ notifyServer });
    } else {
      if (record) record.state = "cancelled";
      promptOptimizations.delete(scopeKey);
    }
  }
  promptOptimizations.clear();
  for (const host of promptOptimizationHosts) {
    try { host.syncButton?.(); } catch {}
  }
}
