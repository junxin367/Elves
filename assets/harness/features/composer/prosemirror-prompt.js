// 基于纯 ProseMirror 的会话编辑区内核（对齐 Codex App 26.1120.6357.0 架构）：
// - 单源文档模型：doc -> paragraph+ -> (text | skillMention | goalBadge | scheduledBadge)*；
// - 三类内联原子节点均为 inline: true, atom: true, selectable: false, draggable: false（nodeSize === 1），
//   彻底消除“0 长度纯文本 + 旁路 _offset 数组 + 手写 DOM Range 反推”导致的半选/0 字符擦边/跨芯片漂移；
// - 通过 textBetween(..., "\uFFFC") 投影原子节点为对象占位符隔离 Slash 边界；
// - 通过 clipboardSerializer / clipboardTextSerializer + prosemirror-history 统一复制粘贴与单步原子撤销；
// - 配套 Atom 选中态 Decoration（data-composer-inline-atom-selected）与 Home/End 边界防卡死插件。

import {
  DOMSerializer,
  Decoration,
  DecorationSet,
  EditorState,
  EditorView,
  Fragment,
  Plugin,
  PluginKey,
  Schema,
  Slice,
  TextSelection,
  baseKeymap,
  chainCommands,
  closeHistory,
  deleteSelection,
  history,
  joinBackward,
  joinForward,
  keymap,
  redo,
  splitBlock,
  undo,
} from "../../vendor/prosemirror.esm.js";
import {
  COMMAND_SKILL_NAME_RE,
  canonicalSkillPathKey,
  commandSkillBackendFromPath,
  isCommandSkillPath,
  isOpenableSkillPath,
  normalizeSkillFilePath,
  skillPathAllowedForBackend,
} from "../../skill-path.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { goalComposerIcon } from "./skill-catalog.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import {
  MAX_FILE_MENTIONS,
  computeFileMentionDisplayMap,
  fileMentionDisplayKey,
  formatFileMentionToken,
  normalizeFileMentionPath,
  parseFileMentionPath,
} from "./file-mentions.js";
import {
  MAX_INLINE_QUOTES,
  formatInlineQuoteToken,
  isInlineQuoteCandidate,
  normalizeInlineQuoteEntry,
  normalizeQuoteInput,
  quoteIconName,
} from "../quotes/model.js";

export const GOAL_TOKEN_KEY = "composer-goal";
export const SCHEDULED_TOKEN_KEY = "composer-scheduled";
export const MAX_CODEX_SKILLS = 16;
const SKILL_NAME_RE = /^[\p{L}_][\p{L}\p{N}_.:/-]*$/u;
const ATOM_NODE_NAMES = new Set(["skillMention", "fileMention", "inlineQuote", "goalBadge", "scheduledBadge"]);
const META_SYNC_SOURCE = "elvesSyncSource";
const META_IS_UNDO_REDO = "history$";

export function pmSkillIdentity(skill) {
  const name = String(skill?.name || "").trim();
  const path = String(skill?.path || "");
  return `${name}\0${canonicalSkillPathKey(path)}`;
}

export function pmSkillNodeKey(skill) {
  return encodeURIComponent(pmSkillIdentity(skill));
}

export function pmFileMentionNodeKey(fileMention) {
  const path = normalizeFileMentionPath(fileMention?.path || "");
  if (!path) return "";
  const projectId = typeof fileMention?.projectId === "string" ? fileMention.projectId.trim() : "";
  return projectId ? `file:${encodeURIComponent(projectId)}:${encodeURIComponent(path)}` : `file:${encodeURIComponent(path)}`;
}

export function pmInlineQuoteNodeKey(quote) {
  const id = String(quote?.id || "").trim();
  if (id) return `quote:${encodeURIComponent(id)}`;
  const text = String(quote?.text || "").trim();
  return text ? `quote-text:${encodeURIComponent(text)}` : "";
}

