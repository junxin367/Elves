// 本地 Skill 路径单一真源（无 DOM 依赖，供编辑区粘贴解析、Markdown 渲染、用户气泡与点击打开共用）：
// 统一 Windows 扩展路径前缀（\\?\ / //?/）、WSL UNC（仅放行 wsl.localhost / wsl$）、file:// URI 解码、
// POSIX 绝对路径（拒绝 /\ 混用分隔符）、.. 穿越防护与 SKILL.md 后缀白名单，与 Rust 后端 preferences.rs 保持一致。

/** @typedef {"" | "claude" | "antigravity"} CommandSkillBackend */
/** @typedef {"codex" | "claude" | "antigravity" | (string & {})} SkillBackend */
/** @typedef {{ decodeUri?: boolean }} ResolveMessageSkillPathOptions */

export const SKILL_MD_PATH_RE = /(?:^|[/\\])SKILL\.md$/i;
export const COMMAND_SKILL_NAME_RE = /^[\p{L}\p{N}\p{M}_.:-]{1,256}$/u;
export const WINDOWS_DRIVE_PATH_RE = /^[a-z]:[\\/]/i;
export const WSL_UNC_PATH_RE = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[\\/][^\\/\s]+[\\/]/i;
export const POSIX_ABS_PATH_RE = /^\/[^/\\]/;
const LOCAL_SKILL_REF_SLASH_UNC_RE = /^\/\/(?:(?:wsl\.localhost|wsl\$)\/[^/\s]+\/|\?\/(?:UNC\/(?:wsl\.localhost|wsl\$)\/[^/\s]+\/|[a-z]:\/))/iu;

// 用户要求将 Codex App 风格的无底框行内 Skill 标签统一到全部会话实例（Codex / Claude / Antigravity）：
// Claude 与 Antigravity 的目录项采用虚拟命令路径 `claude-skill:<command>` / `antigravity-skill:<command>`，
// 此处作为单一真源识别命令型 Skill 并按后端隔离，发送给后端时序列化为原生 `/command` 且不附带 Codex `skills` 字段。
/**
 * @param {unknown} value
 * @returns {CommandSkillBackend}
 */
