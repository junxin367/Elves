// 会话输入区视图模型与合帧刷新调度器：
// - 导出 SILENT_KEY_BLOCKED_STATES 与 createComposerViewUpdater(ctx)；
// - 完整保留可重入合帧调度器（updatingComposer / pendingComposerUpdate / inComposerPass）与前置 syncing 提前释放；
// - 将单趟刷新拆分为「前置同步 prepareComposerPass」+「阶段 1 deriveComposerSnapshot 纯状态推导」+
//   「阶段 2 applyComposerSnapshot DOM 投影与 modelViewSig 签名守卫」。

import { normalizeBackgroundTasks } from "../../background-tasks.js";
import { formatReasoningEffortLabel } from "../../display-labels.js";
import { isAndroidContainer } from "../../platform.js";
import { loadModels } from "../../core/actions.js";
import * as actionGuards from "../../core/action-guards.js";
import { getConnected, getPageLeaving, session } from "../../core/state.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { composerTooltips } from "../../ui/tooltip.js";
import { hasActiveApprovalRequests } from "../approval-deck.js";
import { compactionInProgress, compactionLocked, compactionQueueSendReason, currentCompaction } from "../conversation/compaction.js";
import { receiptActivityForPayload, receiptActivityForThread } from "../conversation/receipt-context.js";
import { resolveSessionComposerMode } from "../conversation/session-model.js";
import { antigravityUnsupportedGoalControl, goalComposerPlaceholder } from "../goal/state.js";
import { editingMessage, queuedEditSubmittingAction } from "../messages/message-edit.js";
import { antigravityCommandSupported, claudeCommandSupported } from "../session/action-capabilities.js";
import { backendCapability, backendConnected, claudeNativeQueue, queueCapability, threadReadOnlyMessage } from "../session/capabilities.js";
import { recordRuntimeDiagnostic, stream } from "../session/connection-state.js";
import { sessionInstanceEnabled, threadInstanceConfirmed } from "../session/instances.js";
import { relatedSessionView } from "../session/related-state.js";
import { sideThreadExpired } from "../session/related.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { sessionMenu } from "../shell-state.js";
import { threadDeletionLocked } from "../sidebar/deletion-state.js";
import {
  formatSendShortcutLabels,
  isTouchOnlyShortcutEnvironment,
  resolveEffectiveSessionSendMode,
  resolveTypedGoalPrefix,
  supportsSessionGoalComposer,
} from "./composer-rules.js";
import { creationProject } from "./creation-state.js";
import { updateContextUsageFor } from "./metrics.js";
import { claudePendingSetting, modelForId, readModelCatalogForInstance } from "./model-catalog.js";
import { modelDefaults, modelLoadError, models, modelsLoadedAt, modelsPromise } from "./options-state.js";
import { composerPrompt, getPromptPmView, promptPlainText, resizeEditorInput } from "./prompt-editor.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import { composerDiagnosticState, queuedEditHasOriginalImages, sendSyncSatisfied, setComposerDiagnosticState } from "./send-state.js";
import { catalogNeedsRefresh } from "./skill-catalog.js";
import { isGoalSlashPrompt } from "../quotes/model.js";

// 纯锁定态：发送按钮禁用且无快捷键弹窗提示需求，按发送快捷键时直接静默阻断；
// 其余前置校验提示态（如 goal / project-required / images-loading / fast-saving / permissions-saving / pending-receipt /
// compaction-* / images-unsupported / files-unsupported / claude-running 及队列编辑下的 empty）
// 放行交由 sendSessionMessage() / submitQueuedMessageEdit() 内部前置校验弹 notice(...) 并阻断。
export const SILENT_KEY_BLOCKED_STATES = new Set([
  "offline",
  "read-only",
  "busy",
  "stopping",
  "delete",
  "backend-disabled",
  "message-edit",
  "queue-edit-loading",
  "thread-not-loaded",
  "claude-models",
]);

// 用户要求当前会话存在后台任务时，编辑框显示强调色发光描边，并为编辑区内的所有提示文字添加“后台任务执行中，”前缀。
function hasBackgroundTasksNow(ctx) {
  const { pane, capabilities, getThreadId, isCreating, activeThread, activePaneBackend } = ctx;
  if (capabilities?.backgroundTasksIndicator !== true) return false;
  const id = getThreadId();
  const t = activeThread();
  const paneOnline = typeof pane !== "undefined" && !pane.primaryMain ? backendConnected(activePaneBackend()) : getConnected();
  if (isCreating() || !paneOnline || !id || t?.id !== id) return false;
  if (typeof sessionMenu !== "undefined" && typeof sessionMenu?.hasBackgroundTasks === "function") {
    return sessionMenu.hasBackgroundTasks() === true;
  }
  return normalizeBackgroundTasks(t?.backgroundTaskItems, t?.backgroundTasks).length > 0;
}

function withBackgroundTaskPlaceholder(text, hasTasks) {
  const prefix = "后台任务执行中，";
  const value = typeof text === "string" ? text : "";
  if (!hasTasks || !value || value.startsWith(prefix)) return value;
  return `${prefix}${value}`;
}

