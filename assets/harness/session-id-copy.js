// 统一封装会话 ID 的复制格式化与剪贴板写入逻辑（根目录独立模块，供侧栏、会话菜单及各工作区入口共用）。
//
// 用户要求：
// - WSL 会话复制格式：`WSL 名称 实例名称 会话 ID`，例如 `wsl-cc-us claude xxxxxxxx`
// - 本机会话复制格式：`实例名称 会话 ID`，例如 `claude xxxxxxxx`
//
// 约束与边界：
// - 会话 ID 优先取后端提供的 `nativeId`（空串/纯空白时回退 `id`），不把 `cliCommand` 当作 ID。
// - 实际 WSL 判定以 `instanceId`（大小写无关）包含 `:wsl:` 为准（缺少 `instanceId` 时回退 `wslDistribution`）；
//   本机实例不得仅凭工作目录位于 WSL 路径而添加发行版名称。
// - 实例名称依次按 `backend`、`instanceId` 冒号前缀解析并规范为小写（两者同时存在但矛盾，或 `instanceId` 畸形时拒绝）；
//   两者均缺失时按 `id` 规则推断（匹配标准 Claude / Antigravity 前缀分别归为对应实例，非标 `claude-`/`antigravity-` 拒绝，
//   其余非空传统无前缀 `id` 沿用既有口径回退 `codex`）。
// - 任意输出段含内部空白/控制字符，或缺少会话 ID / 实例名称，或已确认属于 WSL 却缺少真实发行版名称时返回空串，避免复制不完整 ID。
// - 未来如对子智能体列表项（可能不含 `instanceId`/`wslDistribution`）接入复制，调用方须先补齐所属主会话的实例元数据。

// 零 ui/ 依赖纯剪贴板写入默认实现，保持根目录独立模块自包含。
/**
 * @param {string} text
 * @returns {Promise<boolean>}
 */
async function defaultWriteClipboardText(text) {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
    if (typeof document !== "undefined" && typeof document.createElement === "function" && document.body) {
      const field = document.createElement("textarea");
      field.value = text;
      field.readOnly = true;
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.append(field);
      try {
        field.select();
        return document.execCommand("copy");
      } finally {
        field.remove();
      }
    }
  } catch {}
  return false;
}

/**
 * @typedef {Object} SessionIdCopyItem
 * @property {string | null} [id]
 * @property {string | null} [nativeId]
 * @property {string | null} [backend]
 * @property {string | null} [instanceId]
 * @property {string | null} [wslDistribution]
 */

/**
 * @typedef {(text: string, options?: { silent?: boolean }) => (boolean | void | Promise<boolean | void>)} SessionIdCopyWriter
 */

/**
 * @typedef {Object} CopySessionIdOptions
 * @property {boolean} [silent]
 * @property {SessionIdCopyWriter | null} [writeText]
 */

/** @typedef {{ valid: false } | { valid: true, backend: string, wsl: boolean }} ParsedInstanceId */

const CLAUDE_THREAD_ID_PATTERN = /^claude-(?:[0-9a-f-]{36}|agent-[0-9a-f-]{36}-[A-Za-z0-9_-]{1,64})$/i;
const ANTIGRAVITY_THREAD_ID_PATTERN = /^antigravity-[A-Za-z0-9_-]{1,100}$/i;
const RESERVED_BACKEND_PREFIX_PATTERN = /^(?:claude|antigravity)-/i;
const INVALID_COPY_TOKEN_PATTERN = /[\s\x00-\x1f\x7f]/;

/**
 * @param {unknown} value
 * @returns {string}
 */
function cleanCopyToken(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text && !INVALID_COPY_TOKEN_PATTERN.test(text) ? text : "";
}

/**
 * @param {string} normalizedInstanceId
 * @returns {ParsedInstanceId | null}
 */
function parseInstanceId(normalizedInstanceId) {
  if (!normalizedInstanceId) return null;
  if (INVALID_COPY_TOKEN_PATTERN.test(normalizedInstanceId)) return { valid: false };
  const segments = normalizedInstanceId.split(":");
  if (segments.length < 2 || segments.some(part => !part)) return { valid: false };
  const [backend, scope] = segments;
  if (scope === "wsl") {
    if (segments.length < 3) return { valid: false };
    return { valid: true, backend, wsl: true };
  }
  return { valid: true, backend, wsl: false };
}

/**
 * @param {SessionIdCopyItem} item
 * @param {ParsedInstanceId | null} parsedInstanceId
 * @returns {string}
 */
function resolveSessionInstanceName(item, parsedInstanceId) {
  const rawBackend = typeof item?.backend === "string" ? item.backend.trim() : "";
  const backend = rawBackend ? cleanCopyToken(rawBackend).toLowerCase() : "";
  if (rawBackend && !backend) return "";

  if (parsedInstanceId && !parsedInstanceId.valid) return "";
  const instancePrefix = parsedInstanceId?.backend || "";

  if (backend && instancePrefix && backend !== instancePrefix) return "";
  if (backend) return backend;
  if (instancePrefix) return instancePrefix;

  const id = cleanCopyToken(item?.id);
  if (!id) return "";
  if (CLAUDE_THREAD_ID_PATTERN.test(id)) return "claude";
  if (ANTIGRAVITY_THREAD_ID_PATTERN.test(id)) return "antigravity";
  if (RESERVED_BACKEND_PREFIX_PATTERN.test(id)) return "";
  return "codex";
}

/**
 * @param {SessionIdCopyItem | null | undefined} item
 * @returns {string}
 */
export function formatSessionIdForCopy(item) {
  if (!item || typeof item !== "object") return "";
  const rawNativeId = typeof item.nativeId === "string" ? item.nativeId.trim() : "";
  const rawId = typeof item.id === "string" ? item.id.trim() : "";
  const sessionId = cleanCopyToken(rawNativeId || rawId);
  if (!sessionId) return "";

  const rawInstanceId = typeof item.instanceId === "string" ? item.instanceId.trim() : "";
  const parsedInstanceId = parseInstanceId(rawInstanceId.toLowerCase());
  const instanceName = resolveSessionInstanceName(item, parsedInstanceId);
  if (!instanceName) return "";

  const rawDistribution = typeof item.wslDistribution === "string" ? item.wslDistribution.trim() : "";
  const wsl = parsedInstanceId ? parsedInstanceId.valid && parsedInstanceId.wsl : Boolean(rawDistribution);
  if (wsl) {
    const distribution = cleanCopyToken(rawDistribution);
    if (!distribution) return "";
    return `${distribution} ${instanceName} ${sessionId}`;
  }
  return `${instanceName} ${sessionId}`;
}

/**
 * @param {SessionIdCopyItem | null | undefined} item
 * @param {CopySessionIdOptions} [options]
 * @returns {Promise<boolean>}
 */
export async function copySessionId(item, options = {}) {
  const text = formatSessionIdForCopy(item);
  if (!text) return false;
  /** @type {CopySessionIdOptions} */
  const opts = options && typeof options === "object" ? options : {};
  const silent = opts.silent === true;
  const writer = opts.writeText !== undefined ? opts.writeText : defaultWriteClipboardText;
  if (typeof writer !== "function") return false;
  try {
    const result = silent ? await writer(text, { silent: true }) : await writer(text);
    return result !== false;
  } catch {
    return false;
  }
}
