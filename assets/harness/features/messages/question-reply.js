// Claude 与 Antigravity 提问的回答气泡：已回答的原生提问（Claude AskUserQuestion / AGY ask_question）
// 在原位置显示为“问题 + 回答”用户气泡，样式与 Codex 问答回复一致，不进入折叠工具分组。

import { element } from "../../ui/dom.js";
import { reconcileChildren } from "./item-presentation.js";
import { messageImage } from "./media.js";

// 用户要求经远程会话发出的回复在正文中可见（2026-11-15，2026-12-02 扩展覆盖 Antigravity）：
// 服务端在已完成提问工具项上带回结构化 questionAnswers 后，按独立用户气泡显示，不进入“使用了工具”折叠分组；
// 未作答题目显示“未回答”。拒答、取消、中断或无有效回答时返回 null，仍按原工具卡片显示。
export function claudeQuestionReplies(item) {
  const isClaudeQuestion = item?.source === "claude" && item.tool === "AskUserQuestion";
  const isAntigravityQuestion = item?.source === "antigravity" && item.tool === "ask_question";
  if (item?.type !== "dynamicToolCall" || (!isClaudeQuestion && !isAntigravityQuestion)
      || item.status !== "completed" || !Array.isArray(item.questionAnswers)) return null;
  let questions = [];
  if (Array.isArray(item.arguments?.questions)) questions = item.arguments.questions;
  else if (typeof item.arguments?.questions === "string") {
    try {
      const parsed = JSON.parse(item.arguments.questions);
      if (Array.isArray(parsed)) questions = parsed;
    } catch {}
  }
  const replies = item.questionAnswers.filter(reply => typeof reply?.question === "string" && reply.question.trim()).map(reply => {
    const normalizedQuestion = reply.question.trim();
    const fallbackHeader = questions.find(question => String(question?.question || "").trim() === normalizedQuestion)?.header;
    const rawHeader = typeof reply.header === "string" ? reply.header : fallbackHeader;
    // 截图与用户消息相同：服务端把 data URL 登记为 remoteImages，url 改成 inline:<id>，按 source 取受鉴权地址。
    const images = (Array.isArray(reply.images) ? reply.images : []).filter(image => typeof image?.url === "string")
      .map(image => ({ source: image.url, asset: item.remoteImages?.find(remote => remote.source === image.url) }));
    const rawAnswer = typeof reply.answer === "string" ? reply.answer.trim() : "";
    return {
      question: normalizedQuestion, header: typeof rawHeader === "string" ? rawHeader.trim() : "",
      answer: rawAnswer ? reply.answer : null, images
    };
  });
  return replies.some(reply => reply.answer !== null) ? replies : null;
}
export function renderClaudeQuestionReply(replies, previous, source = "claude") {
  const isAntigravity = source === "antigravity";
  const markerClass = isAntigravity ? "antigravity-question-reply" : "claude-question-reply";
  const node = previous?.classList.contains(markerClass) ? previous : element("article");
  node.className = `message user-message ${markerClass}`;
  node.setAttribute("aria-label", isAntigravity ? "你对 Antigravity 提问的回答" : "你对 Claude 提问的回答");
  const attachments = node.querySelector(":scope > .user-attachments") || element("div", "user-attachments");
  const previousImages = [...attachments.children];
  // 截图沿用用户消息的缩略图与点击放大；连接端只转发本用户上传目录内、符合远程输入大小限制的图片。
  const images = [];
  for (const image of replies.flatMap(reply => reply.images)) {
    const node = messageImage(image.asset, "图片附件", image.source, previousImages[images.length]);
    if (node) images.push(node);
  }
  reconcileChildren(attachments, images);
  const bubble = element("div", "user-bubble");
  for (const reply of replies) {
    const pair = element("div", "user-question-reply");
    // 问题文案已在气泡内完整展示，不再设置重复的原生 title 悬停提示。
    const question = element("strong", "user-reply-question", [reply.header, reply.question].filter(Boolean).join(" · "));
    const answer = reply.answer === null ? element("div", "user-reply-answer unanswered", "未回答")
      : element("div", "user-reply-answer", reply.answer);
    pair.append(question, document.createTextNode("\n"), answer);
    bubble.append(pair);
  }
  reconcileChildren(node, [...(images.length ? [attachments] : []), bubble]);
  return node;
}
