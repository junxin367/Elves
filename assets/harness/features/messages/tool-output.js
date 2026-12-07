// 工具输出渲染：通用工具与命令结果的展示；命令文本、Skill 读取识别与结果分段在 tool-info.js。

import { createButton } from "../../ui/button.js";
import { copyText } from "../../ui/clipboard.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { dropStreamPacerKey, syncStreamText } from "../conversation/stream-pacer.js";
import { messageImage, setMarkdown } from "./media.js";
import { commandText, toolResultParts } from "./tool-info.js";

function renderGenericToolOutput(body, item) {
  // 用户要求回退 Claude 特殊渲染：工具结果、文件修改和工作分组保持原有通用展示。
  body.classList.add("generic-tool-body");
  const parts = toolResultParts(item);
  if (!parts.length) {
    body.append(element("p", "tool-result-empty muted",
      ["inProgress", "running"].includes(item.status) ? "工具尚未返回结果。" : "此工具没有返回可展示的内容。"));
    return;
  }
  const outputs = parts.map(part => {
    if (part.type === "image") {
      const image = messageImage({ url: part.source }, "工具返回的图片", part.source)
        || element("span", "attachment-placeholder", "工具返回的图片暂不可用，请在 Codex 桌面查看。");
      body.append(image);
      return { ...part, node: image };
    }
    const section = element("div", "tool-result-section");
    const output = element("pre", "tool-output");
    section.append(element("div", "tool-result-label", "纯文本"), output);
    body.append(section);
    return { ...part, node: section, output };
  });
  let shown = 20_000;
  // 用户要求减少会话正文非必要浏览器默认 hover，带可见文字的“显示更多输出”按钮不设原生 title，仅保留 aria-label。
  const more = createButton({ label: "显示更多输出", accessibleLabel: "显示更多输出", title: false, variant: "text", size: "sm", onClick: () => { shown += 20_000; update(); } });
  const update = () => {
    let remaining = shown, truncated = false;
    for (const entry of outputs) {
      entry.node.hidden = truncated;
      if (truncated || entry.type !== "text") continue;
      if (!remaining && entry.text.length) {
        entry.node.hidden = true; truncated = true; continue;
      }
      entry.output.textContent = entry.text.slice(0, remaining);
      truncated = entry.text.length > remaining;
      remaining = Math.max(0, remaining - entry.text.length);
    }
    more.hidden = !truncated;
  };
  update(); body.append(more);
}
function applyOutputScrollRestore(output, scrollState) {
  if (!output?.isConnected || !(output.clientHeight > 0)) return;
  const maxTop = Math.max(0, output.scrollHeight - output.clientHeight);
  if (scrollState.follow) {
    output.scrollTop = output.scrollHeight;
    scrollState.lastTop = Math.max(0, Math.min(maxTop, output.scrollTop));
  } else if (scrollState.lastTop > 0) {
    output.scrollTop = Math.min(maxTop, scrollState.lastTop);
    scrollState.lastTop = Math.max(0, Math.min(maxTop, output.scrollTop));
  }
}

function disposeOutputScrollObserver(body) {
  const output = body?.querySelector?.(":scope > .tool-output");
  if (output?._streamScrollObserver) {
    output._streamScrollObserver.disconnect();
    output._streamScrollObserver = null;
  }
}

