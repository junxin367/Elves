// ARCH-005 对象能力描述器与首批生产消费点纯原生 ESM 单元测试（零 VM / 零 harness-source / 零 CSS 读取）。
import assert from "node:assert/strict";
import test from "node:test";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { createPopupMock, mockModules } from "./harness-ui-state/modules.mjs";
import {
  DEFAULT_TOOL_OUTPUT_INLINE_CHARS,
  WORKSPACE_ANDROID_MAX_BROWSER_BYTES,
  WORKSPACE_LARGE_BINARY_MAX_PREVIEW_BYTES,
  WORKSPACE_PDF_MAX_PREVIEW_BYTES,
  buildCopyPathMenuItem,
  buildMessageMenuDescriptors,
  buildTaskActionDescriptors,
  buildWorkspaceTargetMenuDescriptors,
  describeMessageObject,
  describeTaskObject,
  describeToolOutputPipeline,
  describeWorkspaceTarget,
  inferWorkspaceTargetFallbackCapabilities,
  isDeferredToolOutputStub,
  resolveMessageSentAtMs,
} from "../assets/harness/core/object-capabilities.js";
import { createPendingBackListener } from "../assets/harness/core/lazy-page.js";
import {
  clampPromptOptimizationFileMentions,
  clampPromptOptimizationInlineQuotes,
  clampPromptOptimizationOffsetItem,
  clampPromptOptimizationSkills,
} from "../assets/harness/features/composer/prompt-optimization-state.js";

// ---------------------------------------------------------------------------
// 1. 文件 / 目录 / 变更对象能力描述器
// ---------------------------------------------------------------------------

test("describeWorkspaceTarget: 文件/目录/变更在不同环境（桌面/WSL/远程/Android/只读）下的完整能力矩阵", () => {
  // 1a. 本地桌面可写代码文件
  const desktopCode = describeWorkspaceTarget(
    {
      kind: "file",
      path: "src/app.ts",
      fullPath: "E:\\repo\\src\\app.ts",
      relativePath: "src/app.ts",
      size: 2048,
    },
    {
      isDesktop: true,
      readOnly: false,
      showIndependentWindow: true,
      canOpenIndependentWindow: true,
      canQuote: true,
    },
  );
  assert.equal(desktopCode.kind, "file");
  assert.equal(desktopCode.targetKind, "file");
  assert.equal(desktopCode.isWsl, false);
  assert.equal(desktopCode.canOpen, true);
  assert.equal(desktopCode.canOpenChange, false);
  assert.equal(desktopCode.canOpenIndependentWindow, true);
  assert.equal(desktopCode.canOpenBrowser, false);
  assert.equal(desktopCode.canQuote, true);
  assert.equal(desktopCode.canCopyPath, true);
  assert.equal(desktopCode.canCopyRelativePath, true);
  assert.equal(desktopCode.canOpenInExternal, true);
  assert.equal(desktopCode.canRevealInExplorer, true);
  assert.equal(desktopCode.canDelete, false);
  assert.ok(desktopCode.disabledReasons.openBrowser);
  assert.ok(desktopCode.disabledReasons.delete);

  // 1b. WSL UNC HTML 文件（自动识别 isWsl，桌面可浏览器打开，只读态禁浏览器打开/禁引用/禁删除）
  const wslHtmlWritable = describeWorkspaceTarget(
    {
      kind: "file",
      path: "docs/index.html",
      fullPath: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo\\docs\\index.html",
      relativePath: "docs/index.html",
      size: 1024,
    },
    {
      isDesktop: true,
      readOnly: false,
      canQuote: true,
      supportsDelete: true,
    },
  );
  assert.equal(wslHtmlWritable.isWsl, true);
  assert.equal(wslHtmlWritable.canOpenBrowser, true);
  assert.equal(wslHtmlWritable.canQuote, true);
  assert.equal(wslHtmlWritable.canDelete, true);

  const wslHtmlReadOnly = describeWorkspaceTarget(
    {
      kind: "file",
      path: "docs/index.html",
      fullPath: "//wsl.localhost/Ubuntu/home/dev/repo/docs/index.html",
      relativePath: "docs/index.html",
      size: 1024,
    },
    {
      isDesktop: true,
      readOnly: true,
      canQuote: true,
      supportsDelete: true,
    },
  );
  assert.equal(wslHtmlReadOnly.canOpenBrowser, false);
  assert.equal(wslHtmlReadOnly.canQuote, false);
  assert.equal(wslHtmlReadOnly.canDelete, false);
  assert.match(wslHtmlReadOnly.disabledReasons.openBrowser, /只读/);
  assert.match(wslHtmlReadOnly.disabledReasons.quote, /只读/);
  assert.match(wslHtmlReadOnly.disabledReasons.delete, /只读/);

  // 1c. 目录对象（不可外部打开/不可定位/不可浏览器打开，但可引用此目录并复制路径）
  const dirDesc = describeWorkspaceTarget(
    {
      kind: "directory",
      path: "src/components",
      fullPath: "E:\\repo\\src\\components",
      relativePath: "src/components",
    },
    {
      isDesktop: true,
      canOpenFile: false,
      canQuote: true,
    },
  );
  assert.equal(dirDesc.targetKind, "directory");
  assert.equal(dirDesc.canOpen, false);
  assert.equal(dirDesc.canOpenBrowser, false);
  assert.equal(dirDesc.canOpenInExternal, false);
  assert.equal(dirDesc.canRevealInExplorer, false);
  assert.equal(dirDesc.canQuote, true);
  assert.equal(dirDesc.quotePath, "src/components");

  // 1d. 变更对象：已删除文本变更仍可读 Git 旧侧差异；已删除二进制变更无差异预览且不可外部打开
  const deletedTextChange = describeWorkspaceTarget(
    {
      kind: "change",
      path: "src/old.ts",
      fullPath: "E:\\repo\\src\\old.ts",
      relativePath: "src/old.ts",
      status: "D",
    },
    { isDesktop: true, canQuote: true },
  );
  assert.equal(deletedTextChange.isDeletedChange, true);
  assert.equal(deletedTextChange.exists, false);
  assert.equal(deletedTextChange.canOpen, true);
  assert.equal(deletedTextChange.canOpenChange, true);
  assert.equal(deletedTextChange.canQuote, false);
  assert.equal(deletedTextChange.canOpenInExternal, false);
  assert.equal(deletedTextChange.canRevealInExplorer, false);

  const deletedBinChange = describeWorkspaceTarget(
    {
      kind: "change",
      path: "dist/archive.7z",
      fullPath: "E:\\repo\\dist\\archive.7z",
      relativePath: "dist/archive.7z",
      status: "deleted",
    },
    { isDesktop: true, canQuote: true },
  );
  assert.equal(deletedBinChange.canOpen, false);
  assert.equal(deletedBinChange.canOpenChange, false);

  // 1e. Android 媒体与体积预算边界：PDF 禁止浏览器打开，>4MiB 图片禁止浏览器打开，ICO 归入光栅图支持预览
  const androidPdf = describeWorkspaceTarget({ kind: "file", path: "docs/spec.pdf", size: 1024 * 1024 }, { android: true, isDesktop: false });
  assert.equal(androidPdf.canOpen, true);
  assert.equal(androidPdf.canPreviewMedia, true);
  assert.equal(androidPdf.canOpenBrowser, false);
  assert.equal(androidPdf.canOpenInExternal, false);
  assert.equal(androidPdf.canRevealInExplorer, false);

  const androidHugeImg = describeWorkspaceTarget(
    { kind: "file", path: "assets/banner.png", size: WORKSPACE_ANDROID_MAX_BROWSER_BYTES + 1 },
    { android: true, isDesktop: false },
  );
  assert.equal(androidHugeImg.canOpen, true);
  assert.equal(androidHugeImg.canOpenBrowser, false);

  const icoFallback = inferWorkspaceTargetFallbackCapabilities({ path: "assets/favicon.ico", size: 4096 });
  assert.equal(icoFallback.canPreview, true);
  assert.equal(icoFallback.canOpenBrowserDesktop, true);
  assert.equal(icoFallback.canOpenBrowserAndroid, true);
  assert.equal(icoFallback.mediaKind, "image");

  // 空 SVG、超大 PDF、超大位图边界
  assert.equal(inferWorkspaceTargetFallbackCapabilities({ path: "a.svg", size: 0 }).canOpenBrowserDesktop, false);
  assert.equal(inferWorkspaceTargetFallbackCapabilities({ path: "a.svg", size: WORKSPACE_ANDROID_MAX_BROWSER_BYTES + 1 }).canPreview, false);
  assert.equal(inferWorkspaceTargetFallbackCapabilities({ path: "a.pdf", size: WORKSPACE_PDF_MAX_PREVIEW_BYTES + 1 }).canPreview, false);
  assert.equal(inferWorkspaceTargetFallbackCapabilities({ path: "a.pdf", size: WORKSPACE_PDF_MAX_PREVIEW_BYTES + 1 }).canOpenBrowserDesktop, true);
  assert.equal(inferWorkspaceTargetFallbackCapabilities({ path: "photo.jpg", size: WORKSPACE_LARGE_BINARY_MAX_PREVIEW_BYTES + 1 }).canPreview, false);
  assert.equal(inferWorkspaceTargetFallbackCapabilities({ path: "photo.jpg", size: WORKSPACE_LARGE_BINARY_MAX_PREVIEW_BYTES + 1 }).canOpenBrowserDesktop, true);
});

test("buildWorkspaceTargetMenuDescriptors: 自动过滤不可用动作、保留一致顺序与无悬空分隔线", () => {
  const invoked = [];
  const opening = {
    disabled: false,
    submenuKey: "k1",
    preloadSubmenu: true,
    submenu: () => Promise.resolve([]),
    revealFile: () => invoked.push("reveal"),
  };

  // 普通可写文件完整菜单
  const items = buildWorkspaceTargetMenuDescriptors(
    {
      kind: "file",
      path: "docs/preview.html",
      fullPath: "E:\\repo\\docs\\preview.html",
      relativePath: "docs/preview.html",
      size: 512,
    },
    {
      isDesktop: true,
      readOnly: false,
      showIndependentWindow: true,
      canOpenIndependentWindow: true,
      opening,
      canQuote: true,
      supportsDelete: true,
    },
    {
      onOpenFile: () => invoked.push("open"),
      onOpenIndependentWindow: () => invoked.push("window"),
      onOpenBrowser: () => invoked.push("browser"),
      onQuote: (rel, info) => invoked.push(["quote", rel, info.isDirectory]),
      onCopyPath: v => invoked.push(["copy", v]),
      onCopyRelativePath: v => invoked.push(["copyRel", v]),
      onDelete: p => invoked.push(["delete", p]),
    },
  );
  assert.deepEqual(
    items.map(i => i.value),
    ["openFile", "openPreviewWindow", "openBrowser", "revealFile", "openIn", "quoteFile", "copyPath", "copyRelativePath", "deleteTarget"],
  );
  assert.equal(items.find(i => i.value === "copyPath").separatorBefore, true);
  assert.equal(items.find(i => i.value === "deleteTarget").separatorBefore, true);
  assert.equal(items.find(i => i.value === "openIn").submenuKey, "k1");
  assert.equal(items.find(i => i.value === "quoteFile").label, "引用此文件到输入框");

  items.find(i => i.value === "revealFile").action();
  items.find(i => i.value === "quoteFile").action();
  items.find(i => i.value === "deleteTarget").action();
  assert.deepEqual(invoked, ["reveal", ["quote", "docs/preview.html", false], ["delete", "E:\\repo\\docs\\preview.html"]]);

  // 已删除二进制变更：顶部无打开项时，复制区首项不得有悬空分隔线
  const binDeletedItems = buildWorkspaceTargetMenuDescriptors(
    {
      kind: "change",
      path: "dist/out.7z",
      fullPath: "E:\\repo\\dist\\out.7z",
      relativePath: "dist/out.7z",
      status: "D",
    },
    { isDesktop: true, opening, canQuote: true },
    {
      onOpenChange: () => {},
      onQuote: () => {},
      onCopyPath: () => {},
      onCopyRelativePath: () => {},
    },
  );
  assert.deepEqual(
    binDeletedItems.map(i => i.value),
    ["copyPath", "copyRelativePath"],
  );
  assert.equal(binDeletedItems[0].separatorBefore, undefined);

  // 工作区外路径（capabilities.outsideWorkspace=true）禁引用，后端 kind="directory" 时显示“引用此目录到输入框”
  const dirFromBackend = buildWorkspaceTargetMenuDescriptors(
    {
      kind: "change",
      path: "packages/sub",
      fullPath: "E:\\repo\\packages\\sub",
      relativePath: "packages/sub",
      capabilities: {
        exists: true,
        kind: "directory",
        outsideWorkspace: false,
        workspaceRelativePath: "packages/sub",
        canPreview: false,
        canOpenBrowserDesktop: false,
        canOpenBrowserAndroid: false,
        canReveal: false,
        canOpenIn: false,
        openInCategory: "none",
      },
    },
    { isDesktop: true, canQuote: true },
    { onQuote: () => {}, onCopyPath: () => {} },
  );
  assert.equal(dirFromBackend.find(i => i.value === "quoteFile")?.label, "引用此目录到输入框");

  const outsideItems = buildWorkspaceTargetMenuDescriptors(
    {
      kind: "file",
      path: "C:/Users/dev/.codex/config.toml",
      fullPath: "C:\\Users\\dev\\.codex\\config.toml",
      relativePath: "",
      capabilities: { exists: true, outsideWorkspace: true, canPreview: true },
    },
    { isDesktop: true, canQuote: true },
    { onOpenFile: () => {}, onQuote: () => {}, onCopyPath: () => {} },
  );
  assert.equal(
    outsideItems.some(i => i.value === "quoteFile"),
    false,
  );

  // includeDisabled=true 保留禁用原因，便于工具栏或调试面板展示说明
  const withDisabled = buildWorkspaceTargetMenuDescriptors(
    { kind: "file", path: "docs/index.html", fullPath: "E:\\repo\\docs\\index.html", relativePath: "docs/index.html" },
    { isDesktop: true, readOnly: true, canQuote: true },
    { onOpenBrowser: () => {}, onQuote: () => {}, includeDisabled: true },
  );
  const browserItem = withDisabled.find(i => i.value === "openBrowser");
  assert.equal(browserItem?.disabled, true);
  assert.match(browserItem?.disabledReason || "", /只读/);
});

