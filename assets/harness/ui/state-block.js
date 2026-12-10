// 统一状态缺省块（空态 / 无结果 / 错误缺省 / 权限受限 / 加载中）：
// 遵循用户审定的 D + E 融合定稿与 DESIGN.md 第 9 / 9.1 / 12.1 / 56.1 条：
// - 融合方案 D（细腻径向点阵底纹 + 微投影独立图标盒 + 错误/受限态仅图标后局部柔和光晕，不整块铺红）
// - 融合方案 E（density="default" 独立主区纵向居中 / density="compact" 卡片/表格/侧栏横向紧凑，避免小容器出现大空块）
// - 加载态保持认可的虚线轻背景 + 16px 线性旋转环，同样支持 default / compact 双密度。

import { createButton } from "./button.js";
import { element } from "./dom.js";
import { icon } from "./icons.js";

export const STATE_BLOCK_KINDS = Object.freeze(["empty", "no-results", "error", "permission", "loading"]);
export const STATE_BLOCK_DENSITIES = Object.freeze(["default", "compact"]);

const STATE_BLOCK_DEFAULT_ICONS = Object.freeze({
  empty: "folder",
  "no-results": "search",
  error: "warning",
  permission: "lock",
});

function normalizeStateBlockKind(kind) {
  return STATE_BLOCK_KINDS.includes(kind) ? kind : "empty";
}

function normalizeStateBlockDensity(density) {
  return STATE_BLOCK_DENSITIES.includes(density) ? density : "default";
}

function joinStateBlockClasses(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}