function ensureOutputScrollState(output, { initialFollow = true } = {}) {
  if (output._streamScrollState) return output._streamScrollState;
  const maxTop = Math.max(0, (Number.isFinite(output.scrollHeight) ? output.scrollHeight : 0) - (Number.isFinite(output.clientHeight) ? output.clientHeight : 0));
  const initialTop = Math.max(0, Math.min(maxTop, Number.isFinite(output.scrollTop) ? output.scrollTop : 0));
  const scrollState = {
    follow: initialFollow !== false,
    lastTop: initialTop,
    pendingRestore: output.isConnected === false || !(output.clientHeight > 0),
    wasHidden: output.isConnected === false || !(output.clientHeight > 0)
  };
  output._streamScrollState = scrollState;
  if (typeof output.addEventListener === "function") {
    let touchX = null;
    let touchY = null;
    output.addEventListener("wheel", event => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
      if (!Number.isFinite(event.deltaY) || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      if (output.scrollHeight <= output.clientHeight + 1) return;
      if (event.deltaY < 0) {
        scrollState.follow = false;
      } else if (output.scrollHeight - output.scrollTop - output.clientHeight <= 8) {
        scrollState.follow = true;
      }
    }, { passive: true });
    output.addEventListener("pointerdown", event => {
      if (output.scrollHeight <= output.clientHeight + 1) return;
      const isRtl = typeof getComputedStyle === "function" && getComputedStyle(output).direction === "rtl";
      const onVerticalScrollbar = event.target === output
        && event.offsetY >= 0 && event.offsetY < output.clientHeight
        && (isRtl ? event.offsetX < 0 : event.offsetX >= output.clientWidth);
      if (onVerticalScrollbar) scrollState.follow = false;
    }, { passive: true });
    output.addEventListener("touchstart", event => {
      if (event.touches?.length === 1) {
        touchX = event.touches[0].clientX;
        touchY = event.touches[0].clientY;
      } else {
        touchX = null;
        touchY = null;
      }
    }, { passive: true });
    output.addEventListener("touchmove", event => {
      if (event.touches?.length !== 1 || touchX == null || touchY == null) return;
      const nextX = event.touches[0].clientX;
      const nextY = event.touches[0].clientY;
      const dx = nextX - touchX;
      const dy = nextY - touchY;
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      touchX = nextX;
      touchY = nextY;
      if (Math.abs(dx) > Math.abs(dy) || output.scrollHeight <= output.clientHeight + 1) return;
      if (dy > 0) scrollState.follow = false;
      else if (output.scrollHeight - output.scrollTop - output.clientHeight <= 8) scrollState.follow = true;
    }, { passive: true });
    const resetTouch = () => { touchX = null; touchY = null; };
    output.addEventListener("touchend", resetTouch, { passive: true });
    output.addEventListener("touchcancel", resetTouch, { passive: true });
    output.addEventListener("scroll", () => {
      if (output.isConnected === false || (output.clientHeight === 0 && output.scrollHeight === 0)) return;
      const limit = Math.max(0, output.scrollHeight - output.clientHeight);
      const prevClamped = Math.max(0, Math.min(limit, scrollState.lastTop));
      const nextClamped = Math.max(0, Math.min(limit, output.scrollTop));
      const scrollingUp = nextClamped < prevClamped - 0.5;
      const scrollingDown = nextClamped > prevClamped + 0.5;
      scrollState.lastTop = nextClamped;
      const dist = Math.max(0, limit - nextClamped);
      if (scrollingUp) scrollState.follow = false;
      else if (scrollingDown && dist <= 8) scrollState.follow = true;
    }, { passive: true });
    if (typeof ResizeObserver === "function" && !output._streamScrollObserver) {
      // 节点脱离 DOM（如切会话保留视图）、外层活动组折叠或工作区隐藏后复显时，
      // 浏览器会把 scrollTop 清零；在 clientHeight 从 0 恢复为 >0 时自动按原 follow / lastTop 还原位置。
      const observer = new ResizeObserver(() => {
        if (!output.isConnected || !(output.clientHeight > 0)) {
          scrollState.wasHidden = true;
          return;
        }
        if (scrollState.pendingRestore || scrollState.wasHidden) {
          scrollState.pendingRestore = false;
          scrollState.wasHidden = false;
          applyOutputScrollRestore(output, scrollState);
        }
      });
      observer.observe(output);
      output._streamScrollObserver = observer;
    }
  }
  return scrollState;
}
function scrollOutputWithFollow(output, streaming, update) {
  const scrollState = ensureOutputScrollState(output);
  // 节点脱离 DOM 或处于 0x0 隐藏布局（如外层活动/工作分组被收起）时仅执行内容更新并标记待恢复，
  // 保留原 follow 与 lastTop，避免将阅读位置或贴底状态覆写为 0。
  if (output.isConnected === false || (output.clientHeight === 0 && output.scrollHeight === 0)) {
    scrollState.pendingRestore = true;
    scrollState.wasHidden = true;
    update();
    return;
  }
  if (scrollState.pendingRestore || scrollState.wasHidden) {
    scrollState.pendingRestore = false;
    scrollState.wasHidden = false;
    applyOutputScrollRestore(output, scrollState);
  }
  const atBottom = scrollState.follow && (output.scrollHeight - output.scrollTop - output.clientHeight <= 24);
  const prevTop = output.scrollTop;
  const prevHeight = output.scrollHeight;
  update();
  // 贴底态在流式更新或终态新增末包输出时自然跟随到底部；用户滚轮/滚动上滑阅读则严格保持原位，
  // 且未发生位移时不重设 scrollTop，避免打断浏览器平滑滚轮滚动动画。
  if (atBottom && (streaming || output.scrollHeight > prevHeight)) {
    const maxTop = Math.max(0, output.scrollHeight - output.clientHeight);
    if (maxTop - output.scrollTop >= 0.5) {
      output.scrollTop = output.scrollHeight;
    }
    // 即使本次因内容高度收缩触发浏览器同步 clamp 而未重写 scrollTop，也须同步刷新 lastTop，
    // 防止紧随其后的异步 scroll 事件被误判为 scrollingUp 而关闭自动跟随。
    scrollState.lastTop = Math.max(0, Math.min(maxTop, output.scrollTop));
  } else if (Math.abs(output.scrollTop - prevTop) >= 0.5) {
    output.scrollTop = prevTop;
    const maxTop = Math.max(0, output.scrollHeight - output.clientHeight);
    scrollState.lastTop = Math.max(0, Math.min(maxTop, output.scrollTop));
  }
}