// ---------------------------------------------------------------------------
// 2. 消息对象能力描述器（三后端差异）
// ---------------------------------------------------------------------------

test("describeMessageObject: 用户/助手/系统消息与 Codex/Claude/Antigravity 三后端差异", () => {
  // 2a. Codex 末条用户消息（可复制/引用/编辑，不可分支，默认不支持独立回溯）
  const codexUser = describeMessageObject(
    { type: "userMessage", text: "你好", messageMetadata: { editable: true, messageId: "m1", turnId: "t1", sentAtMs: 1700000000000 } },
    { backend: "codex", readOnly: false, turnInProgress: false },
  );
  assert.equal(codexUser.role, "user");
  assert.equal(codexUser.canCopy, true);
  assert.equal(codexUser.canQuote, true);
  assert.equal(codexUser.canEdit, true);
  assert.equal(codexUser.canFork, false);
  assert.equal(codexUser.canRewind, false);
  assert.match(codexUser.disabledReasons.rewind, /编辑末条消息|分支/);

  // 2b. Codex 助手消息：流式中禁止复制/引用/分支；完成后可复制/引用/分支
  const codexStreaming = describeMessageObject(
    { type: "agentMessage", status: "inProgress", text: "正在输出" },
    { backend: "codex", turnId: "t1", streaming: true },
  );
  assert.equal(codexStreaming.canCopy, false);
  assert.equal(codexStreaming.canQuote, false);
  assert.equal(codexStreaming.canFork, false);

  const codexDone = describeMessageObject(
    { type: "agentMessage", status: "completed", text: "完成输出" },
    { backend: "codex", turnId: "t1", completed: true, turnStatus: "completed" },
  );
  assert.equal(codexDone.canCopy, true);
  assert.equal(codexDone.canQuote, true);
  assert.equal(codexDone.canFork, true);
  assert.equal(codexDone.forkVisible, true);
  assert.equal(codexDone.forkDisabled, false);

  // 2c. Claude 后端：编辑受 capabilities.messageEdit + messageEditReady 门控；默认不可分支与不可远程 /rewind
  const claudeEditNotReady = describeMessageObject(
    { role: "user", text: "fix bug", isLastUserMessage: true, messageId: "m2" },
    { backend: "claude", capabilities: { messageEdit: true }, messageEditReady: false },
  );
  assert.equal(claudeEditNotReady.canEdit, false);
  assert.match(claudeEditNotReady.disabledReasons.edit, /Claude/);

  const claudeEditReady = describeMessageObject(
    { role: "user", text: "fix bug", isLastUserMessage: true, messageId: "m2" },
    { backend: "claude", capabilities: { messageEdit: true }, messageEditReady: true },
  );
  assert.equal(claudeEditReady.canEdit, true);
  assert.equal(claudeEditReady.canRewind, false);
  assert.match(claudeEditReady.disabledReasons.rewind, /原版终端/);

  const claudeAssistant = describeMessageObject({ role: "assistant", text: "done", completed: true }, { backend: "claude", turnId: "t2", completed: true });
  assert.equal(claudeAssistant.canFork, false);
  assert.equal(claudeAssistant.forkVisible, false);
  assert.match(claudeAssistant.disabledReasons.fork, /Claude/);

  // 2d. Antigravity 后端：
  //     - 旧版 forkHistory=false 仅最后一条可见轮次可分支；1.5.28+ forkHistory=true 允许历史轮次分支
  //     - 末条可编辑用户消息支持官方 /rewind
  const agyOldHistory = describeMessageObject(
    { role: "assistant", text: "older", completed: true },
    {
      backend: "antigravity",
      turnId: "t-old",
      completed: true,
      capabilities: { fork: true, forkHistory: false },
      isLastVisibleTurn: false,
    },
  );
  assert.equal(agyOldHistory.canFork, false);
  assert.equal(agyOldHistory.forkVisible, false);
  assert.match(agyOldHistory.disabledReasons.fork, /最后一条/);

  const agyNewHistory = describeMessageObject(
    { role: "assistant", text: "older", completed: true },
    { backend: "antigravity", turnId: "t-old", completed: true, capabilities: { fork: true, forkHistory: true }, isLastVisibleTurn: false },
  );
  assert.equal(agyNewHistory.canFork, true);

  const agyRunningFork = describeMessageObject(
    { role: "assistant", text: "older", completed: true },
    { backend: "antigravity", turnId: "t-old", completed: true, capabilities: { fork: true, forkHistory: true }, turnInProgress: true },
  );
  assert.equal(agyRunningFork.forkVisible, true);
  assert.equal(agyRunningFork.forkDisabled, true);
  assert.equal(agyRunningFork.canFork, false);

  const agyUserRewind = describeMessageObject(
    { role: "user", text: "retry", isLastUserMessage: true, messageId: "m-agy" },
    { backend: "antigravity", capabilities: { messageEdit: true }, messageEditReady: true },
  );
  assert.equal(agyUserRewind.canEdit, true);
  assert.equal(agyUserRewind.canRewind, true);

  // 2e. 侧边会话、只读态、系统消息拦截
  const sideUser = describeMessageObject(
    { role: "user", text: "side", isLastUserMessage: true, messageId: "m-side" },
    { backend: "codex", isSideThread: true },
  );
  assert.equal(sideUser.canEdit, false);
  assert.match(sideUser.disabledReasons.edit, /侧边会话/);

  const systemMsg = describeMessageObject({ role: "system", text: "上下文已压缩" }, { backend: "codex" });
  assert.equal(systemMsg.canCopy, false);
  assert.equal(systemMsg.canQuote, false);
  assert.equal(systemMsg.canEdit, false);
  assert.equal(systemMsg.canFork, false);
  assert.equal(systemMsg.canRewind, false);
});

test("buildMessageMenuDescriptors: 文案对齐、placement 过滤与禁用分叉项保留", () => {
  const events = [];
  // 正在编辑其他消息时，助手回复下方的分支入口保持可见但 disabled=true
  const descriptors = buildMessageMenuDescriptors(
    { type: "agentMessage", status: "completed", text: "回复内容" },
    { backend: "codex", turnId: "turn-9", completed: true, editingMessage: true },
    {
      onCopy: m => events.push(["copy", m.text]),
      onQuote: m => events.push(["quote", m.text]),
      onFork: turnId => events.push(["fork", turnId]),
    },
  );
  assert.deepEqual(
    descriptors.map(d => d.value),
    ["copy", "quote", "fork"],
  );
  assert.equal(descriptors.find(d => d.value === "copy").label, "复制回复");
  const forkItem = descriptors.find(d => d.value === "fork");
  assert.equal(forkItem.label, "分支到新聊天");
  assert.equal(forkItem.disabled, true);
  assert.match(forkItem.disabledReason || "", /编辑/);

  // 仅查询 inline 动作
  const userInline = buildMessageMenuDescriptors(
    { type: "userMessage", text: "问个问题", editable: true },
    { backend: "codex" },
    { placement: "inline", onCopy: () => {}, onEdit: () => {} },
  );
  assert.deepEqual(
    userInline.map(d => [d.value, d.label]),
    [
      ["copy", "复制用户消息"],
      ["edit", "编辑并再次发送"],
    ],
  );
});

// ---------------------------------------------------------------------------
// 3. 后台任务 / 子智能体对象能力描述器
// ---------------------------------------------------------------------------

test("describeTaskObject & buildTaskActionDescriptors: 九状态、运行态/终态、只读态与停止未知回执锁定", () => {
  // 3a. 覆盖统一九状态 + 常见任务六态文案与阶段分类
  const expectedStates = [
    ["occupied", "blocked", "已在另一个应用中打开"],
    ["approval", "waiting", "等待你的审批"],
    ["reply", "waiting", "等待你的回复"],
    ["waiting", "waiting", "等待处理"],
    ["active", "running", "执行中"],
    ["running", "running", "执行中"],
    ["background", "running", "后台任务运行中"],
    ["scheduled", "pending", "待定时发送"],
    ["unread", "terminal", "有未读消息"],
    ["idle", "idle", "空闲"],
    ["completed", "terminal", "已完成"],
    ["failed", "terminal", "执行失败"],
    ["error", "terminal", "执行失败"],
    ["stopped", "terminal", "已停止"],
    ["cancelled", "terminal", "已取消"],
    ["unknown", "unknown", "状态待核对"],
  ];
  for (const [status, phase, label] of expectedStates) {
    const d = describeTaskObject({ id: `t-${status}`, kind: "shell", status });
    assert.equal(d.phase, phase, `status=${status} phase`);
    assert.equal(d.statusLabel, label, `status=${status} label`);
  }

  // 3b. 运行中后台命令：可停止、可查看详情、可复制输出、不可重试
  const runningCmd = describeTaskObject(
    { id: "task-1", kind: "shell", command: "npm run dev", status: "running", canStop: true, token: "tok-1", output: "listening..." },
    { readOnly: false, connected: true },
  );
  assert.equal(runningCmd.canStop, true);
  assert.equal(runningCmd.canOpenDetail, true);
  assert.equal(runningCmd.canCopyOutput, true);
  assert.equal(runningCmd.canRetry, false);

  // 3c. 停止结果待核对（unknown 回执）：严禁重复停止，按钮文案为“结果待确认”且保留在动作列表里提示用户
  const unknownStopReceipt = describeTaskObject(
    {
      id: "task-1",
      kind: "shell",
      status: "running",
      canStop: true,
      token: "tok-1",
      stopReceiptState: "unknown",
      output: "still running",
    },
    { readOnly: false, connected: true },
  );
  assert.equal(unknownStopReceipt.canStop, false);
  assert.equal(unknownStopReceipt.stopOutcomeUnknown, true);
  assert.equal(unknownStopReceipt.stopLabel, "结果待确认");
  assert.match(unknownStopReceipt.disabledReasons.stop, /待核对|切勿重复停止/);

  const unknownStopActions = buildTaskActionDescriptors(
    { id: "task-1", kind: "shell", status: "running", canStop: true, token: "tok-1", stopReceiptState: "unknown", output: "log" },
    { readOnly: false, connected: true },
    { onOpenDetail: () => {}, onStop: () => {}, onCopyOutput: () => {} },
  );
  const stopBtn = unknownStopActions.find(a => a.value === "stop");
  assert.ok(stopBtn, "停止结果未知时须保留禁用态按钮反馈回执状态");
  assert.equal(stopBtn.label, "结果待确认");
  assert.equal(stopBtn.disabled, true);
  assert.equal(stopBtn.loading, false);

  // 3d. 正在请求停止（requesting）：loading=true 且 disabled=true
  const requestingActions = buildTaskActionDescriptors(
    { id: "task-2", kind: "shell", status: "running", canStop: true, token: "tok-2", stopReceiptState: "requesting" },
    { readOnly: false, connected: true },
    { onStop: () => {} },
  );
  assert.equal(requestingActions[0].label, "正在请求停止");
  assert.equal(requestingActions[0].loading, true);
  assert.equal(requestingActions[0].disabled, true);

  // 3e. 自然完成覆盖滞后停止回执；终态失败且 retryable=true 可重试，只读态禁重试
  const naturalComplete = describeTaskObject({
    id: "task-3",
    kind: "shell",
    status: "completed",
    stopRequested: true,
    stopReceiptState: "unknown",
  });
  assert.equal(naturalComplete.statusLabel, "已完成");
  assert.equal(naturalComplete.stopReceiptState, "none");
  assert.equal(naturalComplete.canStop, false);

  const retryableFailed = describeTaskObject(
    { id: "task-4", kind: "shell", status: "failed", retryable: true, output: "exit 1" },
    { readOnly: false, connected: true },
  );
  assert.equal(retryableFailed.canRetry, true);

  const retryReadOnly = describeTaskObject(
    { id: "task-4", kind: "shell", status: "failed", retryable: true, output: "exit 1" },
    { readOnly: true, connected: true },
  );
  assert.equal(retryReadOnly.canRetry, false);
  assert.match(retryReadOnly.disabledReasons.retry, /只读/);

  // 3f. 摘要模式与只读子智能体边界
  const summaryTask = describeTaskObject({ id: "summary:0:shell", kind: "shell", status: "running", summaryOnly: true });
  assert.equal(summaryTask.canOpenDetail, false);
  assert.equal(summaryTask.canStop, false);

  const subagent = describeTaskObject({ id: "sub-1", kind: "subagent", name: "代码审查", status: "running" });
  assert.equal(subagent.title, "代码审查");
  assert.equal(subagent.canOpenDetail, true);
  assert.equal(subagent.canStop, false);
});