function prepareComposerPass(ctx, { followEnd = false } = {}) {
  const {
    pane,
    capabilities,
    fixedThread,
    refs,
    elements,
    state,
    getThreadId,
    isCreating,
    activeThread,
    activePaneBackend,
    activePaneInstanceId,
    sendController,
    auxController,
    menuController,
  } = ctx;
  const { form, prompt, expiredBanner, ownershipBanner, pendingArea } = refs;
  const { expiredTitle, expiredDesc } = elements;

  // 在 onBeforeComposerUpdate / updateFastButton / renderQueueArea 之前先判定 syncing 提前释放，
  // 保证释放当帧全局 busy、权限按钮、Fast 按钮、排队操作与发送按钮同步恢复可用，避免半数控件仍滞留禁用态。
  const preId = getThreadId();
  const preCreating = isCreating();
  const preThread = activeThread();
  const preActivity = preId
    ? receiptActivityForThread(preId)
    : preCreating
      ? receiptActivityForPayload({ backend: activePaneBackend(), instanceId: activePaneInstanceId(), projectId: creationProject })
      : null;
  const preSubmission = state.sendingSubmission || preActivity?.sending || null;
  if (
    preSubmission?.phase === "syncing" &&
    sendSyncSatisfied(preSubmission, {
      creating: preCreating,
      selectedId: preId,
      thread: preThread,
      turns: pane.state.turns,
      active: pane.isActiveThread(),
    })
  ) {
    preSubmission.release?.();
  }
  pane.callbacks?.onBeforeComposerUpdate?.({ pane, refs, state });
  // 与主面板 onBeforeComposerUpdate 前置同步对齐：在读取 activeThread() 之前先命中前端 skillCatalogs 缓存补齐持久侧边 goal 能力，
  // 防止冷后端 2 秒轮询先以 goalComposer=false 拆建已展开的 + 弹层并重置键盘焦点。
  if (fixedThread && capabilities?.writable === true && pane.visible) {
    menuController.syncPaneSkillCatalog?.({ syncFromComposer: true });
  }

  const id = getThreadId();
  const creating = isCreating();
  const t = activeThread();
  const subagentView =
    !fixedThread && (pane.state.relatedView?.kind === "subagent" || relatedSessionView?.kind === "subagent" || t?.viewKind === "subagent");
  const mainExpiredBeforeLoad = !fixedThread && !creating && !!id && sideThreadExpired(id);
  const composerMode = subagentView
    ? "closed"
    : mainExpiredBeforeLoad
      ? t?.sideIdleReleased
        ? "idle_released_banner"
        : "expired_banner"
      : creating || (!fixedThread && !id)
        ? "form"
        : resolveSessionComposerMode(pane.state.lifecycle, t);
  const closed = composerMode === "closed";
  const expired = composerMode === "expired_banner" || composerMode === "idle_released_banner";
  const ownedElsewhere = composerMode === "ownership_banner";

  const bgTasks = hasBackgroundTasksNow(ctx);
  // 用户要求仅在当前对应会话存在实时后台任务时点亮编辑框发光描边；切换会话、新建会话、断线或任务归零后立即熄灭。
  form.classList?.toggle("has-background-tasks", bgTasks);

  form.hidden = composerMode !== "form";
  expiredBanner.hidden = !expired;
  if (expired) {
    const idleReleased = composerMode === "idle_released_banner";
    expiredTitle.textContent = idleReleased ? "临时侧边已闲置退订" : "侧边会话已过期";
    expiredDesc.textContent = idleReleased
      ? "已保留当前消息供查看；临时会话无法恢复执行，请新建侧边会话继续。"
      : "该会话已结束，当前仅可查看已保留的消息。";
  }
  ownershipBanner.hidden = !ownedElsewhere;
  pendingArea.hidden = subagentView;
  sendController.syncOwnershipButtons();

  // 先恢复当前会话的 Fast 缓存及保存状态，再决定发送按钮是否等待该会话的 Fast 写入。
  sendController.updateFastButton();

  resizeEditorInput(prompt, { followEnd });
  auxController.renderGoalStatus();
  auxController.renderQueueArea();
  auxController.renderScheduledArea();
  pane.updateScrollControl?.();

  const backend = activePaneBackend();
  const instanceId = activePaneInstanceId();
  const active = pane.isActiveThread();
  const readCurrentActivity = () =>
    id ? receiptActivityForThread(id) : creating ? receiptActivityForPayload({ backend, instanceId, projectId: creationProject }) : null;
  let activity = readCurrentActivity();
  let activeSubmission = state.sendingSubmission || activity?.sending || null;
  // 用户要求修复 AGY 已有回复/思考中仍持续显示“同步中…”：同步阶段一旦本轮回复/思考到达，或目标会话已加载且进入执行/消息可见，
  // 必须在计算 busySending / attachments / sendBtn 禁用态之前立即释放，避免本次渲染遗留禁用态。
  if (
    activeSubmission?.phase === "syncing" &&
    sendSyncSatisfied(activeSubmission, { creating, selectedId: id, thread: t, turns: pane.state.turns, active })
  ) {
    activeSubmission.release?.();
    activity = readCurrentActivity();
    activeSubmission = state.sendingSubmission || activity?.sending || null;
  }

  // 在计算 effectivePrompt / hasSendableInput / sendBtn.disabled 前先同步 $skill 目录状态，
  // 确保切项目降级为灰态（path === ""）或切回恢复后，当帧发送按钮禁用态立即准确刷新。
  if (typeof menuController !== "undefined") menuController?.syncSkillMentionsFromCatalog?.();

  return {
    id,
    creating,
    t,
    closed,
    expired,
    ownedElsewhere,
    bgTasks,
    backend,
    instanceId,
    active,
    activity,
    activeSubmission,
  };
}

