// 普通发送与排队编辑共用内容组装，模型/权限/队列身份由各自提交流程提供。
import { isCommandSkillPath } from "../../skill-path.js";
import { getMainPaneAttachments } from "../../core/pane-registry.js";
import {
  MAX_INLINE_QUOTES, normalizeInlineQuoteEntry, normalizeQuoteInput,
  serializeInlineQuoteDraftEntry, serializeQuotesPayload, splitQuotesByPlacement
} from "../quotes/model.js";
import {
  MAX_FILE_MENTIONS, normalizeFileMentionEntry, serializeFileMentionDraftEntry
} from "./file-mentions.js";
import { composerPrompt, serializeComposerPromptParts } from "./prompt-editor.js";

function isCodexPayloadSkill(skill) {
  const path = String(skill?.path || "").trim();
  if (!path) return false;
  const cmdSkill = typeof isCommandSkillPath === "function"
    ? isCommandSkillPath(path)
    : /^(?:claude-skill|antigravity-skill):[\p{L}\p{N}\p{M}_.:-]{1,256}$/u.test(path);
  if (cmdSkill || skill?.backend === "claude" || skill?.backend === "antigravity") return false;
  return true;
}

export function composerInputContent(draft, { goalMode = false, queueEdit = false, attachments = null } = {}) {
  const controller = attachments || (typeof getMainPaneAttachments === "function" ? getMainPaneAttachments() : null);
  // 对齐 Codex App：发送载荷过滤失效/无路径 Skill（path === ""）以及 Claude/Antigravity 命令型 Skill，
  // 避免后端报缺 path 或向非 Codex 实例构造 Codex `skills` 字段；composerDraft 保留原样以支持无损恢复标签。
  const skills = (draft.skills || [])
    .filter(isCodexPayloadSkill)
    .map(({ name, path }) => ({ name, path }));
  const textLen = String(draft.text ?? "").length;
  // 后端 queue_input.rs 对 composerDraft.fileMentions 实施严格 4 键白名单校验，经 serializeFileMentionDraftEntry 过滤。
  const fileMentions = (Array.isArray(draft.fileMentions) ? draft.fileMentions : [])
    .map(entry => serializeFileMentionDraftEntry(entry, textLen))
    .filter(Boolean)
    .slice(0, MAX_FILE_MENTIONS);
  const inlineQuotesDraft = !goalMode && Array.isArray(draft.inlineQuotes)
    ? draft.inlineQuotes
      .map(entry => serializeInlineQuoteDraftEntry(entry, textLen))
      .filter(Boolean)
      .slice(0, MAX_INLINE_QUOTES)
    : [];
  const serializedPrompt = serializeComposerPromptParts(draft.text, draft.skills, goalMode, fileMentions, inlineQuotesDraft);
  // 与 inlineQuotes.promptRange 并轨：为每个已序列化 fileMention 附带精确 Unicode 码点区间 promptRange，
  // 使后端跨项目改写可直接按精确区间 O(1) 校验替换，彻底消除游标重放与字符串猜测。
  const rangeBySourceIndex = new Map();
  for (const entry of serializedPrompt.fileMentionsWithRanges || []) {
    if (Number.isInteger(entry?.sourceIndex) && Array.isArray(entry?.promptRange)
        && entry.promptRange.length === 2 && entry.promptRange[1] > entry.promptRange[0]) {
      rangeBySourceIndex.set(entry.sourceIndex, entry.promptRange);
    }
  }
  const fileMentionsForDraft = fileMentions.map((entry, idx) => {
    const range = rangeBySourceIndex.get(idx);
    return range ? { ...entry, promptRange: range } : entry;
  });
  const images = controller?.imagesPayload?.() || [];
  const files = controller?.localInputsPayload?.() || [];
  // 用户拍板 OPT-011（第 8 项）+ 行内短引用（2026-12-09）：目标模式禁止带引用；
  // 顶层 quotes 合并顶部块级引用与带精确 promptRange 的行内短引用交由后端单一真源校验与旁路索引，
  // composerDraft 分别保存顶部 quotes 与带 _offset/_order 的 inlineQuotes 供排队/定时无损恢复。
  const rawTopQuotes = (Array.isArray(draft.quotes) ? draft.quotes : []).filter(q => q?.placement !== "inline");
  const topQuotes = !goalMode && typeof serializeQuotesPayload === "function"
    ? serializeQuotesPayload(rawTopQuotes)
    : (!goalMode ? rawTopQuotes.map(entry => ({ ...entry })) : []);
  const inlineQuotesPayload = !goalMode && typeof serializeQuotesPayload === "function"
    ? serializeQuotesPayload(serializedPrompt.inlineQuotesWithRanges)
    : (!goalMode ? serializedPrompt.inlineQuotesWithRanges : []);
  const quotes = [...topQuotes, ...inlineQuotesPayload];
  const retainedImageSources = controller?.remoteAttachmentSources?.() || [];
  const retainedFileSources = controller?.remoteFileSources?.() || [];
  return {
    prompt: serializedPrompt.prompt, skills,
    images, files, quotes,
    composerDraft: {
      text: draft.text,
      // 与后端 queue_input.rs 的 path 非空及 MAX_DRAFT_ORDER (100_000) 校验对齐：
      // 仅透传含有效路径的 Skill（对齐 Codex App 提交时剥离 path === "" 的灰态失效项），并校验合法非负整数 _order。
      skills: (draft.skills || [])
        .filter(skill => typeof skill?.path === "string" && skill.path.trim().length > 0)
        .map(({ name, path, _offset, _order }) => ({
          name,
          path,
          _offset: Number.isFinite(_offset) ? Math.max(0, Math.min(textLen, _offset)) : 0,
          ...(Number.isSafeInteger(_order) && _order >= 0 && _order <= 100_000 ? { _order } : {})
        })),
      ...(fileMentionsForDraft.length ? { fileMentions: fileMentionsForDraft } : {}),
      ...(inlineQuotesDraft.length ? { inlineQuotes: inlineQuotesDraft } : {}),
      ...(topQuotes.length ? { quotes: topQuotes } : {})
    },
    ...(queueEdit ? { retainedImageSources, retainedFileSources } : {})
  };
}