export function restoreOutputScrollPosition(output, { streaming = false } = {}) {
  if (!output) return;
  const scrollState = ensureOutputScrollState(output, { initialFollow: Boolean(streaming) });
  if (!output.isConnected || !(output.clientHeight > 0)) {
    scrollState.pendingRestore = true;
    scrollState.wasHidden = true;
    return;
  }
  scrollState.pendingRestore = false;
  scrollState.wasHidden = false;
  applyOutputScrollRestore(output, scrollState);
}

export function renderToolOutput(details, item, { streaming = false, streamKey = "", markdownOptions = null } = {}) {
  if (!details.open) {
    const removed = details.querySelector(":scope > .tool-body");
    disposeOutputScrollObserver(removed);
    removed?.remove();
    if (streamKey && typeof dropStreamPacerKey === "function") dropStreamPacerKey(streamKey);
    return;
  }
  const existingBody = details.querySelector(":scope > .tool-body");
  // Claude 与 Antigravity 网页搜索带原生结果正文，展开时按通用结果显示，不输出条目 JSON。
  if (["mcpToolCall", "dynamicToolCall"].includes(item.type)
      || item.type === "webSearch" && ["claude", "antigravity"].includes(item.source)) {
    disposeOutputScrollObserver(existingBody);
    existingBody?.remove();
    const body = element("div", "tool-body");
    renderGenericToolOutput(body, item);
    details.append(body);
    return;
  }
  // 原命令卡与任务详情共用已确认的最终输出；初次转后台的启动回执不冒充最终 stdout。
  const finalBackground = item.type === "commandExecution" && typeof item.backgroundOutput === "string";
  const content = item.type === "commandExecution" ? (finalBackground ? item.backgroundOutput : item.aggregatedOutput || item.output || "")
    : item.type === "reasoning" ? [item.summary, item.content].flatMap(value => Array.isArray(value) ? value.map(entry => entry.text || entry) : [value || ""]).join("\n\n")
    : item.type === "fileChange" ? (item.changes || []).map(change => `${change.path || ""}\n${change.diff || ""}`).join("\n\n")
    : item.type === "error" ? item.message : JSON.stringify(item, null, 2);
  const text = typeof content === "string" ? content : JSON.stringify(content ?? "");

  // 思考过程展开态（3A 零 UI 变化）：原位复用 .tool-body 与 .reasoning-output，
  // 保留已展开的 shown 分页量、划词选区与滚动条位置，并接入平滑吐字与增量分块渐显。
  if (item.type === "reasoning") {
    // 首次从折叠态点开时传 seedIfNew: true，立即展示此前已累计的思考全文，仅对点开后新增 delta 平滑吐字。
    const paced = streamKey && typeof syncStreamText === "function"
      ? syncStreamText(streamKey, text, { running: streaming, seedIfNew: !existingBody }) : { text, streaming };
    const state = existingBody?._toolOutputState;
    const mdBase = markdownOptions && typeof markdownOptions === "object" ? markdownOptions : null;
    if (state?.type === "reasoning") {
      state.visibleText = paced.text;
      state.streaming = paced.streaming;
      state.markdownOptions = mdBase;
      scrollOutputWithFollow(state.output, paced.streaming, () => {
        setMarkdown(state.output, state.visibleText.slice(0, state.shown), [], { ...(state.markdownOptions || {}), streaming: state.streaming });
        state.more.hidden = state.shown >= state.visibleText.length;
      });
      return;
    }
    disposeOutputScrollObserver(existingBody);
    existingBody?.remove();
    const body = element("div", "tool-body");
    const output = element("div", "tool-output reasoning-output markdown");
    const newState = { type: "reasoning", output, shown: 20_000, visibleText: paced.text, streaming: paced.streaming, markdownOptions: mdBase, more: null };
    const more = createButton({
      label: "显示更多输出",
      accessibleLabel: "显示更多输出",
      title: false,
      variant: "text",
      size: "sm",
      onClick: () => {
        newState.shown += 20_000;
        setMarkdown(output, newState.visibleText.slice(0, newState.shown), [], { ...(newState.markdownOptions || {}), streaming: newState.streaming });
        more.hidden = newState.shown >= newState.visibleText.length;
      }
    });
    newState.more = more;
    body._toolOutputState = newState;
    setMarkdown(output, paced.text.slice(0, newState.shown), [], { ...(mdBase || {}), streaming: paced.streaming });
    more.hidden = newState.shown >= paced.text.length;
    body.append(output, more);
    details.append(body);
    if (paced.streaming) output.scrollTop = output.scrollHeight;
    ensureOutputScrollState(output, { initialFollow: Boolean(paced.streaming) });
    return;
  }

  // 命令执行展开态：原位复用 .command-shell 与 .command-result，防止每帧重建导致 stdout 滚动条弹顶与 shown 归零。
  if (item.type === "commandExecution") {
    const cmd = commandText(item);
    const cut = finalBackground && item.backgroundOutputTruncated === true;
    const bgSummary = typeof item.backgroundSummary === "string" && item.backgroundSummary && item.backgroundSummary !== text
      ? item.backgroundSummary : "";
    const state = existingBody?._toolOutputState;
    if (state?.type === "commandExecution" && state.cmd === cmd) {
      state.fullText = text;
      if (state.cut !== cut) {
        state.cut = cut;
        if (state.titleLabel) state.titleLabel.textContent = cut ? "Shell · 输出已截取" : "Shell";
        if (state.copy) {
          const copyTitle = cut ? "复制已显示的命令输出" : "复制完整命令输出";
          state.copy.title = copyTitle;
          state.copy.setAttribute("aria-label", copyTitle);
        }
      }
      scrollOutputWithFollow(state.output, streaming, () => {
        const visible = state.fullText.slice(0, state.shown);
        if (state.result.textContent !== visible) state.result.textContent = visible;
        state.more.hidden = state.shown >= state.fullText.length;
      });
      if (bgSummary) {
        if (!state.bgSummaryEl) {
          state.bgSummaryEl = element("pre", "tool-output", bgSummary);
          existingBody.append(state.bgSummaryEl);
        } else if (state.bgSummaryEl.textContent !== bgSummary) {
          state.bgSummaryEl.textContent = bgSummary;
        }
      } else if (state.bgSummaryEl) {
        state.bgSummaryEl.remove();
        state.bgSummaryEl = null;
      }
      return;
    }
    disposeOutputScrollObserver(existingBody);
    existingBody?.remove();
    const body = element("div", "tool-body command-shell");
    const output = element("pre", "tool-output command-output");
    const result = element("span", "command-result");
    const titleLabel = element("span", "", cut ? "Shell · 输出已截取" : "Shell");
    const copy = button("", cut ? "复制已显示的命令输出" : "复制完整命令输出",
      () => void copyText(`$ ${newState.cmd}\n${newState.fullText}`), "command-shell-copy");
    const newState = {
      type: "commandExecution", cmd, cut, output, result, titleLabel, copy,
      shown: 20_000, fullText: text, more: null, bgSummaryEl: null
    };
    const title = element("div", "command-shell-title");
    copy.append(icon("copy"));
    title.append(titleLabel, copy);
    body.append(title);
    output.append(element("span", "command-prompt", `$ ${cmd}\n`), result);
    const more = createButton({
      label: "显示更多输出",
      accessibleLabel: "显示更多输出",
      title: false,
      variant: "text",
      size: "sm",
      onClick: () => {
        newState.shown += 20_000;
        result.textContent = newState.fullText.slice(0, newState.shown);
        more.hidden = newState.shown >= newState.fullText.length;
      }
    });
    newState.more = more;
    result.textContent = text.slice(0, newState.shown);
    more.hidden = newState.shown >= text.length;
    body.append(output, more);
    if (bgSummary) {
      newState.bgSummaryEl = element("pre", "tool-output", bgSummary);
      body.append(newState.bgSummaryEl);
    }
    body._toolOutputState = newState;
    details.append(body);
    if (streaming) output.scrollTop = output.scrollHeight;
    ensureOutputScrollState(output, { initialFollow: Boolean(streaming) });
    return;
  }

  // 其他类型（fileChange / error / 默认 JSON）：内容未变时复用现有节点，变化时原地更新。
  if (existingBody?._toolOutputState?.type === item.type && existingBody._toolOutputState.fullText === text) {
    return;
  }
  existingBody?.remove();
  const body = element("div", "tool-body");
  let shown = 20_000;
  const output = element("pre", "tool-output");
  const more = createButton({ label: "显示更多输出", accessibleLabel: "显示更多输出", title: false, variant: "text", size: "sm", onClick: () => { shown += 20_000; update(); } });
  const update = () => {
    output.textContent = text.slice(0, shown);
    more.hidden = shown >= text.length;
  };
  update();
  body._toolOutputState = { type: item.type, fullText: text };
  body.append(output, more);
  details.append(body);
}
