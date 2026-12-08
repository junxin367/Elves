// 普通发送与排队编辑共用内容组装，模型/权限/队列身份由各自提交流程提供。
import { isCommandSkillPath } from "../../skill-path.js";
import { getMainPaneAttachments } from "../../core/pane-registry.js";
import { normalizeQuoteInput, serializeQuotesPayload } from "../quotes/model.js";
import {
  MAX_FILE_MENTIONS, normalizeFileMentionEntry, serializeFileMentionDraftEntry
} from "./file-mentions.js";
import { composerPrompt } from "./prompt-editor.js";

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
  const images = controller?.imagesPayload?.() || [];
  const files = controller?.localInputsPayload?.() || [];
  // 用户拍板 OPT-011（第 8 项）：目标模式首期禁止带引用；其余场景将引用原样透传给后端单一真源组装。
  const quotes = !goalMode && typeof serializeQuotesPayload === "function"
    ? serializeQuotesPayload(draft.quotes || [])
    : (!goalMode && Array.isArray(draft.quotes) ? draft.quotes.map(entry => ({ ...entry })) : []);
  const retainedImageSources = controller?.remoteAttachmentSources?.() || [];
  const retainedFileSources = controller?.remoteFileSources?.() || [];
  return {
    prompt: composerPrompt(draft.text, draft.skills, goalMode, fileMentions), skills,
    images, files, quotes,
    composerDraft: {
      text: draft.text,
      // 与后端 queue_input.rs 的 MAX_DRAFT_ORDER (100_000) 校验对齐，仅透传合法非负整数 _order。
      skills: (draft.skills || []).map(({ name, path, _offset, _order }) => ({
        name,
        path,
        _offset: Number.isFinite(_offset) ? Math.max(0, Math.min(textLen, _offset)) : 0,
        ...(Number.isSafeInteger(_order) && _order >= 0 && _order <= 100_000 ? { _order } : {})
      })),
      ...(fileMentions.length ? { fileMentions } : {}),
      ...(quotes.length ? { quotes } : {})
    },
    ...(queueEdit ? { retainedImageSources, retainedFileSources } : {})
  };
}

export function queuedMessageInputDraft(message) {
  const prompt = message?.text ?? message?.context?.prompt ?? "";
  const skills = Array.isArray(message?.context?.skills) ? message.context.skills
    .filter(skill => typeof skill?.name === "string" && typeof skill?.path === "string") : [];
  const draft = message?.context?.composerDraft;
  const rawQuotes = Array.isArray(draft?.quotes) ? draft.quotes
    : (Array.isArray(message?.context?.quotes) ? message.context.quotes : []);
  const quotes = rawQuotes
    .map(entry => (typeof normalizeQuoteInput === "function" ? normalizeQuoteInput(entry) : entry))
    .filter(Boolean);
  const draftTextLen = typeof draft?.text === "string" ? draft.text.length : null;
  const fileMentions = Array.isArray(draft?.fileMentions)
    ? draft.fileMentions.map(entry => normalizeFileMentionEntry(entry, draftTextLen)).filter(Boolean).slice(0, MAX_FILE_MENTIONS)
    : [];
  // 带引用的排队/定时消息在服务端保存的 prompt 可能已是组装后的 Markdown，而 composerDraft.text 保存纯提问原文；
  // 此时只要 skills 结构一致即可直接无损恢复纯提问 + skills + fileMentions + quotes，避免把组装后的引用块重复填进编辑框正文。
  if (typeof draft?.text === "string" && Array.isArray(draft.skills)
      && JSON.stringify(draft.skills.filter(isCodexPayloadSkill).map(({ name, path }) => ({ name, path })))
        === JSON.stringify(skills.map(({ name, path }) => ({ name, path })))
      && (quotes.length > 0 || composerPrompt(draft.text, draft.skills, false, fileMentions) === prompt)) {
    return {
      text: draft.text,
      skills: draft.skills.map(skill => ({ ...skill })),
      fileMentions: fileMentions.map(item => ({ ...item })),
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
  return { text, skills: restored, fileMentions: [], quotes };
}
