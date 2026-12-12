// 三实例问答回答气泡：已回答的原生提问（Codex 异步问答 / Claude AskUserQuestion / AGY ask_question）
// 统一按方案 A（卡片同源原位推荐徽标 + header 轻标签 + “ — ” 说明拆层 + 多题轻分隔线）在原位置渲染为用户气泡。

import { element } from "../../ui/dom.js";
import { appendQuestionOptionLabel, splitQuestionOptionDisplay } from "../elicitation-form.js";
import { reconcileChildren } from "./item-presentation.js";
import { messageImage } from "./media.js";

// 用户要求经远程会话发出的回复在正文中可见（2026-11-15，2026-12-02 扩展覆盖 Antigravity）：
// 服务端在已完成提问工具项上带回结构化 questionAnswers 后，按独立用户气泡显示，不进入“使用了工具”折叠分组；
// 未作答题目显示“未回答”。拒答、取消、中断或无有效回答时返回 null，仍按原工具卡片显示。
// 注意：保留与 renderClaudeQuestionReply 紧邻且完全自包含，兼容单测对 claudeQuestionReplies 的片段截取。
export function claudeQuestionReplies(item) {
  const isClaudeQuestion = item?.source === "claude" && item.tool === "AskUserQuestion";
  const isAntigravityQuestion = item?.source === "antigravity" && item.tool === "ask_question";
  if (
    item?.type !== "dynamicToolCall" ||
    (!isClaudeQuestion && !isAntigravityQuestion) ||
    item.status !== "completed" ||
    !Array.isArray(item.questionAnswers)
  )
    return null;
  let questions = [];
  if (Array.isArray(item.arguments?.questions)) questions = item.arguments.questions;
  else if (typeof item.arguments?.questions === "string") {
    try {
      const parsed = JSON.parse(item.arguments.questions);
      if (Array.isArray(parsed)) questions = parsed;
    } catch {}
  }
  const usedQuestionIndices = new Set();
  const replies = [];
  for (const [rawIndex, reply] of item.questionAnswers.entries()) {
    if (typeof reply?.question !== "string" || !reply.question.trim()) continue;
    const normalizedQuestion = reply.question.trim();
    const sameSlot = questions[rawIndex];
    let matchedIndex = -1;
    if (sameSlot && !usedQuestionIndices.has(rawIndex) && String(sameSlot?.question || "").trim() === normalizedQuestion) {
      matchedIndex = rawIndex;
    } else {
      matchedIndex = questions.findIndex(
        (question, index) => !usedQuestionIndices.has(index) && String(question?.question || "").trim() === normalizedQuestion,
      );
      if (matchedIndex < 0) {
        matchedIndex = questions.findIndex(question => String(question?.question || "").trim() === normalizedQuestion);
      }
    }
    if (matchedIndex >= 0) usedQuestionIndices.add(matchedIndex);
    const matchedQuestion = matchedIndex >= 0 ? questions[matchedIndex] : null;
    const rawHeader = typeof reply.header === "string" ? reply.header : matchedQuestion?.header;
    const hasOptionSchema = Array.isArray(matchedQuestion?.options);
    const rawOptions = hasOptionSchema ? matchedQuestion.options : [];
    const options = rawOptions
      .map(option => {
        if (typeof option === "string") return option.trim();
        if (option && typeof option === "object") {
          const label =
            typeof option.label === "string"
              ? option.label
              : typeof option.title === "string"
                ? option.title
                : typeof option.text === "string"
                  ? option.text
                  : "";
          return label.trim();
        }
        return "";
      })
      .filter(Boolean);
    const multi = Boolean(matchedQuestion?.is_multi_select || matchedQuestion?.multiSelect);
    // 截图与用户消息相同：服务端把 data URL 登记为 remoteImages，url 改成 inline:<id>，按 source 取受鉴权地址。
    const images = (Array.isArray(reply.images) ? reply.images : [])
      .filter(image => typeof image?.url === "string")
      .map(image => ({ source: image.url, asset: item.remoteImages?.find(remote => remote.source === image.url) }));
    const rawAnswer = typeof reply.answer === "string" ? reply.answer.trim() : "";
    replies.push({
      question: normalizedQuestion,
      header: typeof rawHeader === "string" ? rawHeader.trim() : "",
      answer: rawAnswer ? reply.answer : null,
      images,
      options,
      hasOptionSchema,
      multi,
    });
  }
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
  for (const image of replies.flatMap(reply => reply.images || [])) {
    const imgNode = messageImage(image.asset, "图片附件", image.source, previousImages[images.length]);
    if (imgNode) images.push(imgNode);
  }
  reconcileChildren(attachments, images);
  const bubble = element("div", "user-bubble");
  renderQuestionReplyPairs(bubble, replies);
  reconcileChildren(node, [...(images.length ? [attachments] : []), bubble]);
  return node;
}

function plainQuestionDisplay(text) {
  return {
    label: text,
    description: "",
    recommended: false,
    recommendedPosition: null,
  };
}

