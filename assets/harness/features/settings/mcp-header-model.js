// 跨实例统一 MCP 矩阵纯函数模型（零 DOM、零副作用，可直接由 Node 单元测试验证）。
// 方案 B+ 表头、环境分组与计数函数统一复用 extension-matrix-model.js，与 Skills 矩阵保持单一真源。
import {
  MATRIX_ICON_ONLY_THRESHOLD,
  MATRIX_NARROW_CONTAINER_PX,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForItem,
  groupInstancesByEnv,
  instanceColumnWidth,
  instanceDisplayLabel,
  isIconOnlyHeader,
} from "./extension-matrix-model.js";

export {
  MATRIX_ICON_ONLY_THRESHOLD as MCP_ICON_ONLY_THRESHOLD,
  MATRIX_NARROW_CONTAINER_PX as MCP_NARROW_CONTAINER_PX,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForItem as enabledCountForServer,
  groupInstancesByEnv,
  instanceColumnWidth,
  instanceDisplayLabel,
  isIconOnlyHeader,
};

export const MCP_ID_PATTERN = /^[a-zA-Z0-9._@-]{1,128}$/;

const PORTABLE_WRAPPED_TOOLS = new Set([
  "npx", "uvx", "node", "npm", "pnpm", "bun", "bunx", "python", "python3", "uv", "docker", "deno",
]);

