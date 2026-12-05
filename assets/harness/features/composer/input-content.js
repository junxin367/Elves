// 普通发送与排队编辑共用内容组装，模型/权限/队列身份由各自提交流程提供。
import { getMainPaneAttachments } from "../../core/pane-registry.js";
import { composerPrompt } from "./prompt-editor.js";

export function composerInputContent(draft, { goalMode = false, queueEdit = false, attachments = null } = {}) {
  const controller = attachments || (typeof getMainPaneAttachments === "function" ? getMainPaneAttachments() : null);
  // 对齐 Codex App：发送载荷过滤失效/无路径 Skill（path === ""），避免后端报缺 path；composerDraft 保留原样。
  const skills = (draft.skills || [])
    .filter(skill => Boolean(String(skill?.path || "").trim()))
    .map(({ name, path }) => ({ name, path }));
  const images = controller?.imagesPayload?.() || [];
  const files = controller?.localInputsPayload?.() || [];
  const retainedImageSources = controller?.remoteAttachmentSources?.() || [];
  const retainedFileSources = controller?.remoteFileSources?.() || [];
  return {
    prompt: composerPrompt(draft.text, draft.skills, goalMode), skills,
    images, files,
    composerDraft: { text: draft.text, skills: (draft.skills || []).map(({ name, path, _offset }) =>
      ({ name, path, _offset: Number.isFinite(_offset) ? Math.max(0, Math.min(draft.text.length, _offset)) : 0 })) },
    ...(queueEdit ? { retainedImageSources, retainedFileSources } : {})
  };
}

export function queuedMessageInputDraft(message) {
  const prompt = message?.text ?? message?.context?.prompt ?? "";
  const skills = Array.isArray(message?.context?.skills) ? message.context.skills
    .filter(skill => typeof skill?.name === "string" && typeof skill?.path === "string") : [];
  const draft = message?.context?.composerDraft;
  if (typeof draft?.text === "string" && Array.isArray(draft.skills)
      && JSON.stringify(draft.skills.map(({ name, path }) => ({ name, path })))
        === JSON.stringify(skills.map(({ name, path }) => ({ name, path })))
      && composerPrompt(draft.text, draft.skills) === prompt) {
    return { text: draft.text, skills: draft.skills.map(skill => ({ ...skill })) };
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
  return { text, skills: restored };
}