function createStateBlockNode(tag, className = "", text = undefined) {
  if (typeof element === "function") return element(tag, className, text);
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function setStateBlockAttr(node, name, value) {
  if (typeof node?.setAttribute === "function") node.setAttribute(name, value);
}

function removeStateBlockAttr(node, name) {
  if (typeof node?.removeAttribute === "function") node.removeAttribute(name);
}

function syncStateBlockAria(root, kind, customRole = "") {
  setStateBlockAttr(root, "role", customRole || (kind === "error" ? "alert" : "status"));
  // loading 态显式声明 aria-live="polite"；切换为其他状态时移除，避免与 role="alert" 语义冲突。
  if (kind === "loading") setStateBlockAttr(root, "aria-live", "polite");
  else removeStateBlockAttr(root, "aria-live");
}

function buildStateBlockClassName(kind, density, extra = "") {
  const tokens = ["ui-state-block", `ui-state-block--${kind}`];
  if (density === "compact") tokens.push("ui-state-block--compact");
  if (extra) tokens.push(extra);
  return joinStateBlockClasses("", tokens);
}

function resolveStateBlockActions(actions) {
  const nodes = [];
  for (const item of Array.isArray(actions) ? actions : []) {
    if (!item) continue;
    if (typeof item === "object" && ("tagName" in item || "tag" in item || typeof item.setAttribute === "function")) {
      nodes.push(item);
      continue;
    }
    if (typeof item === "object" && typeof item.label === "string") {
      nodes.push(createButton({
        size: "sm",
        variant: item.variant || "secondary",
        ...item,
      }));
    }
  }
  return nodes;
}

function renderStateBlockVisual(iconWrap, kind, iconName) {
  if (!iconWrap) return;
  if (kind === "loading") {
    // 用户要求全站加载指示统一采用方案 B 星轨彗星（sessionActive），替代旧 CSS 边框圆环。
    const spinner = createStateBlockNode("span", "ui-spinner");
    setStateBlockAttr(spinner, "aria-hidden", "true");
    if (typeof icon === "function") spinner.append(icon("sessionActive"));
    iconWrap.className = "ui-state-spinner-slot";
    iconWrap.replaceChildren(spinner);
    return;
  }
  iconWrap.className = "ui-state-icon";
  const glyph = icon(iconName || STATE_BLOCK_DEFAULT_ICONS[kind] || "folder");
  iconWrap.replaceChildren(glyph);
}

/**
 * 原位更新状态块语义、文案、密度或操作按钮，不销毁外层容器节点。
 */
export function updateStateBlock(handle, {
  kind,
  density,
  title,
  description,
  iconName,
  actions,
  className,
  role,
} = {}) {
  if (!handle?.root) return handle;
  if (kind !== undefined) handle.kind = normalizeStateBlockKind(kind);
  if (density !== undefined) handle.density = normalizeStateBlockDensity(density);
  if (iconName !== undefined) handle.iconName = iconName;
  if (className !== undefined) handle.extraClassName = className;
  if (role !== undefined) handle.customRole = role || "";

  handle.root.className = buildStateBlockClassName(handle.kind, handle.density, handle.extraClassName);
  syncStateBlockAria(handle.root, handle.kind, handle.customRole || "");

  if (kind !== undefined || iconName !== undefined) {
    renderStateBlockVisual(handle.iconWrap, handle.kind, handle.iconName);
  }
  if (title !== undefined) {
    handle.titleNode.textContent = title || "";
    handle.titleNode.hidden = !title;
  }
  if (description !== undefined) {
    handle.descNode.textContent = description || "";
    handle.descNode.hidden = !description;
  }
  if (actions !== undefined) {
    const actionNodes = resolveStateBlockActions(actions);
    handle.actionsWrap.replaceChildren(...actionNodes);
    handle.actionsWrap.hidden = !actionNodes.length;
  }
  return handle;
}

/**
 * 创建符合 D+E 融合定稿的双密度统一状态缺省块（default 主区纵向 / compact 卡片横向紧凑）。
 */
export function createStateBlock({
  kind = "empty",
  density = "default",
  title = "",
  description = "",
  iconName = "",
  actions = [],
  className = "",
  role = "",
  tag = "section",
} = {}) {
  const resolvedKind = normalizeStateBlockKind(kind);
  const resolvedDensity = normalizeStateBlockDensity(density);
  const customRole = role || "";
  const root = createStateBlockNode(tag, buildStateBlockClassName(resolvedKind, resolvedDensity, className));
  syncStateBlockAria(root, resolvedKind, customRole);

  const iconWrap = createStateBlockNode("span", resolvedKind === "loading" ? "ui-state-spinner-slot" : "ui-state-icon");
  setStateBlockAttr(iconWrap, "aria-hidden", "true");
  renderStateBlockVisual(iconWrap, resolvedKind, iconName);

  const titleNode = createStateBlockNode("strong", "ui-state-title", title || "");
  titleNode.hidden = !title;
  const descNode = createStateBlockNode("p", "ui-state-desc", description || "");
  descNode.hidden = !description;

  const actionsWrap = createStateBlockNode("div", "ui-state-actions");
  const actionNodes = resolveStateBlockActions(actions);
  if (actionNodes.length) actionsWrap.append(...actionNodes);
  actionsWrap.hidden = !actionNodes.length;

  const mainWrap = createStateBlockNode("div", "ui-state-main");
  const copyWrap = createStateBlockNode("div", "ui-state-copy");
  copyWrap.append(titleNode, descNode);
  mainWrap.append(iconWrap, copyWrap);
  root.append(mainWrap, actionsWrap);

  return {
    root,
    iconWrap,
    titleNode,
    descNode,
    actionsWrap,
    kind: resolvedKind,
    density: resolvedDensity,
    iconName,
    extraClassName: className,
    customRole,
  };
}

// 用户要求独占主内容区的缺省效果统一置于页面高度 4/6 线（上方留白 4、下方留白 6）；
// 通过显式切换 .ui-state-stage 类名控制而不依赖 :has()，兼容旧版 Android WebView。
export const STATE_STAGE_CLASS = "ui-state-stage";

export function syncStateStage(container, active) {
  if (!container?.classList?.toggle) return false;
  const enabled = Boolean(active);
  container.classList.toggle(STATE_STAGE_CLASS, enabled);
  return enabled;
}

export function syncExclusiveEmptyStage(container) {
  if (!container?.classList?.toggle) return false;
  const children = container.children;
  const sole = children?.length === 1 ? children[0] : null;
  const active = Boolean(
    sole && (
      sole.classList?.contains("welcome")
      || sole.classList?.contains("empty-conversation")
      || (sole.classList?.contains("ui-state-block") && !sole.classList?.contains("ui-state-block--compact"))
    )
  );
  return syncStateStage(container, active);
}