export function maskUrlQuery(rawUrl = "") {
  const text = String(rawUrl || "").trim();
  if (!text) return "";
  try {
    const url = new URL(text);
    const hostPath = `${url.host}${url.pathname}`;
    if (!url.search) return hostPath;
    const keys = [...url.searchParams.keys()].map(k => `${k}=•••`).join("&");
    return keys ? `${hostPath}?${keys}` : hostPath;
  } catch {
    const stripped = text.replace(/^https?:\/\//i, "");
    const idx = stripped.indexOf("?");
    if (idx < 0) return stripped;
    const base = stripped.slice(0, idx);
    const keys = stripped.slice(idx + 1).split("&")
      .map(part => part.split("=")[0].trim())
      .filter(Boolean)
      .map(k => `${k}=•••`);
    return keys.length ? `${base}?${keys.join("&")}` : base;
  }
}

export function formatServerTargetPreview(server, remoteMasked = false) {
  if (remoteMasked || !server) return "";
  if (typeof server.targetPreview === "string" && server.targetPreview) return server.targetPreview;
  if (server.transport === "http" || server.transport === "sse") {
    return maskUrlQuery(server.url || "");
  }
  const args = Array.isArray(server.args) ? server.args.join(" ") : "";
  return [server.command || "", args].filter(Boolean).join(" ").trim();
}

function isWindowsOnlyCommand(command = "") {
  const trimmed = String(command || "").trim();
  const base = trimmed.split(/[\\/]/).pop()?.toLowerCase() || "";
  return /^[a-zA-Z]:[\\/]/.test(trimmed)
    || /\.(exe|bat|cmd|ps1)$/i.test(trimmed)
    || trimmed.includes("\\")
    || base === "cmd"
    || base === "powershell"
    || base === "wscript"
    || base === "cscript";
}

function isPortableCmdWrapper(command = "", args = []) {
  const base = String(command || "").trim().split(/[\\/]/).pop()?.toLowerCase() || "";
  if (base !== "cmd" && base !== "cmd.exe") return false;
  let idx = 0;
  while (idx < args.length) {
    const token = String(args[idx] || "").toLowerCase();
    if (token === "/c") { idx += 1; break; }
    if (token.startsWith("/")) { idx += 1; continue; }
    return false;
  }
  const inner = String(args[idx] || "").trim().toLowerCase();
  return Boolean(inner) && !isWindowsOnlyCommand(inner) && PORTABLE_WRAPPED_TOOLS.has(inner);
}

export function serverRequiresWslOverride(server) {
  if (!server || server.transport !== "stdio") return false;
  if (typeof server.requiresWslOverride === "boolean") return server.requiresWslOverride;
  if (String(server.wslCommand || "").trim()) return false;
  const cmd = String(server.command || "").trim();
  const args = Array.isArray(server.args) ? server.args : [];
  if (isPortableCmdWrapper(cmd, args)) return false;
  return isWindowsOnlyCommand(cmd);
}

export function filterMcpServers(servers = [], instances = [], { query = "", filter = "all", remoteMasked = false } = {}) {
  const q = String(query || "").trim().toLowerCase();
  return servers.filter(server => {
    const active = enabledCountForItem(server, instances) > 0;
    if (filter === "enabled" && !active) return false;
    if (filter === "disabled" && active) return false;
    if (!q) return true;
    const preview = remoteMasked ? "" : formatServerTargetPreview(server, false);
    const haystack = `${server.id || ""} ${server.transport || ""} ${preview}`.toLowerCase();
    return haystack.includes(q);
  });
}

/**
 * 解析命令行参数文本（支持单引号、双引号与换行分隔，兼容直接粘贴参数行）。
 */
export function parseArgsText(raw = "") {
  const text = String(raw || "").trim();
  if (!text) return [];
  const args = [];
  let current = "";
  let quote = "";
  let inToken = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else if (ch === "\\" && quote === "\"" && i + 1 < text.length && ["\"", "\\"].includes(text[i + 1])) {
        i += 1;
        current += text[i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) args.push(current);
  return args;
}

export function formatArgsText(args = []) {
  if (!Array.isArray(args) || !args.length) return "";
  return args.map(item => {
    const str = String(item ?? "");
    return /\s|["']/.test(str) ? `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : str;
  }).join(" ");
}

export function validateMcpDraft(draft, { mode = "create", existingIds = new Set() } = {}) {
  const errors = { id: "", command: "", url: "", wslCommand: "", kv: "" };
  const id = String(draft?.id || "").trim();
  if (!id) errors.id = "请输入 MCP 服务名称";
  else if (id === "." || id === ".." || !MCP_ID_PATTERN.test(id)) {
    errors.id = "仅允许字母、数字及 - _ . @（1～128 字符）";
  } else if (mode === "create" && existingIds.has(id)) {
    errors.id = `已存在名为「${id}」的 MCP 服务`;
  }

  const transport = draft?.transport || "stdio";
  if (transport === "stdio") {
    const cmd = String(draft?.command || "").trim();
    if (!cmd) errors.command = "请输入启动命令（例如 npx、uvx 或可执行文件路径）";
    const wslCmd = String(draft?.wslCommand || "").trim();
    const wslArgs = String(draft?.wslArgsText || "").trim();
    if (wslArgs && !wslCmd) {
      errors.wslCommand = "填写 WSL 启动参数时请同时填写 WSL 启动命令";
    }
    const envRows = Array.isArray(draft?.envRows) ? draft.envRows : [];
    const seen = new Set();
    for (const row of envRows) {
      const k = String(row?.key || "").trim();
      const v = String(row?.value ?? "");
      if (!k && !v) continue;
      if (!k) { errors.kv = "环境变量存在未填写键名的行"; break; }
      if (!/^[a-zA-Z0-9_.-]{1,256}$/.test(k)) { errors.kv = `环境变量键名「${k}」格式无效`; break; }
      if (seen.has(k)) { errors.kv = `环境变量键名「${k}」重复`; break; }
      seen.add(k);
    }
  } else {
    const url = String(draft?.url || "").trim();
    if (!url) errors.url = "请输入 http:// 或 https:// 服务地址";
    else if (!/^https?:\/\/\S+$/i.test(url)) errors.url = "服务地址必须以 http:// 或 https:// 开头";
    const headerRows = Array.isArray(draft?.headerRows) ? draft.headerRows : [];
    const seen = new Set();
    for (const row of headerRows) {
      const k = String(row?.key || "").trim();
      const v = String(row?.value ?? "");
      if (!k && !v) continue;
      if (!k) { errors.kv = "请求头存在未填写键名的行"; break; }
      if (seen.has(k.toLowerCase())) { errors.kv = `请求头「${k}」重复`; break; }
      seen.add(k.toLowerCase());
    }
  }

  const valid = Object.values(errors).every(msg => !msg);
  return { valid, errors };
}