// ---------------------------------------------------------------------------
// 4. 工具输出安全展示管线（衔接 ARCH-001 Phase 3 deferOutput）
// ---------------------------------------------------------------------------

test("describeToolOutputPipeline: deferOutput 存根、空输出、短输出、超长截断与代理对安全裁剪", () => {
  // 4a. 直接传入 deferOutput 存根与挂载于 commandExecution.aggregatedOutput
  const stub = {
    deferred: true,
    blobId: "blob_sha256_abc123",
    byteLen: 1_572_864,
    preview: "line 1\nline 2\n...preview...",
  };
  assert.equal(isDeferredToolOutputStub(stub), true);
  assert.equal(isDeferredToolOutputStub({ deferred: false }), false);

  const deferredDirect = describeToolOutputPipeline(stub);
  assert.equal(deferredDirect.mode, "deferred");
  assert.equal(deferredDirect.needsHydration, true);
  assert.equal(deferredDirect.blobId, "blob_sha256_abc123");
  assert.equal(deferredDirect.byteLen, 1_572_864);
  assert.equal(deferredDirect.formattedSize, "1.5 MB");
  assert.equal(deferredDirect.previewText, "line 1\nline 2\n...preview...");
  assert.equal(deferredDirect.truncated, true);
  assert.equal(deferredDirect.hydrationActionLabel, "加载完整输出");
  assert.match(deferredDirect.summaryText, /1\.5 MB/);

  // 挂载在 commandExecution.backgroundOutput 上且使用 snake_case 字段
  const deferredCmd = describeToolOutputPipeline({
    type: "commandExecution",
    command: "cargo build",
    backgroundOutput: { deferred: true, blob_id: "blob-bg-9", byte_len: 4096, preview: "Compiling..." },
  });
  assert.equal(deferredCmd.mode, "deferred");
  assert.equal(deferredCmd.isFinalBackground, true);
  assert.equal(deferredCmd.needsHydration, true);
  assert.equal(deferredCmd.blobId, "blob-bg-9");
  assert.equal(deferredCmd.byteLen, 4096);
  assert.equal(deferredCmd.formattedSize, "4.0 KB");

  // 缺少 blobId 或字段类型不合法的伪存根 / 业务 JSON 绝不被误判为 deferOutput 存根
  assert.equal(isDeferredToolOutputStub({ deferred: true, orderId: "ORD-42", amount: 9900 }), false);
  assert.equal(isDeferredToolOutputStub({ deferred: true, preview: "snippet" }), false);
  assert.equal(isDeferredToolOutputStub({ deferred: true, blobId: "   ", byteLen: 100, preview: "x" }), false);
  assert.equal(isDeferredToolOutputStub({ deferred: true, blobId: "b-1", byteLen: -1, preview: "x" }), false);
  assert.equal(isDeferredToolOutputStub({ deferred: true, blobId: "b-1", byteLen: Number.NaN, preview: "x" }), false);
  assert.equal(isDeferredToolOutputStub({ deferred: true, blobId: "b-1", byteLen: "100", preview: "x" }), false);
  assert.equal(isDeferredToolOutputStub({ deferred: true, blobId: "b-1", preview: 123 }), false);

  const bizJsonNotDeferred = describeToolOutputPipeline({ deferred: true, orderId: "ORD-42", amount: 9900 });
  assert.equal(bizJsonNotDeferred.mode, "inline");
  assert.equal(bizJsonNotDeferred.needsHydration, false);
  assert.equal(bizJsonNotDeferred.blobId, null);
  assert.match(bizJsonNotDeferred.fullText, /"orderId": "ORD-42"/);

  // 无补水能力（canHydrate: false）时，摘要不得误导用户“点击加载完整内容”
  const deferredReadOnlySummary = describeToolOutputPipeline(stub, { canHydrate: false });
  assert.equal(deferredReadOnlySummary.mode, "deferred");
  assert.equal(deferredReadOnlySummary.needsHydration, true);
  assert.equal(deferredReadOnlySummary.hydrationActionLabel, "");
  assert.equal(deferredReadOnlySummary.summaryText, "完整输出已延迟存储（1.5 MB）");
  assert.doesNotMatch(deferredReadOnlySummary.summaryText, /点击加载/);

  // 严禁拦截 mcpToolCall / dynamicToolCall / webSearch 的业务 result 字段
  const mcpBizDeferred = describeToolOutputPipeline({
    type: "mcpToolCall",
    tool: "queryOrder",
    result: { deferred: true, orderId: "ORD-42", amount: 9900 },
  });
  assert.equal(mcpBizDeferred.mode, "inline");
  assert.equal(mcpBizDeferred.needsHydration, false);
  assert.match(mcpBizDeferred.fullText, /"orderId": "ORD-42"/);

  const dynBizWithBlobId = describeToolOutputPipeline({
    type: "dynamicToolCall",
    tool: "inspectBlob",
    result: { deferred: true, blobId: "biz-blob-1", orderId: "ORD-99" },
  });
  assert.equal(dynBizWithBlobId.mode, "inline");
  assert.match(dynBizWithBlobId.fullText, /"orderId": "ORD-99"/);

  const webSearchBizDeferred = describeToolOutputPipeline({
    type: "webSearch",
    query: "deferred order",
    result: { deferred: true, blobId: "ws-1", snippet: "ok" },
  });
  assert.equal(webSearchBizDeferred.mode, "inline");

  // commandExecution 同时存在已补水字符串 backgroundOutput 与早期 deferred aggregatedOutput 时优先展示 backgroundOutput
  const hydratedBgWins = describeToolOutputPipeline({
    type: "commandExecution",
    command: "npm test",
    backgroundOutput: "all 42 tests passed",
    aggregatedOutput: {
      deferred: true,
      blobId: "b-old-agg",
      byteLen: 16384,
      preview: "running...",
    },
  });
  assert.equal(hydratedBgWins.mode, "inline");
  assert.equal(hydratedBgWins.isFinalBackground, true);
  assert.equal(hydratedBgWins.fullText, "all 42 tests passed");

  // 顶层 stdout / stderr / diff / content 合法存根均对齐 blob_codec.rs 识别
  for (const field of ["stdout", "stderr", "diff", "content"]) {
    const res = describeToolOutputPipeline({
      type: "commandExecution",
      [field]: { deferred: true, blobId: `b-${field}`, byteLen: 8192, preview: `preview-${field}` },
    });
    assert.equal(res.mode, "deferred", `field=${field}`);
    assert.equal(res.blobId, `b-${field}`, `field=${field}`);
    assert.equal(res.fieldName, field, `field=${field}`);
  }

  // fileChange.changes[*].{diff,patch,content} 延迟存根保留文件路径、预览摘要与总大小
  const deferredFileChange = describeToolOutputPipeline({
    type: "fileChange",
    changes: [
      { path: "src/small.js", diff: "@@ -1 +1 @@\n-old\n+new" },
      {
        path: "src/large.rs",
        diff: {
          deferred: true,
          blobId: "b-fc-diff-1",
          byteLen: 12_288,
          preview: "@@ -1,200 +1,200 @@\n-fn old()\n+fn new()",
        },
      },
      {
        path: "src/extra.patch",
        patch: {
          deferred: true,
          blobId: "b-fc-patch-2",
          byteLen: 8_192,
          preview: "--- a/src/extra.patch\n+++ b/src/extra.patch",
        },
      },
    ],
  });
  assert.equal(deferredFileChange.mode, "deferred");
  assert.equal(deferredFileChange.needsHydration, true);
  assert.equal(deferredFileChange.blobId, "b-fc-diff-1");
  assert.equal(deferredFileChange.fieldName, "changes[1].diff");
  assert.equal(deferredFileChange.byteLen, 20_480);
  assert.equal(deferredFileChange.formattedSize, "20.0 KB");
  assert.match(deferredFileChange.previewText, /src\/small\.js/);
  assert.match(deferredFileChange.previewText, /src\/large\.rs/);
  assert.match(deferredFileChange.previewText, /fn new\(\)/);
  assert.match(deferredFileChange.previewText, /src\/extra\.patch/);
  assert.equal(deferredFileChange.deferredBlobs.length, 2);
  assert.deepEqual(
    deferredFileChange.deferredBlobs.map(entry => [entry.fieldName, entry.blobId, entry.path]),
    [
      ["changes[1].diff", "b-fc-diff-1", "src/large.rs"],
      ["changes[2].patch", "b-fc-patch-2", "src/extra.patch"],
    ],
  );

  // 非标准条目类型（如 imageGeneration）即使包含空字符串 output，也必须完整回退 JSON 而不短路为 empty
  const imageGen = describeToolOutputPipeline({
    type: "imageGeneration",
    output: "",
    prompt: "draw a cat",
  });
  assert.equal(imageGen.mode, "inline");
  assert.match(imageGen.fullText, /"type": "imageGeneration"/);
  assert.match(imageGen.fullText, /"prompt": "draw a cat"/);

  // 4b. 空输出（静止 vs 流式中）
  const emptyIdle = describeToolOutputPipeline({ type: "commandExecution", aggregatedOutput: "" });
  assert.equal(emptyIdle.mode, "empty");
  assert.equal(emptyIdle.byteLen, 0);
  assert.equal(emptyIdle.summaryText, "暂无输出");

  const emptyStreaming = describeToolOutputPipeline({ type: "commandExecution", aggregatedOutput: "" }, { streaming: true });
  assert.equal(emptyStreaming.mode, "empty");
  assert.match(emptyStreaming.summaryText, /正在执行/);

  // 4c. 常规内联输出
  const inlineCmd = describeToolOutputPipeline({
    type: "commandExecution",
    aggregatedOutput: "ok: 12 passed",
  });
  assert.equal(inlineCmd.mode, "inline");
  assert.equal(inlineCmd.needsHydration, false);
  assert.equal(inlineCmd.truncated, false);
  assert.equal(inlineCmd.previewText, "ok: 12 passed");
  assert.equal(inlineCmd.fullText, "ok: 12 passed");

  // 4d. 超长文本前端截断与 UTF-16 代理对边界安全保护（不截断 emoji 产生孤立高位代理）
  const longText = "a".repeat(DEFAULT_TOOL_OUTPUT_INLINE_CHARS + 500);
  const truncated = describeToolOutputPipeline({ type: "commandExecution", aggregatedOutput: longText });
  assert.equal(truncated.mode, "truncated");
  assert.equal(truncated.clientTruncated, true);
  assert.equal(truncated.backendTruncated, false);
  assert.equal(truncated.previewText.length, DEFAULT_TOOL_OUTPUT_INLINE_CHARS);
  assert.equal(truncated.remainingChars, 500);

  const emojiBoundary = "abc😀xyz"; // 索引 3..4 是代理对 😀
  const safeEmoji = describeToolOutputPipeline(emojiBoundary, { maxInlineChars: 4 });
  assert.equal(safeEmoji.mode, "truncated");
  assert.equal(safeEmoji.previewText, "abc", "裁剪点落在代理对中间时应回退 1 位避免乱码");

  // 4e. 后端显式截断（backgroundOutputTruncated）
  const backendCut = describeToolOutputPipeline({
    type: "commandExecution",
    backgroundOutput: "tail lines",
    backgroundOutputTruncated: true,
  });
  assert.equal(backendCut.mode, "truncated");
  assert.equal(backendCut.backendTruncated, true);
  assert.equal(backendCut.isFinalBackground, true);
});

// ---------------------------------------------------------------------------
// 5. 首批生产消费点真实 ESM 联动测试（local-files.js + tool-output.js）
// ---------------------------------------------------------------------------

