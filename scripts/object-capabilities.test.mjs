// ARCH-005 对象能力描述器与首批生产消费点纯原生 ESM 单元测试（零 VM / 零 harness-source / 零 CSS 读取）。
import assert from "node:assert/strict";
import test from "node:test";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import {
  DEFAULT_TOOL_OUTPUT_INLINE_CHARS,
  WORKSPACE_ANDROID_MAX_BROWSER_BYTES,
  WORKSPACE_LARGE_BINARY_MAX_PREVIEW_BYTES,
  WORKSPACE_PDF_MAX_PREVIEW_BYTES,
  buildMessageMenuDescriptors,
  buildTaskActionDescriptors,
  buildWorkspaceTargetMenuDescriptors,
  describeMessageObject,
  describeTaskObject,
  describeToolOutputPipeline,
  describeWorkspaceTarget,
  inferWorkspaceTargetFallbackCapabilities,
  isDeferredToolOutputStub
} from "../assets/harness/core/object-capabilities.js";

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
      size: 2048
    },
    {
      isDesktop: true,
      readOnly: false,
      showIndependentWindow: true,
      canOpenIndependentWindow: true,
      canQuote: true
    }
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
      size: 1024
    },
    {
      isDesktop: true,
      readOnly: false,
      canQuote: true,
      supportsDelete: true
    }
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
      size: 1024
    },
    {
      isDesktop: true,
      readOnly: true,
      canQuote: true,
      supportsDelete: true
    }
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
      relativePath: "src/components"
    },
    {
      isDesktop: true,
      canOpenFile: false,
      canQuote: true
    }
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
      status: "D"
    },
    { isDesktop: true, canQuote: true }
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
      status: "deleted"
    },
    { isDesktop: true, canQuote: true }
  );
  assert.equal(deletedBinChange.canOpen, false);
  assert.equal(deletedBinChange.canOpenChange, false);

  // 1e. Android 媒体与体积预算边界：PDF 禁止浏览器打开，>4MiB 图片禁止浏览器打开，ICO 归入光栅图支持预览
  const androidPdf = describeWorkspaceTarget(
    { kind: "file", path: "docs/spec.pdf", size: 1024 * 1024 },
    { android: true, isDesktop: false }
  );
  assert.equal(androidPdf.canOpen, true);
  assert.equal(androidPdf.canPreviewMedia, true);
  assert.equal(androidPdf.canOpenBrowser, false);
  assert.equal(androidPdf.canOpenInExternal, false);
  assert.equal(androidPdf.canRevealInExplorer, false);

  const androidHugeImg = describeWorkspaceTarget(
    { kind: "file", path: "assets/banner.png", size: WORKSPACE_ANDROID_MAX_BROWSER_BYTES + 1 },
    { android: true, isDesktop: false }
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
    revealFile: () => invoked.push("reveal")
  };

  // 普通可写文件完整菜单
  const items = buildWorkspaceTargetMenuDescriptors(
    {
      kind: "file",
      path: "docs/preview.html",
      fullPath: "E:\\repo\\docs\\preview.html",
      relativePath: "docs/preview.html",
      size: 512
    },
    {
      isDesktop: true,
      readOnly: false,
      showIndependentWindow: true,
      canOpenIndependentWindow: true,
      opening,
      canQuote: true,
      supportsDelete: true
    },
    {
      onOpenFile: () => invoked.push("open"),
      onOpenIndependentWindow: () => invoked.push("window"),
      onOpenBrowser: () => invoked.push("browser"),
      onQuote: (rel, info) => invoked.push(["quote", rel, info.isDirectory]),
      onCopyPath: v => invoked.push(["copy", v]),
      onCopyRelativePath: v => invoked.push(["copyRel", v]),
      onDelete: p => invoked.push(["delete", p])
    }
  );
  assert.deepEqual(
    items.map(i => i.value),
    ["openFile", "openPreviewWindow", "openBrowser", "revealFile", "openIn", "quoteFile", "copyPath", "copyRelativePath", "deleteTarget"]
  );
  assert.equal(items.find(i => i.value === "copyPath").separatorBefore, true);
  assert.equal(items.find(i => i.value === "deleteTarget").separatorBefore, true);
  assert.equal(items.find(i => i.value === "openIn").submenuKey, "k1");
  assert.equal(items.find(i => i.value === "quoteFile").label, "引用此文件到输入框");

  items.find(i => i.value === "revealFile").action();
  items.find(i => i.value === "quoteFile").action();
  items.find(i => i.value === "deleteTarget").action();
  assert.deepEqual(invoked, [
    "reveal",
    ["quote", "docs/preview.html", false],
    ["delete", "E:\\repo\\docs\\preview.html"]
  ]);

  // 已删除二进制变更：顶部无打开项时，复制区首项不得有悬空分隔线
  const binDeletedItems = buildWorkspaceTargetMenuDescriptors(
    {
      kind: "change",
      path: "dist/out.7z",
      fullPath: "E:\\repo\\dist\\out.7z",
      relativePath: "dist/out.7z",
      status: "D"
    },
    { isDesktop: true, opening, canQuote: true },
    {
      onOpenChange: () => {},
      onQuote: () => {},
      onCopyPath: () => {},
      onCopyRelativePath: () => {}
    }
  );
  assert.deepEqual(binDeletedItems.map(i => i.value), ["copyPath", "copyRelativePath"]);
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
        openInCategory: "none"
      }
    },
    { isDesktop: true, canQuote: true },
    { onQuote: () => {}, onCopyPath: () => {} }
  );
  assert.equal(dirFromBackend.find(i => i.value === "quoteFile")?.label, "引用此目录到输入框");

  const outsideItems = buildWorkspaceTargetMenuDescriptors(
    {
      kind: "file",
      path: "C:/Users/dev/.codex/config.toml",
      fullPath: "C:\\Users\\dev\\.codex\\config.toml",
      relativePath: "",
      capabilities: { exists: true, outsideWorkspace: true, canPreview: true }
    },
    { isDesktop: true, canQuote: true },
    { onOpenFile: () => {}, onQuote: () => {}, onCopyPath: () => {} }
  );
  assert.equal(outsideItems.some(i => i.value === "quoteFile"), false);

  // includeDisabled=true 保留禁用原因，便于工具栏或调试面板展示说明
  const withDisabled = buildWorkspaceTargetMenuDescriptors(
    { kind: "file", path: "docs/index.html", fullPath: "E:\\repo\\docs\\index.html", relativePath: "docs/index.html" },
    { isDesktop: true, readOnly: true, canQuote: true },
    { onOpenBrowser: () => {}, onQuote: () => {}, includeDisabled: true }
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
    { backend: "codex", readOnly: false, turnInProgress: false }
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
    { backend: "codex", turnId: "t1", streaming: true }
  );
  assert.equal(codexStreaming.canCopy, false);
  assert.equal(codexStreaming.canQuote, false);
  assert.equal(codexStreaming.canFork, false);

  const codexDone = describeMessageObject(
    { type: "agentMessage", status: "completed", text: "完成输出" },
    { backend: "codex", turnId: "t1", completed: true, turnStatus: "completed" }
  );
  assert.equal(codexDone.canCopy, true);
  assert.equal(codexDone.canQuote, true);
  assert.equal(codexDone.canFork, true);
  assert.equal(codexDone.forkVisible, true);
  assert.equal(codexDone.forkDisabled, false);

  // 2c. Claude 后端：编辑受 capabilities.messageEdit + messageEditReady 门控；默认不可分支与不可远程 /rewind
  const claudeEditNotReady = describeMessageObject(
    { role: "user", text: "fix bug", isLastUserMessage: true, messageId: "m2" },
    { backend: "claude", capabilities: { messageEdit: true }, messageEditReady: false }
  );
  assert.equal(claudeEditNotReady.canEdit, false);
  assert.match(claudeEditNotReady.disabledReasons.edit, /Claude/);

  const claudeEditReady = describeMessageObject(
    { role: "user", text: "fix bug", isLastUserMessage: true, messageId: "m2" },
    { backend: "claude", capabilities: { messageEdit: true }, messageEditReady: true }
  );
  assert.equal(claudeEditReady.canEdit, true);
  assert.equal(claudeEditReady.canRewind, false);
  assert.match(claudeEditReady.disabledReasons.rewind, /原版终端/);

  const claudeAssistant = describeMessageObject(
    { role: "assistant", text: "done", completed: true },
    { backend: "claude", turnId: "t2", completed: true }
  );
  assert.equal(claudeAssistant.canFork, false);
  assert.equal(claudeAssistant.forkVisible, false);
  assert.match(claudeAssistant.disabledReasons.fork, /Claude/);

  // 2d. Antigravity 后端：
  //     - 旧版 forkHistory=false 仅最后一条可见轮次可分支；1.5.28+ forkHistory=true 允许历史轮次分支
  //     - 末条可编辑用户消息支持官方 /rewind
  const agyOldHistory = describeMessageObject(
    { role: "assistant", text: "older", completed: true },
    { backend: "antigravity", turnId: "t-old", completed: true, capabilities: { fork: true, forkHistory: false }, isLastVisibleTurn: false }
  );
  assert.equal(agyOldHistory.canFork, false);
  assert.equal(agyOldHistory.forkVisible, false);
  assert.match(agyOldHistory.disabledReasons.fork, /最后一条/);

  const agyNewHistory = describeMessageObject(
    { role: "assistant", text: "older", completed: true },
    { backend: "antigravity", turnId: "t-old", completed: true, capabilities: { fork: true, forkHistory: true }, isLastVisibleTurn: false }
  );
  assert.equal(agyNewHistory.canFork, true);

  const agyRunningFork = describeMessageObject(
    { role: "assistant", text: "older", completed: true },
    { backend: "antigravity", turnId: "t-old", completed: true, capabilities: { fork: true, forkHistory: true }, turnInProgress: true }
  );
  assert.equal(agyRunningFork.forkVisible, true);
  assert.equal(agyRunningFork.forkDisabled, true);
  assert.equal(agyRunningFork.canFork, false);

  const agyUserRewind = describeMessageObject(
    { role: "user", text: "retry", isLastUserMessage: true, messageId: "m-agy" },
    { backend: "antigravity", capabilities: { messageEdit: true }, messageEditReady: true }
  );
  assert.equal(agyUserRewind.canEdit, true);
  assert.equal(agyUserRewind.canRewind, true);

  // 2e. 侧边会话、只读态、系统消息拦截
  const sideUser = describeMessageObject(
    { role: "user", text: "side", isLastUserMessage: true, messageId: "m-side" },
    { backend: "codex", isSideThread: true }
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
      onFork: turnId => events.push(["fork", turnId])
    }
  );
  assert.deepEqual(descriptors.map(d => d.value), ["copy", "quote", "fork"]);
  assert.equal(descriptors.find(d => d.value === "copy").label, "复制回复");
  const forkItem = descriptors.find(d => d.value === "fork");
  assert.equal(forkItem.label, "分支到新聊天");
  assert.equal(forkItem.disabled, true);
  assert.match(forkItem.disabledReason || "", /编辑/);

  // 仅查询 inline 动作
  const userInline = buildMessageMenuDescriptors(
    { type: "userMessage", text: "问个问题", editable: true },
    { backend: "codex" },
    { placement: "inline", onCopy: () => {}, onEdit: () => {} }
  );
  assert.deepEqual(userInline.map(d => [d.value, d.label]), [
    ["copy", "复制用户消息"],
    ["edit", "编辑并再次发送"]
  ]);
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
    ["unknown", "unknown", "状态待核对"]
  ];
  for (const [status, phase, label] of expectedStates) {
    const d = describeTaskObject({ id: `t-${status}`, kind: "shell", status });
    assert.equal(d.phase, phase, `status=${status} phase`);
    assert.equal(d.statusLabel, label, `status=${status} label`);
  }

  // 3b. 运行中后台命令：可停止、可查看详情、可复制输出、不可重试
  const runningCmd = describeTaskObject(
    { id: "task-1", kind: "shell", command: "npm run dev", status: "running", canStop: true, token: "tok-1", output: "listening..." },
    { readOnly: false, connected: true }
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
      output: "still running"
    },
    { readOnly: false, connected: true }
  );
  assert.equal(unknownStopReceipt.canStop, false);
  assert.equal(unknownStopReceipt.stopOutcomeUnknown, true);
  assert.equal(unknownStopReceipt.stopLabel, "结果待确认");
  assert.match(unknownStopReceipt.disabledReasons.stop, /待核对|切勿重复停止/);

  const unknownStopActions = buildTaskActionDescriptors(
    { id: "task-1", kind: "shell", status: "running", canStop: true, token: "tok-1", stopReceiptState: "unknown", output: "log" },
    { readOnly: false, connected: true },
    { onOpenDetail: () => {}, onStop: () => {}, onCopyOutput: () => {} }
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
    { onStop: () => {} }
  );
  assert.equal(requestingActions[0].label, "正在请求停止");
  assert.equal(requestingActions[0].loading, true);
  assert.equal(requestingActions[0].disabled, true);

  // 3e. 自然完成覆盖滞后停止回执；终态失败且 retryable=true 可重试，只读态禁重试
  const naturalComplete = describeTaskObject({
    id: "task-3", kind: "shell", status: "completed", stopRequested: true, stopReceiptState: "unknown"
  });
  assert.equal(naturalComplete.statusLabel, "已完成");
  assert.equal(naturalComplete.stopReceiptState, "none");
  assert.equal(naturalComplete.canStop, false);

  const retryableFailed = describeTaskObject(
    { id: "task-4", kind: "shell", status: "failed", retryable: true, output: "exit 1" },
    { readOnly: false, connected: true }
  );
  assert.equal(retryableFailed.canRetry, true);

  const retryReadOnly = describeTaskObject(
    { id: "task-4", kind: "shell", status: "failed", retryable: true, output: "exit 1" },
    { readOnly: true, connected: true }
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
    preview: "line 1\nline 2\n...preview..."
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
    backgroundOutput: { deferred: true, blob_id: "blob-bg-9", byte_len: 4096, preview: "Compiling..." }
  });
  assert.equal(deferredCmd.mode, "deferred");
  assert.equal(deferredCmd.isFinalBackground, true);
  assert.equal(deferredCmd.needsHydration, true);
  assert.equal(deferredCmd.blobId, "blob-bg-9");
  assert.equal(deferredCmd.byteLen, 4096);
  assert.equal(deferredCmd.formattedSize, "4.0 KB");

  // 缺少 blobId 的 deferred 存根不要求触发补水请求
  const deferredNoBlob = describeToolOutputPipeline({ deferred: true, preview: "snippet" });
  assert.equal(deferredNoBlob.mode, "deferred");
  assert.equal(deferredNoBlob.needsHydration, false);
  assert.equal(deferredNoBlob.blobId, null);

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
    aggregatedOutput: "ok: 12 passed"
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
    backgroundOutputTruncated: true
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
      add(...names) { for (const n of names) this._set.add(n); },
      remove(...names) { for (const n of names) this._set.delete(n); },
      contains(n) { return this._set.has(n); }
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; },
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
    }
  };
  return node;
}

