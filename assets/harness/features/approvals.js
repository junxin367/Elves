// 阻塞请求面板：渲染命令/MCP 审批与三实例统一问答卡片；请求的提交、合并与回执恢复在 approval-requests.js，共享状态在 approval-state.js。

import { createButton } from "../ui/button.js";
import { formatReasoningEffortLabel } from "../display-labels.js";
import { confirmAction } from "../ui/dialog.js";
import { element } from "../ui/dom.js";
import { icon } from "../ui/icons.js";
import { createActionInput, createTextarea } from "../ui/input.js";
import { notice } from "../ui/notice.js";
import { getMainPaneRef, notifySidePanesApprovalChanged, readMainSessionState } from "../core/pane-registry.js";
import { session } from "../core/state.js";
import { reloadThread, renderQueueArea, renderSidebar, updateComposer } from "../core/actions.js";
import { recoverQuestionReceipts, submitAsyncQuestion, submitBlockingRequest } from "./approval-requests.js";
import { applyCompactApprovalDeck, collectExistingApprovalCards } from "./approval-deck.js";
import {
  appendQuestionHeader,
  appendQuestionOptionLabel,
  createQuestionFieldHead,
  createQuestionOptionRow,
  effectiveQuestionCount,
  questionLeadText,
  renderElicitationForm,
  splitQuestionOptionDisplay,
  syncQuestionOptionState,
  toggleQuestionClass,
} from "./elicitation-form.js";
import {
  approvalDrafts,
  approvalReplies,
  approvalReplyKey,
  blockingApprovalDraft,
  blockingApprovalDraftKey,
  blockingApprovalIdentity,
  blockingRequestState,
  disconnectApprovalResizeObserver,
  mcpToolApprovalPresentation,
  observeApprovalCommands,
  questionDrafts,
  questionReplyReceipts,
  renderCommandApproval,
  renderMcpToolApproval,
  setApprovalSignature,
  setQuestionReceipt,
  updateBlockingApprovalControls,
} from "./approval-state.js";
import { claudePlanOptionLabel, claudeRewindDialogText } from "./claude-notices.js";
import { fitApprovalArea } from "./composer/composer-menus.js";
import { pendingFeedbackReady } from "./composer/send-state.js";
import { resolvePendingFileReferencesInRoot, setMarkdown } from "./messages/media.js";
import { approvalsAllowed, backendConnected, isAntigravity, isClaude, threadReadOnly } from "./session/capabilities.js";

function createSecretQuestionControl({ ariaLabel, value, placeholder, onInput }) {
  let visible = false;
  const toggle = element("button", "ui-input-action-btn");
  toggle.type = "button";
  toggle.setAttribute("aria-label", "显示内容");
  toggle.setAttribute("aria-pressed", "false");
  toggle.title = "显示内容";
  toggle.append(icon("eye"));
  const { wrap, input } = createActionInput({
    type: "password",
    ariaLabel,
    value,
    placeholder,
    autocomplete: "off",
    spellcheck: false,
    className: "question-secret-wrap",
    inputClassName: "question-input",
    actions: [toggle],
  });
  const flip = () => {
    if (input.disabled) return;
    visible = !visible;
    input.type = visible ? "text" : "password";
    const label = visible ? "隐藏内容" : "显示内容";
    toggle.setAttribute("aria-label", label);
    toggle.setAttribute("aria-pressed", String(visible));
    toggle.title = label;
    if (typeof toggle.replaceChildren === "function") toggle.replaceChildren(icon(visible ? "eyeOff" : "eye"));
  };
  if (typeof toggle.addEventListener === "function") toggle.addEventListener("click", flip);
  else toggle.onclick = flip;
  input.oninput = onInput;
  return { control: wrap, input };
}

