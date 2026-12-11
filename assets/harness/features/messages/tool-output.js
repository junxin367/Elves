// 工具输出渲染：通用工具与命令结果的展示；命令文本、Skill 读取识别与结果分段在 tool-info.js。

import { createButton } from "../../ui/button.js";
import { copyText } from "../../ui/clipboard.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { initTrackedScroll, restoreTrackedScrollPosition, withTrackedScrollUpdate } from "../../ui/scroll-follow.js";
import { dropStreamPacerKey, syncStreamText } from "../conversation/stream-pacer.js";
import { describeToolOutputPipeline } from "../../core/object-capabilities.js";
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
      if (typeof restoreTrackedScrollPosition === "function") {
        restoreTrackedScrollPosition(entry.output, { initialFollow: false, reengageThresholdPx: 8, force: false });
      }
      truncated = entry.text.length > remaining;
      remaining = Math.max(0, remaining - entry.text.length);
    }
    more.hidden = !truncated;
  };
  update(); body.append(more);
}
function removeExistingBody(existingBody) {
  if (existingBody?._toolOutputState?.type === "deferred") {
    existingBody._toolOutputState.disposed = true;
  }
  existingBody?.remove();
}
function scrollOutputWithFollow(output, streaming, update) {
  if (typeof withTrackedScrollUpdate === "function") {
    withTrackedScrollUpdate(output, update, {
      streaming: Boolean(streaming),
      preserveWhenNotFollowing: true,
      atBottomThresholdPx: 24,
      reengageThresholdPx: 8
    });
    return;
  }
  const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight <= 24;
  const prevTop = output.scrollTop;
  const prevHeight = output.scrollHeight;
  update();
  if (atBottom && (streaming || output.scrollHeight > prevHeight)) {
    output.scrollTop = output.scrollHeight;
  } else if (Math.abs(output.scrollTop - prevTop) >= 0.5) {
    output.scrollTop = prevTop;
  }
}

export function restoreOutputScrollPosition(output, { streaming = false } = {}) {
  if (!output || typeof restoreTrackedScrollPosition !== "function") return;
  restoreTrackedScrollPosition(output, {
    initialFollow: Boolean(streaming),
    reengageThresholdPx: 8,
    force: true
  });
}