// 解析单题回答：优先结合原题 options 列表按长到短精确匹配前缀（避免把选项文案内部英文逗号误拆为多选），
// 并将多选或必填单选剩余的非选项尾串识别为自由补充（freeNote）；每个选项复用 splitQuestionOptionDisplay 保留原文推荐位置，
// 纯自由输入或多行文本不误按 “ — ” 拆成次级说明。
function parseQuestionReplyEntries(reply) {
  if (reply?.answer === null || reply?.answer === undefined) {
    return { unanswered: true, entries: [], freeNote: "" };
  }
  const raw = String(reply.answer).trim();
  if (!raw) return { unanswered: true, entries: [], freeNote: "" };
  const knownOptions = Array.isArray(reply.options)
    ? [...new Set(reply.options.map(option => String(option ?? "").trim()).filter(Boolean))]
    : [];
  const hasOptionSchema = reply.hasOptionSchema === true || knownOptions.length > 0;
  const isMulti = Boolean(reply.multi);

  if (knownOptions.length) {
    const exactSingle = knownOptions.find(option => option === raw);
    if (exactSingle) {
      return { unanswered: false, entries: [splitQuestionOptionDisplay(exactSingle)], freeNote: "" };
    }
    if (isMulti || raw.includes(", ") || raw.endsWith(",")) {
      const sorted = [...knownOptions].sort((a, b) => b.length - a.length);
      const maxMatches = isMulti ? Number.POSITIVE_INFINITY : 1;
      let rest = raw;
      const matched = [];
      while (rest && matched.length < maxMatches) {
        let hit = sorted.find(option => rest === option || rest.startsWith(`${option}, `));
        if (!hit && rest.endsWith(",")) {
          const trimmedTrailing = rest.replace(/(?:,\s*)+$/, "").trim();
          hit = sorted.find(option => trimmedTrailing === option);
          if (hit) {
            matched.push(splitQuestionOptionDisplay(hit));
            rest = "";
            break;
          }
        }
        if (!hit) break;
        matched.push(splitQuestionOptionDisplay(hit));
        let nextRest = rest.length === hit.length ? "" : rest.slice(hit.length + 2).trim();
        if (nextRest.startsWith(",")) {
          nextRest = nextRest.replace(/^(?:,\s*)+/, "").trim();
        }
        if (nextRest.length >= rest.length) break;
        rest = nextRest;
      }
      if (matched.length > 0) {
        const freeNote = rest
          .replace(/^(?:,\s*)+/, "")
          .replace(/(?:,\s*)+$/, "")
          .trim();
        return { unanswered: false, entries: matched, freeNote };
      }
    }
  }

  if (hasOptionSchema || raw.includes("\n")) {
    return { unanswered: false, entries: [plainQuestionDisplay(raw)], freeNote: "" };
  }

  if (isMulti && raw.includes(", ")) {
    const parts = raw
      .replace(/(?:,\s*)+$/, "")
      .split(/,\s+/)
      .map(part => part.trim())
      .filter(part => part && !/^,+$/.test(part));
    if (parts.length > 1) {
      return { unanswered: false, entries: parts.map(part => splitQuestionOptionDisplay(part)), freeNote: "" };
    }
  }

  return { unanswered: false, entries: [splitQuestionOptionDisplay(raw)], freeNote: "" };
}

// 用户确认三实例问答气泡统一采用方案 A：卡片同源推荐徽标并跟随原文位置（prefix/suffix），
// header 独立为轻标签、“ — ”拆为次级说明、多题使用轻分隔线且题干自然折行；不设置冗余原生 title。
export function renderQuestionReplyPairs(bubble, replies) {
  for (const reply of replies) {
    const pair = element("div", "user-question-reply");
    const questionText = String(reply?.question ?? "").trim();
    const headerText = typeof reply?.header === "string" ? reply.header.trim() : "";
    const question = element("strong", "user-reply-question");
    if (headerText && headerText !== questionText) {
      question.append(element("span", "user-reply-header-tag", headerText), element("span", "user-reply-question-text", questionText));
    } else {
      question.textContent = questionText;
    }
    const parsed = parseQuestionReplyEntries(reply);
    let answerNode;
    if (parsed.unanswered) {
      answerNode = element("div", "user-reply-answer unanswered", "未回答");
    } else {
      answerNode = element("div", "user-reply-answer");
      const showMultiDots = parsed.entries.length > 1;
      for (const entry of parsed.entries) {
        const entryNode = element("div", "user-reply-entry");
        if (showMultiDots) {
          const dot = element("span", "user-reply-multi-dot");
          dot.setAttribute("aria-hidden", "true");
          entryNode.append(dot);
        }
        appendQuestionOptionLabel(entryNode, entry);
        if (entry.description) {
          entryNode.append(element("span", "user-reply-desc", entry.description));
        }
        answerNode.append(entryNode);
      }
      if (parsed.freeNote) {
        const noteNode = element("div", "user-reply-entry user-reply-note");
        noteNode.append(element("span", "user-reply-note-tag", "补充"), element("span", "question-option-label-text", parsed.freeNote));
        answerNode.append(noteNode);
      }
    }
    pair.append(question, answerNode);
    bubble.append(pair);
  }
}