function renderAsyncQuestion(card, request, requestThreadId, target = null) {
  const key = JSON.stringify([session.device.id, requestThreadId, request.id]);
  const receipt = questionReplyReceipts.get(key);
  const submissionState = receipt?.state || request.params?.submissionState;
  const targetOnline = backendConnected(target?.thread || requestThreadId);
  const allowed = !threadReadOnly(requestThreadId) && approvalsAllowed(target?.thread || requestThreadId) && targetOnline;
  const draft = questionDrafts.get(key) || new Map();
  questionDrafts.set(key, draft);
  const questions = request.params?.questions || [];
  // 用户确认三实例问答统一头部：标题 + 多题右侧“共 N 题”徽章，去掉冗余描述。
  appendQuestionHeader(card, "Codex 需要你回答", questions.length);
  const form = element("form", "async-question-form"),
    fields = [];
  for (const [index, question] of questions.entries()) {
    // 统一使用 role="group" + aria-label 与 .question-field-head，避免内联右上角控件包裹 <legend> 时破坏 <fieldset>/<legend> HTML 语义。
    const title = question.question || question.header || "";
    const field = element("div", "async-question-field question-field");
    field.setAttribute("role", "group");
    if (title) field.setAttribute("aria-label", title);
    field.append(createQuestionFieldHead({ text: title }));
    const options = (question.options || []).map(option => option.label);
    if (!draft.has(question.id)) draft.set(question.id, options[0] || "");
    const choices = element("div", "async-question-options");
    // 用户要求问答菜单紧凑：自由回答默认一行，与 CSS 的 34px 最小高度配合，仍可输入多行或手动拉高。
    const input = createTextarea({
      rows: 1,
      placeholder: options.length ? "或输入其他回答…" : "输入你的回答…",
      ariaLabel: `${question.question || question.header}：其他回答`,
      value: options.includes(draft.get(question.id)) ? "" : draft.get(question.id),
      disabled: !allowed || !!submissionState,
      className: "async-question-input question-other-input",
    });
    const optionRows = [];
    const syncRows = () => {
      for (const { label, radio } of optionRows) {
        toggleQuestionClass(label, "is-checked", radio.checked);
        toggleQuestionClass(label, "is-disabled", radio.disabled);
      }
    };
    for (const [optionIndex, option] of (question.options || []).entries()) {
      const display = splitQuestionOptionDisplay(option.label, option.description || "");
      const label = element("label", "async-question-option question-option");
      const radio = element("input");
      radio.type = "radio";
      radio.name = `question-${index}`;
      radio.value = option.label;
      radio.checked = !input.value && draft.get(question.id) === option.label;
      radio.disabled = !allowed || !!submissionState;
      const text = element("span", "async-question-option-copy question-option-copy");
      const titleNode = element("span", "question-option-label");
      appendQuestionOptionLabel(titleNode, display);
      text.append(titleNode);
      if (display.description) text.append(element("small", "question-option-desc muted", display.description));
      const numberBadge = element("span", "async-question-option-number question-option-indicator", String(optionIndex + 1));
      numberBadge.setAttribute("aria-hidden", "true");
      label.append(radio, numberBadge, text);
      radio.onchange = () => {
        input.value = "";
        draft.set(question.id, radio.value);
        syncRows();
        update();
      };
      optionRows.push({ label, radio });
      choices.append(label);
    }
    syncRows();
    input.disabled = !allowed || !!submissionState;
    input.oninput = () => {
      for (const { radio } of optionRows) radio.checked = false;
      syncRows();
      draft.set(question.id, input.value);
      update();
    };
    field.append(choices, input);
    form.append(field);
    fields.push(question);
  }
  const status = element("p", "async-question-status question-status muted");
  status.setAttribute("role", "status");
  const footer = element("div", "async-question-footer question-footer");
  const actions = element("div", "approval-actions question-actions");
  actions.hidden = threadReadOnly(requestThreadId);
  const skip = createButton({
    label: "跳过",
    accessibleLabel: "跳过此次问答",
    variant: "secondary",
    size: "sm",
    onClick: () => {
      if (!skip.disabled)
        void submitAsyncQuestion(
          requestThreadId,
          request,
          null,
          target ? { skip: true, thread: target.thread, onRefresh: target.onRefresh, onReload: target.onReload } : { skip: true },
        );
    },
  });
  const submit = createButton({ label: "提交回答", accessibleLabel: "提交问答选择", variant: "primary", size: "sm", type: "submit" });
  actions.append(skip, submit);
  const update = () => {
    skip.disabled = !allowed || !!submissionState || !fields.length;
    submit.disabled = !allowed || !!submissionState || !fields.length || fields.some(question => !draft.get(question.id)?.trim());
  };
  if (submissionState) {
    if (submissionState === "unknown") {
      status.textContent = receipt?.skip ? "正在确认问题跳过结果。" : "正在确认回答结果。";
      if (receipt && !threadReadOnly(requestThreadId)) {
        actions.append(
          createButton({
            label: "查回执",
            accessibleLabel: "只查询原问答提交回执，不会重复提交",
            variant: "text",
            size: "sm",
            compact: true,
            disabled: !targetOnline,
            onClick: () => {
              void recoverQuestionReceipts();
            },
          }),
        );
        actions.append(
          createButton({
            label: "已人工确认",
            accessibleLabel: "确认会话记录后解除问答提交锁定",
            variant: "text",
            size: "sm",
            compact: true,
            onClick: async () => {
              const deviceId = session?.device?.id;
              const ok = await confirmAction(
                "解除问答提交锁定",
                "请先检查会话记录确认此问题是否已处理。解除锁定不会自动重发，但重新提交可能导致重复回答；仅在已核对结果后继续。",
                "已核对，解除锁定",
                true,
              );
              if (!ok || session?.device?.id !== deviceId || questionReplyReceipts.get(key) !== receipt) return;
              try {
                setQuestionReceipt(key, null);
              } catch {
                questionReplyReceipts.delete(key);
              }
              // 主/侧同时打开同一会话时，侧边解锁须同步刷新主面板与侧边面板审批区，避免主面板滞留失效锁卡片。
              setApprovalSignature(null);
              renderApprovals();
              target?.onRefresh?.();
              renderSidebar();
              notifySidePanesApprovalChanged(requestThreadId);
              const liveOnline = backendConnected(target?.thread || requestThreadId);
              if (liveOnline) {
                if (target?.onReload) void target.onReload().catch(() => {});
                if (readMainSessionState().selectedId === requestThreadId) {
                  void reloadThread().catch(() => {});
                }
              }
            },
          }),
        );
      }
    }
    if (receipt?.skip) skip.textContent = "跳过中…";
    else submit.textContent = "提交中…";
  } else if (!allowed) {
    // 用户禁止以 Codex App 桥接处理远程请求；缺少权限时只引导到有授权的远程设备。
    status.textContent =
      threadReadOnly(requestThreadId) || !approvalsAllowed(target?.thread || requestThreadId)
        ? "此设备没有问答回复权限，请使用有权限的远程设备处理。"
        : "连接恢复后可以提交回答。";
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (submit.disabled) return;
    void submitAsyncQuestion(
      requestThreadId,
      request,
      Object.fromEntries(fields.map(question => [question.id, { answers: [draft.get(question.id).trim()] }])),
      target ? { thread: target.thread, onRefresh: target.onRefresh, onReload: target.onReload } : undefined,
    );
  };
  update();
  footer.append(status, actions);
  form.append(footer);
  card.append(form);
}