export function renderToolOutput(details, item, { streaming = false, streamKey = "", markdownOptions = null, onHydrate = null } = {}) {
  if (!details.open) {
    removeExistingBody(details.querySelector(":scope > .tool-body"));
    if (streamKey && typeof dropStreamPacerKey === "function") dropStreamPacerKey(streamKey);
    return;
  }
  const existingBody = details.querySelector(":scope > .tool-body");
  const hasHydrate = typeof onHydrate === "function";
  // ARCH-005 首批生产接入：统一经 core/object-capabilities.js::describeToolOutputPipeline 解析
  // Phase 3 deferOutput 存根（{ deferred: true, blobId, byteLen, preview }）与常规工具输出；
  // 下方回退分支仅保留给剥离 import 的历史 harness-ui-state VM 源码切片测试，待 Phase 4 迁出至原生 ESM 后退役。
  const pipeline = typeof describeToolOutputPipeline === "function"
    ? describeToolOutputPipeline(item, { streaming, canHydrate: hasHydrate })
    : null;

  if (pipeline?.mode === "deferred") {
    const prev = existingBody?._toolOutputState;
    const cmd = item.type === "commandExecution" ? commandText(item) : "";
    const fieldName = pipeline.fieldName || null;
    const deferredKey = Array.isArray(pipeline.deferredBlobs)
      ? pipeline.deferredBlobs.map(entry => `${entry.fieldName}:${entry.blobId}`).join("|")
      : (pipeline.blobId || "");
    if (prev?.type === "deferred"
        && prev.blobId === pipeline.blobId
        && prev.byteLen === pipeline.byteLen
        && prev.fieldName === fieldName
        && prev.deferredKey === deferredKey
        && prev.previewText === pipeline.previewText
        && prev.summaryText === pipeline.summaryText
        && prev.hydrationActionLabel === pipeline.hydrationActionLabel
        && prev.needsHydration === pipeline.needsHydration
        && prev.hasHydrate === hasHydrate
        && prev.cmd === cmd) {
      // 原位复用时必须同步刷新动态回调、最新 item 与管线快照，避免按钮保留过期闭包。
      prev.onHydrate = hasHydrate ? onHydrate : null;
      prev.item = item;
      prev.pipeline = pipeline;
      return;
    }
    removeExistingBody(existingBody);
    const isCommand = item.type === "commandExecution";
    const body = element("div", isCommand ? "tool-body command-shell" : "tool-body");
    if (body.dataset) {
      body.dataset.outputMode = "deferred";
      if (pipeline.blobId) body.dataset.blobId = pipeline.blobId;
    }
    const defaultHydrateLabel = pipeline.hydrationActionLabel || "加载完整输出";
    const deferredState = {
      type: "deferred",
      blobId: pipeline.blobId,
      byteLen: pipeline.byteLen,
      fieldName,
      deferredKey,
      previewText: pipeline.previewText,
      summaryText: pipeline.summaryText,
      // 原样保存 pipeline.hydrationActionLabel（无 onHydrate 时为 ""），保证二次渲染签名比对命中原位复用。
      hydrationActionLabel: pipeline.hydrationActionLabel,
      needsHydration: pipeline.needsHydration,
      hasHydrate,
      cmd,
      item,
      pipeline,
      onHydrate: hasHydrate ? onHydrate : null,
      hydrating: false,
      disposed: false,
      errorEl: null
    };
    if (isCommand) {
      const title = element("div", "command-shell-title");
      const titleLabel = element("span", "", "Shell · 输出已截取");
      const copy = button("", "复制已显示的命令输出",
        () => void copyText(`$ ${deferredState.cmd}\n${deferredState.previewText}`), "command-shell-copy");
      copy.append(icon("copy"));
      title.append(titleLabel, copy);
      body.append(title);
    }
    const output = element("pre", isCommand ? "tool-output command-output" : "tool-output");
    if (isCommand) {
      output.append(element("span", "command-prompt", `$ ${cmd}\n`), element("span", "command-result", pipeline.previewText));
      body.append(output);
    } else if (pipeline.previewText) {
      output.textContent = pipeline.previewText;
      body.append(output);
    }
    if (pipeline.summaryText) {
      body.append(element("p", "tool-result-empty muted", pipeline.summaryText));
    }
    if (pipeline.needsHydration && hasHydrate) {
      const hydrateBtn = createButton({
        label: defaultHydrateLabel,
        accessibleLabel: defaultHydrateLabel,
        title: false,
        variant: "text",
        size: "sm",
        onClick: () => {
          if (deferredState.hydrating || deferredState.disposed) return;
          const currentOnHydrate = deferredState.onHydrate;
          if (typeof currentOnHydrate !== "function") return;
          deferredState.hydrating = true;
          hydrateBtn.disabled = true;
          hydrateBtn.textContent = "正在加载完整输出...";
          hydrateBtn.setAttribute?.("aria-label", "正在加载完整输出...");
          if (deferredState.errorEl) {
            deferredState.errorEl.remove();
            deferredState.errorEl = null;
          }
          const activePipeline = deferredState.pipeline;
          const hydratePayload = {
            blobId: activePipeline.blobId,
            byteLen: activePipeline.byteLen,
            ...(activePipeline.fieldName ? { fieldName: activePipeline.fieldName } : {}),
            ...(activePipeline.deferredBlobs?.length ? { blobs: activePipeline.deferredBlobs } : {}),
            item: deferredState.item
          };
          void (async () => {
            try {
              await currentOnHydrate(hydratePayload);
              if (deferredState.disposed) return;
              deferredState.hydrating = false;
              hydrateBtn.disabled = false;
              const restoreLabel = deferredState.hydrationActionLabel || "加载完整输出";
              hydrateBtn.textContent = restoreLabel;
              hydrateBtn.setAttribute?.("aria-label", restoreLabel);
            } catch (error) {
              if (deferredState.disposed) return;
              deferredState.hydrating = false;
              hydrateBtn.disabled = false;
              const restoreLabel = deferredState.hydrationActionLabel || "加载完整输出";
              hydrateBtn.textContent = restoreLabel;
              hydrateBtn.setAttribute?.("aria-label", restoreLabel);
              const reason = error instanceof Error && error.message
                ? error.message
                : (typeof error === "string" && error.trim() ? error.trim() : "");
              const errorText = reason ? `加载完整输出失败：${reason}` : "加载完整输出失败，请重试。";
              if (!deferredState.errorEl) {
                deferredState.errorEl = element("p", "tool-result-empty muted tool-hydrate-error", errorText);
                body.append(deferredState.errorEl);
              } else {
                deferredState.errorEl.textContent = errorText;
              }
            }
          })();
        }
      });
      body.append(hydrateBtn);
    }
    body._toolOutputState = deferredState;
    details.append(body);
    if ((isCommand || pipeline.previewText) && typeof initTrackedScroll === "function") {
      initTrackedScroll(output, { initialFollow: false, reengageThresholdPx: 8 });
    }
    return;
  }

  // Claude 与 Antigravity 网页搜索带原生结果正文，展开时按通用结果显示，不输出条目 JSON。
  if (["mcpToolCall", "dynamicToolCall"].includes(item.type)
      || item.type === "webSearch" && ["claude", "antigravity"].includes(item.source)) {
    removeExistingBody(existingBody);
    const body = element("div", "tool-body");
    renderGenericToolOutput(body, item);
    details.append(body);
    if (typeof initTrackedScroll === "function") {
      for (const output of body.querySelectorAll?.(".tool-output") || []) {
        initTrackedScroll(output, { initialFollow: false, reengageThresholdPx: 8 });
      }
    }
    return;
  }
  // 原命令卡与任务详情共用已确认的最终输出；初次转后台的启动回执不冒充最终 stdout。
  const finalBackground = pipeline
    ? pipeline.isFinalBackground
    : (item.type === "commandExecution" && typeof item.backgroundOutput === "string");
  let text;
  if (pipeline) {
    text = pipeline.fullText;
  } else {
    const content = item.type === "commandExecution" ? (finalBackground ? item.backgroundOutput : item.aggregatedOutput || item.output || "")
      : item.type === "reasoning" ? [item.summary, item.content].flatMap(value => Array.isArray(value) ? value.map(entry => entry.text || entry) : [value || ""]).join("\n\n")
      : item.type === "fileChange" ? (item.changes || []).map(change => {
        const diffText = typeof change?.diff === "string" ? change.diff
          : (typeof change?.patch === "string" ? change.patch : (typeof change?.content === "string" ? change.content : ""));
        return `${change?.path || ""}\n${diffText}`;
      }).join("\n\n")
      : item.type === "error" ? item.message : JSON.stringify(item, null, 2);
    text = typeof content === "string" ? content : JSON.stringify(content ?? "");
  }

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
    removeExistingBody(existingBody);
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
    if (typeof initTrackedScroll === "function") initTrackedScroll(output, { initialFollow: Boolean(paced.streaming), reengageThresholdPx: 8 });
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
          if (typeof initTrackedScroll === "function") initTrackedScroll(state.bgSummaryEl, { initialFollow: false, reengageThresholdPx: 8 });
        } else if (state.bgSummaryEl.textContent !== bgSummary) {
          state.bgSummaryEl.textContent = bgSummary;
        }
      } else if (state.bgSummaryEl) {
        state.bgSummaryEl.remove();
        state.bgSummaryEl = null;
      }
      return;
    }
    removeExistingBody(existingBody);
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
    if (typeof initTrackedScroll === "function") {
      initTrackedScroll(output, { initialFollow: Boolean(streaming), reengageThresholdPx: 8 });
      if (newState.bgSummaryEl) initTrackedScroll(newState.bgSummaryEl, { initialFollow: false, reengageThresholdPx: 8 });
    }
    return;
  }

  // 其他类型（fileChange / error / 默认 JSON）：内容未变时复用现有节点，变化时原地更新。
  if (existingBody?._toolOutputState?.type === item.type && existingBody._toolOutputState.fullText === text) {
    return;
  }
  removeExistingBody(existingBody);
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
  if (typeof initTrackedScroll === "function") initTrackedScroll(output, { initialFollow: false, reengageThresholdPx: 8 });
}