function matchesCrossProjectRewrittenPrompt(draftPrompt, serverPrompt, mentionRanges) {
  const crossRanges = (Array.isArray(mentionRanges) ? mentionRanges : []).filter(entry => entry?.item?.projectId);
  if (!crossRanges.length) return false;
  if (typeof draftPrompt !== "string" || typeof serverPrompt !== "string") return false;
  // 基于 composerPrompt 输出的精确原子位置分段比对：
  // 固定文本段（含手打 @path 与同项目 @path）逐字一致，跨项目原子槽位允许原相对 @token 或服务端改写后的绝对路径 @token。
  let dPos = 0;
  let sPos = 0;
  for (const { item, start, end } of crossRanges) {
    if (start < dPos || end > draftPrompt.length) return false;
    const prefix = draftPrompt.slice(dPos, start);
    if (serverPrompt.slice(sPos, sPos + prefix.length) !== prefix) return false;
    sPos += prefix.length;
    if (serverPrompt[sPos] !== "@") return false;
    let tokEnd = sPos + 1;
    let resolvedRaw = "";
    if (serverPrompt[tokEnd] === '"') {
      tokEnd++;
      let closed = false;
      while (tokEnd < serverPrompt.length && serverPrompt[tokEnd] !== "\n" && serverPrompt[tokEnd] !== "\r") {
        if (serverPrompt[tokEnd] === "\\" && tokEnd + 1 < serverPrompt.length
            && (serverPrompt[tokEnd + 1] === '"' || serverPrompt[tokEnd + 1] === "\\")) {
          resolvedRaw += serverPrompt[tokEnd + 1];
          tokEnd += 2;
          continue;
        }
        if (serverPrompt[tokEnd] === '"') { closed = true; tokEnd++; break; }
        resolvedRaw += serverPrompt[tokEnd++];
      }
      if (!closed) return false;
    } else {
      while (tokEnd < serverPrompt.length && !/[\s`<>'",;!?\uFF08\uFF09\u3010\u3011，。、；：！？《》「」『』“”‘’]/.test(serverPrompt[tokEnd])) {
        tokEnd++;
      }
      resolvedRaw = serverPrompt.slice(sPos + 1, tokEnd);
    }
    const cleanResolved = resolvedRaw.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    const cleanRel = String(item.path || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    if (!cleanRel || !(cleanResolved === cleanRel || cleanResolved.endsWith(`/${cleanRel}`))) return false;
    dPos = end;
    sPos = tokEnd;
  }
  return draftPrompt.slice(dPos) === serverPrompt.slice(sPos);
}

export function queuedMessageInputDraft(message) {
  const prompt = message?.text ?? message?.context?.prompt ?? "";
  const skills = Array.isArray(message?.context?.skills) ? message.context.skills
    .filter(skill => typeof skill?.name === "string" && typeof skill?.path === "string") : [];
  const draft = message?.context?.composerDraft;
  const rawTopQuotes = Array.isArray(draft?.quotes)
    ? draft.quotes
    : splitQuotesByPlacement(Array.isArray(message?.context?.quotes) ? message.context.quotes : []).topQuotes;
  const quotes = rawTopQuotes
    .map(entry => (typeof normalizeQuoteInput === "function" ? normalizeQuoteInput(entry) : entry))
    .filter(entry => entry && entry.placement !== "inline");
  const draftTextLen = typeof draft?.text === "string" ? draft.text.length : null;
  const fileMentions = Array.isArray(draft?.fileMentions)
    ? draft.fileMentions.map(entry => normalizeFileMentionEntry(entry, draftTextLen)).filter(Boolean).slice(0, MAX_FILE_MENTIONS)
    : [];
  const inlineQuotes = Array.isArray(draft?.inlineQuotes)
    ? draft.inlineQuotes.map(entry => normalizeInlineQuoteEntry(entry, draftTextLen)).filter(Boolean).slice(0, MAX_INLINE_QUOTES)
    : [];
  const hasAnyQuotes = quotes.length > 0 || inlineQuotes.length > 0;
  const mentionRanges = [];
  const draftPrompt = typeof draft?.text === "string" && Array.isArray(draft.skills)
    ? composerPrompt(draft.text, draft.skills, false, fileMentions, inlineQuotes, null, mentionRanges)
    : "";
  // 带引用的排队/定时消息在服务端保存的 prompt 可能已是组装后的 Markdown，
  // 含跨项目 @file 的消息在服务端保存的 prompt 也已将跨项目 @rel 改写为受信任绝对路径；
  // 校验结构一致后直接无损恢复纯提问 + skills + fileMentions（含 projectId）+ inlineQuotes + quotes。
  if (typeof draft?.text === "string" && Array.isArray(draft.skills)
      && JSON.stringify(draft.skills.filter(isCodexPayloadSkill).map(({ name, path }) => ({ name, path })))
        === JSON.stringify(skills.map(({ name, path }) => ({ name, path })))
      && (hasAnyQuotes || draftPrompt === prompt || matchesCrossProjectRewrittenPrompt(draftPrompt, prompt, mentionRanges))) {
    return {
      text: draft.text,
      skills: draft.skills.map(skill => ({ ...skill })),
      fileMentions: fileMentions.map(item => ({ ...item })),
      inlineQuotes: inlineQuotes.map(item => ({ ...item })),
      quotes
    };
  }
  // 旧队列没有光标位置元数据，只将已有结构化 Skill 的同名文本标记还原为 chip；
  // 保留其余手写标记，不能仅凭 `$name` 引入队列中原本不存在的 Skill。
  let text = prompt;
  const restored = [];
  for (const skill of skills) {
    const marker = `$${skill.name}`;
    let offset = -1, from = 0;
    while ((offset = text.indexOf(marker, from)) !== -1) {
      if ((!offset || /\s/u.test(text[offset - 1]))
          && (offset + marker.length === text.length || /\s/u.test(text[offset + marker.length]))) break;
      from = offset + marker.length;
    }
    if (offset < 0) continue;
    text = text.slice(0, offset) + text.slice(offset + marker.length);
    for (const previous of restored) if (previous._offset > offset) previous._offset -= marker.length;
    restored.push({ ...skill, _offset: offset });
  }
  return { text, skills: restored, fileMentions: [], inlineQuotes: [], quotes };
}