export function renderApprovals() {
  // 用户要求请求出现和处理完成时同步主侧栏与侧边标签，不能仅刷新审批卡片或等待执行状态变化。
  // 联动位置：侧边标签状态同步由 conversation-pane.js（applyRequestsSnapshot/applyAsyncQuestionResolved）、
  // session-composer.js 与 session-aux-controller.js 的 syncTabState() 承担。
  const target = arguments[0] || null;
  const custom = !!(target && target.root);
  const root = custom ? target.root : getMainPaneRef("approvalArea");
  if (!root) return;
  const activeThread = custom ? target.thread : readMainSessionState().thread;
  const activeThreadId = activeThread?.id || null;
  const readOnly = activeThreadId ? threadReadOnly(activeThreadId) : threadReadOnly();
  const requests = activeThread?.requests || [];
  const targetOnline = backendConnected(activeThread || activeThreadId);
  const signature = JSON.stringify([
    session?.device.id,
    activeThreadId,
    requests,
    readOnly,
    approvalsAllowed(activeThread || activeThreadId),
    targetOnline,
    activeThreadId ? [blockingRequestState(activeThreadId).epoch, blockingRequestState(activeThreadId).sourceVersion] : null,
    [...approvalReplies]
      .filter(([, reply]) => reply.deviceId === session?.device.id && reply.threadId === activeThreadId)
      .map(([key, reply]) => [key, reply.state, pendingFeedbackReady(reply)]),
    [...questionReplyReceipts]
      .filter(([, reply]) => reply.deviceId === session?.device.id && reply.threadId === activeThreadId)
      .map(([key, reply]) => [key, reply.state, Boolean(reply.receiptMissing), pendingFeedbackReady(reply)]),
  ]);
  const prevSig = root._paneApprovalSignature ?? null;
  if (signature === prevSig) {
    resolvePendingFileReferencesInRoot(root, custom && target?.fileActions ? { fileActions: target.fileActions } : null);
    return;
  }
  const hadSignature = prevSig !== null;
  setApprovalSignature(signature, root);
  if (!custom) {
    // 切换普通无审批会话时 thread?.id 会先置空再变为新会话；仅当待处理请求归属或内容实际变化（或首次渲染）时
    // 才同步主侧栏，避免单次切换会话额外触发两次无意义的侧栏重绘。
    const sidebarRequestsSignature = JSON.stringify([session?.device.id, requests.length ? activeThreadId : null, requests]);
    const sidebarNeedsUpdate = !hadSignature || root._approvalSidebarSignature !== sidebarRequestsSignature;
    root._approvalSidebarSignature = sidebarRequestsSignature;
    // AGY 表单出现和消失时立即更新引导按钮，不能等下一条队列或正文事件才禁用/恢复。
    if (activeThread?.backend === "antigravity") renderQueueArea();
    if (sidebarNeedsUpdate) {
      renderSidebar();
      // OPT-003：审批/问答经 HTTP 快照或侧边面板到达/结案时同步刷新主面板编辑区（按钮图标、占位符与悬停气泡）。
      updateComposer();
    }
  }
  disconnectApprovalResizeObserver(root);
  renderApprovalCards(root, activeThread, custom ? target : null);
}

