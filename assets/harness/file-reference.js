// 无协议头公网域名首段黑名单（用户选择方案 2）：拦截省略 http(s):// 的网站路径（如 antigravity.google/docs/changelog.md、
// GitHub.com/org/repo/README.md、dev.azure.com/...、example.com./...），避免把公网网址误识别为本地相对路径并拼到会话工作目录下触发 404。
// 若项目内确有与域名同名的本地目录，可使用显式 ./ 前缀（如 ./antigravity.google/docs/changelog.md）放行。
// 强公网 TLD 不区分大小写一律拦截（同时不被反向包名豁免），覆盖 GitHub.com / Antigravity.Google / dev.azure.com 等形态。
const STRONG_PUBLIC_TLDS = new Set([
  "com",
  "org",
  "gov",
  "edu",
  "info",
  "biz",
  "xyz",
  "site",
  "online",
  "wiki",
  "google",
  "cn",
  "uk",
  "jp",
  "de",
  "fr",
  "au",
  "ca",
  "hk",
  "tw",
  "kr",
  "sg",
  "eu",
  "nl",
  "se",
  "ch",
  "br",
  "ru",
  "pl",
  "es",
  "pt",
  "nz",
  "be",
  "at",
  "dk",
  "no",
  "fi",
  "ie",
  "tv",
  "cc",
  "vip",
  "icu",
  "top",
  "shop",
  "store",
  "blog",
  "news",
]);
// 可能与 PascalCase 工程命名空间目录（如 MyApp.Net、System.IO、Acme.Cloud）撞名的 TLD 仅在末段全小写时拦截。
const LOWERCASE_PUBLIC_TLDS = new Set([
  "net",
  "io",
  "dev",
  "app",
  "ai",
  "co",
  "me",
  "gg",
  "sh",
  "rs",
  "cloud",
  "tech",
  "page",
  "docs",
  "tools",
  "run",
  "so",
  "to",
  "pro",
  "pub",
  "live",
  "design",
  "studio",
  "systems",
  "network",
  "digital",
  "software",
  "solutions",
  "services",
  "space",
  "link",
  "work",
  "zone",
  "team",
  "chat",
  "bot",
  "code",
  "build",
  "in",
  "it",
]);
// 仅保留经典 Java 反向域名源码目录首段（三段及以上如 com.example.app/Main.java），不纳入 dev/app/cn/me 以免误放公网子域名。
const REVERSE_PACKAGE_PREFIXES = new Set(["com", "org", "net", "io"]);

function isBarePublicHostSegment(segment) {
  if (!segment) return false;
  const stripped = segment.endsWith(".") && !segment.endsWith("..") ? segment.slice(0, -1) : segment;
  if (!stripped) return false;
  if (/^localhost(?::\d{1,5})?$/iu.test(stripped)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d{1,5})?$/u.exec(stripped);
  if (ipv4 && ipv4.slice(1, 5).every(part => Number(part) <= 255)) return true;
  if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*:\d{1,5}$/iu.test(stripped)) return true;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/iu.test(stripped)) return false;
  const labels = stripped.split(".");
  const lowerLabels = labels.map(label => label.toLowerCase());
  if (lowerLabels[0] === "www") return true;
  const tldRaw = labels.at(-1);
  const tld = lowerLabels.at(-1);
  if (STRONG_PUBLIC_TLDS.has(tld)) return true;
  if (tldRaw !== tld || !LOWERCASE_PUBLIC_TLDS.has(tld)) return false;
  if (labels.length >= 3 && REVERSE_PACKAGE_PREFIXES.has(lowerLabels[0])) return false;
  return true;
}