// 阶段 1：纯状态推导（零 DOM 写入、零网络请求与零附件转换副作用），基于前置同步结果生成完整视图快照。
export function deriveComposerSnapshot(ctx, prepared) {
  const {
    pane,
    capabilities,
    fixedThread,
    refs,
    state,
    attachments,
    isPromptReadOnly,
    isReadOnly,
    activeEditingQueued,
    effectiveModelId,
    effectiveEffort,
    currentSendShortcutMode,
    currentSessionSendMode,
    sendController,
  } = ctx;
  const { prompt, approvalArea, permissionsBtn, projectSelect } = refs;
  const { id, creating, t, closed, expired, ownedElsewhere, bgTasks, backend, instanceId, active, activity, activeSubmission } = prepared;

  const sessionTypeEnabled = actionGuards.resolveInstanceEnabledFlag(instanceId, sessionInstanceEnabled);
  // 切换会话/新建会话时 onRebind 会清空面板级 state.sending；切回仍在发送/同步中的原会话或同一新建目标时，
  // 由按归属隔离的 activeSubmission 驱动“发送中…”/“同步中…”与加载按钮展示，绝不跨会话串态。
  const busySending = state.sending || Boolean(activeSubmission) || !!activity?.busy;
  const busyStopping = state.stopping || !!activity?.stopping;
  const promptReadOnly = isPromptReadOnly();
  const readOnly = isReadOnly();
  // 与 sidebar/list.js 保持一致：全局只读设备不暴露侧栏删除菜单，不得用“可在侧栏菜单核对”覆盖“当前设备为只读模式”。
  const deleting = !session?.readOnly && id ? threadDeletionLocked(id) : false;
  const editingMsg = capabilities?.allowEdit === true ? editingMessage : null;
  const editingQueued = activeEditingQueued();
  const editing = !!editingMsg || !!editingQueued;

  const text = promptPlainText(prompt);
  const cmdCtx = { creating, threadId: id, thread: t, instanceId, projectId: projectSelect?.value || "" };
  const backendGoalReady =
    backend === "claude"
      ? claudeCommandSupported("goal", cmdCtx)
      : backend === "antigravity"
        ? antigravityCommandSupported("goal", cmdCtx)
        : true;
  const goalAllowed = backendGoalReady && supportsSessionGoalComposer(t, { creating, fixedThread });
  const typedGoal = resolveTypedGoalPrefix(text, {
    backend,
    backendGoalReady: goalAllowed,
    selectedSkills: [...state.selectedSkills, ...(state.selectedFileMentions || []), ...(state.selectedInlineQuotes || [])],
    unsupportedGoalControl: value => antigravityUnsupportedGoalControl(value, { backend }),
  });
  // 队列编辑态下不得进入 goalMode；typedGoal 已以 backendGoalReady: goalAllowed 守卫，
  // 当草稿恢复了 state.selectedGoal 但 !goalAllowed 时保持 goalMode === true，与提交侧同步禁用并展示 goalReason / quoteConflictReason。
  const goalMode = !editingQueued && (!!state.selectedGoal || !!typedGoal);
  const sliceTypedGoal = goalMode && typedGoal && !state.selectedGoal;
  const effectiveFileMentions = sliceTypedGoal
    ? (state.selectedFileMentions || []).map(item => ({
        ...item,
        _offset: Math.max(0, (item._offset ?? 0) - typedGoal.end),
      }))
    : state.selectedFileMentions;
  const effectiveInlineQuotes = sliceTypedGoal
    ? (state.selectedInlineQuotes || []).map(item => ({
        ...item,
        _offset: Math.max(0, (item._offset ?? 0) - typedGoal.end),
      }))
    : state.selectedInlineQuotes;
  const effectiveSkillsForPrompt = sliceTypedGoal
    ? state.selectedSkills.map(skill => ({
        ...skill,
        _offset: Math.max(0, (skill._offset ?? 0) - typedGoal.end),
      }))
    : state.selectedSkills;
  const effectivePrompt = composerPrompt(
    sliceTypedGoal ? text.slice(typedGoal.end) : text,
    effectiveSkillsForPrompt,
    goalMode,
    effectiveFileMentions,
    effectiveInlineQuotes,
  );
  const hasAttachments = attachments.hasAttachments();
  const hasQuotes =
    (Array.isArray(state.quotedReferences) && state.quotedReferences.length > 0) ||
    (Array.isArray(state.selectedInlineQuotes) && state.selectedInlineQuotes.length > 0);
  // 用户要求（2026-12-08）：去除“斜杠命令暂不支持附带引用”提示与拦截，统一目标模式与引用互斥单源口径：
  // 仅真实 goalMode（含选中目标按钮与允许目标模式下手打 `/goal` / Codex·Claude `/gooal` 前缀）或非 goalMode 下最终序列化文本
  // effectivePrompt 精确命中 `/goal`（isGoalSlashPrompt）时拦截，与后端 quote_refs::is_goal_slash_prompt 及队列/消息编辑 100% 一致。
  // 同步核对：session-send-controller.js、queued-edit.js、message-edit.js、quotes/model.js 与 crates/elves-harness/src/quote_refs.rs。
  const isGoalPrompt = value => isGoalSlashPrompt(value);
  const hasGoalSlashConflict = goalMode || isGoalPrompt(effectivePrompt);
  const quoteConflictReason = hasQuotes && hasGoalSlashConflict ? "目标模式暂不支持附带引用，请先清空引用或取消目标模式。" : "";
  const goalReason = goalMode ? sendController.goalComposerReason({ submitting: true }) : "";
  const unsupportedProjectless = creating && !projectSelect?.value && !backendCapability("projectlessCreation", backend);
  const compaction = id ? currentCompaction(id) : null;
  const compacting = id ? compactionLocked(id) : false;
  // 定时发送只是保存消息、到期才走普通发送：执行中或压缩中都能设置，不受下面的即时发送限制。
  const scheduling = !editing && !goalMode && !!state.selectedScheduledAt;
  const compactionSendReason = compacting && !goalMode && !editing && !scheduling ? compactionQueueSendReason(id) : "";
  const queueOnly =
    !scheduling && backend !== "claude" && backend !== "antigravity" && compacting && !goalMode && !editing && !compactionSendReason;

  const unsupportedFiles = attachments.localInputsPayload().length > 0 && session?.capabilities?.localFileInput !== true;
  const inputImages = attachments.imagesPayload();
  const unifiedStaged = session?.capabilities?.unifiedStagedInputs === true;
  const convertingStagedImages = !unifiedStaged && attachments.isConvertingStagedImages();
  const stagedConversionNote = !unifiedStaged ? attachments.stagedImageConversionNote() : "";
  const canAutoInlineStagedImages =
    !unifiedStaged &&
    !editing &&
    !readOnly &&
    !deleting &&
    !busySending &&
    !busyStopping &&
    (creating || !!id) &&
    inputImages.some(image => image.staged) &&
    (backend === "claude" || backend === "antigravity") &&
    session?.capabilities?.desktopCodexImageInput === true &&
    attachments.canInlineStagedImages();
  const adaptingStagedImages = convertingStagedImages || canAutoInlineStagedImages;
  const unsupportedStagedImages =
    !unifiedStaged &&
    !adaptingStagedImages &&
    inputImages.some(image => image.staged) &&
    (backend === "claude" || backend === "antigravity" || session?.capabilities?.desktopCodexImageInput !== true);
  const unsupportedImages =
    unsupportedStagedImages ||
    (!editing && inputImages.length > 0 && !backendCapability("imageInput", backend)) ||
    (!!editingQueued?.imageEditing && inputImages.length > 0 && !queueCapability("queuedImageEditing", id, t));
  const queueImageNote =
    editingQueued?.state === "editing" && queuedEditHasOriginalImages(editingQueued) && !editingQueued.imageEditing
      ? editingQueued.imageRemoval
        ? "当前运行的服务仅支持删除原图；更新程序后可添加图片。"
        : queueCapability("queuedImageEditing", id, t)
          ? "部分原图片无法安全编辑，本次仅修改文字，原图片会保留。"
          : "当前运行的服务仅支持修改文字，原图片会保留；更新程序后可增删图片。"
      : "";

  const attachmentNoteText = unsupportedFiles
    ? "当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。"
    : adaptingStagedImages
      ? "正在适配图片以供当前实例发送…"
      : unsupportedStagedImages
        ? stagedConversionNote || "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送，图片已保留。"
        : unsupportedImages
          ? editingQueued
            ? "当前运行的服务尚不支持编辑队列图片，修改已保留，请更新程序后再发送。"
            : "当前运行的服务尚不支持图片发送，请更新程序后再发送。"
          : // 阻塞性引用冲突须优先于非阻塞队列原图说明展示，确保无 hover tooltip 的触屏端直接可见无法发送的原因。
            quoteConflictReason || queueImageNote;
  const attachmentNoteHidden = !unsupportedFiles && !adaptingStagedImages && !unsupportedImages && !queueImageNote && !quoteConflictReason;

  const hasPendingReceipt = sendController.hasPendingReceipt();
  // 用户要求压缩期间队列编辑与普通草稿一样可修改和发送，不能联动锁住输入框、附件或发送按钮；
  // 但实例类型在设置中停用时必须同步禁用附件增删，与输入框和发送按钮保持一致。
  const inputAttachmentsDisabled =
    !sessionTypeEnabled ||
    readOnly ||
    closed ||
    deleting ||
    busySending ||
    busyStopping ||
    !!editingMsg ||
    (editing && hasPendingReceipt) ||
    editingQueued?.state === "starting" ||
    !!editingQueued?.hydrating ||
    (!creating && !id);
  // 引用胶囊属纯本地草稿状态：硬离线继续编辑草稿期间（promptReadOnly === false，readOnly 含 !connected）
  // 仍允许预览、移除或清空刚加入的引用，仅在业务只读、发送锁定等场景禁用。
  const quotesBarDisabled =
    !sessionTypeEnabled ||
    promptReadOnly ||
    closed ||
    deleting ||
    busySending ||
    busyStopping ||
    !!editingMsg ||
    (editing && hasPendingReceipt) ||
    editingQueued?.state === "starting" ||
    !!editingQueued?.hydrating ||
    (!creating && !id);

  const receiptSending = sendController.isReceiptSending(active);
  const queuedEditAction = capabilities?.queuedEdit === true ? queuedEditSubmittingAction(typeof pane !== "undefined" ? pane : null) : "";
  const sendingSubmissionNow = typeof activeSubmission !== "undefined" ? activeSubmission : state.sendingSubmission;
  const sendingActiveNow = Boolean(state.sending || sendingSubmissionNow);
  const sendingLabel = sendingActiveNow
    ? sendingSubmissionNow?.phase === "syncing"
      ? "同步中…"
      : "发送中…"
    : receiptSending
      ? "发送中…"
      : busyStopping
        ? "正在停止…"
        : queuedEditAction === "cancelQueuedEdit"
          ? "处理中…"
          : queuedEditAction === "editQueued"
            ? "发送中…"
            : "";

  const claudeNativeQ = backend === "claude" && claudeNativeQueue(t, backend);
  const compactingActive = id ? compactionInProgress(compaction, id) : false;
  // 用户要求压缩执行中空输入显示停止；有正文或附件时仍可加入原生队列，旧 print 会话保留原停止行为。
  // 用户要求排队取回后沿用普通发送图标和文案；空草稿不能误显示停止当前任务。
  // 只有定时标记、还没有正文时仍按空输入处理，执行中保留停止按钮。
  // 用户拍板 OPT-011（第 4 项方案 B）：允许空正文仅引用直接发送；运行态与现行“仅图片/文件附件”保持一致，
  // 主按钮切换为「发送/排队」，清空引用与正文/附件后恢复「停止」。
  const quotesPresent =
    typeof hasQuotes === "boolean"
      ? hasQuotes
      : Boolean(
          (Array.isArray(state?.quotedReferences) && state.quotedReferences.length) ||
            (Array.isArray(state?.selectedInlineQuotes) && state.selectedInlineQuotes.length),
        );
  const activeQuoteConflict = typeof quoteConflictReason === "string" ? quoteConflictReason : "";
  const hasSendableInput = Boolean(effectivePrompt || hasAttachments || quotesPresent);
  const action =
    sendingActiveNow || receiptSending
      ? "sending"
      : editingQueued || (scheduling && hasSendableInput)
        ? "send"
        : backend === "claude" && !claudeNativeQ && active && id
          ? "stop"
          : !goalMode && !editing && (active || compactingActive) && (!hasSendableInput || hasPendingReceipt) && id
            ? "stop"
            : "send";
  // OPT-003：审批/问答受限态直接以当前会话权威数据（t.requests 与 t.status.activeFlags）为准，
  // 避免同帧先于 auxController.renderApprovals() 读到旧会话审批残留态；仅当 t.requests 缺失时回退读 DOM 态。
  const activeFlags = Array.isArray(t?.status?.activeFlags) ? t.status.activeFlags : [];
  const hasActiveApprovalFlag = activeFlags.includes("waitingOnApproval") || activeFlags.includes("waitingOnUserInput");
  const hasPendingRequests = Array.isArray(t?.requests)
    ? t.requests.some(req => req && !req.resolved) || t?.status?.type === "waiting" || hasActiveApprovalFlag
    : t?.status?.type === "waiting" || hasActiveApprovalFlag || hasActiveApprovalRequests(approvalArea);
  // 用户拍板（OPT-003 + OPT-010，2026-12-08）：执行中可引导态将发送按钮图标切换为 steer 以便一眼区分「引导 vs 排队」，
  // 桌面可发送态的 Tooltip 同步拼接当前发送快捷键，手机/触屏与停止态保持无快捷键精简文案；受限态静默自动降级为排队。
  const effectiveSendMode =
    !creating && !goalMode && !editing && !scheduling && !queueOnly
      ? resolveEffectiveSessionSendMode({
          preference: currentSessionSendMode(),
          backend,
          thread: t,
          active,
          compacting: compacting || compactingActive,
          claudeNativeQueue: claudeNativeQ,
          hasPendingRequests,
          serviceSupported: session?.capabilities?.sessionSendMode === true,
        })
      : { preferred: "queue", effective: "idle", restricted: false, restrictedReason: "" };
  const shortcutLabels = formatSendShortcutLabels(currentSendShortcutMode());
  const touchOnly = isAndroidContainer() || isTouchOnlyShortcutEnvironment();
  const withShortcutHint = label => (!touchOnly && label ? `${label}（${shortcutLabels.sendKey}）` : label);

  const stopLabel = compacting ? "停止压缩" : "停止生成";
  const sendLoading = action === "sending" || !!queuedEditAction;
  const sendIconKind = sendLoading
    ? "loading"
    : action === "stop"
      ? "stop"
      : action === "send" && effectiveSendMode.effective === "steer"
        ? "steer"
        : "arrowUp";
  const activeSendAriaLabel = effectiveSendMode.effective === "steer" ? "引导当前任务" : active ? "加入待发送队列" : "发送消息";
  const activeSendTitle =
    effectiveSendMode.effective === "steer"
      ? withShortcutHint("直接引导当前任务")
      : effectiveSendMode.restricted
        ? withShortcutHint(effectiveSendMode.restrictedReason)
        : active
          ? withShortcutHint("加入待发送队列，当前任务结束后自动发送")
          : withShortcutHint("发送消息");
  const sendAriaLabel =
    sendingLabel ||
    (editingQueued
      ? "发送消息"
      : goalMode
        ? "创建目标"
        : action === "stop"
          ? stopLabel
          : scheduling
            ? "设置定时发送"
            : queueOnly
              ? "发送到原生消息队列"
              : activeSendAriaLabel);
  let sendTitle =
    sendingLabel ||
    (editingQueued
      ? withShortcutHint("发送消息")
      : editingMsg
        ? "请先完成消息编辑"
        : goalMode
          ? goalReason || withShortcutHint("创建目标")
          : action === "stop"
            ? stopLabel
            : scheduling
              ? `设置定时发送：${scheduledTimeLabel(state.selectedScheduledAt)}`
              : queueOnly
                ? "加入原生消息队列，压缩完成后执行"
                : compactionSendReason || activeSendTitle);
  if (convertingStagedImages) sendTitle = "正在适配图片，请稍候";
  else if (unsupportedStagedImages) sendTitle = stagedConversionNote || "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送";
  else if (unsupportedImages) sendTitle = "当前服务版本尚不支持图片发送，请先更新程序";
  if (unsupportedFiles) sendTitle = "请更新远程服务后发送文件和文件夹";
  if (unsupportedProjectless) sendTitle = "当前服务版本尚不支持无项目会话，请先更新程序或选择已有项目";
  const sendAriaBusy = String(busySending || busyStopping || receiptSending);

  const paneOnline = typeof pane !== "undefined" && !pane.primaryMain ? backendConnected(backend) : getConnected();
  const paneCatalog = fixedThread
    ? readModelCatalogForInstance(instanceId)
    : { models, defaults: modelDefaults, loadedAt: modelsLoadedAt, retryAt: 0, error: modelLoadError, promise: modelsPromise };
  // 跨后端/跨实例侧边面板打开且已确认实例归属后，按本实例上下文静默拉取或后台 SWR 刷新模型目录（不覆盖主面板目录）：
  // - 历史 Claude 侧边面板无缓存时保持只读（避免每 60s 反复发送必返 catalogComplete:false 的无效请求，留待点开菜单时传 includeAvailable:true）；
  // - 已有缓存且需后台核对/过期时（含 Claude），带 includeAvailable:true 与 background:true 后台刷新，绝不污染错误提示。
  const sideInstanceConfirmed = !id || threadInstanceConfirmed(id, backend, t);
  const sideStaleCatalog =
    paneCatalog.loadedAt > 0 && (paneCatalog.needsRevalidate === true || catalogNeedsRefresh({ loadedAt: paneCatalog.loadedAt }));
  const sideNeedsCatalog = sideStaleCatalog || (!paneCatalog.loadedAt && backend !== "claude");
  const shouldLoadSideCatalog = Boolean(
    fixedThread &&
      paneOnline &&
      sessionTypeEnabled &&
      sideInstanceConfirmed &&
      sideNeedsCatalog &&
      !paneCatalog.promise &&
      Date.now() >= (paneCatalog.retryAt || 0) &&
      instanceId,
  );

  // applyComposerSnapshot 触发 inlineStagedImages 时会同步置位 attachments.isLoading()；
  // 纯推导阶段提前合入该条件，确保当帧 blockedBy 严格保持 "images-loading"。
  const attachmentsLoading = attachments.isLoading() || (!inputAttachmentsDisabled && canAutoInlineStagedImages);
  const compactionBlockedState = compactionSendReason
    ? compaction?.deviceId && compaction.deviceId !== session?.device?.id
      ? "compaction-scope"
      : compaction?.state === "unknown"
        ? "compaction-unknown"
        : compaction?.state === "pending" && !compaction.acknowledged && !compaction.nativeConfirmed
          ? "compaction-pending"
          : "compaction-unsupported"
    : "";
  // 历史会话已保存当前模型时可直接续发；没有完整目录也不能强制用户先打开模型选择器。
  const claudeModelsReady =
    backend !== "claude" ||
    Boolean(typeof paneCatalog === "object" && paneCatalog ? paneCatalog.loadedAt : modelsLoadedAt) ||
    Boolean(t?.model || (!fixedThread && currentThreadDisplay()?.model));
  const supportsQueueNow =
    backend === "claude" ? Boolean(claudeNativeQ) : typeof t?.capabilities?.queue === "boolean" ? t.capabilities.queue : true;
  // ARCH-003 单源收口：发送按钮禁用态（blockedBy）统一交由 core/action-guards.js::resolveComposerBlockedState 裁决，
  // 消除输入区视图层禁用态与 canSendMainComposerMessage() / sendSessionMessage() 之间的语义分裂。
  const rawBlockedGuardSnapshot = {
    thread: t,
    threadId: id || null,
    connected: Boolean(typeof paneOnline === "boolean" ? paneOnline : getConnected()),
    instanceEnabled: sessionTypeEnabled,
    readOnly: Boolean(readOnly),
    closed: Boolean(closed),
    ownedElsewhere: Boolean(ownedElsewhere),
    deleting: Boolean(deleting),
    creating: Boolean(creating),
    hasThread: Boolean(!creating && id && t?.id === id),
    backend,
    running: Boolean(active),
    compacting: Boolean(compacting || compactingActive),
    busySending: Boolean(busySending),
    busyStopping: Boolean(busyStopping),
    pendingReceipt: Boolean(hasPendingReceipt),
    quotaLimited: Boolean(t?.quotaLimited),
    // goalReason 已由 sendController.goalComposerReason({ submitting: true }) 完整经 canStartGoal 校验；
    // 通过 goalBlocked 透传避免局部未传 supportsGoal 时产生二次冲突。
    goalMode: false,
    scheduling: Boolean(scheduling),
    scheduledAtMs: null,
    editingMessage: Boolean(editingMsg),
    editingQueued: Boolean(editingQueued),
    editingQueuedLoading: Boolean(editingQueued?.state === "starting" || editingQueued?.hydrating),
    hasDraft: Boolean(typeof hasSendableInput === "boolean" ? hasSendableInput : effectivePrompt || hasAttachments),
    hasQuoteGoalConflict: Boolean(typeof activeQuoteConflict === "string" && activeQuoteConflict),
    claudeModelsReady,
    supportsQueue: supportsQueueNow,
    supportsScheduled: Boolean(scheduling) || session?.capabilities?.scheduledMessages === true,
    supportsSendMode: session?.capabilities?.sessionSendMode === true,
    attachmentsLoading: Boolean(attachmentsLoading),
    permissionsSaving: permissionsBtn?.dataset?.saving === "true",
    fastSaving: Boolean(sendController.isFastWriting()),
  };
  const blockedGuardSnapshot = actionGuards.buildComposerGuardSnapshot(rawBlockedGuardSnapshot);
  const blockedState = actionGuards.resolveComposerBlockedState(blockedGuardSnapshot, {
    action,
    compactionBlockedState,
    unsupportedImages: Boolean(unsupportedImages),
    unsupportedFiles: Boolean(unsupportedFiles),
    unsupportedProjectless: Boolean(unsupportedProjectless),
    goalBlocked: Boolean(goalReason),
    allowQueuedEditSubmit: Boolean(editingQueued && editingQueued.state !== "starting" && !editingQueued.hydrating),
  });
  const blockedBy = blockedState.blockedBy;

  if (blockedBy === "quotes-conflict") sendTitle = typeof activeQuoteConflict === "string" ? activeQuoteConflict : "";
  else if (blockedBy === "offline") sendTitle = "连接中断，恢复连接后可发送";
  else if (blockedBy === "delete") sendTitle = "此会话正在删除或待核对删除结果，可在侧栏菜单核对";
  else if (blockedBy === "quota-limited" && blockedState.guard?.reason) sendTitle = blockedState.guard.reason;

  const promptDisabled =
    !sessionTypeEnabled ||
    (typeof promptReadOnly === "boolean" ? promptReadOnly : readOnly) ||
    closed ||
    deleting ||
    !!editingMsg ||
    (editing && (busySending || hasPendingReceipt)) ||
    editingQueued?.state === "starting" ||
    !!editingQueued?.hydrating ||
    (!creating && !id);

  // 用户要求主会话和侧边队列编辑时仍可选择后续模型；执行中选择不写进排队消息，后续新发送才应用。
  const modelBtnDisabled =
    !sessionTypeEnabled ||
    readOnly ||
    closed ||
    deleting ||
    (editing && (busySending || busyStopping || hasPendingReceipt || !(typeof paneOnline === "boolean" ? paneOnline : getConnected())));
  const backendSelectDisabled = !creating || readOnly || busySending || busyStopping || hasPendingReceipt;

  // 用户要求当前会话存在后台任务时，编辑区内所有提示文字（只读、压缩、目标及各实例运行/空闲提示）统一加上“后台任务执行中，”前缀。
  // 删除锁定（含待核对删除结果）时在禁用态输入框直接说明原因与侧栏核对入口，避免无横幅时看似莫名锁死。
  // OPT-010 + OPT-003：仅侧边面板（capabilities.fixedThread === true）使用侧边空闲占位并随当前发送快捷键动态生成
  // （触屏端不拼桌面快捷键）；主面板保留各实例独立空闲文案，防止覆盖 Claude 主会话占位；执行中按有效发送方式区分引导/受限降级/排队。
  const promptPlaceholder = withBackgroundTaskPlaceholder(
    (() => {
      const sideIdlePlaceholder =
        capabilities?.fixedThread === true
          ? capabilities?.dynamicSidePlaceholder === true && typeof shortcutLabels !== "undefined"
            ? touchOnly
              ? shortcutLabels.touchSidePlaceholder
              : shortcutLabels.sidePlaceholder
            : capabilities?.promptPlaceholder || ""
          : "";
      const modeState = typeof effectiveSendMode !== "undefined" ? effectiveSendMode : null;
      const runningPlaceholder =
        modeState?.effective === "steer"
          ? "继续输入，发送后将直接引导当前任务…"
          : modeState?.restricted
            ? `${modeState.restrictedReason}…`
            : "";
      return typeof deleting === "boolean" && deleting
        ? "此会话正在删除或待核对删除结果，可在侧栏菜单核对…"
        : (typeof promptReadOnly === "boolean" ? promptReadOnly : readOnly)
          ? threadReadOnlyMessage(t)
          : !(typeof paneOnline === "boolean" ? paneOnline : getConnected())
            ? "连接已中断，可继续编辑草稿，恢复连接后发送…"
            : compacting && !editing && !goalMode
              ? queueOnly
                ? "继续输入，发送后会排队等待压缩完成…"
                : "可继续编辑草稿，压缩期间暂不能发送…"
              : goalMode && goalAllowed
                ? goalComposerPlaceholder
                : backend === "claude"
                  ? active
                    ? claudeNativeQ
                      ? runningPlaceholder ||
                        (t?.capabilities?.remoteQueue === true ? "继续输入，消息会排队等待发送…" : "继续输入，消息会进入 Claude 原生队列…")
                      : "Claude 正在执行，可停止后发送新消息…"
                    : sideIdlePlaceholder || "给 Claude 发送消息…"
                  : backend === "antigravity"
                    ? active
                      ? runningPlaceholder || "继续输入，消息会排队等待发送…"
                      : capabilities?.fixedThread === true && sideIdlePlaceholder
                        ? sideIdlePlaceholder
                        : "给 Antigravity 发送消息，输入 / 选择命令…"
                    : active
                      ? runningPlaceholder ||
                        (t?.serviceSide === true ? "继续输入，消息会排队等待当前任务完成…" : "补充要求，会使用原生消息队列…")
                      : sideIdlePlaceholder || capabilities?.promptPlaceholder || "给 Codex 发送消息，输入 / 选择命令或 Skill…";
    })(),
    bgTasks,
  );

  const modelId = effectiveModelId();
  const matchedModel = modelForId(modelId, { backend, modelsList: paneCatalog.models });
  const effort = effectiveEffort();
  const modelName = matchedModel?.displayName || modelId || (paneCatalog.promise || (id && !t) ? "正在读取模型…" : "模型信息暂不可用");
  const modelChange = !fixedThread ? claudePendingSetting("model") : null;
  const effortChange = !fixedThread ? claudePendingSetting("effort") : null;
  const nativeChange = (!state.selectedModel && modelChange) || (!state.selectedEffort && effortChange);
  const nativeChangeState = nativeChange
    ? nativeChange.state === "confirmation"
      ? "待确认"
      : nativeChange.state === "confirming"
        ? "确认中"
        : "待生效"
    : "";
  const effortText = formatReasoningEffortLabel(effort);
  const modelViewSig = JSON.stringify([modelName, effortText, nativeChangeState]);
  const modelTitle =
    (paneCatalog.error || `模型：${modelName}${effortText ? ` · 思考深度：${effortText}` : ""}`) +
    (nativeChangeState ? ` · ${nativeChangeState}，原生确认后生效` : "");

  const keepReadOnlyTips = !ownedElsewhere && !expired && !closed;
  const keepDraftFocus = !(typeof promptReadOnly === "boolean" ? promptReadOnly : readOnly);
  const readOnlyOverlayOptions = {
    keepContextUsage: keepReadOnlyTips,
    keepClaudeUsage: keepReadOnlyTips,
    keepApprovalComposerFocus: keepDraftFocus,
    // 硬离线继续编辑草稿期间（!promptReadOnly && !quotesBarDisabled）保留引用预览与划词工具条，
    // 避免后台 15s 连接探测或 WS 退避重连反复强杀用户正在阅读的离线引用预览。
    keepQuoteOverlays: keepDraftFocus && !quotesBarDisabled,
    // 硬离线继续编辑草稿期间保留离线 @ 文件提及菜单，避免后台重连探测误关。
    keepFileMention: keepDraftFocus && !promptDisabled && !editingMsg,
  };

  return {
    id,
    t,
    backend,
    instanceId,
    readOnly,
    paneOnline,
    effectivePrompt,
    editingQueuedState: editingQueued?.state || "",
    attachmentNoteText,
    attachmentNoteHidden,
    inputAttachmentsDisabled,
    quotesBarDisabled,
    canAutoInlineStagedImages,
    sendingLabel,
    action,
    sendLoading,
    sendIconKind,
    sendAriaLabel,
    sendTitle,
    sendAriaBusy,
    shouldLoadSideCatalog,
    sideStaleCatalog,
    blockedBy,
    activeQuoteConflict,
    sendDisabled: blockedBy !== "ready",
    promptDisabled,
    modelBtnDisabled,
    backendSelectDisabled,
    promptPlaceholder,
    modelName,
    effortText,
    nativeChangeState,
    modelViewSig,
    modelTitle,
    readOnlyOverlayOptions,
  };
}

