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
  skillIdentity,
  skillPathAllowedForBackend,
  skillVisibleName,
} from "../../skill-path.js";
import { sessionScheduledTimeLabel } from "../../session-status.js";
import {
  MAX_FILE_MENTIONS,
  computeFileMentionDisplayMap,
  fileMentionDisplayKey,
  formatFileMentionToken,
  parseEditableFileMentionPath,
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
import { ATOM_ICON_PATHS } from "./atom-icon-paths.js";

export { ATOM_ICON_PATHS };

export const GOAL_TOKEN_KEY = "composer-goal";
export const SCHEDULED_TOKEN_KEY = "composer-scheduled";
export const COMPACT_TOKEN_KEY = "composer-compact";
export const MAX_CODEX_SKILLS = 16;
const SKILL_NAME_RE = /^[\p{L}_][\p{L}\p{N}_.:/-]*$/u;
const ATOM_NODE_NAMES = new Set(["skillMention", "fileMention", "inlineQuote", "goalBadge", "scheduledBadge", "compactBadge"]);
const META_SYNC_SOURCE = "elvesSyncSource";
const META_IS_UNDO_REDO = "history$";

// 自包含内联原子 DOM 与纯规则辅助：彻底解耦旧命令式 ui/dom.js、ui/icons.js、composer-rules.js 与 skill-catalog.js，
// 使 React PromptComposer 运行期按需加载本内核时零旧壳传递依赖，同时保持 SVG 路径与 DOM 结构 100% 像素一致。

function createPromptEl(tag, className, text, doc = document) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function createAtomIcon(name) {
  const node = createPromptEl("span", "ui-icon");
  node.setAttribute("aria-hidden", "true");
  const recent = name === "recent";
  const viewBox = recent ? "0 0 16 16" : "0 0 24 24";
  node.innerHTML = `<svg viewBox="${viewBox}" fill="none" stroke="currentColor" stroke-width="${recent ? "1.3" : "1.6"}" stroke-linecap="round" stroke-linejoin="round">${ATOM_ICON_PATHS[name] || ""}</svg>`;
  return node;
}

function createGoalBadgeIcon() {
  const node = createPromptEl("span", "ui-icon slash-command-icon");
  node.setAttribute("aria-hidden", "true");
  node.innerHTML =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.15"><circle cx="8" cy="8" r="6.25"/><circle cx="8" cy="8" r="3.25"/><circle cx="8" cy="8" r=".7" fill="currentColor" stroke="none"/></svg>';
  return node;
}

// 按 `${prefix}\0${base}` 比对 dataset.displayKey 去重渲染行内文件提及的弱化父目录与文件名，
// 保持编辑区与已发送消息气泡的 .inline-file-dir-prefix 渲染一致。
function updateFileMentionNameDom(nameEl, display) {
  if (!nameEl) return;
  const prefix = display?.prefix || "";
  const base = display?.base || "";
  const expectedKey = `${prefix}\0${base}`;
  if (nameEl.dataset?.displayKey === expectedKey) return;
  if (nameEl.dataset) nameEl.dataset.displayKey = expectedKey;
  nameEl.textContent = "";
  if (prefix) {
    nameEl.append(createPromptEl("span", "inline-file-dir-prefix", prefix));
  }
  if (base) {
    nameEl.append(document.createTextNode(base));
  }
}

function cleanAtomDisplayName(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 256);
}

function comparePromptInlineAtoms(a, b) {
  if (a.offset !== b.offset) return a.offset - b.offset;
  if (a.order != null && b.order != null) {
    if (a.order !== b.order) return a.order - b.order;
  } else if (a.kindOrder !== b.kindOrder) {
    return a.kindOrder - b.kindOrder;
  }
  if (a.kindOrder !== b.kindOrder) return a.kindOrder - b.kindOrder;
  return a.index - b.index;
}

export function pmSkillNodeKey(skill) {
  return encodeURIComponent(skillIdentity(skill));
}

