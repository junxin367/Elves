import { displayWorkspaceName, displayWorkspacePath } from "../session-files.js";

export const sections = [
  ["staged", "已暂存"],
  ["unstaged", "未暂存"],
  ["untracked", "未跟踪"],
];

export const statusLabels = {
  A: "新增",
  M: "修改",
  D: "删除",
  R: "重命名",
  C: "复制",
  U: "冲突",
  T: "类型变化",
  "?": "新增",
  added: "新增",
  modified: "修改",
  deleted: "删除",
  renamed: "重命名",
  copied: "复制",
  conflicted: "冲突",
  untracked: "新增",
};

export const imageSource = value =>
  typeof value === "string" &&
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[a-zA-Z0-9+/=\s]+$/.test(value);

export function node(tag, className = "", text = "") {
  const result = document.createElement(tag);
  result.className = className;
  if (text) result.textContent = text;
  return result;
}

export function control(text, label, action, className = "") {
  const result = node("button", className, text);
  result.type = "button";
  result.title = label;
  result.setAttribute("aria-label", label);
  result.addEventListener("click", action);
  return result;
}

export function byteSize(size) {
  if (!Number.isFinite(size)) return "大小未知";
  return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB`;
}

export function statusLabel(value) {
  return statusLabels[value] || statusLabels[String(value).trim()] || String(value || "变更");
}

export function status(element, message, failed = false) {
  element.textContent = message;
  element.classList.toggle("error-text", failed);
}

export const cacheSchema = 1;
export const responseVersion = 3;
export const memoryLimit = 16 * 1024 * 1024;

export const validRevision = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const objectValue = value => value !== null && typeof value === "object" && !Array.isArray(value);
export const safeString = (value, maximum = 32768) => typeof value === "string" && value.length <= maximum;
export const validRoot = value => safeString(value) && value.length > 0;
export const validRepository = value =>
  safeString(value, 16384) &&
  (value === "" ||
    (!/[\\:\0]/.test(value) &&
      value.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git" && !/[ .]$/.test(part))));

// 用户要求多仓库全部可查：列表、详情缓存和历史导航都包含仓库身份，隔离各仓库的同名文件。
export const detailKey = file => JSON.stringify([file.repository || "", file.section, file.path]);
export const displayedPath = file => displayWorkspacePath(file.repository ? `${file.repository}/${file.path}` : file.path);
export const groupKey = (repository, section) => (repository ? JSON.stringify([repository, section]) : section);

export function fileParts(file) {
  // 与文件树保持一致：先按真实分隔符分层，再还原显示字符，不能把文件名中的映射反斜杠拆成目录。
  const parts = String(file.path).split(/[\\/]/);
  return { name: displayWorkspaceName(parts.pop() || file.path), directory: displayWorkspacePath(parts.join("/")) || "项目根目录" };
}

export function fileEntry(value) {
  return (
    objectValue(value) &&
    sections.some(([section]) => section === value.section) &&
    safeString(value.path) &&
    value.path.length > 0 &&
    safeString(value.status, 64) &&
    (value.repository == null || validRepository(value.repository)) &&
    (value.oldPath == null || safeString(value.oldPath))
  );
}

export function listResponse(value) {
  if (
    !objectValue(value) ||
    value.ok === false ||
    !validRoot(value.root) ||
    !validRevision(value.revision) ||
    !Array.isArray(value.files) ||
    value.files.length > 10000 ||
    !value.files.every(fileEntry) ||
    typeof value.truncated !== "boolean" ||
    (value.message != null && !safeString(value.message, 10000))
  )
    return null;
  let repositories;
  if (value.repositories != null) {
    if (!Array.isArray(value.repositories) || value.repositories.length > 256) return null;
    repositories = value.repositories.map(repository => {
      if (
        !objectValue(repository) ||
        !validRepository(repository.path) ||
        !validRoot(repository.root) ||
        !Number.isSafeInteger(repository.fileCount) ||
        repository.fileCount < 0 ||
        typeof repository.truncated !== "boolean" ||
        (repository.error != null && !safeString(repository.error, 10000))
      )
        return null;
      return {
        path: repository.path,
        root: repository.root,
        fileCount: repository.fileCount,
        truncated: repository.truncated,
        error: repository.error || null,
        ...(objectValue(repository.git) ? { git: repository.git } : {}),
      };
    });
    if (repositories.includes(null)) return null;
    const paths = new Set(repositories.map(repository => repository.path));
    if (paths.size !== repositories.length || value.files.some(file => typeof file.repository !== "string" || !paths.has(file.repository)))
      return null;
  } else if (value.files.some(file => file.repository != null)) return null;
  return {
    ok: true,
    root: value.root,
    revision: value.revision,
    truncated: value.truncated,
    message: value.message || null,
    ...(objectValue(value.git) ? { git: value.git } : {}),
    ...(repositories ? { repositories } : {}),
    files: value.files.map(file => ({
      section: file.section,
      path: file.path,
      status: file.status,
      ...(file.repository != null ? { repository: file.repository } : {}),
      ...(file.oldPath != null ? { oldPath: file.oldPath } : {}),
    })),
  };
}

export function detailResponse(value, file) {
  const sideValid = side =>
    side == null ||
    (objectValue(side) &&
      typeof side.exists === "boolean" &&
      Number.isFinite(side.size) &&
      side.size >= 0 &&
      (side.mime == null || safeString(side.mime, 256)) &&
      (side.dataUrl == null || imageSource(side.dataUrl)));
  if (
    !objectValue(value) ||
    value.ok === false ||
    !validRoot(value.root) ||
    !validRevision(value.revision) ||
    value.path !== file.path ||
    value.section !== file.section ||
    (value.repository != null && !validRepository(value.repository)) ||
    (value.repository || "") !== (file.repository || "") ||
    !["text", "image", "binary", "unsupported"].includes(value.kind) ||
    typeof value.truncated !== "boolean" ||
    (value.diff != null && !safeString(value.diff, 4 * 1024 * 1024)) ||
    (value.message != null && !safeString(value.message, 10000)) ||
    !sideValid(value.before) ||
    !sideValid(value.after)
  )
    return null;
  const side = value =>
    value == null
      ? null
      : {
          exists: value.exists,
          size: value.size,
          mime: value.mime || null,
          dataUrl: value.dataUrl || null,
        };
  return {
    ok: true,
    root: value.root,
    revision: value.revision,
    path: value.path,
    section: value.section,
    ...(objectValue(value.git) ? { git: value.git } : {}),
    ...(value.repository != null ? { repository: value.repository } : {}),
    kind: value.kind,
    diff: value.diff || "",
    truncated: value.truncated,
    message: value.message || null,
    before: side(value.before),
    after: side(value.after),
  };
}

export function uiState(value = {}) {
  return {
    query: safeString(value?.query, 1000) ? value.query : "",
    collapsed: Object.fromEntries(
      Object.entries(objectValue(value?.collapsed) ? value.collapsed : {})
        .filter(([key, collapsed]) => safeString(key, 32768) && collapsed === true)
        .slice(0, 768),
    ),
    scrollTop: Number.isFinite(value?.scrollTop) ? Math.max(0, value.scrollTop) : 0,
    wrap: value?.wrap === true,
  };
}

export function responseBytes(value) {
  const serialized = JSON.stringify(value);
  return typeof TextEncoder === "function" ? new TextEncoder().encode(serialized).length : serialized.length * 2;
}

export function validStored(value, p, kind, id) {
  return (
    objectValue(value) &&
    value.schema === cacheSchema &&
    value.responseVersion === responseVersion &&
    value.kind === kind &&
    value.target === p.id &&
    (kind !== "workspace-detail" || value.id === id) &&
    validRoot(value.root) &&
    value.root === value.response?.root
  );
}

export function summary(p) {
  if (p.list?.repositories) {
    if (!p.list.repositories.length) return p.list.message || "当前项目未发现 Git 仓库。";
    const count = `${p.list.repositories.length} 个仓库 · ${p.list.files.length} 项变更`;
    return p.list.truncated ? `${count}\n${p.list.message || "部分数据未完整读取。"}` : count;
  }
  return p.list?.truncated
    ? "变更较多，仅显示部分文件。"
    : p.list?.files.length
      ? `${p.list.files.length} 项变更`
      : "当前项目没有未提交变更。";
}

export function missingChangeMessage(response, file) {
  if (!response) return "未能核对变更列表，请刷新后重试。";
  const repository = response.repositories?.find(repo => repo.path === (file.repository || ""));
  if (repository?.error) return repository.error;
  if (repository?.truncated || (!repository && response.truncated)) return "变更列表尚未完整读取，请刷新后重试。";
  if (response.repositories && !repository) return "所属仓库已不在当前工作目录中，请重新打开变更列表。";
  return "";
}

export function reconcileDomChildren(parent, desired) {
  if (typeof parent.insertBefore !== "function" || typeof parent.removeChild !== "function") {
    parent.replaceChildren(...desired);
    return;
  }
  const keep = new Set(desired);
  for (const child of [...parent.children]) if (!keep.has(child)) parent.removeChild(child);
  for (let index = 0; index < desired.length; index++) {
    const next = desired[index],
      current = parent.children[index] || null;
    if (current !== next) parent.insertBefore(next, current);
  }
}