// 阶段 2：将视图快照统一投影到 DOM、原地更新 state.blockedBy / quoteConflictReason 并执行后置同步。
function applyComposerSnapshot(ctx, snap) {
  const {
    pane,
    capabilities,
    fixedThread,
    refs,
    state,
    attachments,
    getOwnerScope,
    syncQuotesBar,
    syncApprovalDockState,
    tryTransferFocus,
    sendController,
    auxController,
    menuController,
  } = ctx;
  const { attachmentNote, sendStatus, sendBtn, prompt, modelBtn, backendSelect, contextInfoBtn, skillMenu } = refs;

  attachmentNote.textContent = snap.attachmentNoteText;
  attachmentNote.hidden = snap.attachmentNoteHidden;

  attachments.setDisabled(snap.inputAttachmentsDisabled);
  syncQuotesBar(snap.quotesBarDisabled);
  menuController.syncAddMenuOptions();

  // 用户要求从其他实例切换到 Claude/Antigravity 时仍能正常发送图片；先同步附件禁用态，再自动把暂存原图转为内联图。
  if (snap.canAutoInlineStagedImages) {
    void attachments.inlineStagedImages({ silentStart: true });
  }

  if (sendStatus.textContent !== snap.sendingLabel) sendStatus.textContent = snap.sendingLabel;

  sendBtn.dataset.queuedEditState = snap.editingQueuedState;
  if (
    sendBtn.dataset.action !== snap.action ||
    sendBtn.dataset.loading !== String(snap.sendLoading) ||
    sendBtn.dataset.sendIcon !== snap.sendIconKind
  ) {
    sendBtn.dataset.action = snap.action;
    sendBtn.dataset.loading = String(snap.sendLoading);
    sendBtn.dataset.sendIcon = snap.sendIconKind;
    // 用户要求编辑区发送中状态同步采用方案 B 星轨彗星（sessionActive），替代旧 CSS 边框转圈；
    // 可引导态采用与队列行一致的 steer 图标，其余发送态采用 arrowUp。
    const indicator = snap.sendLoading ? icon("sessionActive") : icon(snap.sendIconKind);
    if (snap.sendLoading) indicator.classList.add("send-sending-icon");
    indicator.setAttribute("aria-hidden", "true");
    sendBtn.replaceChildren(indicator);
  }
  sendBtn.setAttribute("aria-label", snap.sendAriaLabel);
  sendBtn.title = snap.sendTitle;
  sendBtn.setAttribute("aria-busy", snap.sendAriaBusy);

  if (snap.shouldLoadSideCatalog) {
    void loadModels(false, {
      syncFromComposer: true,
      background: snap.sideStaleCatalog,
      ...(snap.sideStaleCatalog && snap.backend === "claude" ? { includeAvailable: true, allowStaleCache: true } : {}),
      context: { backend: snap.backend, instanceId: snap.instanceId, threadId: snap.id || undefined },
    }).catch(() => {});
  }

  // 同步保存当前禁用态与引用冲突文案，供 handlePromptKeydown 区分静默锁定态、引用冲突阻断态与前置校验提示态。
  if (typeof state === "object" && state) {
    state.blockedBy = snap.blockedBy;
    state.quoteConflictReason = typeof snap.activeQuoteConflict === "string" ? snap.activeQuoteConflict : "";
  }
  sendBtn.disabled = snap.sendDisabled;
  // 悬停/聚焦 sendBtn 期间由 tooltip.js 接管 title：状态变化须同步调用 update，
  // 既实时刷新浮层文案，也防止 DOM 重新挂回原生 title 导致双重气泡重叠。
  if (typeof composerTooltips !== "undefined") composerTooltips?.update?.(sendBtn, sendBtn.title);

  if (capabilities?.recordDiagnostics === true) {
    const diagnosticState = JSON.stringify([
      getOwnerScope(),
      snap.id || null,
      snap.blockedBy,
      getPageLeaving(),
      typeof snap.paneOnline === "boolean" ? snap.paneOnline : getConnected(),
      stream?.readyState,
    ]);
    if (diagnosticState !== composerDiagnosticState) {
      setComposerDiagnosticState(diagnosticState);
      recordRuntimeDiagnostic("composer.state", {
        blockedBy: snap.blockedBy,
        draftChars: snap.effectivePrompt.length,
        attachmentCount: attachments.snapshot().length,
      });
    }
  }

  prompt.disabled = snap.promptDisabled;
  getPromptPmView(prompt)?.syncEditable?.();

  modelBtn.disabled = snap.modelBtnDisabled;
  if (backendSelect) {
    backendSelect.disabled = snap.backendSelectDisabled;
  }

  prompt.placeholder = snap.promptPlaceholder;

  // 展示内容未变时不重建 modelBtn 子节点，避免流式 updateComposer 期间无谓重建 DOM 及干扰悬停提示。
  if (modelBtn.dataset?.modelViewSig !== snap.modelViewSig) {
    if (modelBtn.dataset) modelBtn.dataset.modelViewSig = snap.modelViewSig;
    modelBtn.replaceChildren(element("span", "model-name", snap.modelName));
    if (snap.effortText) modelBtn.append(document.createTextNode(" "), element("span", "model-effort", snap.effortText));
    if (snap.nativeChangeState)
      modelBtn.append(document.createTextNode(" "), element("span", "model-effort muted", snap.nativeChangeState));
  }
  if (modelBtn.dataset?.modelTitle !== snap.modelTitle) {
    if (modelBtn.dataset) modelBtn.dataset.modelTitle = snap.modelTitle;
    modelBtn.title = snap.modelTitle;
    if (typeof composerTooltips !== "undefined") composerTooltips?.update?.(modelBtn, snap.modelTitle);
  }

  sendController.updateOptimizationButton();
  updateContextUsageFor(contextInfoBtn, snap.t?.tokenUsage || (!fixedThread ? currentThreadDisplay()?.tokenUsage || null : null));
  if (!skillMenu.hidden) menuController.renderSkillMenu("", { reason: "passive" });
  // 宽限期内 connected === true 保持所有浮层与弹窗不中断；
  // 一旦超过宽限期进入真正硬离线（!connected）或业务只读（promptReadOnly），统一收起联机浮层避免残留无法点击的僵尸菜单；
  // 仅硬离线（!promptReadOnly）时保留 approval-composer-focus，防止审批卡片存在时每敲一字被踢焦收键盘。
  if (snap.readOnly) {
    menuController.closeOwnedOverlays("owner-readonly", snap.readOnlyOverlayOptions);
  }
  menuController.refitMenus();
  auxController.renderPendingArea();
  auxController.renderApprovals();
  syncApprovalDockState();
  auxController.syncMetricsPolling();

  pane.callbacks?.onAfterComposerUpdate?.({ pane, refs, state });
  pane.syncTabState();
  tryTransferFocus();
}