export function pmFileMentionNodeKey(fileMention) {
  const path = parseEditableFileMentionPath(fileMention?.path || "", { allowAbsolute: true }).path;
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

function createSkillIconElement() {
  // 用户要求编辑框与消息气泡中的内联 Skill 标签统一使用最新双层技能卡图标（skillCard），与会话技能行和设置页保持一致。
  const node = createAtomIcon("skillCard");
  node.className = "inline-skill-icon";
  return node;
}

export function createSkillChipElement(skill) {
  const node = createPromptEl("span", "inline-skill");
  const label = skillVisibleName(skill);
  const rawName = String(skill?.name || "").trim();
  const rawPath = typeof skill?.path === "string" ? skill.path.trim() : "";
  const rawBackend = commandSkillBackendFromPath(rawPath) || (skill?.backend === "claude" || skill?.backend === "antigravity" ? skill.backend : "");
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
  node.append(createSkillIconElement(), createPromptEl("span", "inline-skill-name", label));
  return node;
}

function buildInlineQuoteAttrs(normalized, id = generateInlineQuoteId()) {
  return {
    id,
    kind: normalized.kind,
    role: normalized.role || "",
    sourceMessageId: normalized.sourceMessageId || "",
    sourceThreadId: normalized.sourceThreadId || "",
    language: normalized.language || "",
    text: normalized.text,
  };
}

function createInlineAtomRecord(kind, kindOrder, item, index, sourceLength, rawSource = item) {
  return {
    kind,
    kindOrder,
    item,
    index,
    order: Number.isFinite(rawSource?._order) ? rawSource._order : null,
    offset: Math.min(sourceLength, Math.max(0, Number.isFinite(rawSource?._offset) ? rawSource._offset : 0)),
  };
}

function createFileMentionIconElement(isDir) {
  const node = createAtomIcon(isDir ? "folderClosed" : "document");
  node.className = "inline-file-icon";
  return node;
}

// 用户拍板方案 A（2026-12-08）：编辑区行内 `@` 工作区文件/目录原子芯片，
// 使用 14×14 线性文件/目录图标 + 青绿无底框样式（与已发送气泡 .message-file-mention 100% 同款），
// 重名时由重名消歧插件在 .inline-file-name 内前置弱化父目录 .inline-file-dir-prefix。
export function createFileMentionChipElement(fileMention, displayInfo = null) {
  const parsed = parseEditableFileMentionPath(fileMention?.path || "", { allowAbsolute: true });
  const path = parsed.path;
  const isDir = fileMention?.isDir === true || parsed.isDirHint;
  const unresolved = fileMention?.unresolved === true;
  const projectId = typeof fileMention?.projectId === "string" ? fileMention.projectId.trim().slice(0, 160) : "";
  const displayPath = path ? (isDir ? `${path}/` : path) : "";
  const baseFallback = path ? `${path.split("/").at(-1) || path}${isDir ? "/" : ""}` : "";
  const display = displayInfo || { prefix: "", base: baseFallback, fullText: baseFallback };

  const node = createPromptEl("span", "inline-file");
  node.contentEditable = "false";
  node.dataset.elvesFileMention = "1";
  if (path) {
    node.dataset.fileMentionPath = path;
    node.dataset.fileKey = pmFileMentionNodeKey({ path, projectId });
  }
  node.dataset.fileMentionDir = isDir ? "true" : "false";
  if (parsed.isAbsolute || fileMention?.isAbsolute === true) node.dataset.fileMentionAbsolute = "true";
  if (projectId) node.dataset.fileMentionProjectId = projectId;
  if (unresolved) node.dataset.fileMentionUnresolved = "true";
  node.setAttribute("aria-label", `${isDir ? "目录" : "文件"}：${displayPath}`);
  node.title = displayPath;
  const nameEl = createPromptEl("span", "inline-file-name");
  updateFileMentionNameDom(nameEl, display);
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
  const node = createPromptEl("span", "inline-quote");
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
  const ico = createAtomIcon(quoteIconName({ kind, role }));
  ico.className = "inline-quote-icon";
  const labelEl = createPromptEl("span", `inline-quote-label${kind === "code" ? " is-mono" : ""}`, text);
  node.append(ico, labelEl);
  return node;
}

export function createGoalChipElement() {
  const node = createPromptEl("span", "inline-goal");
  const glyph = createGoalBadgeIcon();
  node.contentEditable = "false";
  node.setAttribute("aria-label", "目标模式");
  node.title = "目标模式：删除此标签可取消，保留正文、Skill 和图片";
  glyph.className = "inline-skill-icon";
  node.append(glyph, createPromptEl("span", "inline-skill-name", "目标"));
  return node;
}

// 用户确认编辑框标记为“时钟图标 + 定时发送 · 今天 HH:mm”，点击打开时间选择器且保留原光标。
export function createScheduledChipElement(sendAtMs) {
  const node = createPromptEl("span", "inline-scheduled");
  const glyph = createAtomIcon("recent");
  const label = `定时发送 · ${sessionScheduledTimeLabel(sendAtMs)}`;
  node.contentEditable = "false";
  node.setAttribute("role", "button");
  node.setAttribute("aria-label", label);
  node.title = `${label}：点击修改时间，删除此标记可取消`;
  node.onpointerdown = event => {
    if (event.isPrimary && event.button === 0) event.preventDefault();
  };
  glyph.className = "inline-skill-icon";
  node.append(glyph, createPromptEl("span", "inline-skill-name", label));
  return node;
}

// 用户要求已选择定时发送的情况下触发压缩不直接发送，而是在会话编辑区渲染「压缩」标签，删除标签即可取消定时压缩。
export function createCompactChipElement() {
  const node = createPromptEl("span", "inline-compact");
  const glyph = createAtomIcon("compactContext");
  node.contentEditable = "false";
  node.setAttribute("aria-label", "压缩上下文");
  node.title = "定时压缩上下文：删除此标签可取消";
  glyph.className = "inline-skill-icon";
  node.append(glyph, createPromptEl("span", "inline-skill-name", "压缩"));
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
        return degradedSkillText(node.attrs);
      },
      parseDOM: [
        {
          tag: "span[data-skill-path][data-skill-name]",
          getAttrs(dom) {
            const hasElvesMarker = Boolean(
              dom.classList?.contains("inline-skill") || dom.classList?.contains("message-skill") || dom.getAttribute?.("data-elves-skill") === "1",
            );
            if (!hasElvesMarker) return false;
            const rawName = String(dom.getAttribute?.("data-skill-name") || "").trim();
            const rawPath = normalizeSkillFilePath(dom.getAttribute?.("data-skill-path") || "");
            const isCmdSkill = isCommandSkillPath(rawPath);
            const validName = isCmdSkill ? COMMAND_SKILL_NAME_RE.test(rawName) : SKILL_NAME_RE.test(rawName);
            if (!rawName || !validName || (!isCmdSkill && !isOpenableSkillPath(rawPath))) return false;
            const attrDisplay = cleanAtomDisplayName(dom.getAttribute?.("data-skill-display-name") || "");
            const textContent = cleanAtomDisplayName(dom.textContent || "");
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
        const label = skillVisibleName(node.attrs);
        const cmdBackend =
          commandSkillBackendFromPath(rawPath) || (node.attrs.backend === "claude" || node.attrs.backend === "antigravity" ? node.attrs.backend : "");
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
        isAbsolute: { default: false },
        unresolved: { default: false },
        projectId: { default: "" },
      },
      leafText(node) {
        return formatFileMentionToken(node.attrs.path, node.attrs.isDir === true, { allowAbsolute: true });
      },
      parseDOM: [
        {
          tag: 'span[data-elves-file-mention="1"][data-file-mention-path]',
          getAttrs(dom) {
            const parsed = parseEditableFileMentionPath(dom.getAttribute?.("data-file-mention-path") || "", { allowAbsolute: true });
            if (!parsed.path) return false;
            const dirAttr = dom.getAttribute?.("data-file-mention-dir");
            const isDir = dirAttr === "true" || dirAttr === "1" || parsed.isDirHint;
            const unresolved = dom.getAttribute?.("data-file-mention-unresolved") === "true";
            const projectId = String(dom.getAttribute?.("data-file-mention-project-id") || "")
              .trim()
              .slice(0, 160);
            return { path: parsed.path, isDir, isAbsolute: parsed.isAbsolute, unresolved, projectId };
          },
        },
      ],
      toDOM(node) {
        const parsed = parseEditableFileMentionPath(node.attrs.path || "", { allowAbsolute: true });
        const path = parsed.path;
        const isDir = node.attrs.isDir === true || parsed.isDirHint;
        const unresolved = node.attrs.unresolved === true;
        const projectId = typeof node.attrs.projectId === "string" ? node.attrs.projectId.trim().slice(0, 160) : "";
        const token = formatFileMentionToken(path, isDir, { allowAbsolute: true });
        const base = path ? `${path.split("/").at(-1) || path}${isDir ? "/" : ""}` : "";
        return [
          "span",
          {
            class: "inline-file",
            "data-elves-file-mention": "1",
            "data-file-mention-path": path,
            "data-file-mention-dir": isDir ? "true" : "false",
            ...(parsed.isAbsolute ? { "data-file-mention-absolute": "true" } : {}),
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
            const visibleText = cleanAtomDisplayName(dom.querySelector?.(".inline-quote-label")?.textContent || dom.textContent || "");
            if (!visibleText || visibleText !== cleanAtomDisplayName(normalized.text)) return false;
            return buildInlineQuoteAttrs(normalized);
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
      parseDOM: [
        {
          tag: 'span[data-elves-goal="1"]',
          getAttrs(dom) {
            const visibleText = cleanAtomDisplayName(dom.textContent || "");
            return visibleText ? {} : false;
          },
        },
      ],
      toDOM() {
        // 用户要求（2026-12-22）：目标模式标记支持复制粘贴还原，写入 data-elves-goal="1" 供剪贴板解析与 parseDOM 识别。
        return ["span", { class: "inline-goal", "data-elves-goal": "1", contenteditable: "false", "aria-label": "目标模式" }, "目标"];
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
      parseDOM: [
        {
          tag: 'span[data-elves-scheduled="1"][data-scheduled-at-ms]',
          getAttrs(dom) {
            const visibleText = cleanAtomDisplayName(dom.textContent || "");
            if (!visibleText) return false;
            const sendAtMs = Number(dom.getAttribute?.("data-scheduled-at-ms") || "");
            return isValidPastedScheduledAt(sendAtMs) ? { sendAtMs } : false;
          },
        },
      ],
      toDOM(node) {
        const sendAtMs = Number(node.attrs.sendAtMs);
        const label = `定时发送 · ${sessionScheduledTimeLabel(sendAtMs)}`;
        // 用户要求（2026-12-22）：定时发送标记支持复制粘贴还原，保留毫秒时间戳供未来 24 小时范围校验后还原。
        return [
          "span",
          {
            class: "inline-scheduled",
            "data-elves-scheduled": "1",
            ...(Number.isSafeInteger(sendAtMs) && sendAtMs > 0 ? { "data-scheduled-at-ms": String(sendAtMs) } : {}),
            contenteditable: "false",
            role: "button",
            "aria-label": label,
          },
          label,
        ];
      },
    },
    compactBadge: {
      inline: true,
      group: "inline",
      atom: true,
      selectable: false,
      draggable: false,
      attrs: {},
      leafText() {
        return "";
      },
      parseDOM: [
        {
          tag: 'span[data-elves-compact="1"]',
          getAttrs(dom) {
            const visibleText = cleanAtomDisplayName(dom.textContent || "");
            return visibleText ? {} : false;
          },
        },
      ],
      toDOM() {
        return ["span", { class: "inline-compact", "data-elves-compact": "1", contenteditable: "false", "aria-label": "压缩上下文" }, "压缩"];
      },
    },
  },
  marks: {},
});

const MAX_SCHEDULED_PASTE_WINDOW_MS = 24 * 60 * 60 * 1000;

function isValidPastedScheduledAt(sendAtMs, nowMs = Date.now()) {
  return Number.isSafeInteger(sendAtMs) && sendAtMs > nowMs && sendAtMs <= nowMs + MAX_SCHEDULED_PASTE_WINDOW_MS;
}

// 用户要求（2026-12-22）：目标与定时标记随富文本剪贴板序列化保留，粘贴阶段统一校验能力、互斥与未来 24 小时有效期。
const clipboardDomSerializer = DOMSerializer.fromSchema(promptSchema);

function isAtomNode(node) {
  return Boolean(node && ATOM_NODE_NAMES.has(node.type.name));
}

function atomNodeKey(node) {
  if (!node) return null;
  if (node.type.name === "goalBadge") return GOAL_TOKEN_KEY;
  if (node.type.name === "scheduledBadge") return SCHEDULED_TOKEN_KEY;
  if (node.type.name === "compactBadge") return COMPACT_TOKEN_KEY;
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

export function extractStateFromDoc(doc, { allowAbsoluteFileMentions = false } = {}) {
  const skills = [];
  const fileMentions = [];
  const inlineQuotes = [];
  let hasGoal = false;
  let scheduledAtMs = null;
  let rawCompact = false;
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
          commandSkillBackendFromPath(path) || (child.attrs.backend === "claude" || child.attrs.backend === "antigravity" ? child.attrs.backend : "");
        skills.push({
          name,
          path,
          ...(cmdBackend ? { backend: cmdBackend, command: name } : {}),
          ...(displayName && displayName !== name ? { displayName } : {}),
          _offset: offset,
          _order: inlineOrder++,
        });
      } else if (child.type.name === "fileMention") {
        const parsed = parseEditableFileMentionPath(child.attrs.path || "", {
          allowAbsolute: allowAbsoluteFileMentions || child.attrs.isAbsolute === true,
        });
        if (parsed.path) {
          const isDir = child.attrs.isDir === true || parsed.isDirHint;
          const name = parsed.path.split("/").at(-1) || parsed.path;
          const projectId = typeof child.attrs.projectId === "string" ? child.attrs.projectId.trim().slice(0, 160) : "";
          fileMentions.push({
            path: parsed.path,
            name,
            isDir,
            ...(parsed.isAbsolute ? { isAbsolute: true } : {}),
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
      } else if (child.type.name === "compactBadge") {
        rawCompact = true;
      }
    });
  }
  return {
    text: docToPlainText(doc),
    skills,
    fileMentions,
    inlineQuotes,
    hasGoal,
    scheduledAtMs,
    hasCompact: Boolean(scheduledAtMs != null && rawCompact),
  };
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
    if (key === GOAL_TOKEN_KEY || key === SCHEDULED_TOKEN_KEY || key === COMPACT_TOKEN_KEY) return true;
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

export function buildDocFromParts(
  text = "",
  skills = [],
  goalMode = false,
  scheduledAt = null,
  fileMentions = [],
  inlineQuotes = [],
  compactMode = false,
  options = {},
) {
  const allowAbsoluteFileMentions = options?.allowAbsoluteFileMentions === true;
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  const seenSkillIds = new Set();
  const inlineAtoms = [];
  let skillCount = 0;
  for (const item of Array.isArray(skills) ? skills : []) {
    if (!item?.name) continue;
    const id = skillIdentity(item);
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
    const parsed = parseEditableFileMentionPath(item?.path || "", { allowAbsolute: allowAbsoluteFileMentions });
    if (!parsed.path) continue;
    if (fileCount >= MAX_FILE_MENTIONS) break;
    inlineAtoms.push(
      createInlineAtomRecord(
        "fileMention",
        1,
        {
          path: parsed.path,
          isDir: item?.isDir === true || item?.isDirHint === true || parsed.isDirHint,
          isAbsolute: parsed.isAbsolute,
          unresolved: item?.unresolved === true,
          projectId: typeof item?.projectId === "string" ? item.projectId.trim().slice(0, 160) : "",
        },
        fileCount++,
        source.length,
        item,
      ),
    );
  }
  let quoteCount = 0;
  const seenQuoteIds = new Set();
  for (const item of Array.isArray(inlineQuotes) ? inlineQuotes : []) {
    const normalized = normalizeInlineQuoteEntry(item, source.length);
    if (!normalized) continue;
    if (quoteCount >= MAX_INLINE_QUOTES) break;
    const id = seenQuoteIds.has(normalized.id) ? generateInlineQuoteId() : normalized.id;
    seenQuoteIds.add(id);
    inlineAtoms.push(createInlineAtomRecord("inlineQuote", 2, buildInlineQuoteAttrs(normalized, id), quoteCount++, source.length, item));
  }
  inlineAtoms.sort(comparePromptInlineAtoms);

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
        if (compactMode) {
          inlineNodes.push(promptSchema.nodes.compactBadge.create());
        }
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
            isAbsolute: entry.item.isAbsolute === true,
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
          commandSkillBackendFromPath(rawPath) || (entry.item.backend === "claude" || entry.item.backend === "antigravity" ? entry.item.backend : "");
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
    if (isAtomNode(node) && pos >= from && pos + node.nodeSize <= to) {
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
    ".inline-skill, .inline-file, .inline-quote, .inline-goal, .inline-scheduled, .inline-compact",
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

function isPureAtomSpan(doc, start, end) {
  if (!doc || !(end > start)) return false;
  if (doc.textBetween(start, end, "\n", "") !== "") return false;
  let atomCount = 0;
  let hasNonAtomInline = false;
  doc.nodesBetween(start, end, (node, pos) => {
    if (node.isBlock) return;
    if (pos >= start && pos + node.nodeSize <= end && isAtomNode(node)) {
      atomCount++;
      return false;
    }
    hasNonAtomInline = true;
  });
  return atomCount > 0 && !hasNonAtomInline;
}

function isDomSelectionBackward(domSel, range, view) {
  const { anchorNode, anchorOffset, focusNode, focusOffset } = domSel;
  if (anchorNode === focusNode) return anchorOffset > focusOffset;
  if (anchorNode === range.endContainer && anchorOffset === range.endOffset && focusNode === range.startContainer && focusOffset === range.startOffset) {
    return true;
  }
  if (anchorNode === range.startContainer && anchorOffset === range.startOffset && focusNode === range.endContainer && focusOffset === range.endOffset) {
    return false;
  }
  if (typeof anchorNode.compareDocumentPosition === "function") {
    const pos = anchorNode.compareDocumentPosition(focusNode);
    // R36-3：仅当节点无 DISCONNECTED(1) / CONTAINS(8) / CONTAINED_BY(16)（即 (pos & 25) === 0）时才用位 2 判前后；
    // 父子关系（如 <p>.compareDocumentPosition(textChild) === 20）落入 resolveDomPointToPmPos 精确比较。
    if ((pos & 25) === 0) return Boolean(pos & 2);
  }
  return resolveDomPointToPmPos(view, anchorNode, anchorOffset, "collapsed") > resolveDomPointToPmPos(view, focusNode, focusOffset, "collapsed");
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
    const cur = view.state.selection;
    // 用户要求复制粘贴时保留行内引用/文件/技能标签效果：
    // 行内原子节点设置了 user-select: none，Chromium/WebView2 在 Ctrl+A 或跨边缘选区时会将 DOM Range 端点向内收缩到相邻纯文本节点
    // （甚至在整段仅含单枚胶囊时保持 DOM Selection 折叠）；此时不得用被浏览器收缩后的 DOM 选区反向抹除 ProseMirror 已选中的边缘原子节点。
    if (!cur.empty && range.collapsed && isPureAtomSpan(doc, cur.from, cur.to)) {
      return;
    }
    // 用户要求（UI-042①）：主/侧编辑区支持连续 Shift+ArrowLeft/Right 双向扩缩选（含跨原子芯片）。
    // DOM Range 恒为正序，必须优先按 domSel.anchorNode/focusNode 保留真实选区方向并用 anchor/head 守卫同步，
    // 防止 selectionchange 把反向选区翻回正向；无 anchorNode 的测试 mock 回退 getRangeAt(0)。
    const hasDirectedDom = domSel.anchorNode != null && domSel.focusNode != null && prompt.contains(domSel.anchorNode) && prompt.contains(domSel.focusNode);
    const isBackward = !range.collapsed && hasDirectedDom && isDomSelectionBackward(domSel, range, view);
    const startContainer = hasDirectedDom ? (isBackward ? domSel.focusNode : domSel.anchorNode) : range.startContainer;
    const startOffset = hasDirectedDom ? (isBackward ? domSel.focusOffset : domSel.anchorOffset) : range.startOffset;
    const endContainer = hasDirectedDom ? (isBackward ? domSel.anchorNode : domSel.focusNode) : range.endContainer;
    const endOffset = hasDirectedDom ? (isBackward ? domSel.anchorOffset : domSel.focusOffset) : range.endOffset;
    const rawA = resolveDomPointToPmPos(view, startContainer, startOffset, range.collapsed ? "collapsed" : "start");
    const rawB = range.collapsed ? rawA : resolveDomPointToPmPos(view, endContainer, endOffset, "end");
    const lo = Math.min(rawA, rawB);
    const hi = Math.max(rawA, rawB);
    let from = clampInlinePos(doc, lo, 1);
    let to = lo === hi ? from : Math.max(from, clampInlinePos(doc, hi, -1));
    if (!cur.empty && !range.collapsed) {
      // 仅保护非活动 anchor 端与 Ctrl+A 全选首尾原子，避免反向 Shift+Right 或正向 Shift+Left 跨芯片缩选时被强行拉回；
      // R36-3：focusNode 落在文本节点时允许 Ctrl+A 后 Shift+ArrowLeft 缩选吐出末尾无 leafText 原子芯片，同时兼容无 focusNode 的复制 mock。
      const curIsFullDocSelection = cur.from <= 1 && cur.to >= doc.content.size - 1;
      const focusInText = hasDirectedDom && domSel.focusNode?.nodeType === 3;
      if (!isBackward && cur.from < from && isPureAtomSpan(doc, cur.from, from)) from = cur.from;
      if ((isBackward || (curIsFullDocSelection && !focusInText)) && cur.to > to && isPureAtomSpan(doc, to, cur.to)) to = cur.to;
    }
    const anchorPos = isBackward ? to : from;
    const headPos = isBackward ? from : to;
    const nextSel = TextSelection.create(doc, anchorPos, headPos);
    if (cur.anchor !== nextSel.anchor || cur.head !== nextSel.head) {
      view.updateState(view.state.apply(view.state.tr.setSelection(nextSel).setMeta("addToHistory", false).setMeta(META_SYNC_SOURCE, "silent")));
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
export function degradedSkillText(attrs) {
  if ((isCommandSkillPath(attrs?.path) || attrs?.backend === "claude" || attrs?.backend === "antigravity") && attrs?.name) {
    return `/${attrs.name}`;
  }
  return skillVisibleName(attrs);
}
function createInvariantsPlugin(options = {}) {
  const allowSkills = typeof options?.allowSkills === "function" ? options.allowSkills : () => true;
  const allowedSkillBackend = typeof options?.allowedSkillBackend === "function" ? options.allowedSkillBackend : () => "";
  const allowAbsoluteFileMentions = typeof options?.allowAbsoluteFileMentions === "function" ? options.allowAbsoluteFileMentions : () => false;
  return new Plugin({
    key: invariantsPluginKey,
    appendTransaction(transactions, _oldState, newState) {
      if (!transactions.some(tr => tr.docChanged)) return null;
      const doc = newState.doc;
      const skillsAllowed = allowSkills() !== false;
      const backend = allowedSkillBackend() || "";
      const allowAbsoluteFiles = allowAbsoluteFileMentions() === true;
      let needsFix = false;
      const seenSkills = new Set();
      let skillCount = 0;
      let fileCount = 0;
      let quoteCount = 0;
      let leadBadgeSeen = false;
      let leadBadgeType = "";
      let compactBadgeSeen = false;

      doc.descendants((node, pos) => {
        if (node.type.name === "goalBadge" || node.type.name === "scheduledBadge") {
          if (pos !== 1 || leadBadgeSeen) needsFix = true;
          if (!leadBadgeSeen) leadBadgeType = node.type.name;
          leadBadgeSeen = true;
        } else if (node.type.name === "compactBadge") {
          if (pos !== 2 || compactBadgeSeen || leadBadgeType !== "scheduledBadge") needsFix = true;
          compactBadgeSeen = true;
        } else if (node.type.name === "skillMention") {
          if (!skillNodeAllowed(node, skillsAllowed, backend)) {
            needsFix = true;
            return;
          }
          const id = skillIdentity(node.attrs);
          if (seenSkills.has(id) || skillCount >= MAX_CODEX_SKILLS) needsFix = true;
          seenSkills.add(id);
          skillCount++;
        } else if (node.type.name === "fileMention") {
          const parsedPath = parseEditableFileMentionPath(node.attrs?.path || "", { allowAbsolute: allowAbsoluteFiles });
          if (!parsedPath.path || fileCount >= MAX_FILE_MENTIONS) {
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
      // 1) 从后往前处理跨后端/禁用后端降级为纯文本、重复/超限 Skill、无效/超限文件提及、超限行内短引用与错位的 Goal/Scheduled/Compact，
      //    并强制 compactBadge 仅在首枚有效置顶节点为 scheduledBadge 时紧跟在 pos=2，删除定时发送标签时自动一并移除压缩标签。
      let preservedLead = null;
      let preservedCompact = null;
      doc.descendants(node => {
        if ((node.type.name === "goalBadge" || node.type.name === "scheduledBadge") && !preservedLead) {
          preservedLead = node;
        } else if (node.type.name === "compactBadge" && !preservedCompact) {
          preservedCompact = node;
        }
      });
      if (preservedLead?.type.name !== "scheduledBadge") {
        preservedCompact = null;
      }
      const edits = [];
      const keptSkills = new Set();
      let keptCount = 0;
      let keptFiles = 0;
      let keptQuotes = 0;
      const firstParaFirstChild = doc.child(0)?.firstChild;
      doc.descendants((node, pos) => {
        if (node.type.name === "goalBadge" || node.type.name === "scheduledBadge") {
          if (pos !== 1 || node !== preservedLead) edits.push({ from: pos, to: pos + node.nodeSize, text: "" });
        } else if (node.type.name === "compactBadge") {
          if (!preservedCompact || pos !== 2 || node !== preservedCompact || firstParaFirstChild !== preservedLead) {
            edits.push({ from: pos, to: pos + node.nodeSize, text: "" });
          }
        } else if (node.type.name === "skillMention") {
          if (!skillNodeAllowed(node, skillsAllowed, backend)) {
            edits.push({ from: pos, to: pos + node.nodeSize, text: degradedSkillText(node.attrs) });
            return;
          }
          const id = skillIdentity(node.attrs);
          if (keptSkills.has(id) || keptCount >= MAX_CODEX_SKILLS) {
            edits.push({ from: pos, to: pos + node.nodeSize, text: "" });
          } else {
            keptSkills.add(id);
            keptCount++;
          }
        } else if (node.type.name === "fileMention") {
          const parsedPath = parseEditableFileMentionPath(node.attrs?.path || "", { allowAbsolute: allowAbsoluteFiles });
          if (!parsedPath.path) {
            edits.push({ from: pos, to: pos + node.nodeSize, text: "" });
            return;
          }
          if (keptFiles >= MAX_FILE_MENTIONS) {
            edits.push({
              from: pos,
              to: pos + node.nodeSize,
              text: formatFileMentionToken(parsedPath.path, node.attrs?.isDir === true, { allowAbsolute: allowAbsoluteFiles }),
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
      if (preservedCompact && tr.doc.child(0)?.firstChild?.type.name === "scheduledBadge") {
        const secondChild = tr.doc.child(0).childCount > 1 ? tr.doc.child(0).child(1) : null;
        if (!secondChild || secondChild.type.name !== "compactBadge") {
          tr.insert(2, preservedCompact);
        }
      }
      return tr.docChanged ? tr : null;
    },
  });
}

// 粘贴/拖拽 Slice 净化（用户要求 2026-12-22 支持目标与定时复制粘贴还原）：
// 仅保留首个有效且符合能力/时间窗约束的 goalBadge / scheduledBadge；跨后端或禁用 Skill 时将 skillMention 降级为纯文本。
function sanitizePastedFragment(fragment, skillsAllowed, backend = "", opts = {}, state = { seenLead: false, seenLeadType: "", seenCompact: false }) {
  const allowGoal = opts.allowGoal !== false;
  const allowScheduled = opts.allowScheduled !== false;
  const allowCompact = opts.allowCompact !== false;
  const out = [];
  let changed = false;
  fragment.forEach(node => {
    if (node.type.name === "goalBadge") {
      if (!allowGoal || state.seenLead) {
        changed = true;
        return;
      }
      state.seenLead = true;
      state.seenLeadType = "goalBadge";
      out.push(node);
      return;
    }
    if (node.type.name === "scheduledBadge") {
      if (!allowScheduled || state.seenLead || !isValidPastedScheduledAt(Number(node.attrs?.sendAtMs))) {
        changed = true;
        return;
      }
      state.seenLead = true;
      state.seenLeadType = "scheduledBadge";
      out.push(node);
      return;
    }
    if (node.type.name === "compactBadge") {
      const scheduledAvailable = state.seenLeadType === "scheduledBadge" || (!state.seenLead && opts.hasExistingScheduled === true);
      if (!allowCompact || state.seenCompact || !scheduledAvailable) {
        changed = true;
        return;
      }
      state.seenCompact = true;
      out.push(node);
      return;
    }
    if (node.type.name === "skillMention" && !skillNodeAllowed(node, skillsAllowed, backend)) {
      changed = true;
      const label = degradedSkillText(node.attrs);
      if (label) out.push(promptSchema.text(label));
      return;
    }
    if (node.type.name === "fileMention") {
      const allowAbsoluteFiles = opts.allowAbsoluteFileMentions === true;
      const parsed = parseEditableFileMentionPath(node.attrs?.path || "", { allowAbsolute: allowAbsoluteFiles });
      if (!parsed.path) {
        changed = true;
        return;
      }
      const nextIsDir = node.attrs?.isDir === true || parsed.isDirHint;
      const nextIsAbsolute = parsed.isAbsolute;
      const nextUnresolved = node.attrs?.unresolved === true;
      const nextProjectId = typeof node.attrs?.projectId === "string" ? node.attrs.projectId.trim().slice(0, 160) : "";
      if (
        parsed.path !== node.attrs?.path ||
        nextIsDir !== (node.attrs?.isDir === true) ||
        nextIsAbsolute !== (node.attrs?.isAbsolute === true) ||
        nextUnresolved !== (node.attrs?.unresolved === true) ||
        nextProjectId !== (node.attrs?.projectId || "")
      ) {
        changed = true;
        out.push(
          promptSchema.nodes.fileMention.create({
            path: parsed.path,
            isDir: nextIsDir,
            isAbsolute: nextIsAbsolute,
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
      out.push(promptSchema.nodes.inlineQuote.create(buildInlineQuoteAttrs(normalized)));
      return;
    }
    if (node.childCount > 0) {
      const childRes = sanitizePastedFragment(node.content, skillsAllowed, backend, opts, state);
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

function sanitizePastedSlice(slice, skillsAllowed, backend = "", opts = {}) {
  if (!slice?.content?.size) return slice;
  const res = sanitizePastedFragment(slice.content, skillsAllowed, backend, opts);
  return res.changed ? new Slice(res.fragment, slice.openStart, slice.openEnd) : slice;
}

// 选中态与 Placeholder Decoration 插件（对齐 Codex App wON9.eB）：
// 跨选原子节点时添加 data-composer-inline-atom-selected，呈现高对比无缝反色；
// 仅含前置 Goal/Scheduled 且无正文时，通过 Decoration.widget 在 <br class="ProseMirror-trailingBreak"> 之前渲染同行占位文案。
const decorationPluginKey = new PluginKey("elvesPromptDecorations");
export function createDecorationPlugin(getPlaceholder, isDisabled = () => false) {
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
          const extracted = extractStateFromDoc(doc);
          // 用户要求：定时发送并使用「压缩」标签后（非禁用/断连提示态），去除编辑区后方的占位描述信息；取消压缩标签后恢复。
          const hidePlaceholder = extracted.scheduledAtMs != null && extracted.hasCompact && !isDisabled();
          if (!hidePlaceholder) {
            decos.push(Decoration.node(0, firstPara.nodeSize, { "data-placeholder": placeholder }));
          }
          if (doc.childCount === 1) {
            const hasLeadBadge = extracted.hasGoal || extracted.scheduledAtMs != null;
            const onlyLeadEmpty =
              hasLeadBadge &&
              !hidePlaceholder &&
              extracted.skills.length === 0 &&
              extracted.fileMentions.length === 0 &&
              extracted.inlineQuotes.length === 0 &&
              (extracted.text === "" || (extracted.scheduledAtMs != null && extracted.text === " "));
            if (onlyLeadEmpty) {
              const leadNodes = 1 + (extracted.hasCompact ? 1 : 0);
              const widgetPos = Math.min(firstPara.nodeSize - 1, 1 + leadNodes + (extracted.scheduledAtMs != null && extracted.text === " " ? 1 : 0));
              decos.push(
                Decoration.widget(
                  widgetPos,
                  () => {
                    const span = createPromptEl("span", "prompt-inline-placeholder", placeholder);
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
export function deleteAtomicNearCaret(direction) {
  const after = direction === "after";
  return (state, dispatch) => {
    const { selection } = state;
    if (!selection.empty) return false;
    const { $from } = selection;
    const target = after ? $from.nodeAfter : $from.nodeBefore;
    if (!isAtomNode(target)) return false;
    if (dispatch) {
      const from = after ? $from.pos : $from.pos - target.nodeSize;
      const to = after ? $from.pos + target.nodeSize : $from.pos;
      const tr = closeHistory(state.tr).delete(from, to);
      dispatch(tr);
    }
    return true;
  };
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
      const secondChild = $head.parent.childCount > 1 ? $head.parent.child(1) : null;
      if (firstChild.type.name === "scheduledBadge" && secondChild?.type.name === "compactBadge") {
        targetPos += secondChild.nodeSize;
      }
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
    if (nameEl && display) updateFileMentionNameDom(nameEl, display);
    const displayPath = entry.path ? (entry.isDir ? `${entry.path}/` : entry.path) : "";
    const showProjectLabel = Boolean(entry.projectName && (distinctProjects.size > 1 || (entry.projectId && entry.projectId !== currentProjectId)));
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
      allowAbsoluteFileMentions: () => Boolean(hooks.allowAbsoluteFileMentions?.()),
    }),
    createDecorationPlugin(
      () => hooks.getPlaceholder(),
      () => Boolean(hooks.isDisabled?.()),
    ),
    createFileMentionDisambiguationPlugin(hooks),
    keymap({
      Backspace: chainCommands(deleteSelection, deleteAtomicNearCaret("before"), joinBackward),
      Delete: chainCommands(deleteSelection, deleteAtomicNearCaret("after"), joinForward),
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
    compactBadge() {
      const dom = createCompactChipElement();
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
    isDisabled: () => disabled || Boolean(hooks.isReadOnly?.()),
    isReadOnly: () => Boolean(hooks.isReadOnly?.()),
    allowSkills: () => (typeof hooks.allowSkills === "function" ? hooks.allowSkills() !== false : true),
    allowedSkillBackend: () => (typeof hooks.allowedSkillBackend === "function" ? String(hooks.allowedSkillBackend() || "") : ""),
    allowGoal: () => (typeof hooks.allowGoal === "function" ? hooks.allowGoal() !== false : true),
    allowScheduled: () => (typeof hooks.allowScheduled === "function" ? hooks.allowScheduled() !== false : true),
    allowCompact: () => (typeof hooks.allowCompact === "function" ? hooks.allowCompact() !== false : true),
    allowAbsoluteFileMentions: () => (typeof hooks.allowAbsoluteFileMentions === "function" ? hooks.allowAbsoluteFileMentions() === true : false),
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
      transformPasted: slice =>
        sanitizePastedSlice(slice, resolvedHooks.allowSkills(), resolvedHooks.allowedSkillBackend(), {
          allowGoal: resolvedHooks.allowGoal(),
          allowScheduled: resolvedHooks.allowScheduled(),
          allowCompact: resolvedHooks.allowCompact(),
          allowAbsoluteFileMentions: resolvedHooks.allowAbsoluteFileMentions(),
          hasExistingScheduled: view.state.doc.child(0)?.firstChild?.type.name === "scheduledBadge",
        }),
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
            if (enterAction === "send" || enterAction === "steer" || enterAction === "ignore") {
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
          if (!event.isComposing && !activeView.composing && !manualComposing && ["insertParagraph", "insertLineBreak"].includes(event.inputType)) {
            event.preventDefault();
            splitBlock(activeView.state, tr => activeView.dispatch(closeHistory(tr).scrollIntoView()));
            return true;
          }
          return false;
        },
        copy(activeView, event) {
          return Boolean(writePmSelectionToClipboard(activeView, prompt, event));
        },
        cut(activeView, event) {
          if (disabled || resolvedHooks.isReadOnly()) {
            event.preventDefault();
            return true;
          }
          const written = writePmSelectionToClipboard(activeView, prompt, event);
          if (!written) return false;
          activeView.dispatch(closeHistory(activeView.state.tr).delete(written.from, written.to).setMeta("inputType", "deleteByCut"));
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
              extracted: extractStateFromDoc(nextState.doc, { allowAbsoluteFileMentions: resolvedHooks.allowAbsoluteFileMentions() }),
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
    allowsAbsoluteFileMentions: () => resolvedHooks.allowAbsoluteFileMentions(),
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
          extracted: extractStateFromDoc(next.doc, { allowAbsoluteFileMentions: resolvedHooks.allowAbsoluteFileMentions() }),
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
        const a = resolveDomPointToPmPos(view, rangeOverride.startContainer, rangeOverride.startOffset, rangeOverride.collapsed ? "collapsed" : "start");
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

// 单事务在定时发送态的 Slash 区间切换定时压缩标签：一步删去 /compact 并在 scheduledBadge 后（pos=2）插入或移除 compactBadge，支持 Ctrl+Z 一步完整撤回。
export function insertPmCompactAtSlash(prompt, { pmFrom, pmTo, queryStart, queryEnd }) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const view = ctrl.view;
  const { doc } = view.state;
  const firstChild = doc.child(0)?.firstChild;
  if (firstChild?.type.name !== "scheduledBadge") return null;
  const from = Number.isInteger(pmFrom) ? clampInlinePos(doc, pmFrom, 1) : plainOffsetToPmPos(doc, queryStart, true);
  const to = Number.isInteger(pmTo) ? clampInlinePos(doc, pmTo, -1) : plainOffsetToPmPos(doc, queryEnd, true);
  if (from > to || from < 1 || to > doc.content.size) return null;
  let tr = closeHistory(view.state.tr);
  if (to > from) tr = tr.delete(from, to);
  const secondChild = tr.doc.child(0).childCount > 1 ? tr.doc.child(0).child(1) : null;
  let active = false;
  if (secondChild?.type.name === "compactBadge") {
    tr = tr.delete(2, 2 + secondChild.nodeSize);
    active = false;
  } else {
    tr = tr.insert(2, promptSchema.nodes.compactBadge.create());
    active = true;
    // 若用户此前退格删掉了定时标签后的前导空格，激活定时压缩标签时自动在 pos=3 补齐 1 个分隔空格，防止后续输入紧贴标签。
    const firstPara = tr.doc.child(0);
    const afterCompact = firstPara.childCount > 2 ? firstPara.child(2) : null;
    if (!afterCompact || !afterCompact.isText || !String(afterCompact.text || "").startsWith(" ")) {
      tr = tr.insertText(" ", 3);
    }
  }
  const hasLeadingSpaceAfterBadges = (() => {
    const firstPara = tr.doc.child(0);
    const textIdx = active ? 2 : 1;
    const node = firstPara.childCount > textIdx ? firstPara.child(textIdx) : null;
    return Boolean(node?.isText && String(node.text || "").startsWith(" "));
  })();
  const minCaretPos = (active ? 3 : 2) + (hasLeadingSpaceAfterBadges ? 1 : 0);
  const mappedCaret = Math.max(minCaretPos, tr.mapping.map(from, 1));
  const caretPos = clampInlinePos(tr.doc, mappedCaret, 1);
  tr = tr.setSelection(TextSelection.create(tr.doc, caretPos)).setMeta("inputType", "toggleCompact").scrollIntoView();
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
  return { active, caretPos };
}

function writePmSelectionToClipboard(activeView, prompt, event) {
  syncDomSelectionToView(activeView, prompt);
  const { from, to } = activeView.state.selection;
  const rich = serializePmRangeForClipboard(activeView.state.doc, from, to);
  if (!rich || !event.clipboardData) return null;
  event.preventDefault();
  event.clipboardData.setData("text/plain", rich.plain);
  event.clipboardData.setData("text/html", rich.html);
  return { from, to };
}

function resolveInsertRange(doc, range, { clampPm = true } = {}) {
  const from = Number.isInteger(range?.pmFrom)
    ? clampPm
      ? clampInlinePos(doc, range.pmFrom, 1)
      : range.pmFrom
    : plainOffsetToPmPos(doc, range?.queryStart ?? 0, true);
  const to = Number.isInteger(range?.pmTo)
    ? clampPm
      ? clampInlinePos(doc, range.pmTo, -1)
      : range.pmTo
    : plainOffsetToPmPos(doc, range?.queryEnd ?? range?.queryStart ?? 0, true);
  if (from > to || from < 1 || to > doc.content.size) return null;
  return { from, to };
}

function hasRightHorizontalSpace(doc, pos) {
  const afterNode = doc.resolve(pos).nodeAfter;
  return Boolean(afterNode?.isText && /^[ \t\u00A0]/.test(afterNode.text));
}

function commitInlineAtomInsert(ctrl, from, to, nodesToInsert, inputType, caretDelta) {
  const view = ctrl.view;
  const tr = closeHistory(view.state.tr).replaceWith(from, to, nodesToInsert).setMeta("inputType", inputType).scrollIntoView();
  const caretPos = clampInlinePos(tr.doc, from + caretDelta, -1);
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
  return caretPos;
}

function insertPmAtomAtCaret(prompt, insertAtRange, payload) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const view = ctrl.view;
  if (view.hasFocus()) syncDomSelectionToView(view, prompt);
  const { from, to } = view.state.selection;
  return insertAtRange(prompt, { pmFrom: from, pmTo: to }, payload);
}

function prepareInlineAtomInsert(prompt, range, { clampPm = true } = {}) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const { doc } = ctrl.view.state;
  const resolved = resolveInsertRange(doc, range, { clampPm });
  if (!resolved) return null;
  return { ctrl, doc, from: resolved.from, to: resolved.to };
}

function countNodesOutsideRange(doc, from, to, nodeTypeName, onVisit = null) {
  let count = 0;
  doc.descendants((node, pos) => {
    if (node.type.name !== nodeTypeName) return;
    if (pos >= from && pos + node.nodeSize <= to) return;
    count++;
    onVisit?.(node);
  });
  return count;
}

// 单事务在 Slash 区间插入 Skill 节点并按右侧空白决策补 1 个真实空格（对齐 Codex App insertMentionNodeInRange）。
// 拆出无 DOM 依赖的纯控制器入口，供 insertPmSkillAtSlash 复用并在 Node 单测中直接执行真实事务逻辑。
export function applyPmSkillAtSlash(ctrl, { pmFrom, pmTo, queryStart, queryEnd }, skill) {
  if (!ctrl || !ctrl.view || ctrl.view.isDestroyed) return null;
  const { doc } = ctrl.view.state;
  const resolved = resolveInsertRange(doc, { pmFrom, pmTo, queryStart, queryEnd }, { clampPm: false });
  if (!resolved) return null;
  const { from, to } = resolved;

  const shouldAppendSpace = !hasRightHorizontalSpace(doc, to);
  const rawName = String(skill?.name || "").trim();
  const rawPath = typeof skill?.path === "string" ? skill.path.trim() : "";
  const displayName = typeof skill?.displayName === "string" ? skill.displayName.trim() : "";
  const rawBackend = commandSkillBackendFromPath(rawPath) || (skill?.backend === "claude" || skill?.backend === "antigravity" ? skill.backend : "");
  const skillNode = promptSchema.nodes.skillMention.create({
    name: rawName,
    path: rawPath,
    displayName: displayName && displayName !== rawName ? displayName : "",
    backend: rawBackend,
  });
  const nodesToInsert = shouldAppendSpace ? [skillNode, promptSchema.text(" ")] : [skillNode];
  const caretPos = commitInlineAtomInsert(ctrl, from, to, nodesToInsert, "insertSkill", shouldAppendSpace ? 2 : 1);
  return { appendedSpace: shouldAppendSpace, caretPos };
}

export function insertPmSkillAtSlash(prompt, range, skill) {
  return applyPmSkillAtSlash(getPromptPmView(prompt), range, skill);
}

// 单事务在指定区间（如 `@query`）插入工作区文件/目录原子节点，并按右侧非水平空白自动补 1 个空格，支持 Ctrl+Z 一步完整撤销。
// 拆出无 DOM 依赖的纯控制器入口，供 insertPmFileMentionAtRange 复用并在 Node 单测中直接执行真实事务逻辑。
export function applyPmFileMentionAtRange(ctrl, range, fileMention) {
  const parsed = parseFileMentionPath(fileMention?.path || "");
  if (!parsed.path) return null;
  if (!ctrl || !ctrl.view || ctrl.view.isDestroyed) return null;
  const { doc } = ctrl.view.state;
  const resolved = resolveInsertRange(doc, range, { clampPm: true });
  if (!resolved) return null;
  const { from, to } = resolved;

  if (countNodesOutsideRange(doc, from, to, "fileMention") >= MAX_FILE_MENTIONS) {
    return { limitReached: true, appendedSpace: false, caretPos: to };
  }

  const shouldAppendSpace = !hasRightHorizontalSpace(doc, to);
  const isDir = fileMention?.isDir === true || parsed.isDirHint;
  const projectId = typeof fileMention?.projectId === "string" ? fileMention.projectId.trim().slice(0, 160) : "";
  const fileNode = promptSchema.nodes.fileMention.create({
    path: parsed.path,
    isDir,
    unresolved: fileMention?.unresolved === true,
    projectId,
  });
  const nodesToInsert = shouldAppendSpace ? [fileNode, promptSchema.text(" ")] : [fileNode];
  const caretPos = commitInlineAtomInsert(ctrl, from, to, nodesToInsert, "insertFileMention", shouldAppendSpace ? 2 : 1);
  return { appendedSpace: shouldAppendSpace, caretPos, path: parsed.path, isDir };
}

export function insertPmFileMentionAtRange(prompt, range, fileMention) {
  return applyPmFileMentionAtRange(getPromptPmView(prompt), range, fileMention);
}

// 单事务在当前光标/选区处插入工作区文件/目录原子节点（供文件树/变更页快捷插入与拖拽复用）。
// 用户要求（2026-12-09）：仅在编辑框本身已聚焦时同步 DOM 选区，避免失焦态下浏览器残留的旧 DOM 选区
// 将光标拉回已插入芯片之前，导致连续插入顺序反转或光标错位。
export function insertPmFileMentionAtCaret(prompt, fileMention) {
  return insertPmAtomAtCaret(prompt, insertPmFileMentionAtRange, fileMention);
}

// 单事务在指定区间插入行内短引用原子节点，支持 Ctrl+Z 一步完整撤销；光标落于芯片右侧方便用户连续打字形成「文字 [引用] 文字」。
export function insertPmInlineQuoteAtRange(prompt, range, rawQuote) {
  const normalized = normalizeQuoteInput({ ...rawQuote, placement: "inline" });
  if (!normalized || !isInlineQuoteCandidate(normalized)) return null;
  const target = prepareInlineAtomInsert(prompt, range, { clampPm: true });
  if (!target) return null;
  const { ctrl, doc, from, to } = target;

  const usedIds = new Set();
  const existingCount = countNodesOutsideRange(doc, from, to, "inlineQuote", node => {
    if (node.attrs?.id) usedIds.add(node.attrs.id);
  });
  if (existingCount >= MAX_INLINE_QUOTES) {
    return { limitReached: true, caretPos: to };
  }

  const finalId = usedIds.has(normalized.id) ? generateInlineQuoteId() : normalized.id;
  const quoteNode = promptSchema.nodes.inlineQuote.create(buildInlineQuoteAttrs(normalized, finalId));
  const caretPos = commitInlineAtomInsert(ctrl, from, to, [quoteNode], "insertInlineQuote", 1);
  return { caretPos, quote: { ...normalized, id: finalId, placement: "inline" } };
}

// 单事务在当前光标/选区处插入行内短引用原子节点（供划词浮动条、选区右键与手机划词确认条调用）。
// 同步核对 insertPmFileMentionAtCaret：失焦态保留 ProseMirror 权威选区，不被陈旧 DOM 选区覆盖。
export function insertPmInlineQuoteAtCaret(prompt, rawQuote) {
  return insertPmAtomAtCaret(prompt, insertPmInlineQuoteAtRange, rawQuote);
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

function preparePmPasteTarget(prompt, rangeOverride) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return null;
  const range = resolvePmDocRange(prompt, rangeOverride);
  if (!range) return null;
  const view = ctrl.view;
  return { ctrl, view, from: range.from, to: range.to, doc: view.state.doc };
}

function resolvePastedSkillCatalogEntry(item, knownById) {
  const id = skillIdentity(item);
  const catalog = knownById?.get?.(id);
  const source = catalog || item;
  const rawPath = String(source.path || "").trim();
  const rawBackend = commandSkillBackendFromPath(rawPath) || (source.backend === "claude" || source.backend === "antigravity" ? source.backend : "");
  const resolved = {
    name: source.name,
    path: rawPath,
    ...(source.displayName ? { displayName: source.displayName } : {}),
    ...(rawBackend ? { backend: rawBackend } : {}),
  };
  return { id, resolved };
}

function appendPastedSkillPart({ item, knownById, remainingSkillIds, remainingSkillCount, insertedSkillCount, parts, checkAllowed = null }) {
  const { id, resolved } = resolvePastedSkillCatalogEntry(item, knownById);
  if (checkAllowed && !checkAllowed(resolved)) {
    const degraded = degradedSkillText(resolved);
    if (degraded) {
      parts.push({ type: "text", text: degraded });
      return "degraded";
    }
    return "ignored";
  }
  if (remainingSkillIds.has(id)) {
    parts.push({ type: "skipped", label: skillVisibleName(resolved) });
    return "duplicate";
  }
  if (remainingSkillCount + insertedSkillCount >= MAX_CODEX_SKILLS) {
    parts.push({ type: "skipped", label: skillVisibleName(resolved) });
    return "overflow";
  }
  remainingSkillIds.add(id);
  parts.push({ type: "skill", skill: resolved });
  return "inserted";
}

function commitPastedPartsTransaction(ctrl, from, to, parts, leadBadge = null, insertCompact = false) {
  const view = ctrl.view;
  // 构造多段落 ProseMirror Slice，一步替换 [from, to] 并可选在同一事务内写入置顶 goalBadge / scheduledBadge / compactBadge（Ctrl+Z 一步完整撤回）。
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
    } else if (part.type === "fileMention") {
      paraRows[paraRows.length - 1].push(promptSchema.nodes.fileMention.create(part.fileMention));
    } else if (part.type === "inlineQuote") {
      paraRows[paraRows.length - 1].push(promptSchema.nodes.inlineQuote.create(part.inlineQuote));
    } else if (part.type === "skill") {
      const rawName = String(part.skill.name || "").trim();
      const rawPath = String(part.skill.path || "").trim();
      const displayName = typeof part.skill.displayName === "string" ? part.skill.displayName.trim() : "";
      const rawBackend =
        commandSkillBackendFromPath(rawPath) || (part.skill.backend === "claude" || part.skill.backend === "antigravity" ? part.skill.backend : "");
      paraRows[paraRows.length - 1].push(
        promptSchema.nodes.skillMention.create({
          name: rawName,
          path: rawPath,
          displayName: displayName && displayName !== rawName ? displayName : "",
          backend: rawBackend,
        }),
      );
    }
  }
  const paragraphs = paraRows.map(nodes => promptSchema.nodes.paragraph.create(null, nodes));
  const slice = new Slice(Fragment.fromArray(paragraphs), 1, 1);
  let tr = closeHistory(view.state.tr).replaceRange(from, to, slice);
  if (leadBadge?.type === "scheduledBadge") {
    const firstChild = tr.doc.child(0)?.firstChild;
    const badgeNode = promptSchema.nodes.scheduledBadge.create({ sendAtMs: leadBadge.sendAtMs });
    if (firstChild?.type.name === "goalBadge" || firstChild?.type.name === "scheduledBadge") {
      tr = tr.replaceWith(1, 2, badgeNode);
    } else {
      tr = tr.insert(1, badgeNode);
    }
  } else if (leadBadge?.type === "goalBadge") {
    const firstChild = tr.doc.child(0)?.firstChild;
    if (firstChild?.type.name !== "goalBadge" && firstChild?.type.name !== "scheduledBadge") {
      tr = tr.insert(1, promptSchema.nodes.goalBadge.create());
    }
  }
  if (insertCompact && tr.doc.child(0)?.firstChild?.type.name === "scheduledBadge") {
    const secondChild = tr.doc.child(0).childCount > 1 ? tr.doc.child(0).child(1) : null;
    if (!secondChild || secondChild.type.name !== "compactBadge") {
      tr = tr.insert(2, promptSchema.nodes.compactBadge.create());
    }
  }
  tr = tr.setMeta("inputType", "insertFromPaste").scrollIntoView();
  // 粘贴完成后显式将选区折叠到插入内容末尾，避免替换非折叠选区/全选后继续输入覆写刚粘贴的 Skill。
  const caretPos = clampInlinePos(tr.doc, tr.mapping.map(to, 1), -1);
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  view.dispatch(tr);
  ctrl.closeHistoryGroup();
}

// 单事务混合插入粘贴解析出的 Skill 芯片、工作区 @文件提及芯片、行内短引用芯片、目标/定时置顶标记与多行正文：
// 按 (_offset, _order) 精确还原相邻混排顺序，同时执行 Skill 后端校验/去重/16 项上限、文件 32 项上限、行内引用 10 项上限及目标/定时互斥与有效期校验。
export function pastePmInlineMentions(
  prompt,
  parsedInline,
  knownById,
  { rangeOverride = null, backend = "", allowGoal = true, allowScheduled = true, allowCompact = true, hasTopQuotes = false } = {},
) {
  const hasSkills = Boolean(parsedInline?.skills?.length);
  const hasFiles = Boolean(parsedInline?.fileMentions?.length);
  const hasInlineQuotes = Boolean(parsedInline?.inlineQuotes?.length);
  const wantsGoal = parsedInline?.hasGoal === true;
  const wantsCompact = parsedInline?.hasCompact === true;
  const rawScheduledMs = Number(parsedInline?.scheduledAtMs);
  const wantsScheduled = Number.isSafeInteger(rawScheduledMs) && rawScheduledMs > 0;
  if (!hasSkills && !hasFiles && !hasInlineQuotes && !wantsGoal && !wantsScheduled && !wantsCompact) return { handled: false };
  const target = preparePmPasteTarget(prompt, rangeOverride);
  if (!target) return { handled: false };
  const { ctrl, from, to, doc } = target;

  const remainingSkillIds = new Set();
  const remainingQuoteIds = new Set();
  let remainingSkillCount = 0;
  let remainingFileCount = 0;
  let remainingQuoteCount = 0;
  let existingLeadType = "";
  let existingScheduledMs = 0;
  let existingHasCompact = false;
  doc.descendants((node, pos) => {
    const insideReplaced = pos >= from && pos + node.nodeSize <= to;
    if (insideReplaced) return;
    if (node.type.name === "skillMention") {
      remainingSkillIds.add(skillIdentity(node.attrs));
      remainingSkillCount++;
    } else if (node.type.name === "fileMention") {
      remainingFileCount++;
    } else if (node.type.name === "inlineQuote") {
      remainingQuoteCount++;
      if (node.attrs?.id) remainingQuoteIds.add(node.attrs.id);
    } else if (node.type.name === "goalBadge" || node.type.name === "scheduledBadge") {
      existingLeadType = node.type.name;
      if (node.type.name === "scheduledBadge") existingScheduledMs = Number(node.attrs?.sendAtMs) || 0;
    } else if (node.type.name === "compactBadge") {
      existingHasCompact = true;
    }
  });

  const effectiveBackend = backend || ctrl.getAllowedSkillBackend?.() || "";
  const skillsAllowed = ctrl.areSkillsAllowed ? ctrl.areSkillsAllowed() : true;
  const sourceText = String(parsedInline.text || "").replace(/\r\n?/g, "\n");

  const atoms = [];
  for (const [index, item] of (Array.isArray(parsedInline.skills) ? parsedInline.skills : []).entries()) {
    if (!item?.name) continue;
    atoms.push(createInlineAtomRecord("skill", 0, item, index, sourceText.length));
  }
  for (const [index, item] of (Array.isArray(parsedInline.fileMentions) ? parsedInline.fileMentions : []).entries()) {
    atoms.push(createInlineAtomRecord("fileMention", 1, item, index, sourceText.length));
  }
  for (const [index, item] of (Array.isArray(parsedInline.inlineQuotes) ? parsedInline.inlineQuotes : []).entries()) {
    atoms.push(createInlineAtomRecord("inlineQuote", 2, item, index, sourceText.length));
  }
  atoms.sort(comparePromptInlineAtoms);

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
      parts.push({ type: "inlineQuote", inlineQuote: buildInlineQuoteAttrs(normalized, nextId) });
      continue;
    }
    if (entry.kind === "fileMention") {
      const allowAbsoluteFiles = Boolean(ctrl.allowsAbsoluteFileMentions?.());
      const parsedPath = parseEditableFileMentionPath(entry.item?.path || "", { allowAbsolute: allowAbsoluteFiles });
      const path = parsedPath.path;
      const isDir = entry.item?.isDir === true || entry.item?.isDirHint === true || parsedPath.isDirHint;
      if (!path) continue;
      if (remainingFileCount + insertedFileCount >= MAX_FILE_MENTIONS) {
        fileOverflowed = true;
        const token = formatFileMentionToken(path, isDir, { allowAbsolute: allowAbsoluteFiles });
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
          isAbsolute: parsedPath.isAbsolute,
          unresolved: entry.item?.unresolved === true,
          ...(projectId ? { projectId } : {}),
        },
      });
      continue;
    }

    const skillOutcome = appendPastedSkillPart({
      item: entry.item,
      knownById,
      remainingSkillIds,
      remainingSkillCount,
      insertedSkillCount,
      parts,
      checkAllowed: resolved => skillNodeAllowed({ attrs: resolved }, skillsAllowed, effectiveBackend),
    });
    if (skillOutcome === "degraded") hasDegradedText = true;
    else if (skillOutcome === "duplicate") duplicateCount++;
    else if (skillOutcome === "overflow") skillOverflowed = true;
    else if (skillOutcome === "inserted") insertedSkillCount++;
  }
  if (srcCursor < sourceText.length) parts.push({ type: "text", text: sourceText.slice(srcCursor) });

  let leadBadge = null;
  let insertedGoal = false;
  let insertedScheduled = false;
  let goalRejectedReason = "";
  let scheduledRejectedReason = "";
  if (wantsScheduled) {
    if (!allowScheduled) {
      scheduledRejectedReason = "当前会话暂不支持定时发送，未还原定时标记";
    } else if (!isValidPastedScheduledAt(rawScheduledMs)) {
      scheduledRejectedReason = "定时时间已过期或超出 24 小时范围，未还原定时标记";
    } else if (existingLeadType !== "scheduledBadge" || existingScheduledMs !== rawScheduledMs) {
      leadBadge = { type: "scheduledBadge", sendAtMs: rawScheduledMs };
      insertedScheduled = true;
    }
  } else if (wantsGoal) {
    if (!allowGoal) {
      goalRejectedReason = "当前会话暂不支持目标模式，未还原目标模式";
    } else if (existingLeadType === "scheduledBadge") {
      goalRejectedReason = "当前已设置定时发送，未还原目标模式";
    } else if (hasTopQuotes || remainingQuoteCount + insertedQuoteCount > 0) {
      goalRejectedReason = "目标模式暂不支持附带引用，未还原目标模式";
    } else if (existingLeadType !== "goalBadge") {
      leadBadge = { type: "goalBadge" };
      insertedGoal = true;
    }
  }

  const effectiveScheduledActive = leadBadge?.type === "scheduledBadge" || (!leadBadge && existingLeadType === "scheduledBadge");
  const insertCompact = Boolean(wantsCompact && allowCompact && effectiveScheduledActive && !existingHasCompact);

  if (!insertedSkillCount && !insertedFileCount && !insertedQuoteCount && !hasDegradedText && !sourceText && !leadBadge && !insertCompact) {
    return {
      handled: true,
      inserted: 0,
      insertedSkills: 0,
      insertedFiles: 0,
      insertedQuotes: 0,
      insertedGoal: false,
      insertedScheduled: false,
      insertedCompact: false,
      goalRejectedReason,
      scheduledRejectedReason,
      duplicateCount,
      overflowed: skillOverflowed,
      skillOverflowed,
      fileOverflowed: false,
      quoteOverflowed: false,
      skippedOnly: true,
    };
  }

  commitPastedPartsTransaction(ctrl, from, to, parts, leadBadge, insertCompact);
  return {
    handled: true,
    inserted: insertedSkillCount + insertedFileCount + insertedQuoteCount + (leadBadge ? 1 : 0) + (insertCompact ? 1 : 0),
    insertedSkills: insertedSkillCount,
    insertedFiles: insertedFileCount,
    insertedQuotes: insertedQuoteCount,
    insertedGoal,
    insertedScheduled,
    insertedCompact: insertCompact,
    goalRejectedReason,
    scheduledRejectedReason,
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
  if (!parsedSkills?.skills?.length) return { handled: false };
  const target = preparePmPasteTarget(prompt, rangeOverride);
  if (!target) return { handled: false };
  const { ctrl, from, to, doc } = target;

  const remainingIds = new Set();
  let remainingCount = 0;
  doc.descendants((node, pos) => {
    if (node.type.name === "skillMention") {
      const insideReplaced = pos >= from && pos + node.nodeSize <= to;
      if (!insideReplaced) {
        remainingIds.add(skillIdentity(node.attrs));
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

    const skillOutcome = appendPastedSkillPart({
      item,
      knownById,
      remainingSkillIds: remainingIds,
      remainingSkillCount: remainingCount,
      insertedSkillCount,
      parts,
    });
    if (skillOutcome === "duplicate") duplicateCount++;
    else if (skillOutcome === "overflow") overflowed = true;
    else if (skillOutcome === "inserted") insertedSkillCount++;
  }
  if (srcCursor < sourceText.length) parts.push({ type: "text", text: sourceText.slice(srcCursor) });

  if (!insertedSkillCount && !sourceText) {
    return { handled: true, inserted: 0, duplicateCount, overflowed, skippedOnly: true };
  }

  commitPastedPartsTransaction(ctrl, from, to, parts);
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
      commandSkillBackendFromPath(rawPath) || (node.attrs.backend === "claude" || node.attrs.backend === "antigravity" ? node.attrs.backend : "");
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
      const nextBackend = commandSkillBackendFromPath(nextPath) || (normBackend === "claude" || normBackend === "antigravity" ? normBackend : "");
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
