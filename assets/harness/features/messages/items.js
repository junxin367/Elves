// 会话条目渲染：按条目类型渲染单条消息；工具名称、Claude 事件文案与过程事件渲染在 item-presentation.js。

import { bindMessageVideos, renderMessageFileAttachment, videoPreviewMarkup } from "../../attachments.js";
import { prepareRemoteTunnelAccess } from "../../channels.js";
import { stripGoalSentinelForDisplay } from "../../markdown.js";
import { $, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { messageEditor } from "../../core/actions.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { syncStreamText } from "../conversation/stream-pacer.js";
import { transcriptEventTypes } from "../conversation/transcript-events.js";
import { appendLinkedText, renderActivityErrorItem } from "../conversation/turn-error.js";
import { genericToolPresentation, reconcileChildren, renderTranscriptEvent } from "./item-presentation.js";
import { messageImage, renderImageViewItem, setMarkdown } from "./media.js";
import { editingMessage } from "./message-edit.js";
import { claudeQuestionReplies, renderClaudeQuestionReply, renderQuestionReplyPairs } from "./question-reply.js";
import { isMentionOwnedByInlineFileMentions } from "../composer/file-mentions.js";
import { isMentionOwnedByWorkspaceQuotes, splitQuotesByPlacement } from "../quotes/model.js";
import { renderMessageQuotesBar } from "../quotes/render.js";
import { isSubagentItem, renderSubagentItem } from "./subagents.js";
import { commandText, renderSkillReadItem, skillReadInfo } from "./tool-info.js";
import { renderToolOutput } from "./tool-output.js";
import { textContent, userDisplayContent, userMessageSkillOptions } from "./user-content.js";

export function renderItem(item, previous, inActivity = false, running = false, itemKey = "", ctx = null) {
  const currentThreadId = ctx
    ? ctx.threadId
    : typeof readMainSessionState().selectedId !== "undefined"
      ? readMainSessionState().selectedId
      : null;
  const streamKey = ctx?.streamKeyPrefix ? `${ctx.streamKeyPrefix}${itemKey}` : itemKey;
  const mdBase = ctx?.markdownOptions || null;
  if (item.type === "userMessage") {
    const node = previous || element("article", "message user-message");
    if (item.id && node.dataset) node.dataset.itemId = String(item.id);
    const editing = (!ctx || ctx.mode === "main") && editingMessage?.threadId === currentThreadId && editingMessage.messageId === item.id;
    node.className = `message user-message${editing ? " editing-message" : ""}`;
    if (editing && editingMessage.form && node.contains(editingMessage.form)) return node;
    const display = userDisplayContent(item);
    const quotedRefs = Array.isArray(item.quotedReferences) ? item.quotedReferences : [];
    const { topQuotes: topQuotedRefs, inlineQuotes: inlineQuotedRefs } = splitQuotesByPlacement(quotedRefs);
    const bubble = $(".user-bubble", node) || element("div", "user-bubble");
    if (display.questionReplies) {
      bubble.classList.remove("markdown");
      bubble.markdownHtml = null;
      bubble.replaceChildren();
      renderQuestionReplyPairs(bubble, display.questionReplies);
    } else {
      bubble.classList.add("markdown");
      setMarkdown(bubble, display.text, item.remoteImages, {
        ...(mdBase || {}),
        userMessage: true,
        ...userMessageSkillOptions(item, currentThreadId, ctx),
        remoteVideos: item.remoteVideos,
        ...(inlineQuotedRefs.length ? { inlineQuotes: inlineQuotedRefs, quotePane: ctx?.pane || null } : {}),
      });
    }
    // 用户拍板 OPT-011（第 2 项）：工作区原位整文件/目录引用归入紧凑静态引用条展示，
    // 复用 quotes/model.js 单一去重真源（优先命中后端 resolvedPath，兼容 Git 子目录、软链接与 WSL UNC，绝不误删上传附件）。
    const activeThreadCwd = String(
      ctx?.pane?.state?.thread?.cwd ??
        ctx?.pane?.thread?.cwd ??
        (!ctx?.pane || ctx?.mode === "main" ? readMainSessionState()?.thread?.cwd : "") ??
        "",
    ).trim();
    // 用户要求已发送用户消息采用「图片 → 文件 → 引用 → 会话」四层结构：
    // 图片/视频缩略图（.user-attachments）与文件/文件夹胶囊（.user-file-attachments）分属独立层，
    // 避免图片与文件同行时文件胶囊被 80px/50px 图片高度拉高；两层各自原位复用节点避免索引串位。
    const attachments = $(".user-attachments", node) || element("div", "user-attachments");
    const previousMedia = [...attachments.children],
      mediaItems = [];
    for (const content of item.content || [])
      if (["image", "localImage"].includes(content.type)) {
        const source = content.path || content.url;
        // Claude 图片沿用现有附件预览；内联资源 ID 不作为面向用户的文件名。
        const label = /^(?:data|inline):/iu.test(source || "")
          ? "图片附件"
          : String(source || "图片附件")
              .split(/[\\/]/)
              .at(-1);
        const image = messageImage(
          item.remoteImages?.find(image => image.source === source),
          label,
          source,
          previousMedia[mediaItems.length],
        );
        mediaItems.push(image || element("span", "attachment-placeholder", "图片附件 · 请在 Codex 桌面查看"));
      }
    for (const content of item.content || [])
      if (["video", "localVideo"].includes(content.type)) {
        const asset = item.remoteVideos?.find(video => video.source === (content.path || content.url));
        const markup = videoPreviewMarkup(asset);
        if (!markup) continue;
        const previous = previousMedia[mediaItems.length];
        if (previous?.videoSource === asset.url) {
          mediaItems.push(previous);
          continue;
        }
        const template = document.createElement("template");
        template.innerHTML = markup;
        const preview = template.content.firstElementChild;
        preview.videoSource = asset.url;
        mediaItems.push(preview);
      }
    reconcileChildren(attachments, mediaItems);
    bindMessageVideos(attachments, prepareRemoteTunnelAccess);

    const fileAttachments = $(".user-file-attachments", node) || element("div", "user-file-attachments");
    const previousFiles = [...fileAttachments.children],
      fileItems = [];
    const fileContents = [
      ...(Array.isArray(item.fileAttachments) ? item.fileAttachments.map(file => ({ type: "mention", ...file })) : []),
      ...(item.content || []).filter(content => content.type === "mention"),
    ];
    const rawPromptForMentionDedup = display.questionReplies ? "" : String(display.text ?? "");
    const seenFiles = new Set();
    for (const content of fileContents)
      if (content.type === "mention") {
        if (quotedRefs.length && isMentionOwnedByWorkspaceQuotes(content.path || "", quotedRefs, activeThreadCwd)) {
          continue;
        }
        // 已由消息正文行内 `@path` 芯片呈现的 Codex 原生 UserInput::Mention 不在气泡外重复渲染文件卡片（上传暂存附件不受影响）。
        if (rawPromptForMentionDedup && isMentionOwnedByInlineFileMentions(content.path || "", rawPromptForMentionDedup, activeThreadCwd)) {
          continue;
        }
        const key = `${content.path || ""}\u0000${content.name || ""}`;
        if (seenFiles.has(key)) continue;
        seenFiles.add(key);
        const file = renderMessageFileAttachment(content, previousFiles[fileItems.length]);
        if (file) fileItems.push(file);
      }
    reconcileChildren(fileAttachments, fileItems);
    // 用户拍板 OPT-011（第 3 项）：已发送气泡引用条严格静态、不允许展开，独立挂在正文气泡上方，
    // 兼顾空正文仅引用（方案 B）不产生空气泡，且编辑态由行内编辑器顶部胶囊接管不重复展示；
    // 按内容签名原位复用节点，避免流式/刷新期反复重建打断按钮焦点。
    let quotesBar = null;
    if (!editing && topQuotedRefs.length) {
      const prevQuotesBar = $(".message-quotes-bar", node);
      const quoteSig = JSON.stringify(
        topQuotedRefs.map(q => [
          q?.id || "",
          q?.kind || "",
          q?.role || "",
          q?.label || "",
          q?.path || "",
          q?.lineStart || 0,
          q?.lineEnd || 0,
          q?.section || "",
          q?.location || "",
          q?.fileKind || "",
          q?.preview || "",
        ]),
      );
      if (prevQuotesBar && prevQuotesBar.dataset?.quoteSignature === quoteSig) {
        quotesBar = prevQuotesBar;
      } else {
        quotesBar = renderMessageQuotesBar({ ...item, quotedReferences: topQuotedRefs }, { pane: ctx?.pane || null });
        if (quotesBar?.dataset) quotesBar.dataset.quoteSignature = quoteSig;
      }
    }
    reconcileChildren(node, [
      ...(mediaItems.length ? [attachments] : []),
      ...(fileItems.length ? [fileAttachments] : []),
      ...(quotesBar ? [quotesBar] : []),
      ...(editing ? [messageEditor()] : display.text.trim() || display.questionReplies ? [bubble] : []),
    ]);
    return node;
  }
  if (item.type === "agentMessage" || item.type === "plan") {
    const node = previous || element("article");
    if (item.id && node.dataset) node.dataset.itemId = String(item.id);
    node.className = `message agent-message${inActivity || item.phase === "commentary" ? " commentary" : ""}`;
    const body = $(".markdown", node) || element("div", "markdown");
    // 经由 StreamTextPacer 获取展示层游标切片（绝不改写 item.text 真源），流式期开启增量分块与 0.35s 词元渐显。
    // 展示层兜底剥离非代码块中的 <!-- GOAL_COMPLETE --> / <!-- GOAL_CANCELLED -->，避免旧缓存或流式末尾闪现裸注释。
    const paced = streamKey ? syncStreamText(streamKey, textContent(item), { running }) : { text: textContent(item), streaming: running };
    const displayText = stripGoalSentinelForDisplay(paced.text, { streaming: paced.streaming });
    setMarkdown(body, displayText, item.remoteImages, { ...(mdBase || {}), remoteVideos: item.remoteVideos, streaming: paced.streaming });
    reconcileChildren(node, [body]);
    return node;
  }
  if (isSubagentItem(item)) return renderSubagentItem(item, previous, running, ctx);
  const questionReplies = claudeQuestionReplies(item);
  if (questionReplies) {
    const replyNode = renderClaudeQuestionReply(questionReplies, previous, item.source);
    // 补齐 Claude/Antigravity 问答回答气泡稳定锚点，与 Codex 问答气泡对齐以支持 OPT-011 引用回跳定位。
    if (item.id && replyNode?.dataset) replyNode.dataset.itemId = String(item.id);
    return replyNode;
  }
  if (transcriptEventTypes.has(item.type)) return renderTranscriptEvent(item, previous, ctx);
  const reconnect =
    item.type === "error" && typeof item.message === "string"
      ? item.message.trim().match(/^Reconnecting(?:\.{3}|…)?\s+(\d+)\s*\/\s*(\d+)$/i)
      : null;
  if (reconnect) {
    const description = typeof item.additionalDetails === "string" ? item.additionalDetails.trim() : "";
    if (!description) {
      const row =
        previous?.tagName === "DIV" && previous.classList.contains("reconnecting-status")
          ? previous
          : element("div", "reconnecting-status muted");
      if (item.id && row.dataset) row.dataset.itemId = String(item.id);
      row.className = "reconnecting-status muted is-plain";
      row.textContent = `正在重新连接 ${reconnect[1]}/${reconnect[2]}`;
      return row;
    }
    const node = previous?.tagName === "DETAILS" && previous.classList.contains("reconnecting-status") ? previous : element("details");
    if (item.id && node.dataset) node.dataset.itemId = String(item.id);
    node.className = "reconnecting-status muted";
    const summaryText = `正在重新连接 ${reconnect[1]}/${reconnect[2]}`;
    const existingSummary = node.querySelector?.(":scope > summary") || null;
    const existingDetail = node.querySelector?.(":scope > .reconnecting-error") || null;
    if (
      existingSummary &&
      existingDetail &&
      existingSummary.dataset.reconnectLabel === summaryText &&
      existingDetail.dataset.reconnectDetail === description
    ) {
      return node;
    }
    if (existingSummary && existingDetail) {
      // 原位更新摘要与错误说明，不重建 <details> 子树，保护用户展开后的焦点与文本选择。
      const textNode = existingSummary.firstChild;
      if (textNode && textNode.nodeType === 3) textNode.nodeValue = summaryText;
      else {
        const chevron = icon("chevron");
        chevron.classList.add("reconnecting-chevron");
        existingSummary.replaceChildren(summaryText, chevron);
      }
      existingSummary.dataset.reconnectLabel = summaryText;
      if (existingDetail.dataset.reconnectDetail !== description) {
        existingDetail.replaceChildren();
        appendLinkedText(existingDetail, description);
        existingDetail.dataset.reconnectDetail = description;
      }
      return node;
    }
    const summary = element("summary", "", summaryText);
    summary.dataset.reconnectLabel = summaryText;
    const chevron = icon("chevron");
    chevron.classList.add("reconnecting-chevron");
    summary.append(chevron);
    const detail = element("div", "reconnecting-error");
    appendLinkedText(detail, description);
    detail.dataset.reconnectDetail = description;
    node.replaceChildren(summary, detail);
    return node;
  }
  if (item.type === "error") return renderActivityErrorItem(item, previous);
  if (item.type === "imageView") return renderImageViewItem(item, previous);
  const skillRead = skillReadInfo(item);
  if (skillRead) return renderSkillReadItem(item, previous, skillRead);
  const titles = {
    reasoning: "思考",
    commandExecution: "执行命令",
    fileChange: "修改文件",
    mcpToolCall: "调用工具",
    dynamicToolCall: "调用工具",
    webSearch: "搜索网页",
    imageGeneration: "生成图片",
    collabAgentToolCall: "协作任务",
    error: "执行出错",
  };
  const details = previous?.tagName === "DETAILS" ? previous : element("details");
  if (item.id && details.dataset) details.dataset.itemId = String(item.id);
  const unknown = item.status === "unknown";
  const active = running && !unknown;
  const genericTool = ["mcpToolCall", "dynamicToolCall"].includes(item.type);
  const failed = item.status === "failed" || (genericTool && (item.success === false || !!item.error || item.result?.isError === true));
  const interrupted = ["interrupted", "cancelled", "canceled"].includes(item.status);
  details.className = `tool-item${failed ? " failed" : ""}${interrupted ? " interrupted" : ""}${active ? " running" : ""}${item.type === "commandExecution" ? " command-item" : ""}${item.type === "reasoning" ? " reasoning-item" : ""}${genericTool ? " generic-tool-item" : ""}`;
  if (genericTool) {
    const presentation = genericToolPresentation(item);
    const state = failed ? "失败" : interrupted ? "已中断" : unknown ? "状态未知" : "";
    const iconName = failed ? "warning" : interrupted ? "stop" : presentation.icon;
    // 用户确认流光采用方案 C 恒速无缝流体波：原地复用通用工具项 summary 与 .tool-description 节点，
    // 防止流式增量更新触发 replaceChildren 重建 span 打断 CSS 动画周期导致抽搐。
    let view = details.genericToolView;
    const summaryAttached =
      !!view && (details.firstChild === view.summary || (Array.isArray(details.children) && details.children[0] === view.summary));
    if (!summaryAttached) {
      const summary = element("summary");
      const visual = icon(iconName);
      const description = element("span", `tool-description${active ? " working-label" : ""}`, presentation.description);
      const statusLabel = element("small", "muted tool-status-label", state);
      const chevron = icon("chevron");
      chevron.classList.add("tool-chevron");
      summary.append(visual, description, statusLabel, chevron);
      details.replaceChildren(summary);
      view = { summary, visual, iconName, description, statusLabel, chevron };
      details.genericToolView = view;
    } else {
      if (view.iconName !== iconName) {
        const nextVisual = icon(iconName);
        const visualAttached = !("parentElement" in view.visual) || view.visual.parentElement === view.summary;
        if (typeof view.visual.replaceWith === "function" && visualAttached) view.visual.replaceWith(nextVisual);
        else view.summary.replaceChildren(nextVisual, view.description, view.statusLabel, view.chevron);
        view.visual = nextVisual;
        view.iconName = iconName;
      }
      const nextDescClass = `tool-description${active ? " working-label" : ""}`;
      if (view.description.className !== nextDescClass) view.description.className = nextDescClass;
      if (view.description.textContent !== presentation.description) view.description.textContent = presentation.description;
      if (view.statusLabel.textContent !== state) view.statusLabel.textContent = state;
    }
    const { summary } = view;
    // 用户要求减少会话正文非必要默认 hover，工具/思考/命令折叠行不再设置原生 title，仅保留 aria-label。
    summary.setAttribute(
      "aria-label",
      active ? `${presentation.description}，执行中` : state ? `${presentation.description}，${state}` : presentation.description,
    );
    details.setAttribute("aria-busy", String(active));
  } else {
    details.genericToolView = null;
    details.removeAttribute?.("aria-busy");
    const summary = element("summary");
    const name =
      item.type === "commandExecution"
        ? commandText(item)
        : item.type === "webSearch"
          ? item.action?.query || ""
          : item.type === "fileChange"
            ? (item.changes || [])
                .map(change =>
                  String(change.path || "")
                    .split(/[\\/]/)
                    .at(-1),
                )
                .join("、")
            : "";
    // Claude 后台命令：启动即返回，结束状态由原生任务通知写回；“已转入后台”只陈述启动事实，不声称仍在运行。
    const background = item.type === "commandExecution" && typeof item.backgroundStatus === "string" ? item.backgroundStatus : "";
    const backgroundLabel =
      {
        running: "已转入后台",
        completed: "后台已完成",
        failed: "后台失败",
        killed: "后台已停止",
        stopped: "后台已停止",
        canceled: "后台已停止",
        cancelled: "后台已停止",
        unknown: "后台结果未知",
      }[background] || "";
    const label = element(
      "strong",
      "",
      item.type === "reasoning"
        ? active
          ? "正在思考"
          : unknown || failed || interrupted
            ? "思考"
            : "已完成思考"
        : item.type === "commandExecution"
          ? active && !background
            ? "正在运行"
            : backgroundLabel || (unknown || failed || interrupted ? "执行命令" : "已运行")
          : titles[item.type] || item.type,
    );
    // 用户确认过程明细进行中统一采用同源微缩星轨彗星（sessionActive），终态采用方案 A 无框精绘线性微符。
    const stateNode =
      !active && !failed && !interrupted && !unknown && ["commandExecution", "fileChange"].includes(item.type)
        ? icon(item.type === "commandExecution" ? "terminal" : "fileChange")
        : (() => {
            const stateIcon = active
              ? "sessionActive"
              : failed
                ? "toolFailed"
                : interrupted
                  ? "toolInterrupted"
                  : unknown
                    ? "toolUnknown"
                    : "toolDone";
            const stateKind = active
              ? "is-active"
              : failed
                ? "is-failed"
                : interrupted
                  ? "is-interrupted"
                  : unknown
                    ? "is-unknown"
                    : "is-done";
            const node = icon(stateIcon);
            node.classList.add("tool-state", stateKind);
            return node;
          })();
    summary.append(
      stateNode,
      label,
      element("span", "tool-description", name),
      element(
        "small",
        "muted",
        active && !background
          ? "进行中"
          : item.exitCode != null && item.exitCode !== 0
            ? `退出码 ${item.exitCode}`
            : failed
              ? "失败"
              : interrupted
                ? "已中断"
                : unknown
                  ? "状态未知"
                  : "",
      ),
    );
    if (["commandExecution", "reasoning"].includes(item.type)) {
      const chevron = icon("chevron");
      chevron.classList.add(item.type === "reasoning" ? "tool-chevron" : "command-chevron");
      summary.append(chevron);
    }
    // 用户确认 3A（思考区零 UI 外观变动）：保留现有透明无框外观与折叠样式，仅原位替换 <summary>
    // 而不销毁展开态 .tool-body，避免流式输出期间展开思考/命令的滚动条弹顶、选区丢失与分页重置。
    const existingSummary = details.querySelector?.(":scope > summary") || null;
    if (existingSummary && typeof existingSummary.replaceWith === "function") existingSummary.replaceWith(summary);
    else if (existingSummary && typeof details.insertBefore === "function") {
      details.insertBefore(summary, existingSummary);
      existingSummary.remove?.();
    } else if (typeof details.insertBefore === "function") {
      details.insertBefore(summary, details.firstChild || null);
    } else {
      details.replaceChildren(summary);
    }
  }
  const hydrateHandler =
    typeof ctx?.onHydrate === "function"
      ? payload => {
          const currentItem = payload?.item || details._toolOutputItem || item;
          const itemId = currentItem?.id != null ? String(currentItem.id) : item?.id != null ? String(item.id) : "";
          const suffix = itemId ? `:${itemId}` : "";
          const resolvedTurnId =
            typeof ctx.turnId === "string" && ctx.turnId
              ? ctx.turnId
              : suffix && typeof itemKey === "string" && itemKey.endsWith(suffix)
                ? itemKey.slice(0, -suffix.length)
                : typeof itemKey === "string" && itemKey.includes(":")
                  ? itemKey.slice(0, itemKey.lastIndexOf(":"))
                  : "";
          return ctx.onHydrate({
            ...(payload && typeof payload === "object" ? payload : {}),
            turnId: resolvedTurnId || payload?.turnId || "",
            itemId: itemId || payload?.itemId || "",
            itemKey: itemKey || payload?.itemKey || "",
            item: currentItem,
          });
        }
      : null;
  const outputOptions = {
    streaming: active,
    streamKey,
    ...(mdBase ? { markdownOptions: mdBase } : {}),
    ...(hydrateHandler ? { onHydrate: hydrateHandler } : {}),
  };
  details._toolOutputItem = item;
  details._toolOutputOptions = outputOptions;
  details.ontoggle = () => {
    if (details.isConnected) renderToolOutput(details, details._toolOutputItem || item, details._toolOutputOptions || outputOptions);
  };
  renderToolOutput(details, item, outputOptions);
  return details;
}
