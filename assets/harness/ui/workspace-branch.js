// 工作区 Git 分支标签纯 DOM 组件：仅依赖 DOM，供输入区新建页、文件树与变更页共用，
// 避免输入区静态依赖重型 session-files.js / file-preview.js（ARCH-R10）。

const branchNode = (tag, className = "", text = "") => {
  const result = document.createElement(tag);
  result.className = className;
  result.textContent = text;
  return result;
};

export function workspaceBranchLabel(git) {
  if (!git || typeof git !== "object") return "";
  if (git.unavailable === true) return "分支不可用";
  if (typeof git.branch === "string" && git.branch.length > 0 && git.branch.length <= 16384 && !/[\u0000-\u001f\u007f]/u.test(git.branch))
    return git.branch;
  if (typeof git.detachedHead === "string" && /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu.test(git.detachedHead))
    return `分离 HEAD · ${git.detachedHead.slice(0, 8)}`;
  return git.branch === null && git.detachedHead === null ? "无 Git 分支" : "分支不可用";
}

export function setWorkspaceBranch(badge, git, placeholder = "") {
  const label = workspaceBranchLabel(git) || placeholder;
  badge.hidden = !label;
  const labelNode = badge.querySelector?.(".workspace-branch-label");
  if (labelNode) labelNode.textContent = label;
  badge.title = git?.branch === label ? `当前分支：${label}` : label;
  badge.setAttribute?.("aria-label", badge.title);
}

export function createWorkspaceBranch(git, placeholder = "") {
  const badge = branchNode("span", "workspace-branch");
  const glyph = branchNode("span", "workspace-branch-icon");
  glyph.setAttribute("aria-hidden", "true");
  glyph.innerHTML =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="4" cy="3" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="13" r="1.5"/><path d="M4 4.5v7M12 5.5v1A3.5 3.5 0 0 1 8.5 10H4"/></svg>';
  badge.append(glyph, branchNode("span", "workspace-branch-label"));
  setWorkspaceBranch(badge, git, placeholder);
  return badge;
}