export function createComposerViewUpdater(ctx) {
  let updatingComposer = false;
  let pendingComposerUpdate = null;
  let inComposerPass = false;

  function runUpdateSessionComposerPassBody(options = {}) {
    if (ctx.isDisposed()) return;
    const prepared = prepareComposerPass(ctx, options);
    const snapshot = deriveComposerSnapshot(ctx, prepared);
    applyComposerSnapshot(ctx, snapshot);
  }

  function runUpdateSessionComposerPass(options = {}) {
    inComposerPass = true;
    try {
      return runUpdateSessionComposerPassBody(options);
    } finally {
      inComposerPass = false;
    }
  }

  function updateSessionComposer({ followEnd = false } = {}) {
    if (ctx.isDisposed()) return;
    if (updatingComposer) {
      pendingComposerUpdate = { followEnd: Boolean(pendingComposerUpdate?.followEnd || followEnd) };
      return;
    }
    updatingComposer = true;
    try {
      do {
        const passFollowEnd = pendingComposerUpdate ? Boolean(pendingComposerUpdate.followEnd || followEnd) : followEnd;
        pendingComposerUpdate = null;
        followEnd = false;
        runUpdateSessionComposerPass({ followEnd: passFollowEnd });
      } while (!ctx.isDisposed() && pendingComposerUpdate);
    } finally {
      updatingComposer = false;
      pendingComposerUpdate = null;
    }
  }

  return {
    updateSessionComposer,
    isInComposerPass: () => inComposerPass,
  };
}