test("生产接入联动 1：features/local-files.js 真实经 core/object-capabilities.js 驱动右键菜单与兜底推断", async () => {
  const copied = [];
  const quoted = [];
  await withHarnessMocks(
    {
      "platform.js": {
        desktopWindowBridge: () => null,
        isAndroidContainer: () => false,
        openAndroidBrowser: () => Promise.resolve()
      },
      "workspace-preview.js": { openWorkspacePreviewWindow: () => {} },
      "ui/notice.js": { notice: () => {} },
      "ui/clipboard.js": { copyText: text => { copied.push(text); return Promise.resolve(true); } },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: () => false, openDeferredPopup: () => () => {}, openPopup: () => {} },
      "core/pane-registry.js": { readMainSessionState: () => ({ creating: false, selectedId: "t1", thread: null }) },
      "core/state.js": { pageLeaving: false, session: { transport: "desktop", readOnly: false, device: { id: "d1" }, capabilities: {} } },
      "features/api.js": { api: () => Promise.resolve({}) },
      "features/session/capabilities.js": { privateInputScope: () => "scope1" },
      "features/session/open-in.js": { applicationIcon: name => ({ icon: name }), fileOpenInMenu: () => null },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "features/session/related-state.js": { relatedSessionView: null }
    },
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
        relativePath: "docs/guide.html"
      });
      assert.deepEqual(
        options.map(item => item.value),
        ["openFile", "openPreviewWindow", "openBrowser", "revealFile", "openIn", "quoteFile", "copyPath", "copyRelativePath"]
      );
      assert.equal(options.find(item => item.value === "copyPath").separatorBefore, true);
      options.find(item => item.value === "quoteFile").action();
      options.find(item => item.value === "copyPath").action();
      assert.deepEqual(quoted, [{ rel: "docs/guide.html", info: { isDirectory: false } }]);
      assert.deepEqual(copied, ["E:\\repo\\docs\\guide.html"]);
    }
  );
});