function generateInlineQuoteId() {
  return `iq-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function pmSkillVisibleName(skill) {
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

function sanitizeDisplayName(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 256);
}

function createSkillIconElement() {
  // 用户要求编辑框与消息气泡中的内联 Skill 标签统一使用最新双层技能卡图标（skillCard），与会话技能行和设置页保持一致。
  const node = icon("skillCard");
  node.className = "inline-skill-icon";
  return node;
}

export function createSkillChipElement(skill) {
  const node = element("span", "inline-skill");
  const label = pmSkillVisibleName(skill);
  const rawName = String(skill?.name || "").trim();
  const rawPath = typeof skill?.path === "string" ? skill.path.trim() : "";
  const rawBackend =
    commandSkillBackendFromPath(rawPath) || (skill?.backend === "claude" || skill?.backend === "antigravity" ? skill.backend : "");
  const isCommand = isCommandSkillPath(rawPath) || rawBackend === "claude" || rawBackend === "antigravity";
  node.contentEditable = "false";
  node.dataset.elvesSkill = "1";
  node.dataset.skillKey = pmSkillNodeKey({ name: rawName, path: rawPath });
  if (rawName) {
    node.dataset.skillName = rawName;
    node.setAttribute("data-prompt-link-label", isCommand ? `/${rawName}` : `$${rawName}`);
  }
  if (rawPath) {
    node.dataset.skillPath = rawPath;
    node.setAttribute("data-prompt-link-href", rawPath);
  }
  if (rawBackend) node.dataset.skillBackend = rawBackend;
  node.dataset.skillDisplayName = label;
  if (isOpenableSkillPath(rawPath)) {
    node.dataset.skillOpenable = "true";
  } else if (!rawPath) {
    // 对齐 Codex App：未解析/失效 Skill（path 为空）呈现淡灰半透明降级态。
    node.dataset.skillUnresolved = "true";
  }
  node.setAttribute("aria-label", `Skill：${label}`);
  node.title = label;
  node.append(createSkillIconElement(), element("span", "inline-skill-name", label));
  return node;
}

function createFileMentionIconElement(isDir) {
  const node = icon(isDir ? "folderClosed" : "document");
  node.className = "inline-file-icon";
  return node;
}

function renderFileMentionNameElement(nameEl, display) {
  if (!nameEl) return;
  const prefix = display?.prefix || "";
  const base = display?.base || "";
  const expectedKey = `${prefix}\0${base}`;
  if (nameEl.dataset.displayKey === expectedKey) return;
  nameEl.dataset.displayKey = expectedKey;
  nameEl.textContent = "";
  if (prefix) {
    nameEl.append(element("span", "inline-file-dir-prefix", prefix));
  }
  if (base) {
    nameEl.append(document.createTextNode(base));
  }
}

// 用户拍板方案 A（2026-12-08）：编辑区行内 `@` 工作区文件/目录原子芯片，
// 使用 14×14 线性文件/目录图标 + 青绿无底框样式（与已发送气泡 .message-file-mention 100% 同款），
// 重名时由重名消歧插件在 .inline-file-name 内前置弱化父目录 .inline-file-dir-prefix。
export function createFileMentionChipElement(fileMention, displayInfo = null) {
  const parsed = parseFileMentionPath(fileMention?.path || "");
  const path = parsed.path;
  const isDir = fileMention?.isDir === true || parsed.isDirHint;
  const unresolved = fileMention?.unresolved === true;
  const projectId = typeof fileMention?.projectId === "string" ? fileMention.projectId.trim().slice(0, 160) : "";
  const displayPath = path ? (isDir ? `${path}/` : path) : "";
  const baseFallback = path ? `${path.split("/").at(-1) || path}${isDir ? "/" : ""}` : "";
  const display = displayInfo || { prefix: "", base: baseFallback, fullText: baseFallback };

  const node = element("span", "inline-file");
  node.contentEditable = "false";
  node.dataset.elvesFileMention = "1";
  if (path) {
    node.dataset.fileMentionPath = path;
    node.dataset.fileKey = pmFileMentionNodeKey({ path, projectId });
  }
  node.dataset.fileMentionDir = isDir ? "true" : "false";
  if (projectId) node.dataset.fileMentionProjectId = projectId;
  if (unresolved) node.dataset.fileMentionUnresolved = "true";
  node.setAttribute("aria-label", `${isDir ? "目录" : "文件"}：${displayPath}`);
  node.title = displayPath;
  const nameEl = element("span", "inline-file-name");
  renderFileMentionNameElement(nameEl, display);
  node.append(createFileMentionIconElement(isDir), nameEl);
  return node;
}

// 用户要求（2026-12-09）：短内容引用（无路径、单行、<=60 字符）直接以行内原子芯片嵌入编辑信息正文，
// 保持与顶部引用一致的语义图标与紧凑视觉，支持光标前后穿插打字、点击预览/定位/移除与单步退格删除。
export function createInlineQuoteChipElement(quote) {
  const kind = quote?.kind === "code" ? "code" : "message";
  const role = typeof quote?.role === "string" ? quote.role.trim() : "";
  const id = String(quote?.id || "").trim() || generateInlineQuoteId();
  const text = String(quote?.text || "").trim();
  const node = element("span", "inline-quote");
  node.contentEditable = "false";
  node.dataset.elvesInlineQuote = "1";
  node.dataset.quoteId = id;
  node.dataset.quoteKey = pmInlineQuoteNodeKey({ id, text });
  node.dataset.kind = kind;
  if (role) node.dataset.role = role;
  if (quote?.sourceMessageId) node.dataset.inlineQuoteSourceMessageId = String(quote.sourceMessageId);
  if (quote?.sourceThreadId) node.dataset.inlineQuoteSourceThreadId = String(quote.sourceThreadId);
  if (quote?.language) node.dataset.inlineQuoteLanguage = String(quote.language);
  node.dataset.inlineQuoteText = text;
  node.setAttribute("role", "button");
  node.setAttribute("aria-label", `预览引用：${text}`);
  node.title = text;
  const ico = icon(quoteIconName({ kind, role }));
  ico.className = "inline-quote-icon";
  const labelEl = element("span", `inline-quote-label${kind === "code" ? " is-mono" : ""}`, text);
  node.append(ico, labelEl);
  return node;
}

export function createGoalChipElement() {
  const node = element("span", "inline-goal");
  const glyph = goalComposerIcon();
  node.contentEditable = "false";
  node.setAttribute("aria-label", "目标模式");
  node.title = "目标模式：删除此标签可取消，保留正文、Skill 和图片";
  glyph.className = "inline-skill-icon";
  node.append(glyph, element("span", "inline-skill-name", "目标"));
  return node;
}

// 用户确认编辑框标记为“时钟图标 + 定时发送 · 今天 HH:mm”，点击打开时间选择器且保留原光标。
export function createScheduledChipElement(sendAtMs) {
  const node = element("span", "inline-scheduled");
  const glyph = icon("recent");
  const label = `定时发送 · ${scheduledTimeLabel(sendAtMs)}`;
  node.contentEditable = "false";
  node.setAttribute("role", "button");
  node.setAttribute("aria-label", label);
  node.title = `${label}：点击修改时间，删除此标记可取消`;
  node.onpointerdown = event => {
    if (event.isPrimary && event.button === 0) event.preventDefault();
  };
  glyph.className = "inline-skill-icon";
  node.append(glyph, element("span", "inline-skill-name", label));
  return node;
}

export const promptSchema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: {
      content: "inline*",
      group: "block",
      parseDOM: [{ tag: "p" }, { tag: "div" }],
      toDOM() {
        return ["p", 0];
      },
    },
    text: { group: "inline" },
    skillMention: {
      inline: true,
      group: "inline",
      atom: true,
      selectable: false,
      draggable: false,
      attrs: {
        name: { default: "" },
        path: { default: "" },
        displayName: { default: "" },
        backend: { default: "" },
      },
      leafText(node) {
        if (
          (isCommandSkillPath(node.attrs.path) || node.attrs.backend === "claude" || node.attrs.backend === "antigravity") &&
          node.attrs.name
        ) {
          return `/${node.attrs.name}`;
        }
        return pmSkillVisibleName(node.attrs);
      },
      parseDOM: [
        {
          tag: "span[data-skill-path][data-skill-name]",
          getAttrs(dom) {
            const hasElvesMarker = Boolean(
              dom.classList?.contains("inline-skill") ||
                dom.classList?.contains("message-skill") ||
                dom.getAttribute?.("data-elves-skill") === "1",
            );
            if (!hasElvesMarker) return false;
            const rawName = String(dom.getAttribute?.("data-skill-name") || "").trim();
            const rawPath = normalizeSkillFilePath(dom.getAttribute?.("data-skill-path") || "");
            const isCmdSkill = isCommandSkillPath(rawPath);
            const validName = isCmdSkill ? COMMAND_SKILL_NAME_RE.test(rawName) : SKILL_NAME_RE.test(rawName);
            if (!rawName || !validName || (!isCmdSkill && !isOpenableSkillPath(rawPath))) return false;
            const attrDisplay = sanitizeDisplayName(dom.getAttribute?.("data-skill-display-name") || "");
            const textContent = sanitizeDisplayName(dom.textContent || "");
            if (!textContent) return false;
            const isPartial = !!attrDisplay && textContent !== attrDisplay && textContent !== rawName;
            if (isPartial) return false;
            const displayName = attrDisplay || textContent;
            const rawBackend =
              commandSkillBackendFromPath(rawPath) ||
              (["claude", "antigravity"].includes(dom.getAttribute?.("data-skill-backend")) ? dom.getAttribute("data-skill-backend") : "");
            return {
              name: rawName,
              path: rawPath,
              displayName: displayName && displayName !== rawName ? displayName : "",
              backend: rawBackend,
            };
          },
        },
      ],
      toDOM(node) {
        const rawName = String(node.attrs.name || "").trim();
        const rawPath = String(node.attrs.path || "").trim();
        const label = pmSkillVisibleName(node.attrs);
        const cmdBackend =
          commandSkillBackendFromPath(rawPath) ||
          (node.attrs.backend === "claude" || node.attrs.backend === "antigravity" ? node.attrs.backend : "");
        return [
          "span",
          {
            class: "inline-skill",
            "data-elves-skill": "1",
            "data-skill-name": rawName,
            "data-skill-path": rawPath,
            "data-skill-display-name": label,
            ...(cmdBackend ? { "data-skill-backend": cmdBackend } : {}),
            "data-prompt-link-href": rawPath,
            "data-prompt-link-label": rawName ? (cmdBackend ? `/${rawName}` : `$${rawName}`) : "",
          },
          label,
        ];
      },
    },
    fileMention: {
      inline: true,
      group: "inline",
      atom: true,
      selectable: false,
      draggable: false,
      attrs: {
        path: { default: "" },
        isDir: { default: false },
        unresolved: { default: false },
        projectId: { default: "" },
      },
      leafText(node) {
        return formatFileMentionToken(node.attrs.path, node.attrs.isDir === true);
      },
      parseDOM: [
        {
          tag: 'span[data-elves-file-mention="1"][data-file-mention-path]',
          getAttrs(dom) {
            const parsed = parseFileMentionPath(dom.getAttribute?.("data-file-mention-path") || "");
            if (!parsed.path) return false;
            const dirAttr = dom.getAttribute?.("data-file-mention-dir");
            const isDir = dirAttr === "true" || dirAttr === "1" || parsed.isDirHint;
            const unresolved = dom.getAttribute?.("data-file-mention-unresolved") === "true";
            const projectId = String(dom.getAttribute?.("data-file-mention-project-id") || "")
              .trim()
              .slice(0, 160);
            return { path: parsed.path, isDir, unresolved, projectId };
          },
        },
      ],
      toDOM(node) {
        const path = normalizeFileMentionPath(node.attrs.path || "");
        const isDir = node.attrs.isDir === true;
        const unresolved = node.attrs.unresolved === true;
        const projectId = typeof node.attrs.projectId === "string" ? node.attrs.projectId.trim().slice(0, 160) : "";
        const token = formatFileMentionToken(path, isDir);
        const base = path ? `${path.split("/").at(-1) || path}${isDir ? "/" : ""}` : "";
        return [
          "span",
          {
            class: "inline-file",
            "data-elves-file-mention": "1",
            "data-file-mention-path": path,
            "data-file-mention-dir": isDir ? "true" : "false",
            ...(projectId ? { "data-file-mention-project-id": projectId } : {}),
            ...(unresolved ? { "data-file-mention-unresolved": "true" } : {}),
            "data-file-mention-token": token,
          },
          base || token,
        ];
      },
    },
    inlineQuote: {
      inline: true,
      group: "inline",
      atom: true,
      selectable: false,
      draggable: false,
      attrs: {
        id: { default: "" },
        kind: { default: "message" },
        role: { default: "" },
        sourceMessageId: { default: "" },
        sourceThreadId: { default: "" },
        language: { default: "" },
        text: { default: "" },
      },
      leafText(node) {
        return formatInlineQuoteToken({
          kind: node.attrs.kind === "code" ? "code" : "message",
          text: node.attrs.text || "",
        });
      },
      parseDOM: [
        {
          tag: 'span[data-elves-inline-quote="1"][data-inline-quote-text]',
          getAttrs(dom) {
            const rawText = dom.getAttribute?.("data-inline-quote-text") || "";
            const normalized = normalizeQuoteInput({
              kind: dom.getAttribute?.("data-kind") === "code" ? "code" : "message",
              role: dom.getAttribute?.("data-role") || undefined,
              sourceMessageId: dom.getAttribute?.("data-inline-quote-source-message-id") || undefined,
              sourceThreadId: dom.getAttribute?.("data-inline-quote-source-thread-id") || undefined,
              language: dom.getAttribute?.("data-inline-quote-language") || undefined,
              placement: "inline",
              text: rawText,
            });
            if (!normalized || !isInlineQuoteCandidate(normalized)) return false;
            const visibleText = sanitizeDisplayName(dom.querySelector?.(".inline-quote-label")?.textContent || dom.textContent || "");
            if (!visibleText || visibleText !== sanitizeDisplayName(normalized.text)) return false;
            return {
              id: generateInlineQuoteId(),
              kind: normalized.kind,
              role: normalized.role || "",
              sourceMessageId: normalized.sourceMessageId || "",
              sourceThreadId: normalized.sourceThreadId || "",
              language: normalized.language || "",
              text: normalized.text,
            };
          },
        },
      ],
      toDOM(node) {
        const kind = node.attrs.kind === "code" ? "code" : "message";
        const text = String(node.attrs.text || "");
        return [
          "span",
          {
            class: "inline-quote",
            "data-elves-inline-quote": "1",
            "data-kind": kind,
            ...(node.attrs.role ? { "data-role": node.attrs.role } : {}),
            ...(node.attrs.sourceMessageId ? { "data-inline-quote-source-message-id": node.attrs.sourceMessageId } : {}),
            ...(node.attrs.sourceThreadId ? { "data-inline-quote-source-thread-id": node.attrs.sourceThreadId } : {}),
            ...(node.attrs.language ? { "data-inline-quote-language": node.attrs.language } : {}),
            "data-inline-quote-text": text,
          },
          text,
        ];
      },
    },
    goalBadge: {
      inline: true,
      group: "inline",
      atom: true,
      selectable: false,
      draggable: false,
      attrs: {},
      leafText() {
        return "";
      },
      toDOM() {
        return ["span", { class: "inline-goal", contenteditable: "false", "aria-label": "目标模式" }, "目标"];
      },
    },
    scheduledBadge: {
      inline: true,
      group: "inline",
      atom: true,
      selectable: false,
      draggable: false,
      attrs: { sendAtMs: { default: 0 } },
      leafText() {
        return "";
      },
      toDOM(node) {
        const label = `定时发送 · ${scheduledTimeLabel(node.attrs.sendAtMs)}`;
        return ["span", { class: "inline-scheduled", contenteditable: "false", role: "button", "aria-label": label }, label];
      },
    },
  },
  marks: {},
});

const baseClipboardSerializer = DOMSerializer.fromSchema(promptSchema);
const clipboardDomSerializer = new DOMSerializer(
  {
    ...baseClipboardSerializer.nodes,
    // 合法 DOMOutputSpec 兜底（防止直接调用 serializeNode 时抛 RangeError）；
    // 实际序列化片段前由下方 serializeFragment 经 sanitizePastedFragment 彻底剥离 goalBadge / scheduledBadge。
    goalBadge: () => ["span", { "data-elves-omit": "1" }],
    scheduledBadge: () => ["span", { "data-elves-omit": "1" }],
  },
  baseClipboardSerializer.marks,
);
const origSerializeFragment = clipboardDomSerializer.serializeFragment.bind(clipboardDomSerializer);
clipboardDomSerializer.serializeFragment = (fragment, options, target) => {
  const cleaned = sanitizePastedFragment(fragment, true).fragment;
  return origSerializeFragment(cleaned, options, target);
};

function isAtomNode(node) {
  return Boolean(node && ATOM_NODE_NAMES.has(node.type.name));
}

function atomNodeKey(node) {
  if (!node) return null;
  if (node.type.name === "goalBadge") return GOAL_TOKEN_KEY;
  if (node.type.name === "scheduledBadge") return SCHEDULED_TOKEN_KEY;
  if (node.type.name === "skillMention") return pmSkillNodeKey(node.attrs);
  if (node.type.name === "fileMention") return pmFileMentionNodeKey(node.attrs);
  if (node.type.name === "inlineQuote") return pmInlineQuoteNodeKey(node.attrs);
  return null;
}

// 纯文档坐标工具：doc 中多段落以 "\n" 拼接，所有原子节点贡献 0 纯文本长度但占据 1 文档位置（nodeSize === 1）。
export function docToPlainText(doc) {
  if (!doc) return "";
  const lines = [];
  for (let idx = 0; idx < doc.childCount; idx++) {
    const para = doc.child(idx);
    let line = "";
    para.forEach(child => {
      if (child.isText) line += child.text;
    });
    lines.push(line);
  }
  return lines.join("\n");
}

export function extractStateFromDoc(doc) {
  const skills = [];
  const fileMentions = [];
  const inlineQuotes = [];
  let hasGoal = false;
  let scheduledAtMs = null;
  let offset = 0;
  let inlineOrder = 0;
  for (let pIdx = 0; pIdx < doc.childCount; pIdx++) {
    if (pIdx > 0) offset += 1;
    const para = doc.child(pIdx);
    para.forEach(child => {
      if (child.isText) {
        offset += child.text.length;
      } else if (child.type.name === "skillMention") {
        const name = String(child.attrs.name || "").trim();
        const path = String(child.attrs.path || "");
        const displayName = String(child.attrs.displayName || "").trim();
        const cmdBackend =
          commandSkillBackendFromPath(path) ||
          (child.attrs.backend === "claude" || child.attrs.backend === "antigravity" ? child.attrs.backend : "");
        skills.push({
          name,
          path,
          ...(cmdBackend ? { backend: cmdBackend, command: name } : {}),
          ...(displayName && displayName !== name ? { displayName } : {}),
          _offset: offset,
          _order: inlineOrder++,
        });
      } else if (child.type.name === "fileMention") {
        const path = normalizeFileMentionPath(child.attrs.path || "");
        if (path) {
          const isDir = child.attrs.isDir === true;
          const name = path.split("/").at(-1) || path;
          const projectId = typeof child.attrs.projectId === "string" ? child.attrs.projectId.trim().slice(0, 160) : "";
          fileMentions.push({
            path,
            name,
            isDir,
            unresolved: child.attrs.unresolved === true,
            ...(projectId ? { projectId } : {}),
            _offset: offset,
            _order: inlineOrder++,
          });
        }
      } else if (child.type.name === "inlineQuote") {
        const entry = normalizeInlineQuoteEntry({
          id: child.attrs.id || undefined,
          kind: child.attrs.kind === "code" ? "code" : "message",
          role: child.attrs.role || undefined,
          sourceMessageId: child.attrs.sourceMessageId || undefined,
          sourceThreadId: child.attrs.sourceThreadId || undefined,
          language: child.attrs.language || undefined,
          text: child.attrs.text || "",
          _offset: offset,
          _order: inlineOrder++,
        });
        if (entry) inlineQuotes.push(entry);
      } else if (child.type.name === "goalBadge") {
        hasGoal = true;
      } else if (child.type.name === "scheduledBadge") {
        const ms = Number(child.attrs.sendAtMs);
        if (Number.isFinite(ms) && ms > 0) scheduledAtMs = ms;
      }
    });
  }
  return { text: docToPlainText(doc), skills, fileMentions, inlineQuotes, hasGoal, scheduledAtMs };
}

export function docTokenPlacements(doc, view = null) {
  const placements = [];
  if (!doc) return placements;
  let offset = 0;
  let paraStart = 0;
  for (let pIdx = 0; pIdx < doc.childCount; pIdx++) {
    if (pIdx > 0) offset += 1;
    const para = doc.child(pIdx);
    let innerPos = paraStart + 1;
    for (let cIdx = 0; cIdx < para.childCount; cIdx++) {
      const child = para.child(cIdx);
      if (child.isText) {
        offset += child.text.length;
      } else if (isAtomNode(child)) {
        const key = atomNodeKey(child);
        const domNode = view ? view.nodeDOM(innerPos) || null : null;
        placements.push({ key, nodeType: child.type.name, attrs: child.attrs, node: domNode, pmPos: innerPos, offset });
      }
      innerPos += child.nodeSize;
    }
    paraStart += para.nodeSize;
  }
  return placements;
}

export function pmPosToPlainOffset(doc, targetPos) {
  const clamped = Math.min(doc.content.size, Math.max(0, targetPos));
  let offset = 0;
  let paraStart = 0;
  for (let pIdx = 0; pIdx < doc.childCount; pIdx++) {
    const para = doc.child(pIdx);
    const paraEnd = paraStart + para.nodeSize;
    if (pIdx > 0) {
      if (clamped <= paraStart) return offset;
      offset += 1;
    }
    if (clamped <= paraStart + 1) return offset;
    if (clamped >= paraEnd - 1) {
      para.forEach(child => {
        if (child.isText) offset += child.text.length;
      });
      if (clamped < paraEnd) return offset;
      paraStart = paraEnd;
      continue;
    }
    let pos = paraStart + 1;
    for (let cIdx = 0; cIdx < para.childCount; cIdx++) {
      const child = para.child(cIdx);
      if (clamped <= pos) return offset;
      if (child.isText) {
        if (clamped < pos + child.nodeSize) return offset + (clamped - pos);
        offset += child.text.length;
      }
      pos += child.nodeSize;
    }
    return offset;
  }
  return offset;
}

export function pmTokensBeforePos(doc, targetPos) {
  const keys = new Set();
  const clamped = Math.min(doc.content.size, Math.max(0, targetPos));
  doc.nodesBetween(0, clamped, (node, pos) => {
    if (isAtomNode(node) && pos + node.nodeSize <= clamped) {
      const key = atomNodeKey(node);
      if (key) keys.add(key);
    }
  });
  return keys;
}

export function plainOffsetToPmPos(doc, targetOffset, afterTokens = true) {
  const totalPlain = docToPlainText(doc).length;
  const clamped = Math.min(totalPlain, Math.max(0, Number.isFinite(targetOffset) ? targetOffset : 0));
  const wantAfterToken = key => {
    if (key === GOAL_TOKEN_KEY || key === SCHEDULED_TOKEN_KEY) return true;
    if (typeof afterTokens?.has === "function") return afterTokens.has(key);
    return Boolean(afterTokens);
  };
  let offset = 0;
  let paraStart = 0;
  for (let pIdx = 0; pIdx < doc.childCount; pIdx++) {
    const para = doc.child(pIdx);
    if (pIdx > 0) {
      offset += 1;
    }
    let pos = paraStart + 1;
    let paraPlainLen = 0;
    para.forEach(child => {
      if (child.isText) paraPlainLen += child.text.length;
    });
    if (clamped > offset + paraPlainLen && pIdx < doc.childCount - 1) {
      offset += paraPlainLen;
      paraStart += para.nodeSize;
      continue;
    }
    for (let cIdx = 0; cIdx < para.childCount; cIdx++) {
      const child = para.child(cIdx);
      if (isAtomNode(child)) {
        const key = atomNodeKey(child);
        if (offset === clamped && !wantAfterToken(key)) return pos;
        pos += child.nodeSize;
        continue;
      }
      if (child.isText) {
        const len = child.text.length;
        if (clamped < offset + len) return pos + (clamped - offset);
        if (clamped === offset + len) {
          pos += len;
          offset += len;
          // 紧接其后的原子节点按 afterTokens 决定是否越过。
          let look = cIdx + 1;
          while (look < para.childCount && isAtomNode(para.child(look))) {
            const nextAtom = para.child(look);
            if (!wantAfterToken(atomNodeKey(nextAtom))) return pos;
            pos += nextAtom.nodeSize;
            look++;
          }
          return pos;
        }
        offset += len;
        pos += len;
      }
    }
    return pos;
  }
  return Math.max(1, doc.content.size - 1);
}

export function buildDocFromParts(text = "", skills = [], goalMode = false, scheduledAt = null, fileMentions = [], inlineQuotes = []) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  const seenSkillIds = new Set();
  const inlineAtoms = [];
  let skillCount = 0;
  for (const item of Array.isArray(skills) ? skills : []) {
    if (!item?.name) continue;
    const id = pmSkillIdentity(item);
    if (seenSkillIds.has(id)) continue;
    seenSkillIds.add(id);
    if (skillCount >= MAX_CODEX_SKILLS) break;
    inlineAtoms.push({
      kind: "skill",
      kindOrder: 0,
      item,
      index: skillCount++,
      order: Number.isFinite(item._order) ? item._order : null,
      offset: Math.min(source.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0)),
    });
  }
  let fileCount = 0;
  for (const item of Array.isArray(fileMentions) ? fileMentions : []) {
    const parsed = parseFileMentionPath(item?.path || "");
    if (!parsed.path) continue;
    if (fileCount >= MAX_FILE_MENTIONS) break;
    inlineAtoms.push({
      kind: "fileMention",
      kindOrder: 1,
      item: {
        path: parsed.path,
        isDir: item?.isDir === true || item?.isDirHint === true || parsed.isDirHint,
        unresolved: item?.unresolved === true,
        projectId: typeof item?.projectId === "string" ? item.projectId.trim().slice(0, 160) : "",
      },
      index: fileCount++,
      order: Number.isFinite(item?._order) ? item._order : null,
      offset: Math.min(source.length, Math.max(0, Number.isFinite(item?._offset) ? item._offset : 0)),
    });
  }
  let quoteCount = 0;
  const seenQuoteIds = new Set();
  for (const item of Array.isArray(inlineQuotes) ? inlineQuotes : []) {
    const normalized = normalizeInlineQuoteEntry(item, source.length);
    if (!normalized) continue;
    if (quoteCount >= MAX_INLINE_QUOTES) break;
    const id = seenQuoteIds.has(normalized.id) ? generateInlineQuoteId() : normalized.id;
    seenQuoteIds.add(id);
    inlineAtoms.push({
      kind: "inlineQuote",
      kindOrder: 2,
      item: {
        id,
        kind: normalized.kind,
        role: normalized.role || "",
        sourceMessageId: normalized.sourceMessageId || "",
        sourceThreadId: normalized.sourceThreadId || "",
        language: normalized.language || "",
        text: normalized.text,
      },
      index: quoteCount++,
      order: Number.isFinite(item?._order) ? item._order : null,
      offset: Math.min(source.length, Math.max(0, Number.isFinite(item?._offset) ? item._offset : 0)),
    });
  }
  inlineAtoms.sort((a, b) => {
    if (a.offset !== b.offset) return a.offset - b.offset;
    if (a.order != null && b.order != null) {
      if (a.order !== b.order) return a.order - b.order;
    } else if (a.kindOrder !== b.kindOrder) {
      return a.kindOrder - b.kindOrder;
    }
    if (a.kindOrder !== b.kindOrder) return a.kindOrder - b.kindOrder;
    return a.index - b.index;
  });

  const lines = source.split("\n");
  const paragraphs = [];
  let atomIdx = 0;
  let globalOffset = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const lineStart = globalOffset;
    const lineEnd = lineStart + line.length;
    const inlineNodes = [];

    if (lineIdx === 0) {
      const ms = Number(scheduledAt);
      if (Number.isFinite(ms) && ms > 0) {
        inlineNodes.push(promptSchema.nodes.scheduledBadge.create({ sendAtMs: ms }));
      } else if (goalMode) {
        inlineNodes.push(promptSchema.nodes.goalBadge.create());
      }
    }

    let cursor = lineStart;
    while (atomIdx < inlineAtoms.length && inlineAtoms[atomIdx].offset <= lineEnd) {
      const entry = inlineAtoms[atomIdx++];
      if (entry.offset > cursor) {
        const chunk = source.slice(cursor, entry.offset);
        if (chunk) inlineNodes.push(promptSchema.text(chunk));
        cursor = entry.offset;
      }
      if (entry.kind === "fileMention") {
        inlineNodes.push(
          promptSchema.nodes.fileMention.create({
            path: entry.item.path,
            isDir: entry.item.isDir,
            unresolved: entry.item.unresolved,
            projectId: typeof entry.item.projectId === "string" ? entry.item.projectId.trim().slice(0, 160) : "",
          }),
        );
      } else if (entry.kind === "inlineQuote") {
        inlineNodes.push(promptSchema.nodes.inlineQuote.create(entry.item));
      } else {
        const rawName = String(entry.item.name || "").trim();
        const rawPath = typeof entry.item.path === "string" ? entry.item.path.trim() : "";
        const displayName = typeof entry.item.displayName === "string" ? entry.item.displayName.trim() : "";
        const rawBackend =
          commandSkillBackendFromPath(rawPath) ||
          (entry.item.backend === "claude" || entry.item.backend === "antigravity" ? entry.item.backend : "");
        inlineNodes.push(
          promptSchema.nodes.skillMention.create({
            name: rawName,
            path: rawPath,
            displayName: displayName && displayName !== rawName ? displayName : "",
            backend: rawBackend,
          }),
        );
      }
    }
    if (cursor < lineEnd) {
      const tail = source.slice(cursor, lineEnd);
      if (tail) inlineNodes.push(promptSchema.text(tail));
    }
    paragraphs.push(promptSchema.nodes.paragraph.create(null, inlineNodes));
    globalOffset = lineEnd + 1;
  }
  return promptSchema.nodes.doc.create(null, paragraphs);
}

// 剪贴板 AST 序列化（对齐 Codex App clipboardSerializer / clipboardTextSerializer）：
// 仅从 ProseMirror Slice 序列化，彻底不经过浏览器 DOM Range.cloneContents()，消除半选与 0 字符空壳。
export function serializePmSliceText(slice) {
  if (!slice?.content?.size) return "";
  return slice.content.textBetween(0, slice.content.size, "\n", node => {
    const leaf = node.type.spec.leafText;
    return typeof leaf === "function" ? leaf(node) : "";
  });
}

export function serializePmRangeForClipboard(doc, from, to, { includePlainOnly = false } = {}) {
  if (!doc || !(to > from)) return null;
  let hasRichAtom = false;
  doc.nodesBetween(from, to, (node, pos) => {
    if (
      (node.type.name === "skillMention" || node.type.name === "fileMention" || node.type.name === "inlineQuote") &&
      pos >= from &&
      pos + node.nodeSize <= to
    ) {
      hasRichAtom = true;
    }
  });
  const slice = doc.slice(from, to);
  const plain = serializePmSliceText(slice);
  if (!hasRichAtom) {
    return includePlainOnly ? { plain, html: null, plainOnly: true } : null;
  }
  const wrap = document.createElement("div");
  const frag = clipboardDomSerializer.serializeFragment(slice.content);
  wrap.append(frag);
  // 将单段落外层 <p> 摊平，多段落保留 <p> 以维持粘贴后段落换行一致。
  const children = [...wrap.childNodes];
  let html = "";
  if (children.length === 1 && children[0].nodeType === 1 && children[0].tagName === "P") {
    html = children[0].innerHTML;
  } else {
    html = wrap.innerHTML;
  }
  return { plain, html, plainOnly: false };
}

function resolveDomPointToPmPos(view, container, offset, side = "collapsed") {
  const atomEl = (container?.nodeType === 1 ? container : container?.parentElement)?.closest?.(
    ".inline-skill, .inline-file, .inline-quote, .inline-goal, .inline-scheduled",
  );
  if (atomEl && view.dom.contains(atomEl)) {
    const parent = atomEl.parentNode;
    const childIdx = parent ? Array.prototype.indexOf.call(parent.childNodes, atomEl) : -1;
    const atomBefore = parent && childIdx >= 0 ? view.posAtDOM(parent, childIdx) : view.posAtDOM(atomEl, 0, -1);
    const atomAfter = Math.min(view.state.doc.content.size, atomBefore + 1);
    if (container === atomEl) {
      if (offset <= 0) return atomBefore;
      if (offset >= (atomEl.childNodes?.length ?? 0)) return atomAfter;
      return side === "start" ? atomAfter : atomBefore;
    }
    if (container?.nodeType === 3) {
      const len = String(container.data ?? "").length;
      if (offset <= 0) return atomBefore;
      if (offset >= len) return atomAfter;
      // 芯片内文字半选对称保护：起点落在词中则向右跳过芯片，终点落在词中则向左退回芯片前，均不误包整枚芯片。
      return side === "start" ? atomAfter : atomBefore;
    }
    if (container?.nodeType === 1) {
      if (offset <= 0) return atomBefore;
      if (offset >= (container.childNodes?.length ?? 0)) return atomAfter;
      return side === "start" ? atomAfter : atomBefore;
    }
    return atomBefore;
  }
  return view.posAtDOM(container, offset);
}

export function clampInlinePos(doc, pos, bias = 1) {
  if (!doc) return 0;
  const clamped = Math.min(doc.content.size, Math.max(0, Number.isFinite(pos) ? pos : 1));
  const $pos = doc.resolve(clamped);
  if ($pos.parent.inlineContent) return clamped;
  return TextSelection.near($pos, bias).from;
}

export function syncDomSelectionToView(view, prompt) {
  if (!view || view.isDestroyed || view.composing || typeof window === "undefined") return;
  const ctrl = getPromptPmView(prompt);
  if (ctrl?.isComposing?.()) return;
  const domSel = window.getSelection?.();
  if (!domSel?.rangeCount) return;
  const range = domSel.getRangeAt(0);
  if (!prompt.contains(range.startContainer) || !prompt.contains(range.endContainer)) return;
  try {
    const doc = view.state.doc;
    const rawA = resolveDomPointToPmPos(view, range.startContainer, range.startOffset, range.collapsed ? "collapsed" : "start");
    const rawB = range.collapsed ? rawA : resolveDomPointToPmPos(view, range.endContainer, range.endOffset, "end");
    const lo = Math.min(rawA, rawB);
    const hi = Math.max(rawA, rawB);
    const from = clampInlinePos(doc, lo, 1);
    const to = lo === hi ? from : Math.max(from, clampInlinePos(doc, hi, -1));
    const cur = view.state.selection;
    const nextSel = TextSelection.create(doc, from, to);
    if (cur.from !== nextSel.from || cur.to !== nextSel.to) {
      view.updateState(
        view.state.apply(view.state.tr.setSelection(nextSel).setMeta("addToHistory", false).setMeta(META_SYNC_SOURCE, "silent")),
      );
    }
  } catch {}
}

// Slash 实时快照（对齐 Codex App TYyY.F：用 \uFFFC 映射内联原子节点彻底隔离跨芯片匹配）。
export function readPmSlashSnapshot(state, view = null) {
  const { doc, selection } = state;
  const value = docToPlainText(doc);
  const start = pmPosToPlainOffset(doc, selection.from);
  const end = pmPosToPlainOffset(doc, selection.to);
  const startTokens = pmTokensBeforePos(doc, selection.from);
  const endTokens = pmTokensBeforePos(doc, selection.to);
  const placements = docTokenPlacements(doc, view);
  const tokenOffsets = placements.length ? new Set(placements.map(item => item.offset)) : null;

  // 在当前段落内以 \uFFFC 投影全部内联原子，仅取光标前最后一个 \uFFFC 之后的段落文本起点作为 minStart。
  let minStart = 0;
  const $from = selection.$from;
  if ($from.parent.type.name === "paragraph") {
    const projectedBeforeCaret = $from.parent.textBetween(0, $from.parentOffset, undefined, "\uFFFC");
    const lastAtomIdx = projectedBeforeCaret.lastIndexOf("\uFFFC");
    if (lastAtomIdx >= 0) {
      const plainCharsAfterAtom = projectedBeforeCaret.slice(lastAtomIdx + 1).length;
      minStart = Math.max(0, start - plainCharsAfterAtom);
    } else {
      // 跨段落时，前序段落内的内联标签偏移也纳入下界保护。
      for (const p of placements) {
        if (p.offset <= start && p.pmPos < selection.from && p.offset > minStart) {
          minStart = p.offset;
        }
      }
    }
  }

  let collapsed = selection.empty;
  if (collapsed && view && typeof window !== "undefined") {
    const domSel = window.getSelection?.();
    if (domSel && domSel.rangeCount && !domSel.isCollapsed) {
      const r = domSel.getRangeAt(0);
      if (view.dom.contains(r.startContainer) && view.dom.contains(r.endContainer)) {
        collapsed = false;
      }
    }
  }

  return {
    value,
    selectionStart: start,
    selectionEnd: end,
    collapsed,
    minStart,
    tokenOffsets,
    pmFrom: selection.from,
    pmTo: selection.to,
    selection: { start, end, startTokens, endTokens, pmFrom: selection.from, pmTo: selection.to },
  };
}

// 守卫插件：维护 Goal/Scheduled 唯一且置顶（pos 1）、跨后端 skillMention 严格隔离以及 Skill 去重 + 16 项上限不变量。
const invariantsPluginKey = new PluginKey("elvesPromptInvariants");
function skillNodeAllowed(node, skillsAllowed, backend) {
  if (!skillsAllowed) return false;
  if (!backend) return true;
  const rawPath = String(node?.attrs?.path || "").trim();
  if (!rawPath) {
    const attrBackend = String(node?.attrs?.backend || "").trim();
    if (backend === "claude" || backend === "antigravity") return attrBackend === backend;
    return !attrBackend || attrBackend === "codex";
  }
  return skillPathAllowedForBackend(rawPath, backend);
}
function degradedSkillText(attrs) {
  if ((isCommandSkillPath(attrs?.path) || attrs?.backend === "claude" || attrs?.backend === "antigravity") && attrs?.name) {
    return `/${attrs.name}`;
  }
  return pmSkillVisibleName(attrs);
}
function createInvariantsPlugin(options = {}) {
  const allowSkills = typeof options?.allowSkills === "function" ? options.allowSkills : () => true;
  const allowedSkillBackend = typeof options?.allowedSkillBackend === "function" ? options.allowedSkillBackend : () => "";
  return new Plugin({
    key: invariantsPluginKey,
    appendTransaction(transactions, _oldState, newState) {
      if (!transactions.some(tr => tr.docChanged)) return null;
      const doc = newState.doc;
      const skillsAllowed = allowSkills() !== false;
      const backend = allowedSkillBackend() || "";
      let needsFix = false;
      const seenSkills = new Set();
      let skillCount = 0;
      let fileCount = 0;
      let quoteCount = 0;
      let leadBadgeSeen = false;

      doc.descendants((node, pos) => {
        if (node.type.name === "goalBadge" || node.type.name === "scheduledBadge") {
          if (pos !== 1 || leadBadgeSeen) needsFix = true;
          leadBadgeSeen = true;
        } else if (node.type.name === "skillMention") {
          if (!skillNodeAllowed(node, skillsAllowed, backend)) {
            needsFix = true;
            return;
          }
          const id = pmSkillIdentity(node.attrs);
          if (seenSkills.has(id) || skillCount >= MAX_CODEX_SKILLS) needsFix = true;
          seenSkills.add(id);
          skillCount++;
        } else if (node.type.name === "fileMention") {
          const normalizedPath = normalizeFileMentionPath(node.attrs?.path || "");
          if (!normalizedPath || fileCount >= MAX_FILE_MENTIONS) {
            needsFix = true;
            return;
          }
          fileCount++;
        } else if (node.type.name === "inlineQuote") {
          if (!isInlineQuoteCandidate(node.attrs) || quoteCount >= MAX_INLINE_QUOTES) {
            needsFix = true;
            return;
          }
          quoteCount++;
        }
      });
      if (!needsFix) return null;

      const tr = newState.tr.setMeta("addToHistory", false);
      // 1) 从后往前处理跨后端/禁用后端降级为纯文本、重复/超限 Skill、无效/超限文件提及、超限行内短引用与错位的 Goal/Scheduled，并保留首枚有效 Goal/Scheduled 节点。
      let preservedLead = null;
      const edits = [];
      const keptSkills = new Set();
      let keptCount = 0;
      let keptFiles = 0;
      let keptQuotes = 0;
      doc.descendants((node, pos) => {
        if (node.type.name === "goalBadge" || node.type.name === "scheduledBadge") {
          if (!preservedLead) preservedLead = node;
          if (pos !== 1 || node !== preservedLead) edits.push({ from: pos, to: pos + node.nodeSize, text: "" });
        } else if (node.type.name === "skillMention") {
          if (!skillNodeAllowed(node, skillsAllowed, backend)) {
            edits.push({ from: pos, to: pos + node.nodeSize, text: degradedSkillText(node.attrs) });
            return;
          }
          const id = pmSkillIdentity(node.attrs);
          if (keptSkills.has(id) || keptCount >= MAX_CODEX_SKILLS) {
            edits.push({ from: pos, to: pos + node.nodeSize, text: "" });
          } else {
            keptSkills.add(id);
            keptCount++;
          }
        } else if (node.type.name === "fileMention") {
          const normalizedPath = normalizeFileMentionPath(node.attrs?.path || "");
          if (!normalizedPath) {
            edits.push({ from: pos, to: pos + node.nodeSize, text: "" });
            return;
          }
          if (keptFiles >= MAX_FILE_MENTIONS) {
            edits.push({
              from: pos,
              to: pos + node.nodeSize,
              text: formatFileMentionToken(normalizedPath, node.attrs?.isDir === true),
            });
          } else {
            keptFiles++;
          }
        } else if (node.type.name === "inlineQuote") {
          if (!isInlineQuoteCandidate(node.attrs)) {
            edits.push({ from: pos, to: pos + node.nodeSize, text: "" });
            return;
          }
          if (keptQuotes >= MAX_INLINE_QUOTES) {
            edits.push({
              from: pos,
              to: pos + node.nodeSize,
              text: formatInlineQuoteToken(node.attrs),
            });
          } else {
            keptQuotes++;
          }
        }
      });
      for (let i = edits.length - 1; i >= 0; i--) {
        const edit = edits[i];
        if (edit.text) tr.replaceWith(edit.from, edit.to, promptSchema.text(edit.text));
        else tr.delete(edit.from, edit.to);
      }
      if (preservedLead) {
        const firstChild = tr.doc.child(0)?.firstChild;
        if (!firstChild || (firstChild.type.name !== "goalBadge" && firstChild.type.name !== "scheduledBadge")) {
          tr.insert(1, preservedLead);
        }
      }
      return tr.docChanged ? tr : null;
    },
  });
}

// 粘贴/拖拽 Slice 净化：禁止外部 HTML 注入 goalBadge/scheduledBadge；跨后端或禁用 Skill 时将 skillMention 降级为纯文本。
function sanitizePastedFragment(fragment, skillsAllowed, backend = "") {
  const out = [];
  let changed = false;
  fragment.forEach(node => {
    if (node.type.name === "goalBadge" || node.type.name === "scheduledBadge") {
      changed = true;
      return;
    }
    if (node.type.name === "skillMention" && !skillNodeAllowed(node, skillsAllowed, backend)) {
      changed = true;
      const label = degradedSkillText(node.attrs);
      if (label) out.push(promptSchema.text(label));
      return;
    }
    if (node.type.name === "fileMention") {
      const parsed = parseFileMentionPath(node.attrs?.path || "");
      if (!parsed.path) {
        changed = true;
        return;
      }
      const nextIsDir = node.attrs?.isDir === true || parsed.isDirHint;
      const nextUnresolved = node.attrs?.unresolved === true;
      const nextProjectId = typeof node.attrs?.projectId === "string" ? node.attrs.projectId.trim().slice(0, 160) : "";
      if (
        parsed.path !== node.attrs?.path ||
        nextIsDir !== (node.attrs?.isDir === true) ||
        nextUnresolved !== (node.attrs?.unresolved === true) ||
        nextProjectId !== (node.attrs?.projectId || "")
      ) {
        changed = true;
        out.push(
          promptSchema.nodes.fileMention.create({
            path: parsed.path,
            isDir: nextIsDir,
            unresolved: nextUnresolved,
            projectId: nextProjectId,
          }),
        );
      } else {
        out.push(node);
      }
      return;
    }
    if (node.type.name === "inlineQuote") {
      const normalized = normalizeQuoteInput({ ...node.attrs, placement: "inline" });
      if (!normalized || !isInlineQuoteCandidate(normalized)) {
        changed = true;
        return;
      }
      changed = true;
      out.push(
        promptSchema.nodes.inlineQuote.create({
          id: generateInlineQuoteId(),
          kind: normalized.kind,
          role: normalized.role || "",
          sourceMessageId: normalized.sourceMessageId || "",
          sourceThreadId: normalized.sourceThreadId || "",
          language: normalized.language || "",
          text: normalized.text,
        }),
      );
      return;
    }
    if (node.childCount > 0) {
      const childRes = sanitizePastedFragment(node.content, skillsAllowed, backend);
      if (childRes.changed) {
        changed = true;
        out.push(node.copy(childRes.fragment));
      } else {
        out.push(node);
      }
    } else {
      out.push(node);
    }
  });
  return { fragment: changed ? Fragment.fromArray(out) : fragment, changed };
}

function sanitizePastedSlice(slice, skillsAllowed, backend = "") {
  if (!slice?.content?.size) return slice;
  const res = sanitizePastedFragment(slice.content, skillsAllowed, backend);
  return res.changed ? new Slice(res.fragment, slice.openStart, slice.openEnd) : slice;
}

// 选中态与 Placeholder Decoration 插件（对齐 Codex App wON9.eB）：
// 跨选原子节点时添加 data-composer-inline-atom-selected，呈现高对比无缝反色；
// 仅含前置 Goal/Scheduled 且无正文时，通过 Decoration.widget 在 <br class="ProseMirror-trailingBreak"> 之前渲染同行占位文案。
const decorationPluginKey = new PluginKey("elvesPromptDecorations");
function createDecorationPlugin(getPlaceholder) {
  return new Plugin({
    key: decorationPluginKey,
    props: {
      decorations(state) {
        const decos = [];
        const { doc, selection } = state;
        if (!selection.empty) {
          doc.nodesBetween(selection.from, selection.to, (node, pos) => {
            if (isAtomNode(node) && pos >= selection.from && pos + node.nodeSize <= selection.to) {
              decos.push(Decoration.node(pos, pos + node.nodeSize, { "data-composer-inline-atom-selected": "" }));
            }
          });
        }
        const firstPara = doc.child(0);
        const placeholder = getPlaceholder();
        if (firstPara && placeholder) {
          decos.push(Decoration.node(0, firstPara.nodeSize, { "data-placeholder": placeholder }));
          if (doc.childCount === 1) {
            const extracted = extractStateFromDoc(doc);
            const hasLeadBadge = extracted.hasGoal || extracted.scheduledAtMs != null;
            const onlyLeadEmpty =
              hasLeadBadge &&
              extracted.skills.length === 0 &&
              extracted.fileMentions.length === 0 &&
              extracted.inlineQuotes.length === 0 &&
              (extracted.text === "" || (extracted.scheduledAtMs != null && extracted.text === " "));
            if (onlyLeadEmpty) {
              const widgetPos = Math.min(firstPara.nodeSize - 1, 2 + (extracted.scheduledAtMs != null && extracted.text === " " ? 1 : 0));
              decos.push(
                Decoration.widget(
                  widgetPos,
                  () => {
                    const span = element("span", "prompt-inline-placeholder", placeholder);
                    span.setAttribute("aria-hidden", "true");
                    span.contentEditable = "false";
                    return span;
                  },
                  { side: 1, key: `lead-ph:${placeholder}` },
                ),
              );
            }
          }
        }
        return DecorationSet.create(doc, decos);
      },
    },
  });
}

// 原子节点整块删除与 Home/End 行首尾边界导航插件（对齐 Codex App FoiH + NoA4 水平原子删除）。
function deleteAtomicBeforeCaret(state, dispatch) {
  const { selection } = state;
  if (!selection.empty) return false;
  const { $from } = selection;
  const before = $from.nodeBefore;
  if (!isAtomNode(before)) return false;
  if (dispatch) {
    const tr = closeHistory(state.tr).delete($from.pos - before.nodeSize, $from.pos);
    dispatch(tr);
  }
  return true;
}

function deleteAtomicAfterCaret(state, dispatch) {
  const { selection } = state;
  if (!selection.empty) return false;
  const { $from } = selection;
  const after = $from.nodeAfter;
  if (!isAtomNode(after)) return false;
  if (dispatch) {
    const tr = closeHistory(state.tr).delete($from.pos, $from.pos + after.nodeSize);
    dispatch(tr);
  }
  return true;
}

function moveLineBoundary(toEnd, extend) {
  return (state, dispatch) => {
    const { selection, doc } = state;
    const $head = selection.$head;
    if ($head.parent.type.name !== "paragraph") return false;
    const paraStart = $head.start();
    const paraEnd = $head.end();
    // 若首尾存在 contenteditable=false 原子，显式通过文档坐标定位避免 Chrome 行首/行尾键卡死。
    const firstChild = $head.parent.firstChild;
    const lastChild = $head.parent.lastChild;
    const hasEdgeAtom = isAtomNode(firstChild) || isAtomNode(lastChild);
    if (!hasEdgeAtom) return false;
    let targetPos = toEnd ? paraEnd : paraStart;
    if (!toEnd && firstChild && (firstChild.type.name === "goalBadge" || firstChild.type.name === "scheduledBadge")) {
      targetPos = paraStart + firstChild.nodeSize;
    }
    if (dispatch) {
      const anchor = extend ? selection.anchor : targetPos;
      dispatch(state.tr.setSelection(TextSelection.create(doc, anchor, targetPos)));
    }
    return true;
  };
}

// 轻量重名消歧插件：初始化、文档变化及切换项目时遍历全部 fileMention 节点，按 computeFileMentionDisplayMap
// 原地刷新各 .inline-file-name（含弱化父目录与跨项目名前缀 .inline-file-dir-prefix）及跨项目悬停提示，零事务、不污染撤销栈。
const fileMentionDisambiguationPluginKey = new PluginKey("elvesFileMentionDisambiguation");
function syncFileMentionDisplays(editorView, hooks = null) {
  if (!editorView || editorView.isDestroyed) return;
  const doc = editorView.state.doc;
  const resolveProjectName = typeof hooks?.resolveProjectName === "function" ? hooks.resolveProjectName : null;
  const currentProjectId = typeof hooks?.getCurrentProjectId === "function" ? String(hooks.getCurrentProjectId() || "").trim() : "";
  const entries = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "fileMention") {
      const projectId = typeof node.attrs.projectId === "string" ? node.attrs.projectId.trim() : "";
      const projectName = projectId && resolveProjectName ? String(resolveProjectName(projectId) || "").trim() : "";
      entries.push({ pos, path: node.attrs.path, isDir: node.attrs.isDir === true, projectId, projectName });
    }
  });
  if (!entries.length) return;
  const displayMap = computeFileMentionDisplayMap(entries);
  const distinctProjects = new Set(entries.map(e => e.projectId).filter(Boolean));
  for (const entry of entries) {
    const dom = editorView.nodeDOM(entry.pos);
    if (!dom || dom.nodeType !== 1) continue;
    const nameEl = dom.querySelector?.(".inline-file-name");
    const display = displayMap.get(fileMentionDisplayKey(entry.path, entry.projectId)) || displayMap.get(entry.path);
    if (nameEl && display) renderFileMentionNameElement(nameEl, display);
    const displayPath = entry.path ? (entry.isDir ? `${entry.path}/` : entry.path) : "";
    const showProjectLabel = Boolean(
      entry.projectName && (distinctProjects.size > 1 || (entry.projectId && entry.projectId !== currentProjectId)),
    );
    const fullTitle = showProjectLabel ? `${entry.projectName} · ${displayPath}` : displayPath;
    if (dom.title !== fullTitle) dom.title = fullTitle;
    const ariaLabel = `${entry.isDir ? "目录" : "文件"}：${fullTitle}`;
    if (dom.getAttribute?.("aria-label") !== ariaLabel) dom.setAttribute?.("aria-label", ariaLabel);
  }
}

function createFileMentionDisambiguationPlugin(hooks = null) {
  return new Plugin({
    key: fileMentionDisambiguationPluginKey,
    view(editorView) {
      syncFileMentionDisplays(editorView, hooks);
      return {
        update(view, prevState) {
          if (!prevState || !prevState.doc.eq(view.state.doc)) {
            syncFileMentionDisplays(view, hooks);
          }
        },
      };
    },
  });
}

function buildPlugins(hooks) {
  return [
    history({ depth: 100, newGroupDelay: 1000 }),
    createInvariantsPlugin({
      allowSkills: () => hooks.allowSkills(),
      allowedSkillBackend: () => hooks.allowedSkillBackend(),
    }),
    createDecorationPlugin(() => hooks.getPlaceholder()),
    createFileMentionDisambiguationPlugin(hooks),
    keymap({
      Backspace: chainCommands(deleteSelection, deleteAtomicBeforeCaret, joinBackward),
      Delete: chainCommands(deleteSelection, deleteAtomicAfterCaret, joinForward),
      Home: moveLineBoundary(false, false),
      "Shift-Home": moveLineBoundary(false, true),
      End: moveLineBoundary(true, false),
      "Shift-End": moveLineBoundary(true, true),
      // 对齐 Codex App FoiH：同步覆盖 macOS Cmd+Left / Cmd+Right 边界导航防卡死。
      "Meta-ArrowLeft": moveLineBoundary(false, false),
      "Shift-Meta-ArrowLeft": moveLineBoundary(false, true),
      "Meta-ArrowRight": moveLineBoundary(true, false),
      "Shift-Meta-ArrowRight": moveLineBoundary(true, true),
    }),
    keymap(baseKeymap),
  ];
}

function createNodeViews() {
  return {
    skillMention(node) {
      const dom = createSkillChipElement(node.attrs);
      return {
        dom,
        stopEvent() {
          return false;
        },
        ignoreMutation() {
          return true;
        },
      };
    },
    fileMention(node) {
      const dom = createFileMentionChipElement(node.attrs);
      return {
        dom,
        stopEvent() {
          return false;
        },
        ignoreMutation() {
          return true;
        },
      };
    },
    inlineQuote(node) {
      const dom = createInlineQuoteChipElement(node.attrs);
      return {
        dom,
        stopEvent() {
          return false;
        },
        ignoreMutation() {
          return true;
        },
      };
    },
    goalBadge() {
      const dom = createGoalChipElement();
      return {
        dom,
        stopEvent() {
          return false;
        },
        ignoreMutation() {
          return true;
        },
      };
    },
    scheduledBadge(node) {
      const dom = createScheduledChipElement(node.attrs.sendAtMs);
      return {
        dom,
        stopEvent() {
          return false;
        },
        ignoreMutation() {
          return true;
        },
      };
    },
  };
}

const promptViews = new WeakMap();

export function getPromptPmView(prompt) {
  return prompt ? promptViews.get(prompt) || null : null;
}

export function syncPromptEmptyClasses(prompt, doc) {
  if (!prompt || !doc) return;
  const extracted = extractStateFromDoc(doc);
  const hasLeadBadge = extracted.hasGoal || extracted.scheduledAtMs != null;
  const hasSkills = extracted.skills.length > 0;
  const hasFiles = extracted.fileMentions.length > 0;
  const hasInlineQuotes = extracted.inlineQuotes.length > 0;
  const hasText = extracted.text.length > 0;
  prompt.classList.toggle("is-empty", !hasText && !hasSkills && !hasFiles && !hasInlineQuotes && !hasLeadBadge);
  // 仅单段且无正文（定时模式允许首空格）时进入 goal-only；按 Enter 产生空行后立即取消。
  prompt.classList.toggle(
    "goal-only",
    doc.childCount === 1 &&
      hasLeadBadge &&
      !hasSkills &&
      !hasFiles &&
      !hasInlineQuotes &&
      (extracted.text === "" || (extracted.scheduledAtMs != null && extracted.text === " ")),
  );
}

function isAllowedDisabledKey(event) {
  if (!event) return false;
  if (["Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
    return true;
  }
  if ((event.ctrlKey || event.metaKey) && !event.altKey && ["c", "a"].includes(String(event.key || "").toLowerCase())) {
    return true;
  }
  return false;
}

export function mountProseMirrorPrompt(prompt, hooks = {}) {
  destroyProseMirrorPrompt(prompt);
  let disabled = prompt.getAttribute("aria-disabled") === "true";
  let manualComposing = false;
  let suppressBeforeInputHistoryUntil = 0;
  let suppressScrollOnNextUpdate = true;
  let compositionEndTimer = null;
  let lastEditable = null;
  let lastDisabled = null;

  const resolvedHooks = {
    getPlaceholder: () => prompt.dataset.placeholder || "",
    isReadOnly: () => Boolean(hooks.isReadOnly?.()),
    allowSkills: () => (typeof hooks.allowSkills === "function" ? hooks.allowSkills() !== false : true),
    allowedSkillBackend: () => (typeof hooks.allowedSkillBackend === "function" ? String(hooks.allowedSkillBackend() || "") : ""),
    resolveProjectName: pid => (typeof hooks.resolveProjectName === "function" ? String(hooks.resolveProjectName(pid) || "") : ""),
    getCurrentProjectId: () => (typeof hooks.getCurrentProjectId === "function" ? String(hooks.getCurrentProjectId() || "") : ""),
    onDocChanged: info => hooks.onDocChanged?.(info),
    onSelectionChanged: info => hooks.onSelectionChanged?.(info),
    onKeydown: (view, event) => hooks.onKeydown?.(view, event),
    resolveEnterAction: event =>
      typeof hooks.resolveEnterAction === "function"
        ? hooks.resolveEnterAction(event)
        : event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey
          ? "newline"
          : "none",
    onPaste: (view, event) => hooks.onPaste?.(view, event),
    onDrop: (view, event) => hooks.onDrop?.(view, event),
    onUndoAtEmptyHistory: () => hooks.onUndoAtEmptyHistory?.(),
    onCompositionStart: () => hooks.onCompositionStart?.(),
    onCompositionEnd: event => hooks.onCompositionEnd?.(event),
  };

  const initialDoc = buildDocFromParts("", [], false, null);
  const createFreshState = (doc = initialDoc, selection = null) => {
    const base = EditorState.create({
      doc,
      plugins: buildPlugins(resolvedHooks),
    });
    const targetSelection = selection || TextSelection.atEnd(doc);
    try {
      return base.apply(base.tr.setSelection(targetSelection).setMeta("addToHistory", false));
    } catch {
      return base;
    }
  };

  const scheduleCompositionEnd = event => {
    if (compositionEndTimer != null) {
      clearTimeout(compositionEndTimer);
      compositionEndTimer = null;
    }
    const deliver = remainingRetries => {
      if (view.isDestroyed || manualComposing) return;
      if (view.composing && remainingRetries > 0) {
        compositionEndTimer = setTimeout(() => {
          compositionEndTimer = null;
          deliver(remainingRetries - 1);
        }, 30);
        return;
      }
      resolvedHooks.onCompositionEnd(event);
    };
    // handleDOMEvents.compositionend 先于 ProseMirror 内建 q.compositionend 与 domObserver.flush() 微任务执行，
    // 改用 setTimeout(..., 0) 排到宏任务队尾，确保先完成 flush 且 view.composing 清零后再通知上层。
    compositionEndTimer = setTimeout(() => {
      compositionEndTimer = null;
      deliver(3);
    }, 0);
  };

  const view = new EditorView(
    { mount: prompt },
    {
      state: createFreshState(initialDoc),
      nodeViews: createNodeViews(),
      editable: () => !disabled && !resolvedHooks.isReadOnly(),
      clipboardSerializer: clipboardDomSerializer,
      clipboardTextSerializer: slice => serializePmSliceText(slice),
      transformPasted: slice => sanitizePastedSlice(slice, resolvedHooks.allowSkills(), resolvedHooks.allowedSkillBackend()),
      handleDrop(activeView, event, _slice, moved) {
        if (disabled || resolvedHooks.isReadOnly()) {
          event.preventDefault();
          return true;
        }
        if (!moved && resolvedHooks.onDrop(activeView, event) === true) {
          return true;
        }
        return false;
      },
      // 用户要求手动滚动不被末尾光标拉回：撤销/重做、草稿恢复与静默同步禁止自动滚动，
      // 但用户主动打字、在长文本中部回车换行或粘贴时允许 ProseMirror 将光标滚入可视区。
      handleScrollToSelection() {
        return suppressScrollOnNextUpdate;
      },
      handleDOMEvents: {
        keydown(activeView, event) {
          if (disabled || resolvedHooks.isReadOnly()) {
            if (isAllowedDisabledKey(event)) return false;
            event.preventDefault();
            return true;
          }
          if (event.isComposing || event.keyCode === 229 || activeView.composing || manualComposing) {
            return false;
          }
          if ((event.ctrlKey || event.metaKey) && !event.altKey && ["z", "y"].includes(event.key.toLowerCase())) {
            event.preventDefault();
            suppressBeforeInputHistoryUntil = Date.now() + 80;
            const isRedo = event.key.toLowerCase() === "y" || event.shiftKey;
            const handled = isRedo ? redo(activeView.state, activeView.dispatch) : undo(activeView.state, activeView.dispatch);
            if (!isRedo && !handled && !event.repeat) resolvedHooks.onUndoAtEmptyHistory();
            return true;
          }
          if (resolvedHooks.onKeydown(activeView, event) === true) {
            return true;
          }
          if (event.key === "Enter") {
            // 用户拍板（OPT-010，2026-12-08）：按当前发送快捷键策略统一路由换行（含 Enter 模式下 Ctrl/⌘ + Enter 与 Shift + Enter 换行），
            // 防止 ProseMirror 原本写死的 !ctrlKey && !metaKey 导致 Enter 发送模式下 Ctrl + Enter 无法换行。
            const enterAction = resolvedHooks.resolveEnterAction(event);
            if (enterAction === "newline") {
              event.preventDefault();
              splitBlock(activeView.state, tr => activeView.dispatch(closeHistory(tr).scrollIntoView()));
              return true;
            }
            if (enterAction === "send" || enterAction === "ignore") {
              event.preventDefault();
              return true;
            }
          }
          return false;
        },
        beforeinput(activeView, event) {
          if (disabled || resolvedHooks.isReadOnly()) {
            event.preventDefault();
            return true;
          }
          if (!event.isComposing && !activeView.composing && !manualComposing && ["historyUndo", "historyRedo"].includes(event.inputType)) {
            event.preventDefault();
            if (Date.now() <= suppressBeforeInputHistoryUntil) return true;
            const isUndo = event.inputType === "historyUndo";
            const handled = isUndo ? undo(activeView.state, activeView.dispatch) : redo(activeView.state, activeView.dispatch);
            if (isUndo && !handled) resolvedHooks.onUndoAtEmptyHistory();
            return true;
          }
          if (
            !event.isComposing &&
            !activeView.composing &&
            !manualComposing &&
            ["insertParagraph", "insertLineBreak"].includes(event.inputType)
          ) {
            event.preventDefault();
            splitBlock(activeView.state, tr => activeView.dispatch(closeHistory(tr).scrollIntoView()));
            return true;
          }
          return false;
        },
        copy(activeView, event) {
          syncDomSelectionToView(activeView, prompt);
          const { from, to } = activeView.state.selection;
          const rich = serializePmRangeForClipboard(activeView.state.doc, from, to);
          if (!rich || !event.clipboardData) return false;
          event.preventDefault();
          event.clipboardData.setData("text/plain", rich.plain);
          event.clipboardData.setData("text/html", rich.html);
          return true;
        },
        cut(activeView, event) {
          if (disabled || resolvedHooks.isReadOnly()) {
            event.preventDefault();
            return true;
          }
          syncDomSelectionToView(activeView, prompt);
          const { from, to } = activeView.state.selection;
          const rich = serializePmRangeForClipboard(activeView.state.doc, from, to);
          if (!rich || !event.clipboardData) return false;
          event.preventDefault();
          event.clipboardData.setData("text/plain", rich.plain);
          event.clipboardData.setData("text/html", rich.html);
          activeView.dispatch(closeHistory(activeView.state.tr).delete(from, to).setMeta("inputType", "deleteByCut"));
          return true;
        },
        paste(activeView, event) {
          if (disabled || resolvedHooks.isReadOnly()) {
            event.preventDefault();
            return true;
          }
          syncDomSelectionToView(activeView, prompt);
          if (resolvedHooks.onPaste(activeView, event) === true) {
            return true;
          }
          return false;
        },
        compositionstart() {
          if (compositionEndTimer != null) {
            clearTimeout(compositionEndTimer);
            compositionEndTimer = null;
          }
          manualComposing = true;
          resolvedHooks.onCompositionStart();
          return false;
        },
        compositionend(_activeView, event) {
          manualComposing = false;
          scheduleCompositionEnd(event);
          return false;
        },
      },
      dispatchTransaction(tr) {
        const syncSource = tr.getMeta(META_SYNC_SOURCE);
        const isHistoryStep = Boolean(tr.getMeta(META_IS_UNDO_REDO));
        suppressScrollOnNextUpdate = isHistoryStep || syncSource === "silent" || syncSource === "programmatic" || syncSource === "reset";
        const prevState = view.state;
        const nextState = prevState.apply(tr);
        view.updateState(nextState);
        const inputType = tr.getMeta("inputType") || (isHistoryStep ? "historyUndo" : "");
        if (tr.docChanged) {
          syncPromptEmptyClasses(prompt, nextState.doc);
          if (syncSource !== "silent") {
            resolvedHooks.onDocChanged({
              doc: nextState.doc,
              state: nextState,
              extracted: extractStateFromDoc(nextState.doc),
              isHistoryStep,
              inputType,
              composing: Boolean(view.composing || manualComposing),
              syncSource: syncSource || "user",
            });
          }
        } else if (tr.selectionSet && syncSource !== "silent") {
          resolvedHooks.onSelectionChanged({
            state: nextState,
            composing: Boolean(view.composing || manualComposing),
          });
        }
      },
    },
  );

  const syncEditableState = () => {
    if (view.isDestroyed) return;
    const nextEditable = !disabled && !resolvedHooks.isReadOnly();
    if (nextEditable !== lastEditable) {
      lastEditable = nextEditable;
      view.setProps({ editable: () => !disabled && !resolvedHooks.isReadOnly() });
      prompt.setAttribute("contenteditable", String(nextEditable));
    }
    if (disabled !== lastDisabled) {
      lastDisabled = disabled;
      prompt.setAttribute("aria-disabled", String(disabled));
      prompt.tabIndex = disabled ? -1 : 0;
    }
    if (disabled && document.activeElement === prompt) prompt.blur();
  };

  // 挂载控制句柄供 prompt-editor.js / prompt-edit-history.js / session-composer.js 使用。
  const controller = {
    view,
    createFreshState,
    getDisabled: () => disabled,
    setDisabled(next) {
      disabled = Boolean(next);
      syncEditableState();
    },
    syncEditable: syncEditableState,
    areSkillsAllowed: () => resolvedHooks.allowSkills(),
    getAllowedSkillBackend: () => resolvedHooks.allowedSkillBackend(),
    isComposing: () => Boolean(view.composing || manualComposing),
    setComposing(flag) {
      manualComposing = Boolean(flag);
    },
    refreshDecorations() {
      if (view.isDestroyed || view.composing || manualComposing) return;
      view.dispatch(view.state.tr.setMeta(META_SYNC_SOURCE, "silent").setMeta("addToHistory", false));
    },
    refreshFileMentionDisplays() {
      if (view.isDestroyed) return;
      syncFileMentionDisplays(view, resolvedHooks);
    },
    resetState(doc = buildDocFromParts("", [], false, null), { silent = true } = {}) {
      if (view.isDestroyed) return;
      suppressScrollOnNextUpdate = true;
      const next = createFreshState(doc);
      view.updateState(next);
      syncPromptEmptyClasses(prompt, next.doc);
      if (!silent) {
        resolvedHooks.onDocChanged({
          doc: next.doc,
          state: next,
          extracted: extractStateFromDoc(next.doc),
          isHistoryStep: false,
          inputType: "replace",
          composing: false,
          syncSource: "reset",
        });
      }
    },
    undo() {
      if (view.isDestroyed || disabled || manualComposing || view.composing) return false;
      return undo(view.state, view.dispatch);
    },
    redo() {
      if (view.isDestroyed || disabled || manualComposing || view.composing) return false;
      return redo(view.state, view.dispatch);
    },
    closeHistoryGroup() {
      if (view.isDestroyed) return;
      view.dispatch(closeHistory(view.state.tr).setMeta(META_SYNC_SOURCE, "silent"));
    },
    destroy() {
      if (compositionEndTimer != null) {
        clearTimeout(compositionEndTimer);
        compositionEndTimer = null;
      }
      if (!view.isDestroyed) view.destroy();
      if (promptViews.get(prompt) === controller) promptViews.delete(prompt);
    },
  };

  promptViews.set(prompt, controller);
  syncEditableState();
  syncPromptEmptyClasses(prompt, view.state.doc);
  return controller;
}

export function destroyProseMirrorPrompt(prompt) {
  const existing = promptViews.get(prompt);
  if (existing) existing.destroy();
}

// 从可选的 Range/快照对象解析单一权威 ProseMirror 文档区间 [from, to]。
export function resolvePmDocRange(prompt, rangeOverride = null, { requireNonCollapsed = false } = {}) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const view = ctrl.view;
  const docSize = view.state.doc.content.size;
  const clamp = pos => Math.min(docSize, Math.max(0, pos));

  const snapRange = (rawFrom, rawTo) => {
    const lo = clamp(Math.min(rawFrom, rawTo));
    const hi = clamp(Math.max(rawFrom, rawTo));
    const from = clampInlinePos(view.state.doc, lo, 1);
    const to = lo === hi ? from : Math.max(from, clampInlinePos(view.state.doc, hi, -1));
    return { from, to };
  };

  if (rangeOverride && Number.isInteger(rangeOverride.pmFrom) && Number.isInteger(rangeOverride.pmTo)) {
    const snapped = snapRange(rangeOverride.pmFrom, rangeOverride.pmTo);
    if (!requireNonCollapsed || snapped.to > snapped.from) return snapped;
  }
  if (
    rangeOverride &&
    rangeOverride.startContainer &&
    rangeOverride.endContainer &&
    prompt.contains(rangeOverride.startContainer) &&
    prompt.contains(rangeOverride.endContainer)
  ) {
    if (!requireNonCollapsed || !rangeOverride.collapsed) {
      try {
        const a = resolveDomPointToPmPos(
          view,
          rangeOverride.startContainer,
          rangeOverride.startOffset,
          rangeOverride.collapsed ? "collapsed" : "start",
        );
        const b = rangeOverride.collapsed ? a : resolveDomPointToPmPos(view, rangeOverride.endContainer, rangeOverride.endOffset, "end");
        const snapped = snapRange(a, b);
        if (!requireNonCollapsed || snapped.to > snapped.from) return snapped;
      } catch {}
    }
  }
  syncDomSelectionToView(view, prompt);
  const { from, to, empty } = view.state.selection;
  if (requireNonCollapsed && empty) return null;
  const snapped = snapRange(from, to);
  if (requireNonCollapsed && snapped.to <= snapped.from) return null;
  return snapped;
}

// 单事务在 Slash 区间激活目标模式：一步删去 /goal 并于 pos=1 置顶 goalBadge（移除旧 scheduledBadge），Ctrl+Z 一步完整撤回。
export function insertPmGoalAtSlash(prompt, { pmFrom, pmTo, queryStart, queryEnd }) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return false;
  const view = ctrl.view;
  const { doc } = view.state;
  const from = Number.isInteger(pmFrom) ? clampInlinePos(doc, pmFrom, 1) : plainOffsetToPmPos(doc, queryStart, true);
  const to = Number.isInteger(pmTo) ? clampInlinePos(doc, pmTo, -1) : plainOffsetToPmPos(doc, queryEnd, true);
  if (from > to || from < 1 || to > doc.content.size) return false;
  let tr = closeHistory(view.state.tr);
  if (to > from) tr = tr.delete(from, to);
  const firstChild = tr.doc.child(0)?.firstChild;
  if (firstChild?.type.name === "scheduledBadge") {
    tr = tr.replaceWith(1, 2, promptSchema.nodes.goalBadge.create());
  } else if (firstChild?.type.name !== "goalBadge") {
    tr = tr.insert(1, promptSchema.nodes.goalBadge.create());
  }
  const caretPos = clampInlinePos(tr.doc, tr.mapping.map(from, 1), 1);
  tr = tr.setSelection(TextSelection.create(tr.doc, caretPos)).setMeta("inputType", "insertGoal").scrollIntoView();
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
  return true;
}

// 单事务在 Slash 区间插入 Codex Skill 节点并按右侧空白决策补 1 个真实空格（对齐 Codex App insertMentionNodeInRange）。
export function insertPmSkillAtSlash(prompt, { pmFrom, pmTo, queryStart, queryEnd }, skill) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const view = ctrl.view;
  const { doc } = view.state;
  const from = Number.isInteger(pmFrom) ? pmFrom : plainOffsetToPmPos(doc, queryStart, true);
  const to = Number.isInteger(pmTo) ? pmTo : plainOffsetToPmPos(doc, queryEnd, true);
  if (from > to || from < 1 || to > doc.content.size) return null;

  const $to = doc.resolve(to);
  const afterNode = $to.nodeAfter;
  const hasHorizontalSpaceRight = Boolean(afterNode?.isText && /^[ \t\u00A0]/.test(afterNode.text));
  const shouldAppendSpace = !hasHorizontalSpaceRight;

  const rawName = String(skill?.name || "").trim();
  const rawPath = typeof skill?.path === "string" ? skill.path.trim() : "";
  const displayName = typeof skill?.displayName === "string" ? skill.displayName.trim() : "";
  const rawBackend =
    commandSkillBackendFromPath(rawPath) || (skill?.backend === "claude" || skill?.backend === "antigravity" ? skill.backend : "");
  const skillNode = promptSchema.nodes.skillMention.create({
    name: rawName,
    path: rawPath,
    displayName: displayName && displayName !== rawName ? displayName : "",
    backend: rawBackend,
  });
  const nodesToInsert = shouldAppendSpace ? [skillNode, promptSchema.text(" ")] : [skillNode];

  const tr = closeHistory(view.state.tr).replaceWith(from, to, nodesToInsert).setMeta("inputType", "insertSkill").scrollIntoView();
  const caretPos = clampInlinePos(tr.doc, from + (shouldAppendSpace ? 2 : 1), -1);
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
  return { appendedSpace: shouldAppendSpace, caretPos };
}

// 单事务在指定区间（如 `@query`）插入工作区文件/目录原子节点，并按右侧非水平空白自动补 1 个空格，支持 Ctrl+Z 一步完整撤销。
export function insertPmFileMentionAtRange(prompt, range, fileMention) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const parsed = parseFileMentionPath(fileMention?.path || "");
  if (!parsed.path) return null;
  const view = ctrl.view;
  const { doc } = view.state;
  const from = Number.isInteger(range?.pmFrom)
    ? clampInlinePos(doc, range.pmFrom, 1)
    : plainOffsetToPmPos(doc, range?.queryStart ?? 0, true);
  const to = Number.isInteger(range?.pmTo)
    ? clampInlinePos(doc, range.pmTo, -1)
    : plainOffsetToPmPos(doc, range?.queryEnd ?? range?.queryStart ?? 0, true);
  if (from > to || from < 1 || to > doc.content.size) return null;

  let existingCount = 0;
  doc.descendants((node, pos) => {
    if (node.type.name === "fileMention") {
      const insideReplaced = pos >= from && pos + node.nodeSize <= to;
      if (!insideReplaced) existingCount++;
    }
  });
  if (existingCount >= MAX_FILE_MENTIONS) {
    return { limitReached: true, appendedSpace: false, caretPos: to };
  }

  const $to = doc.resolve(to);
  const afterNode = $to.nodeAfter;
  const hasHorizontalSpaceRight = Boolean(afterNode?.isText && /^[ \t\u00A0]/.test(afterNode.text));
  const shouldAppendSpace = !hasHorizontalSpaceRight;

  const isDir = fileMention?.isDir === true || parsed.isDirHint;
  const projectId = typeof fileMention?.projectId === "string" ? fileMention.projectId.trim().slice(0, 160) : "";
  const fileNode = promptSchema.nodes.fileMention.create({
    path: parsed.path,
    isDir,
    unresolved: fileMention?.unresolved === true,
    projectId,
  });
  const nodesToInsert = shouldAppendSpace ? [fileNode, promptSchema.text(" ")] : [fileNode];

  const tr = closeHistory(view.state.tr).replaceWith(from, to, nodesToInsert).setMeta("inputType", "insertFileMention").scrollIntoView();
  const caretPos = clampInlinePos(tr.doc, from + (shouldAppendSpace ? 2 : 1), -1);
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
  return { appendedSpace: shouldAppendSpace, caretPos, path: parsed.path, isDir };
}

// 单事务在当前光标/选区处插入工作区文件/目录原子节点（供文件树/变更页快捷插入与拖拽复用）。
// 用户要求（2026-12-09）：仅在编辑框本身已聚焦时同步 DOM 选区，避免失焦态下浏览器残留的旧 DOM 选区
// 将光标拉回已插入芯片之前，导致连续插入顺序反转或光标错位。
export function insertPmFileMentionAtCaret(prompt, fileMention) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const view = ctrl.view;
  if (view.hasFocus()) syncDomSelectionToView(view, prompt);
  const { from, to } = view.state.selection;
  return insertPmFileMentionAtRange(prompt, { pmFrom: from, pmTo: to }, fileMention);
}

// 单事务在指定区间插入行内短引用原子节点，支持 Ctrl+Z 一步完整撤销；光标落于芯片右侧方便用户连续打字形成「文字 [引用] 文字」。
export function insertPmInlineQuoteAtRange(prompt, range, rawQuote) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const normalized = normalizeQuoteInput({ ...rawQuote, placement: "inline" });
  if (!normalized || !isInlineQuoteCandidate(normalized)) return null;
  const view = ctrl.view;
  const { doc } = view.state;
  const from = Number.isInteger(range?.pmFrom)
    ? clampInlinePos(doc, range.pmFrom, 1)
    : plainOffsetToPmPos(doc, range?.queryStart ?? 0, true);
  const to = Number.isInteger(range?.pmTo)
    ? clampInlinePos(doc, range.pmTo, -1)
    : plainOffsetToPmPos(doc, range?.queryEnd ?? range?.queryStart ?? 0, true);
  if (from > to || from < 1 || to > doc.content.size) return null;

  let existingCount = 0;
  const usedIds = new Set();
  doc.descendants((node, pos) => {
    if (node.type.name === "inlineQuote") {
      const insideReplaced = pos >= from && pos + node.nodeSize <= to;
      if (!insideReplaced) {
        existingCount++;
        if (node.attrs?.id) usedIds.add(node.attrs.id);
      }
    }
  });
  if (existingCount >= MAX_INLINE_QUOTES) {
    return { limitReached: true, caretPos: to };
  }

  const finalId = usedIds.has(normalized.id) ? generateInlineQuoteId() : normalized.id;
  const quoteNode = promptSchema.nodes.inlineQuote.create({
    id: finalId,
    kind: normalized.kind,
    role: normalized.role || "",
    sourceMessageId: normalized.sourceMessageId || "",
    sourceThreadId: normalized.sourceThreadId || "",
    language: normalized.language || "",
    text: normalized.text,
  });
  const tr = closeHistory(view.state.tr).replaceWith(from, to, [quoteNode]).setMeta("inputType", "insertInlineQuote").scrollIntoView();
  const caretPos = clampInlinePos(tr.doc, from + 1, -1);
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
  return { caretPos, quote: { ...normalized, id: finalId, placement: "inline" } };
}

// 单事务在当前光标/选区处插入行内短引用原子节点（供划词浮动条、选区右键与手机划词确认条调用）。
// 同步核对 insertPmFileMentionAtCaret：失焦态保留 ProseMirror 权威选区，不被陈旧 DOM 选区覆盖。
export function insertPmInlineQuoteAtCaret(prompt, rawQuote) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const view = ctrl.view;
  if (view.hasFocus()) syncDomSelectionToView(view, prompt);
  const { from, to } = view.state.selection;
  return insertPmInlineQuoteAtRange(prompt, { pmFrom: from, pmTo: to }, rawQuote);
}

// 单事务按 id 删除编辑框内指定的行内短引用原子节点（供预览浮层「移除此引用」调用，支持 Ctrl+Z 一步撤回）。
export function removePmInlineQuoteById(prompt, quoteId) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed || !quoteId) return false;
  const view = ctrl.view;
  const { doc } = view.state;
  let targetPos = -1;
  let targetSize = 0;
  doc.descendants((node, pos) => {
    if (targetPos >= 0) return false;
    if (node.type.name === "inlineQuote" && node.attrs?.id === quoteId) {
      targetPos = pos;
      targetSize = node.nodeSize;
      return false;
    }
  });
  if (targetPos < 0) return false;
  const tr = closeHistory(view.state.tr)
    .delete(targetPos, targetPos + targetSize)
    .setMeta("inputType", "deleteInlineQuote");
  const caretPos = clampInlinePos(tr.doc, targetPos, 1);
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
  return true;
}

// 单事务混合插入粘贴解析出的 Skill 芯片、工作区 @文件提及芯片、行内短引用芯片与多行正文：
// 按 (_offset, _order) 精确还原相邻混排顺序，同时执行 Skill 后端校验/去重/16 项上限、文件 32 项上限与行内引用 10 项上限降级。
export function pastePmInlineMentions(prompt, parsedInline, knownById, { rangeOverride = null, backend = "" } = {}) {
  const ctrl = getPromptPmView(prompt);
  const hasSkills = Boolean(parsedInline?.skills?.length);
  const hasFiles = Boolean(parsedInline?.fileMentions?.length);
  const hasInlineQuotes = Boolean(parsedInline?.inlineQuotes?.length);
  if (!ctrl || ctrl.view.isDestroyed || (!hasSkills && !hasFiles && !hasInlineQuotes)) return { handled: false };
  const view = ctrl.view;
  const range = resolvePmDocRange(prompt, rangeOverride);
  if (!range) return { handled: false };
  const { from, to } = range;
  const doc = view.state.doc;

  const remainingSkillIds = new Set();
  const remainingQuoteIds = new Set();
  let remainingSkillCount = 0;
  let remainingFileCount = 0;
  let remainingQuoteCount = 0;
  doc.descendants((node, pos) => {
    const insideReplaced = pos >= from && pos + node.nodeSize <= to;
    if (insideReplaced) return;
    if (node.type.name === "skillMention") {
      remainingSkillIds.add(pmSkillIdentity(node.attrs));
      remainingSkillCount++;
    } else if (node.type.name === "fileMention") {
      remainingFileCount++;
    } else if (node.type.name === "inlineQuote") {
      remainingQuoteCount++;
      if (node.attrs?.id) remainingQuoteIds.add(node.attrs.id);
    }
  });

  const effectiveBackend = backend || ctrl.getAllowedSkillBackend?.() || "";
  const skillsAllowed = ctrl.areSkillsAllowed ? ctrl.areSkillsAllowed() : true;
  const sourceText = String(parsedInline.text || "").replace(/\r\n?/g, "\n");

  const atoms = [];
  for (const [index, item] of (Array.isArray(parsedInline.skills) ? parsedInline.skills : []).entries()) {
    if (!item?.name) continue;
    atoms.push({
      kind: "skill",
      kindOrder: 0,
      item,
      index,
      order: Number.isFinite(item._order) ? item._order : null,
      offset: Math.min(sourceText.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0)),
    });
  }
  for (const [index, item] of (Array.isArray(parsedInline.fileMentions) ? parsedInline.fileMentions : []).entries()) {
    atoms.push({
      kind: "fileMention",
      kindOrder: 1,
      item,
      index,
      order: Number.isFinite(item?._order) ? item._order : null,
      offset: Math.min(sourceText.length, Math.max(0, Number.isFinite(item?._offset) ? item._offset : 0)),
    });
  }
  for (const [index, item] of (Array.isArray(parsedInline.inlineQuotes) ? parsedInline.inlineQuotes : []).entries()) {
    atoms.push({
      kind: "inlineQuote",
      kindOrder: 2,
      item,
      index,
      order: Number.isFinite(item?._order) ? item._order : null,
      offset: Math.min(sourceText.length, Math.max(0, Number.isFinite(item?._offset) ? item._offset : 0)),
    });
  }
  atoms.sort((a, b) => {
    if (a.offset !== b.offset) return a.offset - b.offset;
    if (a.order != null && b.order != null) {
      if (a.order !== b.order) return a.order - b.order;
    } else if (a.kindOrder !== b.kindOrder) {
      return a.kindOrder - b.kindOrder;
    }
    if (a.kindOrder !== b.kindOrder) return a.kindOrder - b.kindOrder;
    return a.index - b.index;
  });

  let srcCursor = 0;
  let duplicateCount = 0;
  let skillOverflowed = false;
  let fileOverflowed = false;
  let quoteOverflowed = false;
  let insertedSkillCount = 0;
  let insertedFileCount = 0;
  let insertedQuoteCount = 0;
  let hasDegradedText = false;
  const parts = [];

  for (const entry of atoms) {
    if (entry.offset > srcCursor) {
      parts.push({ type: "text", text: sourceText.slice(srcCursor, entry.offset) });
      srcCursor = entry.offset;
    }
    if (entry.kind === "inlineQuote") {
      const normalized = normalizeQuoteInput({ ...entry.item, placement: "inline" });
      if (!normalized || !isInlineQuoteCandidate(normalized)) continue;
      if (remainingQuoteCount + insertedQuoteCount >= MAX_INLINE_QUOTES) {
        quoteOverflowed = true;
        const token = formatInlineQuoteToken(normalized);
        if (token) {
          hasDegradedText = true;
          parts.push({ type: "text", text: token });
        }
        continue;
      }
      const nextId = remainingQuoteIds.has(normalized.id) ? generateInlineQuoteId() : normalized.id;
      remainingQuoteIds.add(nextId);
      insertedQuoteCount++;
      parts.push({
        type: "inlineQuote",
        inlineQuote: {
          id: nextId,
          kind: normalized.kind,
          role: normalized.role || "",
          sourceMessageId: normalized.sourceMessageId || "",
          sourceThreadId: normalized.sourceThreadId || "",
          language: normalized.language || "",
          text: normalized.text,
        },
      });
      continue;
    }
    if (entry.kind === "fileMention") {
      const parsedPath = parseFileMentionPath(entry.item?.path || "");
      const path = parsedPath.path;
      const isDir = entry.item?.isDir === true || entry.item?.isDirHint === true || parsedPath.isDirHint;
      if (!path) continue;
      if (remainingFileCount + insertedFileCount >= MAX_FILE_MENTIONS) {
        fileOverflowed = true;
        const token = formatFileMentionToken(path, isDir);
        if (token) {
          hasDegradedText = true;
          parts.push({ type: "text", text: token });
        }
        continue;
      }
      insertedFileCount++;
      const projectId = typeof entry.item?.projectId === "string" ? entry.item.projectId.trim().slice(0, 160) : "";
      parts.push({
        type: "fileMention",
        fileMention: {
          path,
          isDir,
          unresolved: entry.item?.unresolved === true,
          ...(projectId ? { projectId } : {}),
        },
      });
      continue;
    }

    const item = entry.item;
    const id = pmSkillIdentity(item);
    const catalog = knownById?.get?.(id);
    const resolved = catalog
      ? {
          name: catalog.name,
          path: catalog.path,
          ...(catalog.displayName ? { displayName: catalog.displayName } : {}),
        }
      : {
          name: item.name,
          path: item.path,
          ...(item.displayName ? { displayName: item.displayName } : {}),
        };
    if (!skillNodeAllowed({ attrs: resolved }, skillsAllowed, effectiveBackend)) {
      const degraded = degradedSkillText(resolved);
      if (degraded) {
        hasDegradedText = true;
        parts.push({ type: "text", text: degraded });
      }
      continue;
    }
    if (remainingSkillIds.has(id)) {
      duplicateCount++;
      parts.push({ type: "skipped", label: pmSkillVisibleName(resolved) });
      continue;
    }
    if (remainingSkillCount + insertedSkillCount >= MAX_CODEX_SKILLS) {
      skillOverflowed = true;
      parts.push({ type: "skipped", label: pmSkillVisibleName(resolved) });
      continue;
    }
    remainingSkillIds.add(id);
    insertedSkillCount++;
    parts.push({ type: "skill", skill: resolved });
  }
  if (srcCursor < sourceText.length) parts.push({ type: "text", text: sourceText.slice(srcCursor) });

  if (!insertedSkillCount && !insertedFileCount && !insertedQuoteCount && !hasDegradedText && !sourceText) {
    return {
      handled: true,
      inserted: 0,
      insertedSkills: 0,
      insertedFiles: 0,
      insertedQuotes: 0,
      duplicateCount,
      overflowed: skillOverflowed,
      skillOverflowed,
      fileOverflowed: false,
      quoteOverflowed: false,
      skippedOnly: true,
    };
  }

  const paraRows = [[]];
  const pushText = str => {
    const segments = String(str).split("\n");
    for (let i = 0; i < segments.length; i++) {
      if (segments[i]) paraRows[paraRows.length - 1].push(promptSchema.text(segments[i]));
      if (i < segments.length - 1) paraRows.push([]);
    }
  };
  for (const part of parts) {
    if (part.type === "text") {
      pushText(part.text);
    } else if (part.type === "skipped") {
      if (part.label) pushText(part.label);
    } else if (part.type === "fileMention") {
      paraRows[paraRows.length - 1].push(promptSchema.nodes.fileMention.create(part.fileMention));
    } else if (part.type === "inlineQuote") {
      paraRows[paraRows.length - 1].push(promptSchema.nodes.inlineQuote.create(part.inlineQuote));
    } else if (part.type === "skill") {
      const rawName = String(part.skill.name || "").trim();
      const rawPath = String(part.skill.path || "").trim();
      const displayName = typeof part.skill.displayName === "string" ? part.skill.displayName.trim() : "";
      paraRows[paraRows.length - 1].push(
        promptSchema.nodes.skillMention.create({
          name: rawName,
          path: rawPath,
          displayName: displayName && displayName !== rawName ? displayName : "",
        }),
      );
    }
  }
  const paragraphs = paraRows.map(nodes => promptSchema.nodes.paragraph.create(null, nodes));
  const slice = new Slice(Fragment.fromArray(paragraphs), 1, 1);
  const tr = closeHistory(view.state.tr).replaceRange(from, to, slice).setMeta("inputType", "insertFromPaste").scrollIntoView();
  const caretPos = clampInlinePos(tr.doc, tr.mapping.map(to, 1), -1);
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
  return {
    handled: true,
    inserted: insertedSkillCount + insertedFileCount + insertedQuoteCount,
    insertedSkills: insertedSkillCount,
    insertedFiles: insertedFileCount,
    insertedQuotes: insertedQuoteCount,
    duplicateCount,
    overflowed: skillOverflowed || fileOverflowed || quoteOverflowed,
    skillOverflowed,
    fileOverflowed,
    quoteOverflowed,
    skippedOnly: false,
  };
}

// 单事务插入粘贴解析出的 Codex Skill 与多行正文（保留去重、16 项上限、纯重复不误删选区、混合正文回填显示名不吞字）。
export function pastePmCodexSkills(prompt, parsedSkills, knownById, { rangeOverride = null } = {}) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed || !parsedSkills?.skills?.length) return { handled: false };
  const view = ctrl.view;
  const range = resolvePmDocRange(prompt, rangeOverride);
  if (!range) return { handled: false };
  const { from, to } = range;
  const doc = view.state.doc;

  const remainingIds = new Set();
  let remainingCount = 0;
  doc.descendants((node, pos) => {
    if (node.type.name === "skillMention") {
      const insideReplaced = pos >= from && pos + node.nodeSize <= to;
      if (!insideReplaced) {
        remainingIds.add(pmSkillIdentity(node.attrs));
        remainingCount++;
      }
    }
  });

  const sourceText = String(parsedSkills.text || "").replace(/\r\n?/g, "\n");
  let srcCursor = 0;
  let duplicateCount = 0;
  let overflowed = false;
  let insertedSkillCount = 0;
  const parts = [];

  for (const item of parsedSkills.skills) {
    const srcOff = Math.min(sourceText.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0));
    if (srcOff > srcCursor) parts.push({ type: "text", text: sourceText.slice(srcCursor, srcOff) });
    srcCursor = srcOff;

    const id = pmSkillIdentity(item);
    const catalog = knownById?.get?.(id);
    const resolved = catalog
      ? {
          name: catalog.name,
          path: catalog.path,
          ...(catalog.displayName ? { displayName: catalog.displayName } : {}),
        }
      : {
          name: item.name,
          path: item.path,
          ...(item.displayName ? { displayName: item.displayName } : {}),
        };
    if (remainingIds.has(id)) {
      duplicateCount++;
      parts.push({ type: "skipped", label: pmSkillVisibleName(resolved) });
      continue;
    }
    if (remainingCount + insertedSkillCount >= MAX_CODEX_SKILLS) {
      overflowed = true;
      parts.push({ type: "skipped", label: pmSkillVisibleName(resolved) });
      continue;
    }
    remainingIds.add(id);
    insertedSkillCount++;
    parts.push({ type: "skill", skill: resolved });
  }
  if (srcCursor < sourceText.length) parts.push({ type: "text", text: sourceText.slice(srcCursor) });

  if (!insertedSkillCount && !sourceText) {
    return { handled: true, inserted: 0, duplicateCount, overflowed, skippedOnly: true };
  }

  // 构造多段落 ProseMirror Slice，一步替换 [from, to]。
  const paraRows = [[]];
  const pushText = str => {
    const segments = String(str).split("\n");
    for (let i = 0; i < segments.length; i++) {
      if (segments[i]) paraRows[paraRows.length - 1].push(promptSchema.text(segments[i]));
      if (i < segments.length - 1) paraRows.push([]);
    }
  };
  for (const part of parts) {
    if (part.type === "text") {
      pushText(part.text);
    } else if (part.type === "skipped") {
      // 混合正文中被去重/超限跳过的标签回填可读显示名，防止整段文本吞字。
      if (part.label) pushText(part.label);
    } else if (part.type === "skill") {
      const rawName = String(part.skill.name || "").trim();
      const rawPath = String(part.skill.path || "").trim();
      const displayName = typeof part.skill.displayName === "string" ? part.skill.displayName.trim() : "";
      paraRows[paraRows.length - 1].push(
        promptSchema.nodes.skillMention.create({
          name: rawName,
          path: rawPath,
          displayName: displayName && displayName !== rawName ? displayName : "",
        }),
      );
    }
  }
  const paragraphs = paraRows.map(nodes => promptSchema.nodes.paragraph.create(null, nodes));
  const slice = new Slice(Fragment.fromArray(paragraphs), 1, 1);
  const tr = closeHistory(view.state.tr).replaceRange(from, to, slice).setMeta("inputType", "insertFromPaste").scrollIntoView();
  // 粘贴完成后显式将选区折叠到插入内容末尾，避免替换非折叠选区/全选后继续输入覆写刚粘贴的 Skill。
  const caretPos = clampInlinePos(tr.doc, tr.mapping.map(to, 1), -1);
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
  return { handled: true, inserted: insertedSkillCount, duplicateCount, overflowed, skippedOnly: false };
}

// 构造纯文本多段落 Slice，供 setRangeText / 粘贴纯文本按单事务替换。
export function buildPlainTextSlice(text) {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!normalized) return Slice.empty;
  const lines = normalized.split("\n");
  const paragraphs = lines.map(line => promptSchema.nodes.paragraph.create(null, line ? [promptSchema.text(line)] : []));
  return new Slice(Fragment.fromArray(paragraphs), 1, 1);
}

// 对齐 Codex App `syncMentionMetadata`：按当前项目/实例权威 Skill 目录原地同步文档中的 `skillMention` 节点。
// 优先按规范化 path 匹配，未命中则按唯一小写 name 匹配（切回原项目时可自动从灰态恢复）；
// 新目录中不存在的项目专属 Skill 不删除节点，而是将 `path` 置空为 `""` 呈现淡灰半透明降级态且发送时静默忽略。
export function syncPmSkillMentions(prompt, availableSkills, { backend = "" } = {}) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed || !Array.isArray(availableSkills)) return false;
  const view = ctrl.view;
  const doc = view.state.doc;
  const normBackend = backend === "claude" || backend === "antigravity" ? backend : "codex";

  const byPath = new Map();
  const byUniqueLowerName = new Map();
  for (const item of availableSkills) {
    const itemName = String(item?.name || "").trim();
    const itemPath = String(item?.path || "").trim();
    if (!itemName || !itemPath) continue;
    const itemCmdBackend = commandSkillBackendFromPath(itemPath);
    if (normBackend === "claude" || normBackend === "antigravity") {
      if (itemCmdBackend !== normBackend && item?.backend !== normBackend) continue;
    } else if (itemCmdBackend || item?.backend === "claude" || item?.backend === "antigravity") {
      continue;
    }
    const pathKey = itemCmdBackend ? itemPath : canonicalSkillPathKey(itemPath);
    if (pathKey) byPath.set(pathKey, item);
    const lowerName = itemName.toLowerCase();
    if (!byUniqueLowerName.has(lowerName)) byUniqueLowerName.set(lowerName, item);
    else if (byUniqueLowerName.get(lowerName) !== item) byUniqueLowerName.set(lowerName, null);
  }

  let tr = view.state.tr;
  let changed = false;
  doc.descendants((node, pos) => {
    if (node.type.name !== "skillMention") return;
    const rawName = String(node.attrs.name || "").trim();
    const rawPath = String(node.attrs.path || "").trim();
    const rawDisplayName = String(node.attrs.displayName || "").trim();
    const nodeCmdBackend =
      commandSkillBackendFromPath(rawPath) ||
      (node.attrs.backend === "claude" || node.attrs.backend === "antigravity" ? node.attrs.backend : "");
    // 只同步归属于当前后端的 Skill 节点，避免在跨后端瞬间误处理。
    if (normBackend === "claude" || normBackend === "antigravity") {
      if (nodeCmdBackend && nodeCmdBackend !== normBackend) return;
    } else if (nodeCmdBackend) {
      return;
    }

    const pathKey = rawPath ? (nodeCmdBackend ? rawPath : canonicalSkillPathKey(rawPath)) : "";
    let matched = pathKey ? byPath.get(pathKey) : undefined;
    if (!matched && rawName) {
      matched = byUniqueLowerName.get(rawName.toLowerCase()) || undefined;
    }

    let nextAttrs = null;
    if (matched) {
      const nextName = String(matched.name || rawName).trim();
      const nextPath = String(matched.path || "").trim();
      const matchedDisplay = typeof matched.displayName === "string" ? matched.displayName.trim() : "";
      const nextDisplayName = matchedDisplay && matchedDisplay !== nextName ? matchedDisplay : "";
      const nextBackend =
        commandSkillBackendFromPath(nextPath) || (normBackend === "claude" || normBackend === "antigravity" ? normBackend : "");
      if (rawName !== nextName || rawPath !== nextPath || rawDisplayName !== nextDisplayName || nodeCmdBackend !== nextBackend) {
        nextAttrs = { name: nextName, path: nextPath, displayName: nextDisplayName, backend: nextBackend };
      }
    } else if (rawPath) {
      // 未在新项目目录中命中：保留节点名与展示名，仅置空 path 进入灰态降级。
      const preservedBackend = nodeCmdBackend || (normBackend === "claude" || normBackend === "antigravity" ? normBackend : "");
      nextAttrs = { name: rawName, path: "", displayName: rawDisplayName, backend: preservedBackend };
    }

    if (nextAttrs) {
      tr = tr.setNodeMarkup(pos, undefined, nextAttrs);
      changed = true;
    }
  });

  if (!changed) return false;
  view.dispatch(tr.setMeta(META_SYNC_SOURCE, "silent").setMeta("addToHistory", false));
  return true;
}
