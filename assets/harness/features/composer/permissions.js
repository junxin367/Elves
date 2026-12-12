// 输入区权限选择：按实例读取可用权限模式、更新权限控件并提交修改；权限目录与每个会话、新建草稿的选择记录在 options-state.js。

import { configurePermissionPopup, permissionLabel, permissionModeKnown, permissionOptions } from "../../permissions.js";
import { notice } from "../../ui/notice.js";
import { setSelectOptions } from "../../ui/select.js";
import { mutate, updateComposer } from "../../core/actions.js";
import { getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { getBusy, getConnected, session, getStopping } from "../../core/state.js";
import { api, operationErrorState } from "../api.js";
import { draftKey, snapshotDraft, storeDraft } from "./drafts.js";
import {
  codexCreationDefaults,
  newAntigravityPermissionMode,
  newClaudePermissionMode,
  newCodexPermissionMode,
  rememberNewChatSettings,
  syncCodexCreationDefaults,
} from "./new-chat-settings.js";
import {
  draftPermissionBackends,
  draftPermissionChoices,
  instancePermissionCatalogs,
  instancePermissionReads,
  permissionSelections,
  permissionWrites,
  rememberInstancePermissionCatalog,
  rememberPermissionSelection,
} from "./options-state.js";
import { pending } from "../conversation/pending-state.js";
import { captureReceiptOwner, receiptNotice } from "../conversation/receipt-context.js";
import { editingMessage } from "../messages/message-edit.js";
import { editingQueuedMessage } from "../queue/state.js";
import { activeBackend, isActiveThread, isAntigravity, isClaude, privateInputScope, threadReadOnly } from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { relatedSessionView } from "../session/related-state.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { threadDeletionLocked } from "../sidebar/deletion-state.js";

export async function loadInstancePermissionCatalog(id) {
  if (!id || (!id.startsWith("claude:") && !id.startsWith("antigravity:"))) return;
  const expectedBackend = id.startsWith("antigravity:") ? "antigravity" : "claude";
  const scope = privateInputScope(session);
  const pending = instancePermissionReads.get(id);
  if (pending?.scope === scope) return pending;
  const cached = instancePermissionCatalogs.get(id);
  // 与 permissions.rs 的 CLI 帮助缓存保持同样的 60 秒上限；授权变化及读取错误不能复用旧能力。
  if (cached?.scope === scope && !cached.error && Date.now() - cached.loadedAt < 60000) return cached;
  // 切换至其他实例时中止已失效实例的在途权限目录查询，释放 HTTP/1.1 连接槽位。
  for (const [otherId, otherOp] of [...instancePermissionReads.entries()]) {
    if (otherId !== id) {
      otherOp.controller?.abort();
      instancePermissionReads.delete(otherId);
    }
  }
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const operation = api("/api/settings/permissions", { instanceId: id }, undefined, controller?.signal)
    .then(result => {
      if (controller?.signal?.aborted || scope !== privateInputScope(session)) return;
      if (
        result?.instanceId !== id ||
        result.backend !== expectedBackend ||
        !Array.isArray(result.supportedModes) ||
        result.supportedModes.some(mode => typeof mode !== "string") ||
        !result.settings ||
        typeof result.settings !== "object" ||
        Array.isArray(result.settings)
      )
        throw new Error("实例权限读取结果不匹配，请重新读取。");
      rememberInstancePermissionCatalog(id, result);
    })
    .catch(error => {
      if (controller?.signal?.aborted || error?.name === "AbortError") return;
      if (scope === privateInputScope(session)) {
        instancePermissionCatalogs.set(id, { scope, modes: [], defaultMode: "", error: error.message });
        notice(error.message, true);
      }
    })
    .finally(() => {
      if (instancePermissionReads.get(id) === operation) instancePermissionReads.delete(id);
      if (scope === privateInputScope(session) && activeInstanceId() === id) updateComposerPermissions();
    });
  operation.scope = scope;
  operation.controller = controller;
  instancePermissionReads.set(id, operation);
  await operation;
}
export function updateComposerPermissions() {
  const control = getMainPaneRef("permissionsBtn");
  if (!control) return;
  const display = currentThreadDisplay();
  // 用户要求侧边继承创建时的主会话权限且不显示权限按钮；加载中也按关联视图隐藏，避免短暂闪出入口。
  if (
    !readMainSessionState().creating &&
    (relatedSessionView?.kind === "side" || display?.viewKind === "side" || display?.serviceSide === true)
  ) {
    control.hidden = true;
    control.disabled = true;
    control.dataset.saving = "false";
    return;
  }
  if (!readMainSessionState().creating && display?.permissionMode)
    rememberPermissionSelection(readMainSessionState().selectedId, display.permissionMode, display.permissionRevision || 0);
  const saved = permissionSelections.get(readMainSessionState().selectedId);
  const antigravity = isAntigravity();
  const codex = !isClaude() && !antigravity;
  const nativeDefaultsEnabled = codex && readMainSessionState().creating && session?.capabilities?.codexSessionDefaults === true;
  if (nativeDefaultsEnabled) syncCodexCreationDefaults();
  const rawDraftChoice = readMainSessionState().creating ? draftPermissionChoices.get(draftKey()) : undefined;
  const rawDraftBackend =
    readMainSessionState().creating && typeof draftPermissionBackends !== "undefined" ? draftPermissionBackends.get(draftKey()) : "";
  const draftChoice =
    typeof rawDraftChoice === "string" &&
    (!rawDraftBackend || rawDraftBackend === activeBackend()) &&
    permissionModeKnown(activeBackend(), rawDraftChoice)
      ? rawDraftChoice
      : undefined;
  const choice = readMainSessionState().creating
    ? (draftChoice ??
      (nativeDefaultsEnabled
        ? newCodexPermissionMode()
        : antigravity
          ? newAntigravityPermissionMode()
          : !codex
            ? newClaudePermissionMode()
            : undefined))
    : saved?.scope === privateInputScope(session)
      ? saved.mode
      : display?.permissionMode;
  const mode = choice || (readMainSessionState().creating && !nativeDefaultsEnabled && !antigravity ? "configured" : "");
  const catalogRecord = instancePermissionCatalogs.get(activeInstanceId());
  const catalog = catalogRecord?.scope === privateInputScope(session) ? catalogRecord : null;
  // 用户要求 Claude 与 Antigravity 新建均沿用当前实例记住的权限；没有记住选择时继承实例默认权限设置。
  const effectiveMode = antigravity
    ? choice || (!readMainSessionState().creating && display?.permissionMode) || catalog?.defaultMode || "default"
    : !codex && (!mode || mode === "configured")
      ? (!readMainSessionState().creating && display?.nativeSettings?.permissionMode) || catalog?.defaultMode || ""
      : mode;
  control.dataset.permissionBackend = activeBackend();
  configurePermissionPopup(control, activeBackend());
  if (
    (isClaude() || antigravity) &&
    !catalog &&
    getConnected() &&
    session?.capabilities?.sessionPermissions === true &&
    sessionInstanceEnabled(activeInstanceId())
  )
    void loadInstancePermissionCatalog(activeInstanceId());
  let supported = codex
    ? nativeDefaultsEnabled
      ? codexCreationDefaults()?.permissionModes || null
      : null
    : antigravity
      ? !readMainSessionState().creating && Array.isArray(display?.permissionModes) && display.permissionModes.length
        ? display.permissionModes
        : null
      : catalog?.modes || [];
  if (isClaude() && !readMainSessionState().creating && supported) {
    // 共享 CLI 只能切换原生已开放的模式；启动参数或实例全局配置均未允许时不能由网页补开。
    const runtimeModes = Array.isArray(display?.permissionModes) ? display.permissionModes : ["default", "manual", "acceptEdits", "plan"];
    // 用户要求实例全局已将默认权限设为 bypassPermissions 时，视为该实例已明确允许绕过权限；
    // 这样已有会话也能显示该选项，后端会用同一实例配置再次校验，不能只靠前端放开。
    const instanceAllowsBypass = catalog?.defaultMode === "bypassPermissions";
    supported = supported.filter(
      mode =>
        runtimeModes.includes(mode) ||
        (instanceAllowsBypass && mode === "bypassPermissions") ||
        (["default", "manual"].includes(mode) && runtimeModes.some(value => ["default", "manual"].includes(value))),
    );
  }
  const options = permissionOptions(activeBackend(), supported);
  // 旧只读 Codex 仍按原权限执行；Claude 的 manual/default 只选中同一项，Antigravity 默认回退 default。
  const displayMode = codex
    ? mode === "read-only"
      ? "auto"
      : mode || (nativeDefaultsEnabled ? "" : "configured")
    : antigravity
      ? options.find(option => option.value === effectiveMode)?.value || "default"
      : options.find(
          option =>
            option.value === effectiveMode ||
            (["default", "manual"].includes(effectiveMode) && ["default", "manual"].includes(option.value)),
        )?.value || "";
  const signature = JSON.stringify([activeBackend(), displayMode, options]);
  if (control.dataset.permissionSignature !== signature) {
    control.dataset.permissionSignature = signature;
    setSelectOptions(control, options, displayMode);
  }
  control.dataset.permissionMode = displayMode;
  control.dataset.explicitPermission = String(readMainSessionState().creating && !!draftChoice);
  const saving = permissionWrites.get(readMainSessionState().selectedId)?.scope === privateInputScope(session);
  control.dataset.saving = String(saving);
  control.setAttribute("aria-busy", String(saving));
  control.hidden = session?.capabilities?.sessionPermissions !== true;
  const waiting = isActiveThread(),
    queued = (display?.queuedMessages || []).length > 0;
  control.disabled =
    !sessionInstanceEnabled(activeInstanceId()) ||
    threadReadOnly() ||
    !getConnected() ||
    getBusy() ||
    getStopping() ||
    !!pending ||
    !!editingMessage ||
    !!editingQueuedMessage ||
    threadDeletionLocked() ||
    saving ||
    (!readMainSessionState().creating && !readMainSessionState().selectedId);
  const label =
    nativeDefaultsEnabled && !mode
      ? "权限"
      : permissionLabel(activeBackend(), codex ? choice : effectiveMode, readMainSessionState().creating);
  // 用户要求切换不能影响正常会话：选中值与 CLI 实际权限分别展示，待生效不冒充已切换，也不锁住发送。
  const permissionRecord = display?.nativeSettings?.changes?.permissionMode;
  const permissionChange = permissionRecord?.requested === mode ? permissionRecord : null;
  const nativePermission = display?.nativeSettings?.permissionMode;
  const desiredPermission = mode === "configured" ? catalog?.defaultMode : effectiveMode;
  const samePermission =
    nativePermission === desiredPermission ||
    (["default", "manual"].includes(nativePermission) && ["default", "manual"].includes(desiredPermission));
  // 用户要求未主动切换时不显示待生效；只有对应切换仍在等待且原生值尚未达到目标才说明。
  const permissionPending = isClaude() && !readMainSessionState().creating && permissionChange?.state === "pending" && !samePermission;
  const selectedLabel = permissionLabel(activeBackend(), mode || effectiveMode, readMainSessionState().creating);
  // 精简待生效提示，保留所选权限、当前权限、实际原因及不打断任务的边界。
  const pendingDescription = `已选“${selectedLabel}”，待生效；${
    nativePermission ? `当前“${permissionLabel(activeBackend(), nativePermission, false)}”` : "当前权限未知"
  }。${permissionChange?.reason || "原生允许时自动应用，不中断任务。"}`;
  control.dataset.permissionPending = String(permissionPending);
  if (permissionPending) control.popupNote = pendingDescription;
  control.setAttribute("aria-label", permissionPending ? `选择会话权限，已选${selectedLabel}，待生效` : `选择会话权限，当前为${label}`);
  control.title = saving
    ? "正在保存会话权限"
    : permissionPending
      ? pendingDescription
      : queued
        ? `当前权限：${label}；已有待发消息按原选择执行，仅后续新轮次使用新选择`
        : waiting
          ? codex
            ? `当前权限：${label}；仅后续新轮次生效`
            : antigravity
              ? `当前权限：${label}；通过 ACP 实时应用`
              : `当前权限：${label}；原生允许时切换，无法安全切换时保存待生效，不中断当前任务`
          : nativeDefaultsEnabled && !mode
            ? "正在读取 Codex 服务默认权限"
            : isClaude() && catalog?.error
              ? `实例权限读取失败：${catalog.error}；点击重新读取`
              : isClaude() && !supported.length
                ? "暂无法确认该 Claude CLI 支持的权限模式，点击重新读取"
                : antigravity
                  ? `当前权限：${label}；通过官方 ACP 协议切换`
                  : `当前权限：${label}；仅此会话的后续新轮次生效`;
}
export async function changeComposerPermissions() {
  const control = getMainPaneRef("permissionsBtn");
  if (!control || control.hidden || control.disabled) return;
  const mode = control.value;
  if (readMainSessionState().creating) {
    storeDraft(draftKey(), { ...snapshotDraft(), permissionMode: mode, permissionBackend: activeBackend() });
    // 用户要求两类实例都记住新建选择；按远程授权及实例保存，不修改原生全局配置。
    rememberNewChatSettings({ permissionMode: mode });
    updateComposerPermissions();
    return;
  }
  const id = readMainSessionState().selectedId,
    instanceId = activeInstanceId(),
    scope = privateInputScope(session);
  const owner = captureReceiptOwner({ threadId: id });
  if (!id || permissionWrites.has(id)) return;
  const writing = { scope, mode };
  let finishPermissionWrite,
    saved = false;
  writing.completion = new Promise(resolve => {
    finishPermissionWrite = resolve;
  });
  permissionWrites.set(id, writing);
  updateComposer();
  try {
    // 权限保存断线时保留原回执并阻止后续发送，避免界面仍显示旧权限却按新权限执行。
    const result = await mutate("setPermissions", { threadId: id, instanceId, permissionMode: mode }, { reliable: true });
    if (scope !== privateInputScope(session)) return;
    if (result?.threadId !== id || result.permissionMode !== mode || result.instanceId !== instanceId)
      throw new Error("会话权限保存结果尚未确认，请重新读取会话后核对。");
    rememberPermissionSelection(id, mode, result.permissionRevision || 0);
    saved = true;
    receiptNotice(
      owner,
      result.appliesTo === "immediate"
        ? "会话权限已生效。"
        : result.permissionPending === true
          ? "权限选择已保存，等待原生可安全切换时生效；当前会话可继续使用。"
          : "已保存，仅本会话的后续新轮次使用所选权限。",
    );
  } catch (error) {
    if (scope === privateInputScope(session) && (!error.pendingFeedback || operationErrorState(error) === "failed"))
      receiptNotice(owner, error.message, true);
  } finally {
    if (permissionWrites.get(id) === writing) permissionWrites.delete(id);
    finishPermissionWrite(saved);
    if (scope === privateInputScope(session) && readMainSessionState().selectedId === id) updateComposer();
  }
}