test("生产接入联动 2：features/messages/tool-output.js 真实经 describeToolOutputPipeline 渲染 deferOutput 存根与常规命令输出", async () => {
  const hydrateCalls = [];
  const copied = [];
  await withHarnessMocks(
    {
      "ui/button.js": {
        createButton: ({ label, onClick }) => {
          const b = makeMiniEl("button");
          b.textContent = label;
          b.onclick = onClick;
          return b;
        }
      },
      "ui/clipboard.js": { copyText: text => { copied.push(text); return Promise.resolve(true); } },
      "ui/dom.js": {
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
        }
      },
      "ui/icons.js": { icon: name => makeMiniEl(`icon-${name}`) },
      "ui/scroll-follow.js": {
        initTrackedScroll: () => {},
        restoreTrackedScrollPosition: () => {},
        withTrackedScrollUpdate: (_el, update) => update()
      },
      "features/conversation/stream-pacer.js": {
        dropStreamPacerKey: () => {},
        syncStreamText: (_key, text, opts) => ({ text, streaming: Boolean(opts?.running) })
      },
      "features/messages/media.js": {
        messageImage: () => null,
        setMarkdown: (el, text) => { el.textContent = text; }
      },
      "features/messages/tool-info.js": {
        commandText: item => item.command || "cmd",
        toolResultParts: () => []
      }
    },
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
          preview: "running 120 tests\ntest ok"
        }
      };
      renderToolOutput(details, deferredItem, {
        onHydrate: payload => hydrateCalls.push(payload)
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
        aggregatedOutput: "hi\n"
      });
      const normalBody = normalDetails.querySelector(":scope > .tool-body");
      assert.equal(normalBody.dataset.outputMode, undefined);
      const copyBtn = normalBody.querySelector(".command-shell-copy");
      copyBtn.onclick();
      assert.deepEqual(copied, ["$ echo hi\nhi\n"]);
    }
  );
});