function renderApprovalCards(root, activeThread, target = null) {
  const custom = !!(target && target.root);
  const activeThreadId = activeThread?.id || null;
  const readOnly = activeThreadId ? threadReadOnly(activeThreadId) : threadReadOnly();
  const requests = activeThread?.requests || [];
  const previousCards = collectExistingApprovalCards(root);
  const cards = [];
  const draftKeys = new Set(activeThreadId ? requests.map(request => blockingApprovalDraftKey(activeThreadId, request)) : []);
  for (const [key, record] of approvalDrafts) {
    if (record.deviceId === session?.device.id && record.threadId === activeThreadId && !draftKeys.has(key)) approvalDrafts.delete(key);
  }
  root.classList.toggle("multiple-requests", requests.length > 1);
  // 同步 .has-question-card 降级类，确保不支持 CSS :has() 的旧版 Android WebView 同样应用问答区规则。
  root.classList.toggle(
    "has-question-card",
    requests.some(request => request.method === "remote/requestUserInputAsync" || request.method === "item/tool/requestUserInput"),
  );
  for (const [index, request] of requests.entries()) {
    const requestThreadId = activeThread.id;
    const asyncQuestion = request.method === "remote/requestUserInputAsync";
    const questionKey = asyncQuestion ? JSON.stringify([session.device.id, requestThreadId, request.id]) : null;
    const targetOnline = backendConnected(activeThread || requestThreadId);
    const requestSignature = JSON.stringify([
      blockingApprovalIdentity(requestThreadId, request),
      request.params?.nativeQuestion ? request.params.questions?.map(question => question.multiSelect === true) : null,
      readOnly,
      approvalsAllowed(activeThread || requestThreadId),
      targetOnline,
      asyncQuestion
        ? [
            questionReplyReceipts.get(questionKey)?.state,
            Boolean(questionReplyReceipts.get(questionKey)?.receiptMissing),
            pendingFeedbackReady(questionReplyReceipts.get(questionKey)),
          ]
        : null,
    ]);
    const stableRequestKey = JSON.stringify([requestThreadId, request.method, request.id]);
    const previous = previousCards.get(requestSignature);
    if (previous) {
      previous.remoteRequestKey = stableRequestKey;
      if (!asyncQuestion)
        updateBlockingApprovalControls(
          previous,
          approvalReplyKey(requestThreadId, request),
          custom
            ? { onReload: target.onReload, threadId: requestThreadId, thread: activeThread }
            : { threadId: requestThreadId, thread: activeThread },
        );
      previous.setAttribute("aria-label", `第 ${index + 1} 项待处理请求，共 ${requests.length} 项`);
      cards.push(previous);
      continue;
    }
    const questionCard = asyncQuestion || request.method === "item/tool/requestUserInput";
    const card = element("section", `approval-card${questionCard ? " question-card" : ""}`);
    card.remoteRequestKey = stableRequestKey;
    card.remoteRequestSignature = requestSignature;
    card.setAttribute("aria-label", `第 ${index + 1} 项待处理请求，共 ${requests.length} 项`);
    if (asyncQuestion) {
      renderAsyncQuestion(card, request, requestThreadId, custom ? target : null);
      cards.push(card);
      continue;
    }
    const toolApproval = request.method === "mcpServer/elicitation/request" ? mcpToolApprovalPresentation(request.params) : null;
    const nativeDialog = request.params?.nativeDialog;
    if (nativeDialog) {
      const kind = nativeDialog.kind === "model" ? "模型" : "思考深度";
      const planDialog = nativeDialog.kind === "plan";
      const rewindDialog = nativeDialog.kind === "rewind";
      const title =
        nativeDialog.kind === "unknown"
          ? "Claude 正在等待本机确认"
          : nativeDialog.state === "submitted"
            ? rewindDialog
              ? "正在关闭终端回退菜单"
              : "正在确认原生操作结果"
            : planDialog
              ? "Claude 已写好计划，等待你确认"
              : rewindDialog
                ? "原版终端打开了回退菜单（/rewind）"
                : `切换${kind}需要确认`;
      card.append(element("strong", "approval-title", title));
      if (nativeDialog.target) {
        // 用户要求（UI-004）：思考深度确认卡同步复用共享中文与 Max/Ultra 显示映射，不暴露裸英文 low/xhigh。
        const targetText = nativeDialog.kind === "effort" ? formatReasoningEffortLabel(nativeDialog.target) : nativeDialog.target;
        card.append(element("p", "approval-reason", `目标${kind}：${targetText}`));
      }
      if (rewindDialog) {
        for (const line of claudeRewindDialogText(nativeDialog)) card.append(element("p", "approval-reason", line));
      } else if (planDialog && nativeDialog.description) {
        // 计划正文取自原生计划文件，按 Markdown 展示，便于在网页上审阅后再批准；侧边面板须透传所属会话 fileActions 避免串用主会话身份。
        const plan = element("div", "approval-description markdown approval-plan");
        const approvalMarkdownOptions = custom && target?.fileActions ? { fileActions: target.fileActions } : {};
        setMarkdown(plan, nativeDialog.description, [], approvalMarkdownOptions);
        card.append(plan);
      } else if (nativeDialog.description) card.append(element("pre", "approval-description", nativeDialog.description));
      if (!nativeDialog.remoteSupported || nativeDialog.kind === "unknown")
        card.append(element("small", "muted", "请在该会话的原版 Claude CLI 中处理，完成后这里会自动同步。"));
    } else if (toolApproval) renderMcpToolApproval(card, toolApproval);
    else if (request.method === "item/commandExecution/requestApproval") renderCommandApproval(card, request.params);
    else if (request.method === "item/tool/requestUserInput") {
      // 用户确认三实例问答统一去噪：不再渲染裸露 RPC 方法名或英文计数模板，统一使用标题 + 题数角标 + 可选正文说明。
      const isCustomTarget = typeof custom !== "undefined" && custom;
      const targetIsClaude = isCustomTarget ? activeThread?.backend === "claude" : isClaude();
      const targetIsAgy = isCustomTarget ? activeThread?.backend === "antigravity" : isAntigravity();
      const brand = targetIsClaude ? "Claude" : targetIsAgy ? "Antigravity" : "Codex";
      const count = effectiveQuestionCount(request.params?.questions, request.params?.nativeForm === true);
      appendQuestionHeader(card, `${brand} 需要你回答`, count, questionLeadText(request.params, request.method));
    } else {
      card.append(element("strong", "", "等待你的授权"));
      const description = request.params?.command || request.params?.reason || request.params?.message || request.method;
      card.append(
        element("pre", "approval-description", typeof description === "string" ? description : JSON.stringify(description, null, 2)),
      );
    }
    if (readOnly || !approvalsAllowed(activeThread || requestThreadId)) {
      card.append(
        element("small", "muted", questionCard ? "此设备没有问答回复权限，请使用有权限的远程设备处理。" : "此设备没有远程审批权限。"),
      );
      cards.push(card);
      continue;
    }
    const nativeQuestionSubmitted = request.params?.nativeQuestion?.state === "submitted";
    const requestIdentity = blockingApprovalIdentity(requestThreadId, request);
    const reply = (action, value) =>
      submitBlockingRequest(
        requestThreadId,
        request,
        action,
        value,
        requestIdentity,
        custom ? { thread: activeThread, onRefresh: target.onRefresh, onReload: target.onReload } : null,
      );
    const actions = element("div", questionCard ? "approval-actions question-actions" : "approval-actions");
    if (nativeDialog) {
      // 仅使用原生确认框提供的两项决策；未知弹窗和已提交确认不提供猜测按键或重复提交。
      if (nativeDialog.remoteSupported && nativeDialog.state === "waiting" && ["model", "effort"].includes(nativeDialog.kind)) {
        const keep = nativeDialog.kind === "model" ? "保留原模型" : "保留原思考深度";
        actions.append(
          createButton({
            label: "确认切换",
            accessibleLabel: "确认原生模型或思考深度切换，并继续已经收到的消息",
            variant: "primary",
            onClick: () => reply("approve", { decision: "accept" }),
          }),
          createButton({
            label: keep,
            accessibleLabel: keep,
            variant: "secondary",
            onClick: () => reply("approve", { decision: "decline" }),
          }),
        );
      } else if (nativeDialog.remoteSupported && nativeDialog.state === "waiting" && nativeDialog.kind === "plan") {
        // 用户要求网页处理计划审批：每个批准项对应原生编号（会同时决定后续权限模式，按钮提示保留原生原文）；
        // 修改意见对应原生 “Tell Claude what to change”，提交后 Claude 继续规划。
        const options = Array.isArray(nativeDialog.options) ? nativeDialog.options : [];
        for (const option of options.filter(option => option.action === "approve"))
          actions.append(
            createButton({
              label: claudePlanOptionLabel(option.label),
              accessibleLabel: `原生选项：${option.label}`,
              variant: option.index === 1 ? "primary" : "secondary",
              onClick: () => reply("approve", { decision: "accept", option: option.index }),
            }),
          );
        if (options.some(option => option.action === "feedback")) {
          const draft = blockingApprovalDraft(requestThreadId, request);
          const feedback = createTextarea({
            placeholder: "告诉 Claude 需要修改什么",
            ariaLabel: "计划修改意见",
            value: draft.get("feedback") || "",
            className: "plan-feedback",
          });
          feedback.oninput = () => draft.set("feedback", feedback.value);
          card.append(feedback);
          actions.append(
            createButton({
              label: "提交修改意见",
              accessibleLabel: "把修改意见交给 Claude，继续规划",
              variant: "secondary",
              onClick: () => {
                const text = feedback.value.trim();
                if (!text) {
                  notice("请先填写修改意见", true);
                  return;
                }
                void reply("approve", { decision: "decline", feedback: text });
              },
            }),
          );
        }
      } else if (nativeDialog.remoteSupported && nativeDialog.state === "waiting" && nativeDialog.kind === "rewind") {
        // 用户要求网页可关闭原版终端的回退菜单：只取消、不回退，确认回退只能在终端操作（连接端 answer_rewind）。
        // 终端那边有人正在选择时会被打断，所以先二次确认。
        actions.append(
          createButton({
            label: "关闭终端回退菜单",
            accessibleLabel: "等同在终端取消回退，不会回退任何内容",
            variant: "secondary",
            onClick: async () => {
              const deviceId = session?.device.id;
              if (
                !(await confirmAction(
                  "关闭终端回退菜单",
                  "将取消原版终端里打开的回退菜单，不会回退任何内容。如果终端那边有人正在操作，会被打断。",
                  "关闭菜单",
                ))
              )
                return;
              if (
                !card.isConnected ||
                session?.device.id !== deviceId ||
                threadReadOnly(requestThreadId) ||
                !approvalsAllowed(activeThread || requestThreadId)
              )
                return;
              void reply("approve", { decision: "decline" });
            },
          }),
        );
      }
    } else if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(request.method)) {
      const allowed = request.params?.availableDecisions;
      const rawNativeOptions = Array.isArray(request.params?.nativeOptions) ? request.params.nativeOptions : [];
      const seenOptionIds = new Set();
      const nativeOptions = [];
      for (const opt of rawNativeOptions) {
        const optionId = typeof opt?.optionId === "string" ? opt.optionId.trim() : "";
        if (!optionId || seenOptionIds.has(optionId)) continue;
        seenOptionIds.add(optionId);
        nativeOptions.push({ ...opt, optionId });
      }
      // 严格按精确 kind 优先匹配，避免 reject_always 排在 reject_once 前时把「拒绝」静默升级为永久拒绝，
      // 或让「允许一次」误选 allow_always。
      const pickSingleNative = decision => {
        if (decision === "accept") {
          return (
            nativeOptions.find(opt => opt.kind === "allow_once") ||
            nativeOptions.find(opt => opt.decision === "accept" && opt.kind !== "allow_always") ||
            null
          );
        }
        if (decision === "decline") {
          return (
            nativeOptions.find(opt => opt.kind === "reject_once") ||
            nativeOptions.find(opt => opt.decision === "decline" && opt.kind !== "reject_always") ||
            nativeOptions.find(opt => opt.decision === "decline") ||
            null
          );
        }
        return null;
      };
      const allowAlwaysOptions = nativeOptions.filter(opt => opt.kind === "allow_always");
      const truncateCodePoints = (text, max) => {
        const chars = Array.from(text);
        return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
      };
      const isGenericAlwaysAllowName = name =>
        /^(?:always\s+allow|allow\s+always|allow\s+for\s+(?:this\s+)?session|本会话允许)$/i.test(name);
      const appendDecisionButton = ({ label, decision, optionId = "", nativeName = "", confirmDetail = "" }) => {
        const cleanName = typeof nativeName === "string" ? nativeName.trim() : "";
        const btn = createButton({
          label,
          accessibleLabel: cleanName && cleanName !== label ? `${label}（${cleanName}）` : label,
          variant: decision === "accept" ? "primary" : "secondary",
          onClick: async () => {
            const deviceId = session?.device.id;
            if (decision === "acceptForSession") {
              const scopeHint = confirmDetail || cleanName;
              const promptText = scopeHint
                ? `原生授权范围：${scopeHint}\n请确认已了解该操作范围。`
                : "允许此会话后续同类操作，不再逐次询问。请确认已了解该操作范围。";
              if (!(await confirmAction("本会话允许", promptText, "允许本会话"))) return;
            }
            if (
              !card.isConnected ||
              session?.device.id !== deviceId ||
              threadReadOnly(requestThreadId) ||
              !approvalsAllowed(activeThread || requestThreadId)
            )
              return;
            void reply("approve", optionId ? { decision, optionId } : { decision });
          },
        });
        if (cleanName && cleanName !== label) btn.title = cleanName;
        actions.append(btn);
      };
      for (const [label, decision] of [
        ["允许一次", "accept"],
        ["本会话允许", "acceptForSession"],
        ["拒绝", "decline"],
        ["取消本轮", "cancel"],
      ]) {
        if (Array.isArray(allowed) && !allowed.includes(decision)) continue;
        if (decision === "acceptForSession" && allowAlwaysOptions.length >= 1) {
          // agy 1.5.23 下可能提供单个具名规则或多个 allow_always 选项：
          // - 多项时逐项渲染并透传精确 optionId；
          // - 单项且带有非泛化的具体原生规则名时同样在按钮文案中体现作用域，兼容拆分审批菜单只读 textContent 的渲染路径。
          for (const opt of allowAlwaysOptions) {
            const scopeName = typeof opt.name === "string" ? opt.name.trim() : "";
            const showScopeInLabel = scopeName && (allowAlwaysOptions.length > 1 || !isGenericAlwaysAllowName(scopeName));
            const shortScope = showScopeInLabel ? truncateCodePoints(scopeName, 36) : "";
            const itemLabel = shortScope ? `本会话允许 · ${shortScope}` : label;
            appendDecisionButton({ label: itemLabel, decision, optionId: opt.optionId, nativeName: scopeName, confirmDetail: scopeName });
          }
          continue;
        }
        const matched = decision === "cancel" ? null : pickSingleNative(decision);
        appendDecisionButton({
          label,
          decision,
          optionId: matched?.optionId || "",
          nativeName: matched?.name || "",
        });
      }
      if (!actions.children.length) card.append(element("small", "muted", "当前服务暂不支持此请求的审批方式。"));
    } else if (request.method === "item/tool/requestUserInput" && request.params?.nativeForm === true) {
      // AGY 原生表单通过原 RPC 分题答复，不能复用旧 optionsOnly 的单字符串或普通消息发送。
      renderElicitationForm(card, actions, request, blockingApprovalDraft(requestThreadId, request), reply);
    } else if (request.method === "item/tool/requestUserInput") {
      // 用户确认三实例问答对齐：Claude 实时、AGY optionsOnly 与 Codex 同步阻塞统一使用纵向自然换行选项卡片、
      // 显式选项说明、单/多选形状区分、以及 32px 右对齐底部操作栏（根治长选项爆框）。
      const questions = request.params?.questions || [];
      const fields = [],
        draft = blockingApprovalDraft(requestThreadId, request);
      const allOptionsOnly = questions.length > 0 && questions.every(question => question.optionsOnly === true);
      for (const question of questions) {
        const title = question.question || question.header || "";
        const field = element("div", "question-label question-field");
        field.setAttribute("role", "group");
        field.setAttribute("aria-label", title);
        const headerTag =
          !question.optionsOnly && typeof question.header === "string" && question.header.trim() && question.header.trim() !== title.trim()
            ? question.header.trim()
            : "";
        field.append(
          createQuestionFieldHead({
            tag: headerTag,
            multi: question.multiSelect === true,
            text: title,
          }),
        );
        const optionList = Array.isArray(question.options) ? question.options : [];
        const disallowOther =
          question.optionsOnly === true || (optionList.length > 0 && (question.isOther === false || question.allowOther === false));
        const optionValues = optionList.map(option => (question.optionsOnly ? (option.value ?? option.label) : option.label));
        const structuredKey = `${question.id}\0structured`;
        const rawDraft = String(draft.get(question.id) ?? "");
        const structured = draft.get(structuredKey);
        const selected = new Set();
        let freeText = "";
        // 优先从结构化草稿恢复，避免含 ", " 的多选选项文案、自由输入空白/换行或与选项同名在重绘时串态；
        // 同时兼容直接写入字符串草稿的调用方。
        if (structured && typeof structured === "object" && structured.rendered === rawDraft) {
          for (const value of structured.selected || []) {
            if (optionValues.includes(value)) selected.add(value);
          }
          freeText = String(structured.freeText ?? "");
        } else if (question.multiSelect) {
          const parts = rawDraft ? rawDraft.split(", ") : [];
          const customParts = [];
          for (const part of parts) {
            if (optionValues.includes(part)) selected.add(part);
            else if (part) customParts.push(part);
          }
          freeText = customParts.join(", ");
        } else if (optionValues.includes(rawDraft)) {
          selected.add(rawDraft);
        } else {
          freeText = rawDraft;
        }
        let input = null;
        const syncDraft = () => {
          const rawFree = input ? input.value : "";
          const trimmedFree = rawFree.trim();
          let nextValue = "";
          if (question.multiSelect) {
            const ordered = optionValues.filter(value => selected.has(value));
            if (trimmedFree) ordered.push(trimmedFree);
            nextValue = ordered.join(", ");
          } else {
            nextValue = trimmedFree || [...selected][0] || "";
          }
          draft.set(question.id, nextValue);
          draft.set(structuredKey, { selected: [...selected], freeText: rawFree, rendered: nextValue });
          return nextValue;
        };
        const choices = element("div", "question-options question-options--list");
        const choiceNodes = [];
        const syncChoiceNodes = () => {
          for (const [node, optionValue] of choiceNodes) {
            syncQuestionOptionState(node, selected.has(optionValue), {
              multi: question.multiSelect === true,
              disabled: node.disabled,
            });
          }
        };
        for (const [optionIndex, option] of optionList.entries()) {
          const optionValue = question.optionsOnly ? (option.value ?? option.label) : option.label;
          const choice = createQuestionOptionRow({
            index: optionIndex,
            label: option.label,
            description: option.description || "",
            multi: question.multiSelect === true,
            checked: selected.has(optionValue),
            optionValue,
            onClick: () => {
              if (question.multiSelect) {
                selected.has(optionValue) ? selected.delete(optionValue) : selected.add(optionValue);
              } else if (
                selected.has(optionValue) &&
                !(typeof custom !== "undefined" && custom ? activeThread?.backend === "claude" : isClaude())
              ) {
                // AGY 选项提问与 Codex 同步问答允许再次点击已选项取消选择，避免误选后只能去输入栏删改。
                selected.clear();
              } else {
                selected.clear();
                selected.add(optionValue);
                // 单选选中时清空自由输入框，与 Codex 异步卡互斥体验一致。
                if (input) input.value = "";
              }
              syncChoiceNodes();
              syncDraft();
            },
          });
          choiceNodes.push([choice, optionValue]);
          choices.append(choice);
        }
        if (optionList.length) field.append(choices);
        if (disallowOther) {
          // 协议明确禁止自由输入（AGY optionsOnly 或 Codex isOther/allowOther===false）时透明告知边界。
          field.append(
            element("p", "question-limit-hint muted", question.optionsOnly ? "仅支持选择 Antigravity 提供的选项" : "请从上方选项中选择"),
          );
        } else if (question.isSecret) {
          const secret = createSecretQuestionControl({
            ariaLabel: title,
            value: freeText,
            placeholder: "输入内容…",
            onInput: () => {
              if (!question.multiSelect && secret.input.value.trim()) {
                selected.clear();
                syncChoiceNodes();
              }
              syncDraft();
            },
          });
          input = secret.input;
          field.append(secret.control);
        } else {
          input = createTextarea({
            rows: 1,
            ariaLabel: `${title}${optionList.length ? "：其他回答" : ""}`,
            value: freeText,
            placeholder: optionList.length
              ? question.multiSelect
                ? "或补充其他说明…（可与上方多选同时提交）"
                : "或输入其他回答…"
              : "输入你的回答…",
            className: "async-question-input question-other-input",
          });
          input.oninput = () => {
            if (!question.multiSelect && input.value.trim()) {
              selected.clear();
              syncChoiceNodes();
            }
            syncDraft();
          };
          field.append(input);
        }
        fields.push([question.id, syncDraft, question]);
        card.append(field);
      }
      if (allOptionsOnly) {
        // AGY 选项提问后端原生支持 skip: true → outcome: cancelled；在左侧补齐取消按钮，主按钮固定最右。
        actions.append(
          createButton({
            label: "取消",
            accessibleLabel: "取消此次提问",
            variant: "secondary",
            size: "sm",
            onClick: () => reply("answer", { response: { skip: true } }),
          }),
        );
      }
      actions.append(
        createButton({
          label: "提交回答",
          accessibleLabel: "提交所有问题的回答",
          variant: "primary",
          size: "sm",
          onClick: () => {
            const targetIsClaude = typeof custom !== "undefined" && custom ? activeThread?.backend === "claude" : isClaude();
            const values = fields.map(([id, getAnswer, question]) => [id, getAnswer(), question]);
            const missingIndex = values.findIndex(
              ([, answer, question]) => (targetIsClaude || question.optionsOnly) && !String(answer || "").trim(),
            );
            if (missingIndex >= 0) {
              card._jumpToQuestionIndex?.(missingIndex);
              notice("请回答所有问题", true);
              return;
            }
            return reply("answer", {
              response: { answers: Object.fromEntries(values.map(([id, answer]) => [id, { answers: [answer] }])) },
            });
          },
        }),
      );
    } else if (request.method === "item/permissions/requestApproval") {
      card.append(element("pre", "approval-description", JSON.stringify(request.params?.permissions, null, 2)));
      actions.append(
        createButton({
          label: "仅本轮授予",
          accessibleLabel: "仅本轮授予所列权限",
          variant: "primary",
          onClick: () => reply("answer", { response: { grant: true, scope: "turn" } }),
        }),
        createButton({
          label: "拒绝",
          accessibleLabel: "不授予权限",
          variant: "secondary",
          onClick: () => reply("answer", { response: { grant: false, scope: "turn" } }),
        }),
      );
    } else if (toolApproval) {
      if (toolApproval.unsupported) card.append(element("small", "muted", "此工具授权需要在 Codex 桌面核对并处理。"));
      else {
        for (const [scope, label] of [
          ["session", "本会话允许"],
          ["always", "始终允许"],
        ]) {
          if (toolApproval.persist.includes(scope))
            actions.append(
              createButton({
                label,
                accessibleLabel: `按本次请求指定范围${label}`,
                variant: "secondary",
                onClick: () => reply("answer", { response: { action: "accept", content: {}, _meta: { persist: scope } } }),
              }),
            );
        }
        actions.append(
          createButton({
            label: "拒绝",
            accessibleLabel: "拒绝此工具操作",
            variant: "secondary",
            onClick: () => reply("answer", { response: { action: "decline", content: null, _meta: null } }),
          }),
          createButton({
            label: "允许一次",
            accessibleLabel: "仅允许本次工具操作",
            variant: "primary",
            onClick: () => reply("answer", { response: { action: "accept", content: {}, _meta: null } }),
          }),
        );
      }
    } else if (request.method === "mcpServer/elicitation/request" && ["form", "openai/form"].includes(request.params?.mode)) {
      const draft = blockingApprovalDraft(requestThreadId, request);
      const input = createTextarea({
        mono: true,
        placeholder: "按请求的 JSON 格式填写回答",
        ariaLabel: "工具询问回答",
        value: draft.get("content") || "",
      });
      input.oninput = () => draft.set("content", input.value);
      card.append(input);
      actions.append(
        createButton({
          label: "提交",
          accessibleLabel: "提交工具询问",
          variant: "primary",
          onClick: () => {
            try {
              void reply("answer", { response: { action: "accept", content: JSON.parse(input.value) } });
            } catch {
              notice("请输入有效 JSON", true);
            }
          },
        }),
        createButton({
          label: "拒绝",
          accessibleLabel: "拒绝工具询问",
          variant: "secondary",
          onClick: () => reply("answer", { response: { action: "decline" } }),
        }),
      );
    } else card.append(element("small", "muted", "当前服务暂不支持处理此类请求。"));
    if (questionCard) {
      const footer = element("div", "question-footer");
      const status = element("p", "question-status muted");
      status.setAttribute("role", "status");
      if (nativeQuestionSubmitted) {
        // Claude 原生最终提交后原位锁定表单并提示确认中，避免清空表单造成卡片高度大幅跳动。
        status.textContent = "回答已提交，等待 Claude 确认结果。";
        const submitButton = [...actions.children].find(node => node.className?.includes("primary"));
        if (submitButton) submitButton.textContent = "提交中…";
      } else if (!targetOnline) {
        status.textContent = "连接恢复后可以提交回答。";
      }
      footer.append(status, actions);
      card.append(footer);
    } else {
      card.append(actions);
    }
    if (!targetOnline || nativeQuestionSubmitted) {
      for (const control of card.querySelectorAll("button,input,select,textarea")) {
        control.disabled = true;
        if (control.className?.includes("question-option")) toggleQuestionClass(control, "is-disabled", true);
      }
      if (!questionCard && !targetOnline) card.append(element("small", "muted", "连接恢复后可以处理此请求。"));
    }
    updateBlockingApprovalControls(
      card,
      approvalReplyKey(requestThreadId, request),
      custom
        ? { onReload: target.onReload, threadId: requestThreadId, thread: activeThread }
        : { threadId: requestThreadId, thread: activeThread },
    );
    cards.push(card);
  }
  const scrollTop = root.scrollTop;
  const triggerFit = () => {
    if (!custom) fitApprovalArea();
    else target.onFit?.();
  };
  const approvalMarkdownOptions = custom && target?.fileActions ? { fileActions: target.fileActions } : null;
  applyCompactApprovalDeck(root, cards, requests, {
    onFit: triggerFit,
    onCardActivated: () => {
      observeApprovalCommands(root);
      resolvePendingFileReferencesInRoot(root, approvalMarkdownOptions);
    },
  });
  root.scrollTop = scrollTop;
  observeApprovalCommands(root);
  resolvePendingFileReferencesInRoot(root, approvalMarkdownOptions);
  triggerFit();
}