export function commandSkillBackendFromPath(value) {
  const path = String(value ?? "").trim();
  if (path.startsWith("claude-skill:")) {
    const command = path.slice("claude-skill:".length);
    return COMMAND_SKILL_NAME_RE.test(command) ? "claude" : "";
  }
  if (path.startsWith("antigravity-skill:")) {
    const command = path.slice("antigravity-skill:".length);
    return COMMAND_SKILL_NAME_RE.test(command) ? "antigravity" : "";
  }
  return "";
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCommandSkillPath(value) {
  return Boolean(commandSkillBackendFromPath(value));
}

/**
 * @param {unknown} pathValue
 * @param {SkillBackend} [backend]
 * @returns {boolean}
 */
export function skillPathAllowedForBackend(pathValue, backend = "codex") {
  const commandBackend = commandSkillBackendFromPath(pathValue);
  if (backend === "claude" || backend === "antigravity") {
    return commandBackend === backend;
  }
  return !commandBackend;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSkillFilePath(value) {
  const path = String(value ?? "").trim();
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/i.test(path)) return `\\\\${path.slice(8)}`;
  if (/^(?:\\\\\?\\|\/\/\?\/)[a-z]:[\\/]/i.test(path)) return path.slice(4);
  return path;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalSkillPathKey(value) {
  const normalized = normalizeSkillFilePath(value).replace(/\\/g, "/");
  return /^[a-z]:\//i.test(normalized) || normalized.startsWith("//") ? normalized.toLowerCase() : normalized;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isOpenableSkillPath(value) {
  const path = normalizeSkillFilePath(value);
  if (!path || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path)) return false;
  const isWin = WINDOWS_DRIVE_PATH_RE.test(path);
  const isWsl = WSL_UNC_PATH_RE.test(path);
  // POSIX 绝对路径禁止混入反斜杠，避免与 Windows/UNC 路径歧义。
  const isPosix = POSIX_ABS_PATH_RE.test(path) && !path.includes("\\");
  if (!isWin && !isWsl && !isPosix) return false;
  if (!SKILL_MD_PATH_RE.test(path)) return false;
  const normalized = path.replace(/\\/g, "/");
  if (!/(?:^|\/)[^/]+\/SKILL\.md$/i.test(normalized)) return false;
  const segments = normalized.split("/");
  if (segments.some(seg => seg === "..")) return false;
  return true;
}

/**
 * @param {string} rawPath
 * @returns {string}
 */
export function decodeLocalSkillUri(rawPath) {
  if (!/^file:/i.test(rawPath)) return rawPath;
  // 先对原始 URI 预解码并拒绝 .. / %2e%2e 穿越片段与控制字符，防止 new URL() 自动折叠 .. 绕过白名单。
  try {
    const preDecoded = decodeURIComponent(rawPath);
    if (!preDecoded || preDecoded.length > 4096 || /[\u0000-\u001f\u007f]/.test(preDecoded)) return "";
    if (
      preDecoded
        .replace(/\\/g, "/")
        .split(/[/?#]/)
        .some(seg => seg === "..")
    )
      return "";
  } catch {
    return "";
  }
  try {
    const url = new URL(rawPath);
    const host = (url.hostname || "").toLowerCase();
    if (host === "wsl.localhost" || host === "wsl$") {
      const decoded = decodeURIComponent(url.pathname || "");
      return `//${url.hostname}${decoded}`;
    }
    if (host && host !== "localhost") return "";
    let decoded = decodeURIComponent(url.pathname || "");
    if (/^\/[a-z]:\//i.test(decoded)) decoded = decoded.slice(1);
    return decoded;
  } catch {
    return "";
  }
}

/**
 * @param {unknown} value
 * @param {ResolveMessageSkillPathOptions} [options]
 * @returns {string | null}
 */
export function resolveMessageSkillPath(value, { decodeUri = false } = {}) {
  if (typeof value !== "string") return null;
  let path = value.trim();
  if (!path || path.length > 4096 || /[\u0000-\u001f\u007f]/u.test(path)) return null;
  // 仅 Markdown 链接或 file: URI 执行 URL 解码，避免篡改本地原生路径中的字面 `%20` / `100%work`。
  if (decodeUri || /^file:/i.test(path)) {
    try {
      path = decodeURIComponent(path);
    } catch {}
    // 解码后必须复检控制字符（如 %00）与长度上限。
    if (!path || path.length > 4096 || /[\u0000-\u001f\u007f]/u.test(path)) return null;
  }
  // 单斜杠 POSIX 路径禁止混入反斜杠。
  if (path.startsWith("/") && !path.startsWith("//") && path.includes("\\")) return null;
  path = path.replace(/\\/g, "/");
  if (/^file:/i.test(path)) {
    const rest = path.slice(5);
    // 正确剥离 file://localhost/ 并与 Rust 后端保持一致仅放行 wsl.localhost/wsl$，拒绝远程共享主机。
    if (/^\/\/localhost(?=\/)/i.test(rest)) path = rest.slice(11);
    else if (/^\/\/(?:wsl\.localhost|wsl\$)(?=\/)/i.test(rest)) path = rest;
    else if (/^\/\/[^/]/i.test(rest)) return null;
    else path = rest.replace(/^\/\/(?=\/|[a-z]:\/)/i, "");
  }
  if (/^\/\/\?\/UNC\//i.test(path)) path = `//${path.slice(8)}`;
  else if (/^\/\/\?\/[a-z]:\//i.test(path)) path = path.slice(4);
  path = path.replace(/^\/(?=[a-z]:\/)/i, "");
  if (path.startsWith("//") && !/^\/\/(?:wsl\.localhost|wsl\$)\/[^/\s]+\//i.test(path)) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:\//i.test(path)) return null;
  if (!/(?:^|\/)[^/]+\/SKILL\.md$/i.test(path)) return null;
  if (path.split("/").some(seg => seg === "..")) return null;
  return path;
}

/**
 * @param {unknown} href
 * @returns {boolean}
 */
export function isLocalSkillReferenceHref(href) {
  return LOCAL_SKILL_REF_SLASH_UNC_RE.test(String(href ?? "").trim());
}

/**
 * 统一格式化 Skill 展示名（供编辑区、ProseMirror 标签、斜杠菜单、消息气泡与工具卡片共用）：
 * 优先取不同于 name 的 displayName，否则将技能名按冒号与连字符分段首字母大写。
 *
 * @param {{ name?: unknown, displayName?: unknown } | null | undefined} skill
 * @returns {string}
 */
export function skillVisibleName(skill) {
  const name = String(skill?.name || "").trim();
  const displayName = typeof skill?.displayName === "string" ? skill.displayName.trim() : "";
  if (displayName && displayName !== name) return displayName;
  if (!name) return "";
  return name
    .split(":")
    .map(part =>
      part
        .split("-")
        .filter(Boolean)
        .map(word => word[0].toLocaleUpperCase() + word.slice(1))
        .join(" "),
    )
    .join(": ");
}

/**
 * 统一构造 Skill 唯一比较身份键（去首尾空白的 name + 规范化路径键），
 * 供编辑区、ProseMirror 标签同步、斜杠菜单去重与发送草稿比对共用。
 *
 * @param {{ name?: unknown, path?: unknown } | null | undefined} skill
 * @returns {string}
 */
export function skillIdentity(skill) {
  return `${String(skill?.name || "").trim()}\0${canonicalSkillPathKey(String(skill?.path || ""))}`;
}

/**
 * 判断 Skill 是否应写入 Codex 发送载荷的 `skills` 字段：
 * 过滤 path 为空/空白的失效 Skill 以及 Claude/Antigravity 命令型或非 Codex 后端 Skill，
 * 避免后端报缺 path 或向非 Codex 实例构造 Codex `skills` 字段。
 *
 * @param {{ path?: unknown, backend?: unknown } | null | undefined} skill
 * @returns {boolean}
 */
export function isCodexPayloadSkill(skill) {
  const path = String(skill?.path || "").trim();
  if (!path) return false;
  return !isCommandSkillPath(path) && skill?.backend !== "claude" && skill?.backend !== "antigravity";
}