function makeMiniEl(tag) {
  const node = {
    tagName: String(tag || "div").toUpperCase(),
    className: "",
    textContent: "",
    title: "",
    hidden: false,
    disabled: false,
    open: false,
    dataset: {},
    attrs: {},
    children: [],
    parentNode: null,
    classList: {
      _set: new Set(),
      add(...names) {
        for (const n of names) this._set.add(n);
      },
      remove(...names) {
        for (const n of names) this._set.delete(n);
      },
      contains(n) {
        return this._set.has(n);
      },
    },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
    },
    append(...items) {
      for (const item of items) {
        if (!item) continue;
        item.parentNode = this;
        this.children.push(item);
      }
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    querySelector(selector) {
      const cls = selector.replace(/^:scope\s*>\s*/, "").replace(/^\./, "");
      const walk = list => {
        for (const child of list) {
          if (child.className.split(/\s+/).includes(cls)) return child;
          const nested = walk(child.children || []);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this.children);
    },
    querySelectorAll(selector) {
      const cls = selector.replace(/^\./, "");
      const out = [];
      const walk = list => {
        for (const child of list) {
          if (child.className.split(/\s+/).includes(cls)) out.push(child);
          walk(child.children || []);
        }
      };
      walk(this.children);
      return out;
    },
  };
  return node;
}

const noop = () => {};
const asyncNoop = async () => {};

function createToolOutputMocks({ onCopy = () => Promise.resolve(true), onInitTrackedScroll = noop, toolResultParts = () => [] } = {}) {
  return mockModules([], {
    button: {
      createButton: ({ label, accessibleLabel, onClick }) => {
        const b = makeMiniEl("button");
        b.textContent = label;
        if (accessibleLabel) b.setAttribute("aria-label", accessibleLabel);
        b.onclick = onClick;
        return b;
      },
    },
    clipboard: { copyText: onCopy },
    dom: {
      element: (tag, className = "", text = "") => {
        const el = makeMiniEl(tag);
        el.className = className;
        if (text) el.textContent = text;
        return el;
      },
      button: (text, title, onClick, className = "") => {
        const b = makeMiniEl("button");
        b.className = className;
        b.textContent = text;
        b.title = title;
        b.onclick = onClick;
        return b;
      },
    },
    icons: { icon: name => makeMiniEl(`icon-${name}`) },
    scrollFollow: {
      initTrackedScroll: onInitTrackedScroll,
      withTrackedScrollUpdate: (_el, update) => update(),
    },
    streamPacer: {
      syncStreamText: (_key, text, opts) => ({ text, streaming: Boolean(opts?.running) }),
    },
    media: {
      setMarkdown: (el, text) => {
        el.textContent = text;
      },
    },
    toolInfo: {
      commandText: item => item.command || "cmd",
      toolResultParts,
    },
  });
}

test("生产接入联动 1：features/local-files.js 真实经 core/object-capabilities.js 驱动右键菜单与兜底推断", async () => {
  const copied = [];
  const quoted = [];
  await withHarnessMocks(
    mockModules(["platform", "workspacePreview", "notice", "api", "quotesSelection", "relatedState"], {
      clipboard: {
        copyText: text => {
          copied.push(text);
          return Promise.resolve(true);
        },
      },
      popup: createPopupMock({ openDeferredPopup: () => noop }),
      paneRegistry: { readMainSessionState: () => ({ creating: false, selectedId: "t1", thread: null }) },
      coreState: {
        session: { transport: "desktop", readOnly: false, device: { id: "d1" }, capabilities: {} },
      },
      capabilities: { privateInputScope: () => "scope1" },
      openIn: { applicationIcon: name => ({ icon: name }) },
    }),
    async loader => {
      const { buildFileContextMenuOptions, inferFallbackFileMenuCapabilities } = await loader.importModule("features/local-files.js");

      // 1) 兜底能力推断与 core/object-capabilities.js 严格一致
      const svgEmpty = inferFallbackFileMenuCapabilities({ path: "assets/a.svg", kind: "file", size: 0 });
      assert.equal(svgEmpty.canPreview, false);
      assert.equal(svgEmpty.canOpenBrowserDesktop, false);

      // 2) 完整菜单项顺序、文案、分隔线与回调触发
      const options = buildFileContextMenuOptions({
        valid: true,
        path: "docs/guide.html",
        kind: "file",
        size: 1024,
        android: false,
        readOnly: false,
        canOpenFile: true,
        onOpenFile: () => {},
        showIndependentWindow: true,
        canOpenIndependentWindow: true,
        onOpenIndependentWindow: () => {},
        canOpenBrowser: true,
        onOpenBrowser: () => {},
        opening: { disabled: false, submenu: [], revealFile: () => {} },
        canQuoteFile: true,
        onQuoteFile: (rel, info) => quoted.push({ rel, info }),
        fullPath: "E:\\repo\\docs\\guide.html",
        relativePath: "docs/guide.html",
      });
      assert.deepEqual(
        options.map(item => item.value),
        ["openFile", "openPreviewWindow", "openBrowser", "revealFile", "openIn", "quoteFile", "copyPath", "copyRelativePath"],
      );
      assert.equal(options.find(item => item.value === "copyPath").separatorBefore, true);
      options.find(item => item.value === "quoteFile").action();
      options.find(item => item.value === "copyPath").action();
      assert.deepEqual(quoted, [{ rel: "docs/guide.html", info: { isDirectory: false } }]);
      assert.deepEqual(copied, ["E:\\repo\\docs\\guide.html"]);
    },
  );
});

test("生产接入联动 2：features/messages/tool-output.js 真实经 describeToolOutputPipeline 渲染 deferOutput 存根与常规命令输出", async () => {
  const hydrateCalls = [];
  const copied = [];
  await withHarnessMocks(
    createToolOutputMocks({
      onCopy: text => {
        copied.push(text);
        return Promise.resolve(true);
      },
    }),
    async loader => {
      const { renderToolOutput } = await loader.importModule("features/messages/tool-output.js");

      // 1) Phase 3 deferOutput 存根安全渲染：展示预览、体积摘要与「加载完整输出」补水按钮，不吐出原始 JSON
      const details = makeMiniEl("details");
      details.open = true;
      const deferredItem = {
        id: "cmd-deferred-1",
        type: "commandExecution",
        command: "cargo test --lib",
        aggregatedOutput: {
          deferred: true,
          blobId: "blob-xyz-789",
          byteLen: 524_288,
          preview: "running 120 tests\ntest ok",
        },
      };
      renderToolOutput(details, deferredItem, {
        onHydrate: payload => hydrateCalls.push(payload),
      });
      const body = details.querySelector(":scope > .tool-body");
      assert.ok(body, "应渲染延迟输出容器");
      assert.equal(body.dataset.outputMode, "deferred");
      assert.equal(body.dataset.blobId, "blob-xyz-789");
      const summaryNode = body.querySelector(".tool-result-empty");
      assert.match(summaryNode?.textContent || "", /512\.0 KB/);
      const buttons = body.children.filter(c => c.tagName === "BUTTON");
      assert.equal(buttons.length, 1);
      assert.equal(buttons[0].textContent, "加载完整输出");
      buttons[0].onclick();
      assert.equal(hydrateCalls.length, 1);
      assert.equal(hydrateCalls[0].blobId, "blob-xyz-789");
      assert.equal(hydrateCalls[0].byteLen, 524_288);

      // 原位幂等复用：相同 deferred 存根再次渲染不销毁重建 DOM
      renderToolOutput(details, deferredItem, { onHydrate: payload => hydrateCalls.push(payload) });
      assert.strictEqual(details.querySelector(":scope > .tool-body"), body);

      // 2) 常规命令输出仍完全沿用原有展示（含复制按钮）
      const normalDetails = makeMiniEl("details");
      normalDetails.open = true;
      renderToolOutput(normalDetails, {
        id: "cmd-normal-1",
        type: "commandExecution",
        command: "echo hi",
        aggregatedOutput: "hi\n",
      });
      const normalBody = normalDetails.querySelector(":scope > .tool-body");
      assert.equal(normalBody.dataset.outputMode, undefined);
      const copyBtn = normalBody.querySelector(".command-shell-copy");
      copyBtn.onclick();
      assert.deepEqual(copied, ["$ echo hi\nhi\n"]);
    },
  );
});

test("生产接入联动 2b：tool-output.js onHydrate 无→有→无原位复用刷新、异步并发锁、异常恢复、fileChange 存根与常规业务 JSON", async () => {
  const unhandledRejections = [];
  const onUnhandled = reason => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await withHarnessMocks(
      createToolOutputMocks({
        toolResultParts: item => (item?.result ? [{ type: "text", text: JSON.stringify(item.result) }] : []),
      }),
      async loader => {
        const { renderToolOutput } = await loader.importModule("features/messages/tool-output.js");

        // 1) mcpToolCall 携带 { deferred: true, orderId: "ORD-42" } 完整走常规业务结果展示不被吞掉
        const mcpDetails = makeMiniEl("details");
        mcpDetails.open = true;
        renderToolOutput(mcpDetails, {
          id: "mcp-1",
          type: "mcpToolCall",
          tool: "getOrder",
          result: { deferred: true, orderId: "ORD-42", amount: 9900 },
        });
        const mcpBody = mcpDetails.querySelector(":scope > .tool-body");
        assert.equal(mcpBody.dataset.outputMode, undefined, "业务 result.deferred 不得触发 deferred 模式");
        assert.match(mcpBody.querySelector(".tool-output")?.textContent || "", /ORD-42/);

        // 2) 非标准条目 { type: "imageGeneration", output: "", prompt: "draw a cat" } 完整保留 JSON
        const imgDetails = makeMiniEl("details");
        imgDetails.open = true;
        renderToolOutput(imgDetails, {
          id: "img-1",
          type: "imageGeneration",
          output: "",
          prompt: "draw a cat",
        });
        const imgPre = imgDetails.querySelector(".tool-output");
        assert.match(imgPre?.textContent || "", /"type": "imageGeneration"/);
        assert.match(imgPre?.textContent || "", /"prompt": "draw a cat"/);

        // 3) onHydrate 无 → 有 → 原位复用刷新新回调与新 item → 无
        const details = makeMiniEl("details");
        details.open = true;
        const makeDeferredItem = tag => ({
          id: "cmd-toggle-1",
          type: "commandExecution",
          command: "cargo check",
          tag,
          aggregatedOutput: {
            deferred: true,
            blobId: "b-toggle-1",
            byteLen: 65_536,
            preview: "Checking elves-harness...",
          },
        });

        // 3a. 初始无 onHydrate：不渲染按钮，且摘要不含“点击加载完整内容”
        renderToolOutput(details, makeDeferredItem("v0"));
        const bodyNoHydrate = details.querySelector(":scope > .tool-body");
        assert.equal(bodyNoHydrate.children.filter(c => c.tagName === "BUTTON").length, 0);
        const noHydrateSummary = bodyNoHydrate.querySelector(".tool-result-empty")?.textContent || "";
        assert.equal(noHydrateSummary, "完整输出已延迟存储（64.0 KB）");
        assert.doesNotMatch(noHydrateSummary, /点击加载/);

        // 3b. 切为有 onHydrate (fn1)：挂载按钮且摘要出现引导文案
        const callsFn1 = [];
        const callsFn2 = [];
        const itemV1 = makeDeferredItem("v1");
        renderToolOutput(details, itemV1, {
          onHydrate: payload => {
            callsFn1.push(payload);
          },
        });
        const bodyWithHydrate = details.querySelector(":scope > .tool-body");
        assert.notStrictEqual(bodyWithHydrate, bodyNoHydrate);
        assert.match(bodyWithHydrate.querySelector(".tool-result-empty")?.textContent || "", /点击加载完整内容/);
        const btnAfterMount = bodyWithHydrate.children.filter(c => c.tagName === "BUTTON");
        assert.equal(btnAfterMount.length, 1);

        // 3c. 同存根原位复用刷新：传入 fn2 与 itemV2，保持同一 DOM 节点但点击必须走 fn2 + itemV2
        const itemV2 = makeDeferredItem("v2");
        renderToolOutput(details, itemV2, {
          onHydrate: payload => {
            callsFn2.push(payload);
          },
        });
        assert.strictEqual(details.querySelector(":scope > .tool-body"), bodyWithHydrate, "同签名应原位复用 .tool-body");
        btnAfterMount[0].onclick();
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(callsFn1.length, 0, "旧回调闭包不得再被调用");
        assert.equal(callsFn2.length, 1, "刷新后的新回调必须生效");
        assert.strictEqual(callsFn2[0].item, itemV2, "刷新后的最新 item 引用必须透传");

        // 3d. 从有 onHydrate 切回无 onHydrate：移除按钮并恢复非误导文案
        renderToolOutput(details, makeDeferredItem("v3"));
        const bodyRemovedHydrate = details.querySelector(":scope > .tool-body");
        assert.equal(bodyRemovedHydrate.children.filter(c => c.tagName === "BUTTON").length, 0);
        assert.doesNotMatch(bodyRemovedHydrate.querySelector(".tool-result-empty")?.textContent || "", /点击加载/);

        // 4) 异步 onHydrate 并发锁 + 异常恢复重试 + 零未捕获 Promise 拒绝
        const lockDetails = makeMiniEl("details");
        lockDetails.open = true;
        let pendingResolve = null;
        let pendingReject = null;
        let invokeCount = 0;
        let shouldFail = true;
        const lockItem = makeDeferredItem("lock");
        renderToolOutput(lockDetails, lockItem, {
          onHydrate: () => {
            invokeCount += 1;
            return new Promise((resolve, reject) => {
              pendingResolve = resolve;
              pendingReject = reject;
            });
          },
        });
        const lockBody = lockDetails.querySelector(":scope > .tool-body");
        const lockBtn = lockBody.children.find(c => c.tagName === "BUTTON");
        assert.equal(lockBtn.disabled, false);
        assert.equal(lockBtn.textContent, "加载完整输出");

        // 连续双击：仅触发 1 次，且按钮立即禁用并切换文案
        lockBtn.onclick();
        lockBtn.onclick();
        assert.equal(invokeCount, 1, "在途期间双击不得重复触发 onHydrate");
        assert.equal(lockBtn.disabled, true);
        assert.equal(lockBtn.textContent, "正在加载完整输出...");

        // 模拟失败 reject：不泄漏 unhandledRejection，按钮恢复可用与原标签，并呈现 textContent 错误提示
        if (shouldFail) pendingReject(new Error("网络超时"));
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(unhandledRejections.length, 0, "reject 必须被内部 catch 吸收，绝不产生未捕获拒绝");
        assert.equal(lockBtn.disabled, false, "失败后应恢复按钮可用");
        assert.equal(lockBtn.textContent, "加载完整输出", "失败后应恢复原按钮文案");
        const errNode = lockBody.querySelector(".tool-hydrate-error");
        assert.ok(errNode, "失败后应渲染轻量错误提示");
        assert.match(errNode.textContent, /加载完整输出失败：网络超时/);

        // 重试应清除旧错误提示并重新发起一次调用，成功后恢复正常状态
        shouldFail = false;
        lockBtn.onclick();
        assert.equal(invokeCount, 2, "失败恢复后允许重试");
        assert.equal(lockBody.querySelector(".tool-hydrate-error"), null, "发起重试时应清理旧错误提示");
        assert.equal(lockBtn.disabled, true);
        pendingResolve();
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(lockBtn.disabled, false);
        assert.equal(lockBtn.textContent, "加载完整输出");

        // 5) fileChange.changes[*] 延迟存根预览渲染与补水回调
        const fcDetails = makeMiniEl("details");
        fcDetails.open = true;
        const fcHydratePayloads = [];
        const fcItem = {
          id: "fc-deferred-1",
          type: "fileChange",
          changes: [
            {
              path: "src/huge-diff.rs",
              diff: {
                deferred: true,
                blobId: "b-fc-99",
                byteLen: 131_072,
                preview: "@@ -10,4 +10,6 @@\n-let old = 1;\n+let next = 2;",
              },
            },
          ],
        };
        renderToolOutput(fcDetails, fcItem, {
          onHydrate: payload => {
            fcHydratePayloads.push(payload);
          },
        });
        const fcBody = fcDetails.querySelector(":scope > .tool-body");
        assert.equal(fcBody.dataset.outputMode, "deferred");
        assert.equal(fcBody.dataset.blobId, "b-fc-99");
        const fcPre = fcBody.querySelector(".tool-output");
        assert.match(fcPre?.textContent || "", /src\/huge-diff\.rs/);
        assert.match(fcPre?.textContent || "", /let next = 2;/);
        assert.match(fcBody.querySelector(".tool-result-empty")?.textContent || "", /128\.0 KB/);
        const fcBtn = fcBody.children.find(c => c.tagName === "BUTTON");
        assert.ok(fcBtn, "fileChange 延迟存根应提供补水按钮");
        fcBtn.onclick();
        await Promise.resolve();
        assert.equal(fcHydratePayloads.length, 1);
        assert.equal(fcHydratePayloads[0].blobId, "b-fc-99");
        assert.equal(fcHydratePayloads[0].fieldName, "changes[0].diff");
        assert.equal(fcHydratePayloads[0].blobs?.length, 1);
      },
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("生产接入联动 2c：tool-output.js 无 onHydrate 场景下连续渲染同一延迟存根命中原位复用", async () => {
  let initTrackedScrollCalls = 0;
  await withHarnessMocks(
    createToolOutputMocks({
      onInitTrackedScroll: () => {
        initTrackedScrollCalls += 1;
      },
    }),
    async loader => {
      const { renderToolOutput } = await loader.importModule("features/messages/tool-output.js");
      const details = makeMiniEl("details");
      details.open = true;
      const stubItem = {
        id: "cmd-no-hydrate-reuse-1",
        type: "commandExecution",
        command: "cargo check -p elves-harness",
        aggregatedOutput: {
          deferred: true,
          blobId: "blob-no-hydrate-1",
          byteLen: 131_072,
          preview: "Compiling elves-harness v0.1.0\nFinished dev profile",
        },
      };

      renderToolOutput(details, stubItem);
      const body1 = details.querySelector(":scope > .tool-body");
      assert.ok(body1, "第 1 次渲染应创建延迟输出容器");
      assert.equal(body1.dataset.outputMode, "deferred");
      assert.equal(body1._toolOutputState?.hydrationActionLabel, "", "无 onHydrate 时应原样保存空 hydrationActionLabel");
      assert.equal(body1._toolOutputState?.disposed, false);
      assert.equal(body1.children.filter(c => c.tagName === "BUTTON").length, 0);

      renderToolOutput(details, stubItem);
      const body2 = details.querySelector(":scope > .tool-body");

      renderToolOutput(details, stubItem);
      const body3 = details.querySelector(":scope > .tool-body");

      assert.strictEqual(body2, body1, "第 2 次无 onHydrate 渲染必须原位复用同一 .tool-body");
      assert.strictEqual(body3, body1, "第 3 次无 onHydrate 渲染必须原位复用同一 .tool-body");
      assert.equal(body1._toolOutputState?.disposed, false, "原位复用不得将 deferredState 标记为 disposed");
      assert.equal(initTrackedScrollCalls, 1, "连续 3 次同存根无 onHydrate 渲染时 initTrackedScroll 仅应调用 1 次");
    },
  );
});

test("生产接入联动 3a：features/messages/message-actions.js 直接静态使用 describeMessageObject（含三后端/只读/分支禁用联动）", async () => {
  await withHarnessMocks(mockModules(["popup"]), async loader => {
    const { messageActionState, renderMessageActions } = await loader.importModule("features/messages/message-actions.js");
    const sentAtMs = new Date(2026, 2, 5, 14, 30, 0).getTime();

    // 辅助断言：任意入参在注入 describeMessageObject 与未注入独立调用下必须返回 100% 严格等价结果
    const assertDualModeConsistent = (params, label) => {
      let describerCalls = 0;
      const injected = messageActionState({
        ...params,
        describeMessage: (msg, env) => {
          describerCalls += 1;
          return describeMessageObject(msg, env);
        },
      });
      const standalone = messageActionState(params);
      assert.equal(describerCalls, 1, `${label}: 注入模式必须经过 describeMessageObject`);
      assert.deepEqual(standalone, injected, `${label}: 未注入独立调用须与注入 describeMessageObject 结果 100% 一致`);
      assert.deepEqual(Object.keys(injected), ["canCopy", "canEdit", "canFork", "forkDisabled", "forkTurnId", "sentAtMs", "messageId", "turnId"]);
      return injected;
    };

    // 1) 返回键集合与默认参数行为 100% 等价（空文本消息禁止误放行复制，有正文时放行复制）
    const defaultUserState = assertDualModeConsistent(
      {
        item: {
          type: "userMessage",
          text: "",
          messageMetadata: { editable: true, messageId: "m-1", turnId: "t-meta-1", sentAtMs },
        },
      },
      "空文本用户消息",
    );
    assert.equal(defaultUserState.canCopy, false, "空文本用户消息不得强行覆写 hasCopyableContent=true 误放行复制");
    assert.equal(defaultUserState.canEdit, true);
    assert.equal(defaultUserState.canFork, false);
    assert.equal(defaultUserState.forkDisabled, false);
    assert.equal(defaultUserState.forkTurnId, null);
    assert.equal(defaultUserState.sentAtMs, sentAtMs);
    assert.equal(defaultUserState.messageId, "m-1");
    assert.equal(defaultUserState.turnId, "t-meta-1");

    const nonEmptyUserState = assertDualModeConsistent(
      {
        item: {
          type: "userMessage",
          text: "你好，请分析代码",
          messageMetadata: { editable: true, messageId: "m-2", turnId: "t-meta-2", sentAtMs },
        },
      },
      "有正文用户消息",
    );
    assert.equal(nonEmptyUserState.canCopy, true);

    // 未传 backend/capabilities 时不得清空 item.turnId 导致可分支助手消息被误拒
    const itemTurnForkState = assertDualModeConsistent(
      {
        item: { type: "agentMessage", status: "completed", text: "回复正文", turnId: "turn-from-item" },
        completed: true,
        forkSupported: true,
      },
      "未传 capability env 保留 item.turnId",
    );
    assert.equal(itemTurnForkState.canFork, true);
    assert.equal(itemTurnForkState.forkDisabled, false);
    assert.equal(itemTurnForkState.forkTurnId, "turn-from-item");

    // 存在待处理审批/提问（hasPendingRequests=true）时必须禁用分支
    const pendingReqForkState = assertDualModeConsistent(
      {
        item: { type: "agentMessage", status: "completed", text: "回复正文", turnId: "turn-pending-req" },
        completed: true,
        forkSupported: true,
        hasPendingRequests: true,
      },
      "待审批请求禁用分支",
    );
    assert.equal(pendingReqForkState.canFork, true);
    assert.equal(pendingReqForkState.forkDisabled, true);

    // 2) 只读态与三后端（Codex / Claude / Antigravity）差异联动
    const claudeUserNotReady = assertDualModeConsistent(
      {
        item: { type: "userMessage", messageMetadata: { editable: true, messageId: "m-c" } },
        backend: "claude",
        capabilities: { messageEdit: true },
        messageEditReady: false,
      },
      "Claude 编辑未就绪",
    );
    assert.equal(claudeUserNotReady.canEdit, false);

    const claudeUserReady = assertDualModeConsistent(
      {
        item: { type: "userMessage", messageMetadata: { editable: true, messageId: "m-c" } },
        backend: "claude",
        capabilities: { messageEdit: true },
        messageEditReady: true,
      },
      "Claude 编辑就绪",
    );
    assert.equal(claudeUserReady.canEdit, true);

    const claudeAssistantFork = assertDualModeConsistent(
      {
        item: { type: "agentMessage", status: "completed" },
        backend: "claude",
        completed: true,
        turnId: "turn-c1",
      },
      "Claude 助手不可分支",
    );
    assert.equal(claudeAssistantFork.canFork, false, "Claude 后端默认不展示分支入口");

    const agyOldHistoryFork = assertDualModeConsistent(
      {
        item: { type: "agentMessage", status: "completed" },
        backend: "antigravity",
        capabilities: { fork: true, forkHistory: false },
        isLastVisibleTurn: false,
        completed: true,
        turnId: "turn-agy-old",
      },
      "AGY 旧版非末轮禁分支",
    );
    assert.equal(agyOldHistoryFork.canFork, false, "AGY 旧版非末轮禁止分支");

    const agyRunningFork = assertDualModeConsistent(
      {
        item: { type: "agentMessage", status: "completed" },
        backend: "antigravity",
        capabilities: { fork: true, forkHistory: true },
        isLastVisibleTurn: false,
        completed: true,
        turnInProgress: true,
        turnId: "turn-agy-run",
      },
      "AGY 执行中保留但禁用分支",
    );
    assert.equal(agyRunningFork.canFork, true);
    assert.equal(agyRunningFork.forkDisabled, true, "AGY 执行中保留分支菜单项但禁用");

    const readOnlyFork = assertDualModeConsistent(
      {
        item: { type: "agentMessage", status: "completed" },
        completed: true,
        forkSupported: true,
        readOnly: true,
        turnId: "turn-ro",
      },
      "只读态自动禁用分支",
    );
    assert.equal(readOnlyFork.canFork, true);
    assert.equal(readOnlyFork.forkDisabled, true, "只读态自动禁用分支动作");

    // history-view.js 兼容语义：显式 forkDisabled=false 不被仅用于编辑锁定的 readOnly 误杀
    const explicitForkEnabled = assertDualModeConsistent(
      {
        item: { type: "agentMessage", status: "completed" },
        readOnly: true,
        editSupported: false,
        completed: true,
        forkSupported: true,
        forkDisabled: false,
        turnId: "turn-hv",
      },
      "显式 forkDisabled=false 兼容语义",
    );
    assert.equal(explicitForkEnabled.canFork, true);
    assert.equal(explicitForkEnabled.forkDisabled, false);

    // 3) renderMessageActions 按钮顺序、中文文案、禁用分支与签名缓存复用（注入 describeMessageObject）
    const createDocNode = tag => {
      const el = makeMiniEl(tag);
      el.isConnected = true;
      return el;
    };
    const ownerDocument = { createElement: tag => createDocNode(tag) };
    const forkedTurns = [];
    const copiedItems = [];
    const editedItems = [];
    const callbacks = {
      icon: name => createDocNode(`icon-${name}`),
      copy: msg => copiedItems.push(msg.id),
      edit: msg => editedItems.push(msg.id),
      fork: tid => forkedTurns.push(tid),
    };

    const userRoot = createDocNode("article");
    userRoot.ownerDocument = ownerDocument;
    const bubble = createDocNode("div");
    bubble.className = "user-bubble";
    userRoot.append(bubble);
    const userItem = { id: "u-esm-1", type: "userMessage", messageMetadata: { editable: true, sentAtMs } };
    renderMessageActions(
      userRoot,
      userItem,
      {
        threadId: "t-esm",
        isLastUserMessage: true,
        editSupported: true,
        nowMs: sentAtMs,
        describeMessage: describeMessageObject,
      },
      callbacks,
    );
    const userPanel = userRoot.querySelector(".message-actions");
    assert.deepEqual(
      userPanel.children.map(c => c.tagName),
      ["TIME", "BUTTON", "BUTTON"],
    );
    assert.equal(userPanel.children[1].title, "复制用户消息");
    assert.equal(userPanel.children[2].title, "编辑并再次发送");
    const firstSpace = userRoot.messageActionBinding.space;
    // 相同签名原位复用且刷新最新 item
    const userItemV2 = { id: "u-esm-2", type: "userMessage", messageMetadata: { editable: true, sentAtMs } };
    renderMessageActions(
      userRoot,
      userItemV2,
      {
        threadId: "t-esm",
        isLastUserMessage: true,
        editSupported: true,
        nowMs: sentAtMs,
        describeMessage: describeMessageObject,
      },
      callbacks,
    );
    assert.strictEqual(userRoot.messageActionBinding.space, firstSpace);
    userPanel.children[1].onclick();
    userPanel.children[2].onclick();
    assert.deepEqual(copiedItems, ["u-esm-2"]);
    assert.deepEqual(editedItems, ["u-esm-2"]);

    const agentRoot = createDocNode("article");
    agentRoot.ownerDocument = ownerDocument;
    const agentItem = { id: "a-esm-1", type: "agentMessage", status: "completed", messageMetadata: { sentAtMs } };
    renderMessageActions(
      agentRoot,
      agentItem,
      {
        threadId: "t-esm",
        completed: true,
        forkSupported: true,
        readOnly: true,
        turnId: "turn-esm-1",
        nowMs: sentAtMs,
        describeMessage: describeMessageObject,
      },
      callbacks,
    );
    const agentPanel = agentRoot.querySelector(".message-actions");
    assert.deepEqual(
      agentPanel.children.map(c => c.tagName),
      ["BUTTON", "BUTTON", "TIME"],
    );
    assert.equal(agentPanel.children[0].title, "复制回复");
    assert.equal(agentRoot.messageActionBinding.more.menuOptions[0].label, "分支到新聊天");
    assert.equal(agentRoot.messageActionBinding.more.menuOptions[0].disabled, true);
    agentRoot.messageActionBinding.more.menuOptions[0].action();
    assert.deepEqual(forkedTurns, ["turn-esm-1"]);
  });
});

test("生产接入联动 3b：features/conversation/history-view.js 真实渲染链路向 features/messages/message-actions.js 传入 describeMessageObject", async () => {
  const createHistoryNode = (tag = "div", className = "", text = null) => {
    const el = makeMiniEl(tag);
    el.className = className;
    el.isConnected = true;
    el.scrollHeight = 0;
    el.scrollTop = 0;
    el.clientHeight = 600;
    if (text != null) el.textContent = text;
    el.replaceChildren = (...next) => {
      for (const old of el.children) old.parentNode = null;
      el.children = [];
      el.append(...next);
    };
    return el;
  };
  const ownerDocument = { createElement: tag => createHistoryNode(tag) };
  const makeAttachedNode = (tag, className = "", text = null) => {
    const el = createHistoryNode(tag, className, text);
    el.ownerDocument = ownerDocument;
    return el;
  };

  const sentAtMs = new Date(2026, 2, 5, 16, 45, 0).getTime();
  const threadObj = { id: "thread-hv-1", capabilities: { forkHistory: true, messageEdit: true, fork: true } };
  const observedInjections = [];

  // 先真实加载原生 features/messages/message-actions.js 以便在其外层做透明观测，同时保持真实 DOM 渲染逻辑完整运行
  await withHarnessMocks(mockModules(["popup"]), async maLoader => {
    const realMessageActions = await maLoader.importModule("features/messages/message-actions.js");
    await withHarnessMocks(
      mockModules(
        [
          "backgroundTasks",
          "clipboard",
          "notice",
          "scrollFollow",
          "stateBlock",
          "stores",
          "approvalState",
          "optionsState",
          "promptEditor",
          "skillCatalog",
          "sendTiming",
          "liveStore",
          "pendingState",
          "editedFiles",
          "mediaState",
          "messageEdit",
          "questionReply",
          "subagents",
          "toolInfo",
          "queueState",
          "relatedState",
          "related",
          "threadCache",
          "shellState",
        ],
        {
          markdown: { settleScrollAfterContentChange: () => false },
          messageActions: {
            renderMessageActions: (rootNode, item, options, callbacks) => {
              observedInjections.push({ itemId: item?.id, itemType: item?.type, describeMessage: options?.describeMessage });
              return realMessageActions.renderMessageActions(rootNode, item, options, callbacks);
            },
          },
          dom: { element: (tag, cls = "", txt = null) => makeAttachedNode(tag, cls, txt) },
          icons: { icon: name => makeAttachedNode("span", `ui-icon icon-${name}`) },
          coreActions: {
            renderItem: item => {
              const article = makeAttachedNode("article", item.type === "userMessage" ? "message user-message" : "message agent-message");
              if (item.type === "userMessage") article.append(makeAttachedNode("div", "user-bubble", item.text || ""));
              return article;
            },
          },
          paneRegistry: {
            readMainSessionState: () => ({ selectedId: "thread-hv-1", thread: threadObj }),
          },
          coreState: { session: { id: "s-hv", device: { id: "d-hv" } } },
          fork: { forkAvailable: () => true },
          historyState: {
            historyLoadButton: () => makeAttachedNode("button"),
            renderTurnPlan: () => makeAttachedNode("div"),
          },
          streamPacer: {
            feedStreamText: () => false,
            streamPacerRenderState: () => ({ displayedLength: 0, active: false }),
          },
          selectionState: { welcomeNode: () => makeAttachedNode("div") },
          transcriptEvents: { compactionAfterTurn: () => false },
          turnError: { renderTurnErrorNotice: () => makeAttachedNode("div") },
          activityState: {
            activityPresentation: () => ({}),
            finalMessageIndex: turn => (turn?.items || []).findLastIndex(it => it.type === "agentMessage"),
          },
          activity: { renderActivity: () => makeAttachedNode("div") },
          itemPresentation: {
            reconcileChildren(parent, list) {
              parent.replaceChildren(...list);
            },
          },
          media: { renderImageViewGroup: () => makeAttachedNode("details") },
          userContent: {
            loadMessageSkillChoices: asyncNoop,
            messageCopyText: item => item?.text || "",
          },
          actionCapabilities: { threadSentMessageEditAllowed: () => true },
          capabilities: {
            privateInputScope: () => "scope-hv",
            threadForkAllowed: () => true,
            threadForkHistoryAllowed: () => true,
          },
        },
      ),
      async hvLoader => {
        const { renderMessages } = await hvLoader.importModule("features/conversation/history-view.js");
        const { createWindowedTranscriptController } = await hvLoader.importModule("features/conversation/windowed-transcript.js");
        const turn = {
          id: "turn-hv-1",
          status: "completed",
          items: [
            { id: "u-hv-1", type: "userMessage", text: "请总结改动", messageMetadata: { editable: true, sentAtMs } },
            { id: "a-hv-1", type: "agentMessage", status: "completed", text: "已完成总结", messageMetadata: { sentAtMs } },
          ],
        };
        const turns = new Map([[turn.id, turn]]);
        const rootEl = makeAttachedNode("div", "messages");
        renderMessages(false, {
          mode: "main",
          threadId: "thread-hv-1",
          backend: "codex",
          thread: threadObj,
          root: rootEl,
          windowController: createWindowedTranscriptController(),
          turns,
          followMessages: false,
          sessionPlan: null,
          creating: false,
          capabilities: { allowEdit: true, allowFork: true, allowCreating: false },
          renderedItems: new Map(),
          renderedTurns: new Map(),
          renderedActivities: new Map(),
          historyError: null,
          historyInitialized: true,
          isReadOnly: () => false,
          isActiveThread: () => false,
          compactionLocked: () => false,
          getSortedTurns: () => [turn],
          scheduleMessages: noop,
          scheduleHistoryLoad: noop,
          loadHistory: asyncNoop,
          setFollowMessages: noop,
        });

        assert.equal(observedInjections.length, 2, "应同时渲染用户消息与助手消息的操作栏");
        for (const entry of observedInjections) {
          assert.equal(typeof entry.describeMessage, "function", `history-view.js 必须向 ${entry.itemType} 注入 describeMessageObject`);
          assert.equal(entry.describeMessage.name, "describeMessageObject");
        }

        const panels = rootEl.querySelectorAll(".message-actions");
        assert.equal(panels.length, 2);
        // 用户消息：[TIME, 复制用户消息, 编辑并再次发送]
        assert.deepEqual(
          panels[0].children.map(c => c.tagName),
          ["TIME", "BUTTON", "BUTTON"],
        );
        assert.equal(panels[0].children[1].title, "复制用户消息");
        assert.equal(panels[0].children[2].title, "编辑并再次发送");
        // 助手消息：[复制回复, 更多(分支到新聊天), TIME]
        assert.deepEqual(
          panels[1].children.map(c => c.tagName),
          ["BUTTON", "BUTTON", "TIME"],
        );
        assert.equal(panels[1].children[0].title, "复制回复");
        assert.equal(panels[1].children[1].menuOptions[0].label, "分支到新聊天");
        assert.equal(panels[1].children[1].menuOptions[0].disabled, false);
      },
    );
  });
});

test("[R1-P1] ARCH-005：backgroundOutput 空串不误屏蔽延迟水合、hasPendingRequests 禁分支与 task-views.js 真实接入 describeTaskObject/buildTaskActionDescriptors", async () => {
  // 1) commandExecution.backgroundOutput === "" 不得误屏蔽 aggregatedOutput 延迟存根
  const emptyBgWithDeferredAgg = describeToolOutputPipeline({
    type: "commandExecution",
    command: "npm test",
    backgroundOutput: "",
    aggregatedOutput: {
      deferred: true,
      blobId: "b-agg-after-empty-bg",
      byteLen: 32768,
      preview: "running suite...",
    },
  });
  assert.equal(emptyBgWithDeferredAgg.mode, "deferred");
  assert.equal(emptyBgWithDeferredAgg.needsHydration, true);
  assert.equal(emptyBgWithDeferredAgg.blobId, "b-agg-after-empty-bg");

  // 无延迟存根且 backgroundOutput === "" 时安全返回 empty 且不触发延迟水合
  const emptyBgNoStub = describeToolOutputPipeline({
    type: "commandExecution",
    command: "true",
    backgroundOutput: "",
  });
  assert.equal(emptyBgNoStub.mode, "empty");
  assert.equal(emptyBgNoStub.needsHydration, false);

  // 非空有效 backgroundOutput 存在时优先直接展示内联文本并跳过早期 aggregatedOutput 延迟存根
  const nonEmptyBgOverridesDeferredAgg = describeToolOutputPipeline({
    type: "commandExecution",
    command: "npm test",
    backgroundOutput: "all 42 tests passed",
    aggregatedOutput: {
      deferred: true,
      blobId: "b-agg-stale",
      byteLen: 16384,
      preview: "running...",
    },
  });
  assert.equal(nonEmptyBgOverridesDeferredAgg.mode, "inline");
  assert.equal(nonEmptyBgOverridesDeferredAgg.needsHydration, false);

  // 2) describeMessageObject：hasPendingRequests=true 必须禁用分支并给出审批/提问原因
  const pendingForkDesc = describeMessageObject(
    { role: "assistant", text: "阶段结论", completed: true, turnId: "t-req-1" },
    { backend: "codex", completed: true, hasPendingRequests: true },
  );
  assert.equal(pendingForkDesc.forkVisible, true);
  assert.equal(pendingForkDesc.forkDisabled, true);
  assert.equal(pendingForkDesc.canFork, false);
  assert.match(pendingForkDesc.disabledReasons.fork, /审批|提问/);

  // 3) task-views.js：注入 describeTaskObject/buildTaskActionDescriptors 与未注入纯 root 降级模式 100% 等价
  await withHarnessMocks(
    mockModules(["mobileScreen"], {
      button: {
        createButton: ({ label, className }) => makeMiniEl("button", className, label),
      },
      icons: { icon: name => makeMiniEl("span", `icon-${name}`) },
      dom: {
        element: (tag, cls, text) => makeMiniEl(tag, cls, text),
        button: (label, _a, _c, cls) => makeMiniEl("button", cls, label),
      },
      clipboard: { copyText: async () => true },
      format: {
        formatDateTime: () => "2026-12-11 10:00",
        formatDurationMs: () => "3s",
        formatResponsiveDateTimeParts: () => null,
      },
    }),
    async loader => {
      const { resolveTaskViewActions } = await loader.importModule("task-views.js");
      let describeCalls = 0;
      let buildCalls = 0;
      const cases = [
        {
          name: "运行中可停止",
          task: { id: "task-1", status: "running", canStop: true, token: "tok-1", command: "npm test" },
          env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
          expectedStop: { present: true, disabled: false, loading: false, label: "停止任务" },
        },
        {
          name: "只读态隐藏停止",
          task: { id: "task-2", status: "running", canStop: true, token: "tok-2", command: "npm test" },
          env: { connected: true, readOnly: true, sessionAvailable: true, supportsStop: true },
          expectedStop: { present: false },
        },
        {
          name: "缺少 token 隐藏停止",
          task: { id: "task-3", status: "running", canStop: true, token: "", command: "npm test" },
          env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
          expectedStop: { present: false },
        },
        {
          name: "正在请求停止保留 loading",
          task: { id: "task-4", status: "running", canStop: true, token: "tok-4", stopReceiptState: "requesting" },
          env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
          expectedStop: { present: true, disabled: true, loading: true, label: "正在请求停止" },
        },
        {
          name: "结果待确认保留禁用态",
          task: { id: "task-5", status: "running", canStop: true, token: "tok-5", stopReceiptState: "unknown" },
          env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
          expectedStop: { present: true, disabled: true, loading: false, label: "结果待确认" },
        },
        {
          name: "自然完成隐藏停止",
          task: { id: "task-6", status: "completed", canStop: false, token: "tok-6", stopReceiptState: "requested" },
          env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
          expectedStop: { present: false },
        },
      ];
      for (const c of cases) {
        const handlers = { onStop: noop, onOpenDetail: noop };
        const injected = resolveTaskViewActions(c.task, c.env, handlers, {
          describeTask: (t, e) => {
            describeCalls += 1;
            return describeTaskObject(t, e);
          },
          buildTaskActions: (t, e, h) => {
            buildCalls += 1;
            return buildTaskActionDescriptors(t, e, h);
          },
        });
        const injStop = injected.actions.find(a => a.value === "stop") || null;
        assert.equal(Boolean(injStop), c.expectedStop.present, `${c.name}: 注入模式停止入口存在性`);
        if (c.expectedStop.present) {
          assert.equal(injStop.disabled, c.expectedStop.disabled, `${c.name}: disabled`);
          assert.equal(injStop.loading, c.expectedStop.loading, `${c.name}: loading`);
          assert.equal(injStop.label, c.expectedStop.label, `${c.name}: label`);
        }
      }
      assert.throws(
        () => resolveTaskViewActions(cases[0].task, cases[0].env, { onStop: noop }),
        /显式注入 describeTask 与 buildTaskActions/,
        "未注入能力描述器时必须抛出明确错误，不再静默回退至本地副本",
      );
      assert.equal(describeCalls, cases.length);
      assert.equal(buildCalls, cases.length);
    },
  );
});

test("[R2-P1] ARCH-005：session-tools.js（桌面 reader-tabs 与移动端）完整透传 describeTask / buildTaskActions 至 task-views.js", async () => {
  const desktopTaskCalls = [];
  const mobileTaskCalls = [];
  let isDesktopViewport = true;

  const makeEl = (tag = "div") => {
    const el = makeMiniEl(tag);
    el.classList = {
      add: noop,
      remove: noop,
      toggle: noop,
      contains: () => false,
    };
    el.after = noop;
    el.before = noop;
    el.focus = noop;
    el.remove = noop;
    el.contains = () => false;
    el.scrollIntoView = noop;
    el.addEventListener = noop;
    el.removeEventListener = noop;
    el.insertBefore = child => {
      el.children.push(child);
      return child;
    };
    el.querySelector = () => null;
    el.querySelectorAll = () => [];
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
    el.clientWidth = 800;
    return el;
  };

  await withHarnessMocks(
    {
      ...mockModules(["platform", "datetime", "fileIcons", "popup"], {
        button: { createButton: ({ label, className }) => makeEl("button", className, label) },
        icons: { icon: name => makeEl(`icon-${name}`) },
        sessionFiles: {
          mountSessionFiles: () => ({ open: noop, updateContext: noop, setVisible: noop, dispose: noop }),
        },
        subagentViews: {
          mountSubagentsView: () => ({ open: noop, updateContext: noop, setVisible: noop, dispose: noop }),
          mountMobileSubagentsView: () => ({ open: noop, dispose: noop, isClosing: () => false }),
        },
        taskViews: {
          mountTaskLauncher: () => ({ open: noop, updateContext: noop, setVisible: noop, dispose: noop }),
          mountTaskView: (_view, opts) => {
            desktopTaskCalls.push(opts);
            return { open: noop, updateContext: noop, setVisible: noop, dispose: noop };
          },
          mountMobileTaskView: (_ws, opts) => {
            mobileTaskCalls.push(opts);
            return { open: noop, updateContext: noop, dispose: noop, isClosing: () => false };
          },
        },
      }),
      "session-tools/changes-pages.js": {
        mountSessionToolPages: () => ({ open: noop, hide: noop, updateContext: noop, dispose: noop }),
      },
      "session-tools/reader-layout.js": {
        createReaderLayout: () => ({
          getPreferredWidth: () => 400,
          syncLayout: noop,
          finishDrag: noop,
          finishReaderMotion: noop,
          isSteadyOpen: () => true,
          pulseTransientClass: noop,
          syncBoundsForSidebarChange: () => 400,
          dispose: noop,
        }),
      },
      "ui/panel-push-motion.js": {
        applyConversationGpuShift: () => null,
        classifyPushTransition: () => "none",
        clearConversationGpuShift: noop,
      },
    },
    async loader => {
      const { mountSessionTools } = await loader.importModule("session-tools.js");
      const workspace = makeEl("div");
      const trigger = makeEl("button");
      const tools = mountSessionTools({
        workspace,
        trigger,
        getContext: () => ({
          deviceId: "dev-task-host",
          cacheScope: "scope-1",
          threadId: "t-task-1",
          creating: false,
          connected: true,
          readOnly: false,
        }),
        readTasks: async () => ({ ok: true }),
        stopTask: async () => ({ ok: true }),
        describeTask: describeTaskObject,
        buildTaskActions: buildTaskActionDescriptors,
      });

      // 1) 桌面端 reader-tabs.js 打开后台任务详情标签页，必须透传真实描述器
      isDesktopViewport = true;
      tools.openTask({ id: "bg-desk-1", name: "桌面任务" });
      assert.equal(desktopTaskCalls.length, 1, "桌面端 openTask 必须调用 reader-tabs -> mountTaskView");
      assert.equal(desktopTaskCalls[0].describeTask, describeTaskObject);
      assert.equal(desktopTaskCalls[0].buildTaskActions, buildTaskActionDescriptors);

      // 2) 移动端 taskPageFor 打开全屏任务页，必须透传真实描述器给 mountMobileTaskView
      isDesktopViewport = false;
      tools.openTask({ id: "bg-mob-1", name: "手机任务" });
      assert.equal(mobileTaskCalls.length, 1, "移动端 openTask 必须调用 mountMobileTaskView");
      assert.equal(mobileTaskCalls[0].describeTask, describeTaskObject);
      assert.equal(mobileTaskCalls[0].buildTaskActions, buildTaskActionDescriptors);

      tools.dispose();
    },
    {
      globals: {
        document: {
          hidden: false,
          createElement: tag => makeEl(tag),
          addEventListener: noop,
          removeEventListener: noop,
        },
        window: {
          matchMedia: () => ({
            get matches() {
              return isDesktopViewport;
            },
            addEventListener: noop,
            removeEventListener: noop,
          }),
          addEventListener: noop,
          removeEventListener: noop,
        },
      },
    },
  );
});

function createMinimalBrowserGlobals() {
  const noop = () => {};
  const classList = () => ({ add: noop, remove: noop, toggle: noop, contains: () => false });
  const makeNode = () => ({
    style: {},
    dataset: {},
    classList: classList(),
    setAttribute: noop,
    getAttribute: () => null,
    append: noop,
    addEventListener: noop,
    removeEventListener: noop,
  });
  const loc = {
    protocol: "http:",
    origin: "http://127.0.0.1",
    href: "http://127.0.0.1/",
    hash: "",
    pathname: "/",
    search: "",
  };
  const matchMedia = () => ({ matches: false, addEventListener: noop, removeEventListener: noop });
  const win = {
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    matchMedia,
    location: loc,
    innerWidth: 1280,
    innerHeight: 800,
  };
  return {
    window: win,
    location: loc,
    matchMedia,
    document: {
      hidden: false,
      documentElement: { style: {}, dataset: {}, classList: classList(), getAttribute: () => null, setAttribute: noop },
      body: { append: noop, appendChild: noop, classList: classList() },
      head: { append: noop, appendChild: noop },
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: makeNode,
    },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  };
}

test("ARCH-R45 buildCopyPathMenuItem: 完整路径与相对路径菜单项构造、禁用原因与可选回调", () => {
  assert.equal(
    buildCopyPathMenuItem({
      value: "copyPath",
      label: "复制路径",
      pathValue: "",
      canCopy: true,
    }),
    null,
  );
  assert.equal(
    buildCopyPathMenuItem({
      value: "copyRelativePath",
      label: "复制相对路径",
      pathValue: "src/app.js",
      canCopy: false,
      invalidKeep: false,
      includeDisabled: false,
    }),
    null,
  );

  const copied = [];
  const enabled = buildCopyPathMenuItem({
    value: "copyPath",
    label: "复制路径",
    pathValue: "E:\\repo\\src\\app.js",
    canCopy: true,
    disabledReason: "不应透传",
    onCopy: value => copied.push(value),
  });
  assert.equal(enabled.value, "copyPath");
  assert.equal(enabled.label, "复制路径");
  assert.equal(enabled.icon, "copy");
  assert.equal(enabled.disabled, false);
  assert.equal("disabledReason" in enabled, false);
  assert.equal(typeof enabled.action, "function");
  enabled.action();
  assert.deepEqual(copied, ["E:\\repo\\src\\app.js"]);

  const disabledKept = buildCopyPathMenuItem({
    value: "copyRelativePath",
    label: "复制相对路径",
    pathValue: "src/app.js",
    canCopy: false,
    disabledReason: "目标归属已失效",
    invalidKeep: true,
    onCopy: null,
  });
  assert.deepEqual(disabledKept, {
    value: "copyRelativePath",
    label: "复制相对路径",
    icon: "copy",
    disabled: true,
    disabledReason: "目标归属已失效",
  });
});

test("ARCH-R45 createPendingBackListener: Escape 按键与原生返回事件的阻断、按键过滤与回调触发", () => {
  let blocked = false;
  let backCalls = 0;
  const keyListener = createPendingBackListener({
    isBlocked: () => blocked,
    onBack: () => backCalls++,
    requiredKey: "Escape",
  });
  const nativeListener = createPendingBackListener({
    isBlocked: () => blocked,
    onBack: () => backCalls++,
  });

  const makeEvent = (key = "", defaultPrevented = false) => {
    const calls = [];
    return {
      key,
      defaultPrevented,
      calls,
      preventDefault() {
        calls.push("preventDefault");
      },
      stopImmediatePropagation() {
        calls.push("stopImmediatePropagation");
      },
    };
  };

  const enterEv = makeEvent("Enter");
  keyListener(enterEv);
  assert.equal(backCalls, 0);
  assert.deepEqual(enterEv.calls, []);

  const escEv = makeEvent("Escape");
  keyListener(escEv);
  assert.equal(backCalls, 1);
  assert.deepEqual(escEv.calls, ["preventDefault", "stopImmediatePropagation"]);

  const nativeEv = makeEvent("");
  nativeListener(nativeEv);
  assert.equal(backCalls, 2);
  assert.deepEqual(nativeEv.calls, ["preventDefault", "stopImmediatePropagation"]);

  const preventedEv = makeEvent("Escape", true);
  keyListener(preventedEv);
  nativeListener(preventedEv);
  assert.equal(backCalls, 2);

  blocked = true;
  keyListener(makeEvent("Escape"));
  nativeListener(makeEvent(""));
  assert.equal(backCalls, 2);

  blocked = false;
  const noCallbackListener = createPendingBackListener({ isBlocked: () => false, onBack: null });
  const evNoCb = makeEvent("");
  noCallbackListener(evNoCb);
  assert.deepEqual(evNoCb.calls, []);
});

test("ARCH-R45 clampPromptOptimizationOffsetItem: 克隆钳位 _offset、保留有限 _order 与三入口一致", () => {
  assert.equal(clampPromptOptimizationOffsetItem(null, 10), null);
  assert.equal(clampPromptOptimizationOffsetItem("raw", 10), "raw");

  const src = { name: "demo", _offset: 99, _order: 2 };
  const clamped = clampPromptOptimizationOffsetItem(src, 5);
  assert.notEqual(clamped, src);
  assert.deepEqual(clamped, { name: "demo", _offset: 5, _order: 2 });
  assert.equal(src._offset, 99);

  assert.deepEqual(clampPromptOptimizationOffsetItem({ path: "a.js", _offset: -4, _order: Number.NaN }, 10), {
    path: "a.js",
    _offset: 0,
    _order: Number.NaN,
  });
  assert.deepEqual(clampPromptOptimizationOffsetItem({ text: "q", _offset: Number.POSITIVE_INFINITY }, 10), {
    text: "q",
    _offset: Number.POSITIVE_INFINITY,
  });

  const sample = [{ id: "1", _offset: 12, _order: 1 }];
  assert.deepEqual(clampPromptOptimizationSkills("abc\r\nde", sample), [{ id: "1", _offset: 6, _order: 1 }]);
  assert.deepEqual(clampPromptOptimizationFileMentions("abc\r\nde", sample), [{ id: "1", _offset: 6, _order: 1 }]);
  assert.deepEqual(clampPromptOptimizationInlineQuotes("abc\r\nde", sample), [{ id: "1", _offset: 6, _order: 1 }]);
});

test("ARCH-R45 thread-cache: isValidModelCatalogEntry 与 backfillStaleDiskModelCache 单条/全量回填", async () => {
  await withHarnessMocks(
    {},
    async loader => {
      const { isValidModelCatalogEntry, backfillStaleDiskModelCache } = await loader.importModule("features/session/thread-cache.js");
      assert.equal(isValidModelCatalogEntry(null), false);
      assert.equal(isValidModelCatalogEntry({}), false);
      assert.equal(isValidModelCatalogEntry({ model: 123 }), false);
      assert.equal(isValidModelCatalogEntry({ model: "gpt-5" }), true);
      assert.equal(isValidModelCatalogEntry({ model: "gpt-5", hiddenByInstance: true, supportedReasoningEfforts: [] }), true);
      assert.equal(isValidModelCatalogEntry({ model: "gpt-5", hiddenByInstance: "yes" }), false);
      assert.equal(isValidModelCatalogEntry({ model: "gpt-5", supportedReasoningEfforts: "high" }), false);

      const persisted = [];
      await backfillStaleDiskModelCache({
        readEntries: async () => [{ id: "global", value: { version: 8, loadedAt: 100 } }],
        isCurrent: () => true,
        canBackfill: (_id, disk) => Boolean(disk),
        persistStale: async (id, record) => persisted.push([id, record]),
      });
      assert.deepEqual(persisted, [["global", { version: 8, loadedAt: 100, needsRevalidate: true }]]);

      persisted.length = 0;
      await backfillStaleDiskModelCache({
        readEntries: async () => [
          null,
          { id: 42, value: { loadedAt: 1 } },
          { id: "updated", value: { loadedAt: 1 } },
          { id: "rejected", value: { loadedAt: 2 } },
          { id: "claude-1", value: { loadedAt: 3 } },
        ],
        isCurrent: () => true,
        updatedIds: new Set(["updated"]),
        canBackfill: id => id !== "rejected",
        persistStale: async (id, record) => persisted.push([id, record]),
      });
      assert.deepEqual(persisted, [["claude-1", { loadedAt: 3, needsRevalidate: true }]]);

      persisted.length = 0;
      await backfillStaleDiskModelCache({
        readEntries: async () => [{ id: "stale-gen", value: { loadedAt: 1 } }],
        isCurrent: () => false,
        canBackfill: () => true,
        persistStale: async (id, record) => persisted.push([id, record]),
      });
      assert.deepEqual(persisted, []);
    },
    { globals: createMinimalBrowserGlobals() },
  );
});

test("ARCH-R45 session-send-controller: isSendPaneOnline、reportSendSidebarFailure 与 isSameSendOwnershipTarget", async () => {
  await withHarnessMocks(
    {},
    async loader => {
      const { isSendPaneOnline, reportSendSidebarFailure, isSameSendOwnershipTarget } = await loader.importModule(
        "features/composer/session-send-controller.js",
      );

      assert.equal(isSendPaneOnline({ primaryMain: true }, { getBackend: () => "claude", isBackendConnected: () => false, isMainConnected: () => true }), true);
      assert.equal(
        isSendPaneOnline({ primaryMain: false }, { getBackend: () => "claude", isBackendConnected: b => b === "claude", isMainConnected: () => false }),
        true,
      );
      assert.equal(
        isSendPaneOnline({ primaryMain: false }, { getBackend: () => "codex", isBackendConnected: b => b === "claude", isMainConnected: () => true }),
        false,
      );
      assert.equal(isSendPaneOnline(undefined, { getBackend: () => "claude", isBackendConnected: () => false, isMainConnected: () => true }), true);
      assert.equal(isSendPaneOnline({ primaryMain: false }, { getBackend: null, isBackendConnected: () => false, isMainConnected: () => true }), true);

      const recorded = [];
      reportSendSidebarFailure(new TypeError("net"), {
        isAuthorized: () => true,
        record: (name, detail) => recorded.push([name, detail]),
      });
      reportSendSidebarFailure(null, {
        isAuthorized: () => true,
        record: (name, detail) => recorded.push([name, detail]),
      });
      reportSendSidebarFailure(new Error("ignored"), {
        isAuthorized: () => false,
        record: (name, detail) => recorded.push([name, detail]),
      });
      assert.deepEqual(recorded, [
        ["remote.send.sidebar", { phase: "failure", errorType: "TypeError" }],
        ["remote.send.sidebar", { phase: "failure", errorType: "Error" }],
      ]);

      const baseTarget = {
        isScopeValid: () => true,
        currentThreadId: () => "t-1",
        expectedThreadId: "t-1",
        pane: { bindingToken: 3, bindingEpoch: 7 },
        expectedBindingToken: 3,
        expectedBindingEpoch: 7,
        currentScope: () => "scope-a",
        expectedScope: "scope-a",
        getConnectionVersion: () => 11,
        expectedConnectionVersion: 11,
      };
      assert.equal(isSameSendOwnershipTarget(baseTarget), true);
      assert.equal(isSameSendOwnershipTarget({ ...baseTarget, isScopeValid: () => false }), false);
      assert.equal(isSameSendOwnershipTarget({ ...baseTarget, currentThreadId: () => "t-2" }), false);
      assert.equal(isSameSendOwnershipTarget({ ...baseTarget, pane: { bindingToken: 4, bindingEpoch: 7 } }), false);
      assert.equal(isSameSendOwnershipTarget({ ...baseTarget, pane: { bindingToken: 3, bindingEpoch: 8 } }), false);
      assert.equal(isSameSendOwnershipTarget({ ...baseTarget, currentScope: () => "scope-b" }), false);
      assert.equal(isSameSendOwnershipTarget({ ...baseTarget, getConnectionVersion: () => 12 }), false);
    },
    { globals: createMinimalBrowserGlobals() },
  );
});

test("ARCH-R45 session-menu-controller: buildLiveTriggerContext 与 buildEscapedMenuSuppressionEntry", async () => {
  await withHarnessMocks(
    {},
    async loader => {
      const { buildLiveTriggerContext, buildEscapedMenuSuppressionEntry } = await loader.importModule("features/composer/session-menu-controller.js");

      assert.deepEqual(
        buildLiveTriggerContext(null, () => ({ query: "x" })),
        {
          rawQuery: null,
          promptText: "",
          boundaryOffsets: null,
          selection: null,
        },
      );

      let queryCalled = 0;
      const expanded = buildLiveTriggerContext({ collapsed: false, value: "/help", minStart: 0, tokenOffsets: [0], selection: { pmFrom: 2 } }, () => {
        queryCalled++;
        return { query: "help" };
      });
      assert.equal(queryCalled, 0);
      assert.deepEqual(expanded, {
        rawQuery: null,
        promptText: "/help",
        boundaryOffsets: [0],
        selection: { pmFrom: 2 },
      });

      const receivedArgs = [];
      const slashCtx = buildLiveTriggerContext(
        { collapsed: true, value: "hi /cmd", minStart: 3, tokenOffsets: [3], selection: { pmFrom: 7 } },
        (snap, opts) => {
          receivedArgs.push([snap.value, opts]);
          return { start: 3, query: "cmd" };
        },
      );
      assert.deepEqual(receivedArgs, [["hi /cmd", { minStart: 3 }]]);
      assert.deepEqual(slashCtx, {
        rawQuery: { start: 3, query: "cmd" },
        promptText: "hi /cmd",
        boundaryOffsets: [3],
        selection: { pmFrom: 7 },
      });

      assert.equal(buildEscapedMenuSuppressionEntry(null, "/abc", "scope-1"), null);
      assert.deepEqual(buildEscapedMenuSuppressionEntry({ start: 2, raw: "İopen", query: "iopen" }, "hi /İopen tail", "scope-1"), {
        reason: "escaped",
        start: 2,
        queryRaw: "İopen",
        rawLen: 6,
        tailLen: 6,
        scope: "scope-1",
      });
      assert.deepEqual(buildEscapedMenuSuppressionEntry({ start: 4, query: "file" }, "see @file", "scope-2"), {
        reason: "escaped",
        start: 4,
        queryRaw: "file",
        rawLen: 5,
        tailLen: 0,
        scope: "scope-2",
      });
    },
    { globals: createMinimalBrowserGlobals() },
  );
});

test("ARCH-R45 session-composer: evaluateComposerBusinessReadOnly 覆盖新建、空线程与 includeUnloadedFixedThread 布尔场景", async () => {
  await withHarnessMocks(
    {},
    async loader => {
      const { evaluateComposerBusinessReadOnly } = await loader.importModule("features/composer/session-composer.js");

      // 1) 新建会话短路（不调用 getThreadId / getActiveThread）
      let threadCalls = 0;
      assert.equal(
        evaluateComposerBusinessReadOnly({
          isCreating: () => true,
          getSession: () => ({ readOnly: false }),
          getThreadId: () => {
            threadCalls++;
            return "t-1";
          },
          getActiveThread: () => null,
          isMissing: () => false,
          isThreadReadOnly: () => false,
        }),
        false,
      );
      assert.equal(threadCalls, 0);
      assert.equal(
        evaluateComposerBusinessReadOnly({
          isCreating: () => true,
          getSession: () => ({ readOnly: true }),
          getThreadId: () => "",
          getActiveThread: () => null,
          isMissing: () => false,
          isThreadReadOnly: () => false,
        }),
        true,
      );

      // 2) 空线程 ID 检查 session 与全局只读
      assert.equal(
        evaluateComposerBusinessReadOnly({
          isCreating: () => false,
          getSession: () => null,
          getThreadId: () => "",
          getActiveThread: () => null,
          isMissing: () => false,
          isThreadReadOnly: () => false,
        }),
        true,
      );

      // 3) 差异表核心行：fixedThread && !t 时 includeUnloadedFixedThread: true -> 只读，false -> 不因未加载阻断提示词优化
      const unloadedSideBase = {
        isCreating: () => false,
        getSession: () => ({ readOnly: false }),
        getThreadId: () => "t-side",
        getActiveThread: () => null,
        isMissing: () => false,
        fixedThread: true,
        isThreadReadOnly: () => false,
      };
      assert.equal(evaluateComposerBusinessReadOnly({ ...unloadedSideBase, includeUnloadedFixedThread: true }), true);
      assert.equal(evaluateComposerBusinessReadOnly({ ...unloadedSideBase, includeUnloadedFixedThread: false }), false);

      // 4) 缺失、侧边关闭、外部占用与线程级只读
      assert.equal(evaluateComposerBusinessReadOnly({ ...unloadedSideBase, isMissing: () => true, includeUnloadedFixedThread: false }), true);
      assert.equal(
        evaluateComposerBusinessReadOnly({
          ...unloadedSideBase,
          getActiveThread: () => ({ id: "t-side", sideThreadClosed: true }),
          includeUnloadedFixedThread: false,
        }),
        true,
      );
      assert.equal(
        evaluateComposerBusinessReadOnly({
          ...unloadedSideBase,
          getActiveThread: () => ({ id: "t-side", sideThreadExpired: true }),
          includeUnloadedFixedThread: false,
        }),
        true,
      );
      assert.equal(
        evaluateComposerBusinessReadOnly({
          ...unloadedSideBase,
          getActiveThread: () => ({ id: "t-side", ephemeral: false, sideThreadExpired: true }),
          includeUnloadedFixedThread: false,
        }),
        false,
      );
      assert.equal(
        evaluateComposerBusinessReadOnly({
          ...unloadedSideBase,
          getActiveThread: () => ({ id: "t-side", externalWriter: true }),
          includeUnloadedFixedThread: false,
        }),
        true,
      );
      assert.equal(
        evaluateComposerBusinessReadOnly({
          ...unloadedSideBase,
          getActiveThread: () => ({ id: "t-side" }),
          isThreadReadOnly: id => id === "t-side",
          includeUnloadedFixedThread: false,
        }),
        true,
      );
      assert.equal(
        evaluateComposerBusinessReadOnly({
          ...unloadedSideBase,
          getActiveThread: () => ({ id: "t-side" }),
          includeUnloadedFixedThread: true,
        }),
        false,
      );
    },
    { globals: createMinimalBrowserGlobals() },
  );
});

test("ARCH-R45 r45-14-4：resolveMessageSentAtMs 空值安全与正有限毫秒戳提取", () => {
  const cases = [
    [{ sentAtMs: 1_700_000_000_000 }, 1_700_000_000_000],
    [{ messageMetadata: { sentAtMs: 1_700_000_000_123 } }, 1_700_000_000_123],
    [{ sentAtMs: 1_700_000_000_001, messageMetadata: { sentAtMs: 1_700_000_000_002 } }, 1_700_000_000_001],
    [{ sentAtMs: null, messageMetadata: { sentAtMs: 1_700_000_000_003 } }, 1_700_000_000_003],
    [null, null],
    [undefined, null],
    [{}, null],
    [{ sentAtMs: 0 }, null],
    [{ sentAtMs: -10 }, null],
    [{ sentAtMs: Number.NaN }, null],
    [{ sentAtMs: Number.POSITIVE_INFINITY }, null],
    [{ sentAtMs: "1700000000000" }, null],
  ];
  for (const [input, expected] of cases) {
    assert.equal(resolveMessageSentAtMs(input), expected);
  }
});