// 正文只识别带目录信息的路径；纯文件名（包括带行号的文件名）保持普通内容。
// 已解码写入 DOM 属性的路径再次校验时须传 { decode: false }，避免对含字面 % / %20 的文件名二次 decodeURIComponent。
export function localFileReference(value, explicit = false, allowFilename = false, { decode = true } = {}) {
  let path = String(value ?? "").trim(),
    line = null;
  if (!path || path.length > 16384 || /[\u0000-\u001f\u007f<>"`]/u.test(path)) return null;
  const position = /(?::([1-9]\d*)(?::[1-9]\d*)?|#L([1-9]\d*)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/u.exec(path);
  if (position) {
    line = Number(position[1] || position[2]);
    path = path.slice(0, position.index);
  }
  const hasExplicitLocalPrefix = /^(?:file:|\/|\\|[a-z]:[\\/]|\.{1,2}[\\/])/iu.test(path);
  if (/^file:/iu.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname && url.hostname !== "localhost") return null;
      path = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  } else {
    if (/^[a-z][a-z\d+.-]*:/iu.test(path) && !/^[a-z]:[\\/]/iu.test(path)) return null;
    if (decode) {
      try {
        path = decodeURIComponent(path);
      } catch {
        return null;
      }
      // 解码后复核协议头，拦住 https%3a//... 与 javascript%3a... 等编码绕过。
      if (/^[a-z][a-z\d+.-]*:/iu.test(path) && !/^[a-z]:[\\/]/iu.test(path)) return null;
    }
  }
  path = path.replaceAll("\\", "/");
  if (/^\/[a-z]:\//iu.test(path)) path = path.slice(1);
  // 用户明确要求支持相对路径：src/app.ts、./README.md 和反斜杠路径均可；README.md 本身不算路径。
  if ((!allowFilename && !path.includes("/")) || path.startsWith("//") || path.startsWith("#") || /[\u0000-\u001f\u007f?#]/u.test(path)) return null;
  if (!hasExplicitLocalPrefix && path.includes("/") && isBarePublicHostSegment(path.split("/")[0])) return null;
  const name = path.split("/").at(-1);
  if (!name || name === "." || name === "..") return null;
  if (
    !explicit &&
    !/\.(?:md|mdx|markdown|mdown|mkd|txt|rst|log|json|jsonl|ya?ml|toml|xml|ini|conf|config|csv|tsv|js|mjs|cjs|jsx|ts|tsx|vue|svelte|css|scss|less|html?|rs|py|java|kt|kts|go|c|cc|cpp|h|hpp|cs|swift|sh|ps1|bat|sql|proto|gradle|properties|png|jpe?g|gif|webp|ico|svg|pdf)$/iu.test(
      name,
    ) &&
    !/^(?:README|LICENSE|Dockerfile|Makefile|Cargo\.lock|\.gitignore|\.env)$/u.test(name)
  )
    return null;
  return { path, name, line: Number.isSafeInteger(line) && line <= 1000000 ? line : null };
}

// 严格识别受限 WSL UNC 跨项目文件路径（仅放行 //wsl.localhost/<distro>/... 与 //wsl$/<distro>/...，
// 保持 localFileReference 对普通协议相对 URL //example.com/... 的拦截不变）。
export function normalizeWslUncFileReference(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > 1024 || /[\u0000-\u001f\u007f\u200b?#<>"`]/u.test(raw)) return null;
  const unified = raw.replace(/[\\/]+$/, "").replaceAll("\\", "/");
  const match = /^\/\/(wsl\.localhost|wsl\$)\/([^/]+)\/(.+)$/i.exec(unified);
  if (!match) return null;
  const host = match[1].toLowerCase();
  const distro = match[2];
  const rest = match[3];
  if (!distro || distro === "." || distro === ".." || rest.includes(":")) return null;
  const parts = [];
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === ".." || segment.toLowerCase() === ".git" || /[ .]$/.test(segment)) return null;
    parts.push(segment);
  }
  if (!parts.length) return null;
  const path = `//${host}/${distro}/${parts.join("/")}`;
  return { path, name: parts.at(-1), line: null };
}

// 工作区相对路径单源规范化（与后端 workspace::safe_relative_path / quote_refs::validate_workspace_relative_path 保持单一安全口径）：
// 禁止静默裁剪首尾空白，拦截前导斜杠、任何冒号（含盘符、大小写 file:、NTFS ADS）、..、.git、控制字符以及 Windows 尾随空格或点（如 .git.）；
// 供 markdown-renderer、markdown 气泡绑定、quotes/model、quotes/selection、composer/file-mentions 与 local-files 共用，杜绝多处平行正则漂移。
export function normalizeWorkspaceRelativePath(raw) {
  const value = String(raw ?? "");
  if (!value || value.length > 1024) return "";
  if (/[\u0000-\u001f\u007f\u200b]/u.test(value) || /^\s|\s$/u.test(value)) return "";
  if (value.startsWith("/") || value.startsWith("\\") || value.includes(":")) return "";
  const parts = [];
  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === ".." || segment.toLowerCase() === ".git" || /[ .]$/.test(segment)) return "";
    parts.push(segment);
  }
  return parts.join("/");
}

// 跨项目 `@path` 绝对路径单源规范化（覆盖 Windows 盘符、受限 WSL UNC 与 POSIX 绝对路径）：
// 统一拦截 ?/#/<>"`、`..`、`.git` 与控制字符，确保气泡渲染、DOMPurify、点击/右键绑定与 Codex Mention 去重 100% 同源。
export function normalizeAbsoluteMentionPath(raw) {
  const value = String(raw ?? "");
  if (!value || value.length > 1024) return "";
  if (/[\u0000-\u001f\u007f\u200b?#<>"`]/u.test(value) || /^\s|\s$/u.test(value)) return "";
  const stripped = value.replace(/[\\/]+$/, "");
  if (!stripped) return "";
  const wslUnc = normalizeWslUncFileReference(stripped);
  if (wslUnc) return wslUnc.path;
  const unified = stripped.replaceAll("\\", "/");
  const winMatch = /^([a-zA-Z]):\/(.+)$/.exec(unified);
  if (winMatch) {
    const drive = winMatch[1].toUpperCase();
    const rest = winMatch[2];
    if (rest.includes(":")) return "";
    const parts = [];
    for (const segment of rest.split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === ".." || segment.toLowerCase() === ".git" || /[ .]$/.test(segment)) return "";
      parts.push(segment);
    }
    return parts.length ? `${drive}:/${parts.join("/")}` : "";
  }
  if (unified.startsWith("/") && !unified.startsWith("//") && !unified.includes(":")) {
    const parts = [];
    for (const segment of unified.slice(1).split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === ".." || segment.toLowerCase() === ".git" || /[ .]$/.test(segment)) return "";
      parts.push(segment);
    }
    return parts.length ? `/${parts.join("/")}` : "";
  }
  return "";
}

// 统一解析可执行文件引用（标准本地路径、跨项目绝对路径/受限 WSL UNC 与工作区相对路径），
// 保持普通公网协议相对 URL（//example.com/...）与非法路径的严格拦截：
// - 默认（preferWorkspaceRelative=false，供 local-files.js 使用）：localFileReference -> normalizeAbsoluteMentionPath -> normalizeWorkspaceRelativePath；
// - preferWorkspaceRelative=true（供 markdown.js 已发送气泡 .message-file-mention 使用）：normalizeWorkspaceRelativePath -> normalizeAbsoluteMentionPath -> localFileReference。
export function resolveActionableFileReference(rawPath, { preferWorkspaceRelative = false } = {}) {
  const fromPath = path => (path ? { path, name: path.split("/").at(-1) || path, line: null } : null);
  const standard = () => localFileReference(rawPath, true, false, { decode: false });
  const relative = () => fromPath(normalizeWorkspaceRelativePath(rawPath));
  const absolute = () => fromPath(normalizeAbsoluteMentionPath(rawPath));
  return preferWorkspaceRelative ? relative() || absolute() || standard() : standard() || absolute() || relative();
}

// 扫描双引号行内文件提及内容（从开引号后首字符 `startIndex` 起至同行闭合 `"`，支持 `\"` 与 `\\` 转义，遇 `\n`/`\r`/EOF 视为未闭合），
// 供根目录 markdown-renderer.js 与 features/composer/file-mentions.js 共用，确保正文渲染与输入扫描 100% 同构。
export function scanQuotedStringEnd(source, startIndex) {
  let j = startIndex;
  let value = "";
  while (j < source.length && source[j] !== "\n" && source[j] !== "\r") {
    if (source[j] === "\\" && j + 1 < source.length && (source[j + 1] === '"' || source[j + 1] === "\\")) {
      value += source[j + 1];
      j += 2;
      continue;
    }
    if (source[j] === '"') {
      return { closed: true, value, nextIndex: j + 1 };
    }
    value += source[j];
    j++;
  }
  return { closed: false, value: "", nextIndex: startIndex };
}
