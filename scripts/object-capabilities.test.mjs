// ARCH-005 对象能力描述器与新工作区生产消费点纯原生 ESM 单元测试（零 VM / 零 harness-source / 零 CSS 读取）。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import "./harness-test-safety.mjs";
import { ensureTsExtResolveHook, loadWorkspaceTsxInNode } from "./fixtures/logic-parity-test-helpers.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { ACTION_GUARD_CODES, canSendMessage, normalizeActionGuardSnapshot } from "../assets/harness/core/action-guards.js";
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
  isDeferredToolOutputStub,
} from "../assets/harness/core/object-capabilities.js";

ensureWorkspaceTsHooks();
const REPO_ROOT = resolve(import.meta.dirname, "..");
const WORKSPACE_SRC_ROOT = resolve(REPO_ROOT, "apps/elves-workspace/src");
const PROTOCOL_ROOT = resolve(WORKSPACE_SRC_ROOT, "protocol");

async function loadConversationControllerIsolated() {
  const [coreModel, composerModel] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModel.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts"),
  ]);
  const mockedConversationModel = {
    ...coreModel,
    createDraftPersistenceAdapter: composerModel.createDraftPersistenceAdapter,
  };
  let bundle = null;
  await withHarnessMocks(
    {
      "workspace/conversation/conversationModel": mockedConversationModel,
    },
    async loader => {
      const [convMod, liveMod, receiptMod] = await Promise.all([
        loader.importModule("workspace/runtime/conversationController.ts"),
        loader.importModule("stores/threadLiveStore.ts"),
        loader.importModule("stores/receiptStore.ts"),
      ]);
      bundle = {
        createConversationController: convMod.createConversationController,
        createThreadLiveStore: liveMod.createThreadLiveStore,
        createReceiptStore: receiptMod.createReceiptStore,
      };
    },
    { assetRoot: WORKSPACE_SRC_ROOT },
  );
  return bundle;
}

ensureTsExtResolveHook();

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

  // 1f. 远程网页 / PWA 边界（P0-4）：可内嵌打开预览与引用，但隐藏宿主机系统默认浏览器打开、独立窗口及本机外部应用
  for (const remotePath of ["docs/index.html", "assets/logo.png", "docs/spec.pdf"]) {
    const remoteDesc = describeWorkspaceTarget(
      {
        kind: "file",
        path: remotePath,
        fullPath: `/home/dev/repo/${remotePath}`,
        relativePath: remotePath,
        size: 2048,
      },
      {
        android: false,
        isDesktop: false,
        isRemote: true,
        readOnly: false,
        canQuote: true,
      },
    );
    assert.equal(remoteDesc.canOpen, true, `${remotePath} 远程端应允许内嵌预览`);
    assert.equal(remoteDesc.canOpenBrowser, false, `${remotePath} 远程网页端应禁止宿主机浏览器打开`);
    assert.equal(remoteDesc.canOpenIndependentWindow, false);
    assert.equal(remoteDesc.canOpenInExternal, false);
    assert.equal(remoteDesc.canRevealInExplorer, false);
    assert.match(remoteDesc.disabledReasons.openBrowser, /本机桌面端|Android/);
    const remoteMenu = buildWorkspaceTargetMenuDescriptors(
      {
        kind: "file",
        path: remotePath,
        fullPath: `/home/dev/repo/${remotePath}`,
        relativePath: remotePath,
        size: 2048,
      },
      {
        android: false,
        isDesktop: false,
        isRemote: true,
        readOnly: false,
        canQuote: true,
      },
      {
        onOpenFile: () => {},
        onOpenBrowser: () => {},
        onQuote: () => {},
        onCopyPath: () => {},
        onCopyRelativePath: () => {},
      },
    );
    assert.equal(
      remoteMenu.some(item => item.value === "openBrowser"),
      false,
      `${remotePath} 远程网页右键菜单必须隐藏「浏览器打开」`,
    );
  }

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
// 5. 生产消费点真实 ESM / TS 联动测试（对象能力真源 + 新工作区运行时与协议模块）
// ---------------------------------------------------------------------------

const noop = () => {};

test("生产接入联动 1：工作区文件右键菜单与兜底推断经 core/object-capabilities.js 与 readerModels.ts 统一驱动", async () => {
  const { isHtmlFilePath, normalizeReaderPath } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerModels.ts");
  const copied = [];
  const quoted = [];
  const openedFiles = [];
  const openedWindows = [];
  const openedBrowsers = [];
  const revealed = [];

  // 1) 兜底能力推断：0 字节 SVG 禁用预览与桌面浏览器打开
  const svgEmpty = inferWorkspaceTargetFallbackCapabilities({ path: "assets/a.svg", kind: "file", size: 0 });
  assert.equal(svgEmpty.canPreview, false);
  assert.equal(svgEmpty.canOpenBrowserDesktop, false);
  assert.equal(normalizeReaderPath(".\\docs\\\\guide.html"), "docs/guide.html");
  assert.equal(isHtmlFilePath("docs/guide.html"), true);

  // 2) 完整 8 项右键菜单顺序、分隔线与精确回调参数
  const options = buildWorkspaceTargetMenuDescriptors(
    {
      kind: "file",
      valid: true,
      path: "docs/guide.html",
      fullPath: "E:\\repo\\docs\\guide.html",
      relativePath: "docs/guide.html",
      size: 1024,
    },
    {
      isDesktop: true,
      android: false,
      readOnly: false,
      canOpenFile: true,
      showIndependentWindow: true,
      canOpenIndependentWindow: true,
      canOpenBrowser: true,
      opening: { disabled: false, submenu: [], revealFile: () => revealed.push("E:\\repo\\docs\\guide.html") },
      canQuote: true,
    },
    {
      onOpenFile: () => openedFiles.push("docs/guide.html"),
      onOpenIndependentWindow: () => openedWindows.push("docs/guide.html"),
      onOpenBrowser: () => openedBrowsers.push("docs/guide.html"),
      onOpenIn: () => {},
      onQuote: () => quoted.push({ rel: "docs/guide.html", info: { isDirectory: false } }),
      onCopyPath: text => copied.push(text),
      onCopyRelativePath: text => copied.push(text),
    },
  );
  assert.deepEqual(
    options.map(item => item.value),
    ["openFile", "openPreviewWindow", "openBrowser", "revealFile", "openIn", "quoteFile", "copyPath", "copyRelativePath"],
  );
  assert.equal(options.find(item => item.value === "copyPath")?.separatorBefore, true);
  options.find(item => item.value === "openFile")?.action();
  options.find(item => item.value === "openPreviewWindow")?.action();
  options.find(item => item.value === "openBrowser")?.action();
  options.find(item => item.value === "revealFile")?.action();
  options.find(item => item.value === "quoteFile")?.action();
  options.find(item => item.value === "copyPath")?.action();
  assert.deepEqual(openedFiles, ["docs/guide.html"]);
  assert.deepEqual(openedWindows, ["docs/guide.html"]);
  assert.deepEqual(openedBrowsers, ["docs/guide.html"]);
  assert.deepEqual(revealed, ["E:\\repo\\docs\\guide.html"]);
  assert.deepEqual(quoted, [{ rel: "docs/guide.html", info: { isDirectory: false } }]);
  assert.deepEqual(copied, ["E:\\repo\\docs\\guide.html"]);

  // 3) Android 跨端裁剪：隐藏桌面独有项（独立窗口 / 定位文件夹 / 打开方式）
  const androidOptions = buildWorkspaceTargetMenuDescriptors(
    {
      kind: "file",
      valid: true,
      path: "docs/guide.html",
      fullPath: "E:\\repo\\docs\\guide.html",
      relativePath: "docs/guide.html",
      size: 1024,
    },
    {
      isDesktop: false,
      android: true,
      readOnly: false,
      canOpenFile: true,
      showIndependentWindow: true,
      canOpenIndependentWindow: true,
      canOpenBrowser: true,
      canQuote: true,
    },
    {
      onOpenFile: noop,
      onOpenIndependentWindow: noop,
      onOpenBrowser: noop,
      onRevealInExplorer: noop,
      onOpenIn: noop,
      onQuote: noop,
      onCopyPath: noop,
      onCopyRelativePath: noop,
    },
  );
  assert.equal(
    androidOptions.some(item => ["openPreviewWindow", "revealFile", "openIn"].includes(item.value)),
    false,
    "Android 容器必须裁剪桌面独有文件动作",
  );
});

test("UI-011：详情读取期间抵达的压缩失效和新占用优先于迟到快照，其他字段照常更新", async () => {
  const { createConversationController, createThreadLiveStore, createReceiptStore } = await loadConversationControllerIsolated();
  const live = createThreadLiveStore();
  const id = "context-usage";
  const old = { last: { totalTokens: 18420 }, modelContextWindow: 200000 };
  live.getState().ingestThreadMeta(id, { id, tokenUsage: old });
  let reply;
  const ctrl = createConversationController({
    initialThreadId: id,
    threadLiveStore: live,
    receiptStore: createReceiptStore(),
    transport: { requestJson: () => new Promise(resolve => (reply = resolve)) },
  });
  for (const tokenUsage of [null, { ...old, last: { totalTokens: 4000 } }]) {
    const read = ctrl.reloadThread(id, { skipHistory: true });
    live.getState().ingestThreadMeta(id, { tokenUsage });
    reply({ thread: { id, tokenUsage: old, model: "read-model" } });
    assert.equal((await read).ok, true);
    const thread = live.getState().byThreadId[id].thread;
    assert.deepEqual(thread.tokenUsage, tokenUsage);
    assert.equal(thread.model, "read-model");
  }
  // 回归：起始已是 null 时若读取在途再次收到压缩失效通知（bumpTokenUsageVersion: true, tokenUsage: null），
  // 迟到返回的旧快照同样不得借 null === null 复活压缩前占用。
  live.getState().ingestThreadMeta(id, { tokenUsage: null });
  const abaRead = ctrl.reloadThread(id, { skipHistory: true });
  live.getState().ingestThreadMeta(id, { tokenUsage: null, bumpTokenUsageVersion: true });
  reply({ thread: { id, tokenUsage: old, model: "aba-model" } });
  assert.equal((await abaRead).ok, true);
  assert.equal(live.getState().byThreadId[id].thread.tokenUsage, null);
  assert.equal(live.getState().byThreadId[id].thread.model, "aba-model");
});

test("生产接入联动 2：describeToolOutputPipeline 与 workspaceViewProjectors + conversationController 联动处理 deferOutput 存根与常规命令输出", async () => {
  const { projectTurnsToTranscript } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { createConversationController, createThreadLiveStore, createReceiptStore } = await loadConversationControllerIsolated();

  // 1) Phase 3 deferOutput 存根安全描述：保留 blobId / byteLen / 512.0 KB 体积摘要与「加载完整输出」按钮标签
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
  const deferredDesc = describeToolOutputPipeline(deferredItem, { canHydrate: true });
  assert.equal(deferredDesc.mode, "deferred");
  assert.equal(deferredDesc.blobId, "blob-xyz-789");
  assert.equal(deferredDesc.byteLen, 524_288);
  assert.match(deferredDesc.summaryText, /512\.0 KB/);
  assert.equal(deferredDesc.hydrationActionLabel, "加载完整输出");
  assert.equal(deferredDesc.previewText, "running 120 tests\ntest ok");

  // 重复描述同存根结果完全一致且不可变
  const deferredDescAgain = describeToolOutputPipeline(deferredItem, { canHydrate: true });
  assert.deepEqual(deferredDescAgain, deferredDesc);

  // 2) 视图投影 + conversationController 真实按需水合：写入 /api/read/hydrateOutput 并清掉 outputDeferred
  const hydrateRequests = [];
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  liveStore.getState().ingestTurnsPatch("t-tool-1", {
    mode: "replace",
    turns: [
      {
        id: "turn-1",
        status: "completed",
        items: [
          {
            id: "cmd-deferred-1",
            type: "commandExecution",
            command: "cargo test --lib",
            status: "completed",
            outputDeferred: true,
            deferredBlobId: "blob-xyz-789",
          },
        ],
      },
    ],
  });
  const firstActivityStep = items =>
    items.flatMap(item => (Array.isArray(item.activitySteps) ? item.activitySteps : [])).find(step => step && typeof step === "object");

  const projectedBefore = projectTurnsToTranscript(liveStore.getState().byThreadId["t-tool-1"]?.turns);
  assert.equal(projectedBefore.length, 1);
  const stepBefore = firstActivityStep(projectedBefore);
  assert.equal(stepBefore?.outputDeferred, true);
  assert.equal(stepBefore?.deferredBlobId, "blob-xyz-789");

  const controller = createConversationController({
    initialThreadId: "t-tool-1",
    threadLiveStore: liveStore,
    receiptStore,
    transport: {
      requestJson: async (path, body) => {
        hydrateRequests.push({ path, body });
        return { content: "full hydrated output\n120 passed" };
      },
    },
  });
  const hydrateOutcome = await controller.hydrateToolOutput("t-tool-1", {
    blobId: "blob-xyz-789",
    turnId: "turn-1",
    itemId: "cmd-deferred-1",
  });
  assert.equal(hydrateOutcome.hydrated, true);
  assert.equal(hydrateOutcome.content, "full hydrated output\n120 passed");
  assert.equal(hydrateRequests.length, 1);
  assert.equal(hydrateRequests[0].path, "/api/read/hydrateOutput");
  assert.deepEqual(hydrateRequests[0].body, { threadId: "t-tool-1", blobId: "blob-xyz-789" });
  const projectedAfter = projectTurnsToTranscript(liveStore.getState().byThreadId["t-tool-1"]?.turns);
  const stepAfter = firstActivityStep(projectedAfter);
  assert.equal(Boolean(stepAfter?.outputDeferred), false);
  assert.equal(stepAfter?.output, "full hydrated output\n120 passed");

  // 3) 常规命令输出保持内联展示与 `$ <cmd>\n<output>` 文本保真
  const normalItem = {
    id: "cmd-normal-1",
    type: "commandExecution",
    command: "echo hi",
    aggregatedOutput: "hi\n",
  };
  const normalDesc = describeToolOutputPipeline(normalItem);
  assert.equal(normalDesc.mode, "inline");
  assert.equal(normalDesc.needsHydration, false);
  assert.equal(normalDesc.fullText, "hi\n");
  assert.equal(`$ ${normalItem.command}\n${normalDesc.fullText}`, "$ echo hi\nhi\n");
  const projectedNormal = projectTurnsToTranscript([{ id: "turn-2", status: "completed", items: [normalItem] }]);
  const normalStep = firstActivityStep(projectedNormal);
  assert.equal(Boolean(normalStep?.outputDeferred), false);
  assert.equal(normalStep?.output, "hi\n");
});

test("生产接入联动 2b：业务 JSON 豁免、canHydrate 无→有→无切换、conversationController 并发锁与异常恢复、fileChange 延迟存根", async () => {
  const { createConversationController, createThreadLiveStore, createReceiptStore } = await loadConversationControllerIsolated();

  const unhandledRejections = [];
  const onUnhandled = reason => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // 1) mcpToolCall 携带业务 { deferred: true, orderId: "ORD-42" } 不误判为延迟输出存根
    const mcpDesc = describeToolOutputPipeline({
      id: "mcp-1",
      type: "mcpToolCall",
      tool: "getOrder",
      result: { deferred: true, orderId: "ORD-42", amount: 9900 },
    });
    assert.equal(mcpDesc.mode, "inline", "业务 result.deferred 不得触发 deferred 模式");
    assert.equal(mcpDesc.needsHydration, false);
    assert.match(mcpDesc.fullText, /ORD-42/);

    // 2) 非标准条目 { type: "imageGeneration", output: "", prompt: "draw a cat" } 完整保留 JSON
    const imgDesc = describeToolOutputPipeline({
      id: "img-1",
      type: "imageGeneration",
      output: "",
      prompt: "draw a cat",
    });
    assert.equal(imgDesc.mode, "inline");
    assert.match(imgDesc.fullText, /"type": "imageGeneration"/);
    assert.match(imgDesc.fullText, /"prompt": "draw a cat"/);

    // 3) canHydrate 无 → 有 → 无 的标签与引导文案切换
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
    const noHydrateDesc = describeToolOutputPipeline(makeDeferredItem("v0"), { canHydrate: false });
    assert.equal(noHydrateDesc.hydrationActionLabel, "");
    assert.equal(noHydrateDesc.summaryText, "完整输出已延迟存储（64.0 KB）");
    assert.doesNotMatch(noHydrateDesc.summaryText, /点击加载/);

    const withHydrateDesc = describeToolOutputPipeline(makeDeferredItem("v1"), { canHydrate: true });
    assert.equal(withHydrateDesc.hydrationActionLabel, "加载完整输出");
    assert.match(withHydrateDesc.summaryText, /点击加载完整内容/);

    const removedHydrateDesc = describeToolOutputPipeline(makeDeferredItem("v3"), { canHydrate: false });
    assert.equal(removedHydrateDesc.hydrationActionLabel, "");
    assert.doesNotMatch(removedHydrateDesc.summaryText, /点击加载/);

    // 4) conversationController.hydrateToolOutput 异步双击并发去重锁 + 失败恢复重试 + 零未捕获拒绝
    const liveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    liveStore.getState().ingestTurnsPatch("t-lock-1", {
      mode: "replace",
      turns: [
        {
          id: "turn-lock",
          status: "completed",
          items: [{ id: "cmd-toggle-1", type: "commandExecution", status: "completed", outputDeferred: true, deferredBlobId: "b-toggle-1" }],
        },
      ],
    });
    let pendingResolve = null;
    let pendingReject = null;
    let invokeCount = 0;
    const ctrl = createConversationController({
      initialThreadId: "t-lock-1",
      threadLiveStore: liveStore,
      receiptStore,
      transport: {
        requestJson: () => {
          invokeCount += 1;
          return new Promise((res, rej) => {
            pendingResolve = res;
            pendingReject = rej;
          });
        },
      },
    });

    // 并发双击只发 1 次请求，两次调用共享同一在途 Promise
    const firstAttempt = ctrl.hydrateToolOutput("t-lock-1", { blobId: "b-toggle-1", turnId: "turn-lock", itemId: "cmd-toggle-1" });
    const duplicateAttempt = ctrl.hydrateToolOutput("t-lock-1", { blobId: "b-toggle-1", turnId: "turn-lock", itemId: "cmd-toggle-1" });
    assert.equal(invokeCount, 1, "在途期间并发双击不得重复触发 hydrateToolOutput");
    pendingReject(new Error("网络超时"));
    await assert.rejects(() => firstAttempt, /网络超时/);
    await assert.rejects(() => duplicateAttempt, /网络超时/);
    await new Promise(res => setTimeout(res, 10));
    assert.equal(unhandledRejections.length, 0, "失败拒绝必须被受控捕获，不产生未捕获拒绝");

    // 失败后并发锁已释放，允许重试并成功落库
    const retryAttempt = ctrl.hydrateToolOutput("t-lock-1", { blobId: "b-toggle-1", turnId: "turn-lock", itemId: "cmd-toggle-1" });
    assert.equal(invokeCount, 2, "失败恢复后允许重试");
    pendingResolve({ content: "Finished dev profile [unoptimized + debuginfo]" });
    const retryRes = await retryAttempt;
    assert.equal(retryRes.hydrated, true);
    assert.equal(retryRes.content, "Finished dev profile [unoptimized + debuginfo]");
    assert.equal(liveStore.getState().byThreadId["t-lock-1"]?.turns[0]?.items[0]?.outputDeferred, false);

    // 5) fileChange.changes[*] 延迟存根预览渲染与多 blob 元数据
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
    const fcDesc = describeToolOutputPipeline(fcItem, { canHydrate: true });
    assert.equal(fcDesc.mode, "deferred");
    assert.equal(fcDesc.blobId, "b-fc-99");
    assert.equal(fcDesc.fieldName, "changes[0].diff");
    assert.equal(fcDesc.deferredBlobs.length, 1);
    assert.equal(fcDesc.deferredBlobs[0].blobId, "b-fc-99");
    assert.equal(fcDesc.deferredBlobs[0].fieldName, "changes[0].diff");
    assert.match(fcDesc.previewText, /src\/huge-diff\.rs/);
    assert.match(fcDesc.previewText, /let next = 2;/);
    assert.match(fcDesc.summaryText, /128\.0 KB/);
    assert.equal(fcDesc.hydrationActionLabel, "加载完整输出");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("生产接入联动 2c：无 onHydrate 场景下连续 3 次描述与投影同一延迟存根保持严格幂等", async () => {
  const { projectTurnsToTranscript } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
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
  const d1 = describeToolOutputPipeline(stubItem, { canHydrate: false });
  const d2 = describeToolOutputPipeline(stubItem, { canHydrate: false });
  const d3 = describeToolOutputPipeline(stubItem, { canHydrate: false });
  for (const desc of [d1, d2, d3]) {
    assert.equal(desc.mode, "deferred");
    assert.equal(desc.blobId, "blob-no-hydrate-1");
    assert.equal(desc.hydrationActionLabel, "", "无 onHydrate 时应原样保持空 hydrationActionLabel");
    assert.doesNotMatch(desc.summaryText, /点击加载/);
    assert.equal(Object.isFrozen(desc), true);
  }
  assert.deepEqual(d2, d1);
  assert.deepEqual(d3, d1);

  const rawTurn = [
    {
      id: "turn-no-hydrate",
      status: "completed",
      items: [{ id: stubItem.id, type: "commandExecution", command: stubItem.command, outputDeferred: true, deferredBlobId: "blob-no-hydrate-1" }],
    },
  ];
  const p1 = projectTurnsToTranscript(rawTurn);
  const p2 = projectTurnsToTranscript(rawTurn);
  const p3 = projectTurnsToTranscript(rawTurn);
  assert.deepEqual(p2, p1);
  assert.deepEqual(p3, p1);
  const noHydrateStep = p1.flatMap(item => (Array.isArray(item.activitySteps) ? item.activitySteps : [])).find(step => step && typeof step === "object");
  assert.equal(noHydrateStep?.outputDeferred, true);
  assert.equal(noHydrateStep?.deferredBlobId, "blob-no-hydrate-1");
});

test("生产接入联动 3a：protocol/messages/message-actions.ts 直接静态使用 describeMessageObject（含三后端/只读/分支禁用联动）", async () => {
  const { messageActionState } = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-actions.ts");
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

  // 显式 forkDisabled=false 不被仅用于编辑锁定的 readOnly 误杀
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

  // 3) buildMessageMenuDescriptors 按钮顺序、中文文案、刷新最新 item 与禁用分叉菜单动作
  const copiedItems = [];
  const editedItems = [];
  const forkedTurns = [];
  const userItemV2 = { id: "u-esm-2", type: "userMessage", text: "最新用户消息", messageMetadata: { editable: true, sentAtMs } };
  const userDescriptors = buildMessageMenuDescriptors(
    userItemV2,
    { threadId: "t-esm", isLastUserMessage: true, editSupported: true },
    { onCopy: () => copiedItems.push(userItemV2.id), onEdit: () => editedItems.push(userItemV2.id) },
  );
  assert.deepEqual(
    userDescriptors.map(d => d.label),
    ["复制用户消息", "编辑并再次发送"],
  );
  userDescriptors[0].action();
  userDescriptors[1].action();
  assert.deepEqual(copiedItems, ["u-esm-2"]);
  assert.deepEqual(editedItems, ["u-esm-2"]);

  const agentItem = { id: "a-esm-1", type: "agentMessage", status: "completed", text: "助手结论", messageMetadata: { sentAtMs } };
  const agentDescriptors = buildMessageMenuDescriptors(
    agentItem,
    { threadId: "t-esm", completed: true, forkSupported: true, readOnly: true, turnId: "turn-esm-1" },
    { onCopy: noop, onFork: () => forkedTurns.push("turn-esm-1") },
  );
  assert.equal(agentDescriptors[0].label, "复制回复");
  const forkMenuItem = agentDescriptors.find(d => d.value === "fork");
  assert.equal(forkMenuItem?.label, "分支到新聊天");
  assert.equal(forkMenuItem?.disabled, true);
  forkMenuItem?.action();
  assert.deepEqual(forkedTurns, ["turn-esm-1"]);
});

test("生产接入联动 3b：workspaceViewProjectors + protocol/messages/message-actions.ts 端到端链路注入 describeMessageObject", async () => {
  const { projectTurnsToTranscript } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { messageActionState } = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-actions.ts");

  const sentAtMs = new Date(2026, 2, 5, 16, 45, 0).getTime();
  const threadCapabilities = { forkHistory: true, messageEdit: true, fork: true };
  const turn = {
    id: "turn-hv-1",
    status: "completed",
    items: [
      { id: "u-hv-1", type: "userMessage", text: "请总结改动", messageMetadata: { editable: true, sentAtMs } },
      { id: "a-hv-1", type: "agentMessage", status: "completed", text: "已完成总结", messageMetadata: { sentAtMs } },
    ],
  };

  // 1) 投影轮次到 TranscriptItem（阶段 1 补修 G3：首波可算用时但无步骤时保留 summaryOnly 摘要行，保持上下间距统一）
  const transcript = projectTurnsToTranscript([turn]);
  assert.equal(transcript.length, 3);
  assert.equal(transcript[0].role, "user");
  assert.equal(transcript[0].turnId, "turn-hv-1");
  assert.equal(transcript[0].canForkTurn, true);
  assert.equal(transcript[1].role, "activity");
  assert.equal(transcript[1].activitySummaryOnly, true);
  assert.equal(transcript[2].role, "assistant");
  assert.equal(transcript[2].turnId, "turn-hv-1");
  assert.equal(transcript[2].streaming, false);

  // 2) 每条消息均经 messageActionState -> describeMessageObject 解析，并生成精确中文操作栏
  const observedInjections = [];
  const spyDescribe = (msg, env) => {
    observedInjections.push({ itemId: msg?.id, itemType: msg?.type, describerName: describeMessageObject.name });
    return describeMessageObject(msg, env);
  };

  const userState = messageActionState({
    item: turn.items[0],
    backend: "codex",
    capabilities: threadCapabilities,
    isLastUserMessage: true,
    editSupported: true,
    readOnly: false,
    describeMessage: spyDescribe,
  });
  const agentState = messageActionState({
    item: turn.items[1],
    backend: "codex",
    capabilities: threadCapabilities,
    completed: true,
    forkSupported: true,
    readOnly: false,
    turnId: turn.id,
    describeMessage: spyDescribe,
  });

  assert.equal(observedInjections.length, 2, "应同时解析用户消息与助手消息的操作能力");
  assert.equal(observedInjections[0].describerName, "describeMessageObject");
  assert.equal(observedInjections[1].describerName, "describeMessageObject");
  assert.equal(userState.canCopy, true);
  assert.equal(userState.canEdit, true);
  assert.equal(agentState.canCopy, true);
  assert.equal(agentState.canFork, true);
  assert.equal(agentState.forkDisabled, false);

  const userMenu = buildMessageMenuDescriptors(
    turn.items[0],
    { backend: "codex", capabilities: threadCapabilities, isLastUserMessage: true, editSupported: true },
    { onCopy: noop, onEdit: noop },
  );
  const agentMenu = buildMessageMenuDescriptors(
    turn.items[1],
    { backend: "codex", capabilities: threadCapabilities, completed: true, forkSupported: true, turnId: turn.id },
    { onCopy: noop, onFork: noop },
  );
  assert.deepEqual(
    userMenu.map(d => d.label),
    ["复制用户消息", "编辑并再次发送"],
  );
  assert.deepEqual(
    agentMenu.map(d => d.label),
    ["复制回复", "分支到新聊天"],
  );
  assert.equal(agentMenu.find(d => d.value === "fork")?.disabled, false);
});

// LP-0110：旧用例搬自 ref/scripts/object-capabilities.test.mjs:1550
// 生产接入联动 3b：React 生产渲染链路（ConversationPane.tsx / UserMessageLayers.tsx）经 describeMessageObject 真源裁决消息操作
test("[LP-0110] 生产接入联动 3b：ConversationPane / UserMessageLayers 真实渲染链路接入 describeMessageObject", async t => {
  const { createServer } = await import("vite");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await createServer({
    configFile: resolve(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
    root: resolve(REPO_ROOT, "apps/elves-workspace"),
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => server.close());

  const [layersMod, paneMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/UserMessageLayers.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx"),
  ]);

  assert.equal(
    typeof layersMod.resolveConversationMessageActions,
    "function",
    "UserMessageLayers 必须导出 resolveConversationMessageActions 接入 describeMessageObject",
  );
  assert.equal(typeof layersMod.MessageActionCapabilitiesContext, "object", "UserMessageLayers 必须导出 MessageActionCapabilitiesContext 透传裁决结果");

  const sentAtMs = new Date(2026, 2, 5, 16, 45, 0).getTime();
  const mainPane = {
    paneId: "main",
    paneKind: "main",
    backend: "codex",
    threadId: "thread-hv-1",
    bindingEpoch: 1,
    capabilities: {
      readOnly: false,
      canSend: true,
      canApprove: true,
      canEditMessages: true,
      canQuote: true,
    },
  };
  const userItem = {
    id: "u-hv-1",
    role: "user",
    turnId: "turn-hv-1",
    text: "请总结改动",
    createdAtMs: sentAtMs,
  };
  const agentItem = {
    id: "a-hv-1",
    role: "assistant",
    turnId: "turn-hv-1",
    text: "已完成总结",
    streaming: false,
    canForkTurn: true,
    createdAtMs: sentAtMs,
  };

  // 1) 观测用户消息与助手消息均由 describeMessageObject 裁决
  const observedInjections = [];
  const spyDescribe = (msg, env) => {
    observedInjections.push({ itemId: msg?.id, itemRole: msg?.role || msg?.type, describerName: describeMessageObject.name });
    return describeMessageObject(msg, env);
  };

  const userCaps = layersMod.resolveConversationMessageActions({
    item: userItem,
    pane: mainPane,
    connected: true,
    isRunning: false,
    compacting: false,
    hasPendingRequests: false,
    hasEditHandler: true,
    hasForkHandler: true,
    describeMessage: spyDescribe,
  });
  const agentCaps = layersMod.resolveConversationMessageActions({
    item: agentItem,
    pane: mainPane,
    connected: true,
    isRunning: false,
    compacting: false,
    hasPendingRequests: false,
    hasEditHandler: true,
    hasForkHandler: true,
    describeMessage: spyDescribe,
  });

  assert.equal(observedInjections.length, 2, "应同时经 describeMessageObject 裁决用户消息与助手消息");
  assert.equal(observedInjections[0].describerName, "describeMessageObject");
  assert.equal(observedInjections[1].describerName, "describeMessageObject");
  assert.equal(userCaps.canCopy, true);
  assert.equal(userCaps.canEdit, true);
  assert.equal(userCaps.forkVisible, false);
  assert.equal(agentCaps.canCopy, true);
  assert.equal(agentCaps.forkVisible, true);
  assert.equal(agentCaps.forkDisabled, false);
  assert.equal(agentCaps.canFork, true);

  // 2) hasPendingRequests=true 时分支按钮仍可见（forkVisible=true）但禁用并附带审批/提问原因
  const pendingCaps = layersMod.resolveConversationMessageActions({
    item: agentItem,
    pane: mainPane,
    connected: true,
    isRunning: false,
    compacting: false,
    hasPendingRequests: true,
    hasEditHandler: true,
    hasForkHandler: true,
  });
  assert.equal(pendingCaps.forkVisible, true, "存在待处理审批/提问时助手分支入口仍应展示为禁用态");
  assert.equal(pendingCaps.forkDisabled, true, "hasPendingRequests=true 必须禁用分支");
  assert.equal(pendingCaps.canFork, false);
  assert.match(pendingCaps.forkDisabledReason, /审批|提问/, "必须保留 describeMessageObject 的中文禁用原因");

  // 3) 真实 SSR 渲染 ConversationPane.MessageRow 生产组件：用户消息 [time, 复制用户消息, 编辑并再次发送]，助手消息 [复制回复, 更多操作, time]
  const baseRowProps = {
    pane: mainPane,
    isLastItem: false,
    isRunning: false,
    pausedForApproval: false,
    isDesktopClient: true,
    isAndroidContainer: false,
    isHighlighted: false,
    isEditing: false,
    editingSubmitting: false,
    sendShortcut: "enter",
    retryingTurnError: false,
    collapsedRetryCount: 0,
    onToggleActivity: noop,
    onEditAndResend: noop,
    onForkTurn: noop,
    onOpenMediaImage: noop,
    onOpenMediaVideo: noop,
    onPreviewMarkdownMedia: noop,
    onPreviewVideo: noop,
  };
  const html = renderToStaticMarkup(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(paneMod.MessageRow, { ...baseRowProps, item: userItem }),
      React.createElement(paneMod.MessageRow, { ...baseRowProps, item: agentItem, isLastItem: true }),
    ),
  );
  assert.match(html, /title="复制用户消息"/);
  assert.match(html, /title="编辑并再次发送"/);
  assert.match(html, /title="复制回复"/);
  assert.match(html, /data-action="more"[^>]*title="更多操作"/);
  const userTimePos = html.indexOf("<time");
  const userCopyPos = html.indexOf('title="复制用户消息"');
  const userEditPos = html.indexOf('title="编辑并再次发送"');
  assert.ok(userTimePos > 0 && userTimePos < userCopyPos && userCopyPos < userEditPos, "用户消息操作栏顺序应为 [TIME, 复制, 编辑]");
  const agentCopyPos = html.indexOf('title="复制回复"');
  const agentMorePos = html.indexOf('data-action="more"');
  const agentTimePos = html.lastIndexOf("<time");
  assert.ok(agentCopyPos > 0 && agentCopyPos < agentMorePos && agentMorePos < agentTimePos, "助手消息操作栏顺序应为 [复制, 更多, TIME]");

  // 4) 存在待处理审批时渲染 ConversationPane.MessageRow：⋯ 入口仍可见（由 describeMessageObject 裁决 forkVisible=true + forkDisabled=true）
  const pendingHtml = renderToStaticMarkup(
    React.createElement(paneMod.MessageRow, {
      ...baseRowProps,
      item: agentItem,
      isLastItem: true,
      pausedForApproval: true,
    }),
  );
  assert.match(pendingHtml, /data-action="more"/, "存在待处理审批时助手回复仍应渲染更多菜单入口（内含禁用态分支项）");
  assert.match(pendingHtml, /data-fork-disabled="true"/, "存在待处理审批时应标记分支菜单项处于禁用态");
});

test("[R1-P1] ARCH-005：backgroundOutput 空串不误屏蔽延迟水合、hasPendingRequests 禁分支与 6 种后台任务状态单源裁决", () => {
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

  // 3) describeTaskObject + buildTaskActionDescriptors 完整覆盖 6 种后台任务状态边界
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
    const descriptor = describeTaskObject(c.task, c.env);
    const actions = buildTaskActionDescriptors(c.task, c.env, { onStop: noop, onOpenDetail: noop });
    const stopAction = actions.find(a => a.value === "stop") || null;
    assert.equal(Boolean(stopAction), c.expectedStop.present, `${c.name}: 停止入口存在性`);
    assert.equal(descriptor.canStop || descriptor.stopPending || descriptor.stopOutcomeUnknown, c.expectedStop.present, `${c.name}: descriptor 停止入口可见性`);
    if (c.expectedStop.present) {
      assert.equal(stopAction.disabled, c.expectedStop.disabled, `${c.name}: disabled`);
      assert.equal(stopAction.loading, c.expectedStop.loading, `${c.name}: loading`);
      assert.equal(stopAction.label, c.expectedStop.label, `${c.name}: label`);
      assert.equal(descriptor.stopLabel, c.expectedStop.label, `${c.name}: descriptor.stopLabel`);
    }
  }
});

test("[R2-P1] ARCH-005：readerStore（桌面多标签与移动端）打开任务标签页并与 describeTaskObject / buildTaskActionDescriptors 单源联动", async () => {
  const { createReaderStore, READER_MOBILE_BREAKPOINT_PX } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
  assert.equal(READER_MOBILE_BREAKPOINT_PX, 760);

  const store = createReaderStore({ storage: null });
  store.getState().setActiveSessionScope("thread:t-task-1");

  // 1) 桌面端打开后台任务详情标签页并写入运行中任务详情
  const deskRes = store.getState().openTab({ kind: "task", taskId: "bg-desk-1", title: "桌面任务" });
  assert.ok(deskRes?.tab?.id, "桌面端 openTab(kind=task) 必须创建任务详情标签");
  const deskTask = { id: "bg-desk-1", name: "桌面任务", status: "running", canStop: true, token: "tok-desk", command: "npm run build" };
  store.getState().updateTab(deskRes.tab.id, { loadState: "ready", taskDetailData: deskTask });

  // 重复打开同 taskId 复用原标签页不重复创建
  const deskReused = store.getState().openTab({ kind: "task", taskId: "bg-desk-1", title: "桌面任务" });
  assert.equal(deskReused?.tab?.id, deskRes.tab.id);
  assert.equal(deskReused?.reused, true);

  const deskTabData = store.getState().sessions["thread:t-task-1"]?.tabs.find(t => t.id === deskRes.tab.id)?.taskDetailData;
  const deskDesc = describeTaskObject(deskTabData, { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true });
  const deskActions = buildTaskActionDescriptors(
    deskTabData,
    { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
    { onStop: noop },
  );
  assert.equal(deskDesc.canStop, true);
  assert.equal(deskActions.find(a => a.value === "stop")?.label, "停止任务");

  // 2) 移动端场景（同一 readerStore 承载整页任务详情）接入同一套 describeTaskObject / buildTaskActionDescriptors
  const mobRes = store.getState().openTab({ kind: "task", taskId: "bg-mob-1", title: "手机任务" });
  assert.ok(mobRes?.tab?.id);
  const mobTask = { id: "bg-mob-1", name: "手机任务", status: "running", canStop: true, token: "tok-mob", stopReceiptState: "requesting" };
  store.getState().updateTab(mobRes.tab.id, { loadState: "ready", taskDetailData: mobTask });
  const mobTabData = store.getState().sessions["thread:t-task-1"]?.tabs.find(t => t.id === mobRes.tab.id)?.taskDetailData;
  const mobActions = buildTaskActionDescriptors(mobTabData, { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true }, { onStop: noop });
  const mobStop = mobActions.find(a => a.value === "stop");
  assert.equal(mobStop?.label, "正在请求停止");
  assert.equal(mobStop?.disabled, true);
  assert.equal(mobStop?.loading, true);
});

test("ARCH-R45 业务只读边界矩阵：protocol/session/capabilities.ts + session-model.ts + action-guards.js + conversationCoreModel.ts 覆盖全部 12 种边界", async () => {
  const { resolveSessionComposerMode, createSessionLifecycleState } = await importWorkspaceModule(
    "apps/elves-workspace/src/protocol/conversation/session-model.ts",
  );
  const { resolvePaneCapabilities } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModel.ts");

  let mockSession = { readOnly: false, capabilities: {} };
  let mockMainThread = null;
  let mockMainSelectedId = "t-side";
  let mockSideMissing = false;

  await withHarnessMocks(
    {
      "core/state": {
        get session() {
          return mockSession;
        },
        getConnected: () => true,
        getTransportConnected: () => true,
      },
      "core/pane-registry": {
        readMainSessionState: () => ({ selectedId: mockMainSelectedId, thread: mockMainThread, turns: new Map() }),
        getConversationPanesForThread: id =>
          mockSideMissing && id === "t-side" ? [{ state: { thread: null, threadMissing: true, threadMissingChecking: false } }] : [],
        getSubscribedConversationPanes: () => [],
      },
      "session/related-state": {
        relatedNavigationOwner: "test",
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        syncRelatedMenuCapabilities: noop,
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "composer/creation-state": {
        creationBackend: "codex",
      },
    },
    async loader => {
      const capMod = await loader.importModule("session/capabilities.ts");

      // 1) 新建可写短路：允许发送且不受空线程影响
      assert.equal(canSendMessage({ creating: true, readOnly: false, hasDraft: true }).allowed, true, "新建可写短路应放行");

      // 2) 新建只读会话
      mockSession.readOnly = true;
      assert.equal(capMod.threadReadOnly(""), true, "会话全局只读时返回只读");
      assert.equal(canSendMessage({ creating: true, readOnly: true, hasDraft: true }).code, ACTION_GUARD_CODES.READ_ONLY);

      // 3) 空线程且无会话 -> 不可发送（thread_not_loaded）
      mockSession.readOnly = false;
      assert.equal(canSendMessage({ creating: false, hasThread: false, hasDraft: true }).code, ACTION_GUARD_CODES.THREAD_NOT_LOADED);

      // 4) fixedThread 未加载时（includeUnloadedFixedThread=true 对应 hasThread=false -> 阻断；可编辑能力关闭）
      const unloadedSnap = normalizeActionGuardSnapshot({ thread: null, creating: false });
      assert.equal(unloadedSnap.hasThread, false);
      assert.equal(canSendMessage({ ...unloadedSnap, hasDraft: true }).allowed, false);

      // 5) 线程缺失（threadMissing=true）-> 判为只读
      mockMainThread = null;
      mockSideMissing = true;
      assert.equal(capMod.threadReadOnly("t-side"), true, "线程缺失时必须判为只读");
      mockSideMissing = false;

      // 6) 侧边已关闭（sideThreadClosed=true）-> 只读且 composer 模式为 closed
      mockMainThread = { id: "t-side", viewKind: "side", sideThreadClosed: true };
      assert.equal(capMod.threadReadOnly("t-side"), true, "侧边已关闭必须只读");
      assert.equal(resolveSessionComposerMode(createSessionLifecycleState({ ephemeral: false }), mockMainThread), "closed");

      // 7) 临时侧边已过期（ephemeral=true + sideThreadExpired=true）-> 只读且 composer 模式为 expired_banner，但允许 markRead 例外
      mockMainThread = { id: "t-side", viewKind: "side", ephemeral: true, sideThreadExpired: true };
      assert.equal(capMod.threadReadOnly("t-side"), true, "临时侧边已过期必须只读");
      assert.equal(capMod.threadActionReadOnly("sendMessage", "t-side"), true);
      assert.equal(capMod.threadActionReadOnly("markRead", "t-side"), false, "临时侧边过期后仍允许确认已读");
      assert.equal(resolveSessionComposerMode(createSessionLifecycleState({ ephemeral: true }), mockMainThread), "expired_banner");

      // 8) 非临时侧边忽略 sideThreadExpired -> resolveSessionComposerMode 仍保持可输入（"form"）
      const persistentSide = { id: "t-side", viewKind: "side", ephemeral: false, sideThreadExpired: true };
      assert.equal(resolveSessionComposerMode(createSessionLifecycleState({ ephemeral: false }), persistentSide), "form");

      // 9) 外部占用只读（externalWriter=true）-> 限制输入，但 releaseExternalHolders 与 markRead 放行
      mockMainThread = { id: "t-side", readOnly: true, externalWriter: true };
      assert.equal(capMod.threadOwnedElsewhere("t-side"), true);
      assert.equal(capMod.threadReadOnly("t-side"), true);
      assert.equal(capMod.threadActionReadOnly("sendMessage", "t-side"), true);
      assert.equal(capMod.threadActionReadOnly("releaseExternalHolders", "t-side"), false);
      assert.equal(capMod.threadActionReadOnly("markRead", "t-side"), false);
      assert.equal(resolveSessionComposerMode(createSessionLifecycleState({ ephemeral: false }), mockMainThread), "ownership_banner");
      assert.equal(canSendMessage({ thread: mockMainThread, hasDraft: true }).code, ACTION_GUARD_CODES.OWNED_ELSEWHERE);

      // 10) 线程级只读（readOnly=true）
      mockMainThread = { id: "t-side", readOnly: true };
      assert.equal(capMod.threadReadOnly("t-side"), true);
      assert.equal(resolvePaneCapabilities("side", { readOnly: true }).canSend, false);

      // 11) 子智能体强制只读（任何覆写均不可放开写权限）
      const subagentCaps = resolvePaneCapabilities("subagent", { canSend: true, canEditMessages: true, readOnly: false });
      assert.equal(subagentCaps.readOnly, true);
      assert.equal(subagentCaps.canSend, false);
      assert.equal(subagentCaps.canApprove, false);

      // 12) 已加载正常可写
      mockMainThread = { id: "t-side", readOnly: false };
      assert.equal(capMod.threadReadOnly("t-side"), false);
      assert.equal(canSendMessage({ thread: mockMainThread, hasDraft: true }).allowed, true);
    },
    { assetRoot: PROTOCOL_ROOT },
  );
});

// ---------------------------------------------------------------------------
// 6. LPK-ui-misc-01 功能逻辑对齐回归（LP-0304 / LP-0641 / LP-0808 / LP-0837 / LP-0727）
// ---------------------------------------------------------------------------
// 旧用例：scripts/object-capabilities.test.mjs:919（生产接入联动 1）
test("LP-0304：生产文件菜单控制器、ReaderFileContextMenu 与 openInModel 统一经 core/object-capabilities.js 驱动兜底推断与 8 项顺序", async () => {
  const fileRef = await import("../assets/harness/file-reference.js");
  const openInModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/openInModel.ts");
  const readerModels = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerModels.ts");
  const markdownMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
  const baseReactScope = {
    __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    __Frag: "Fragment",
    useCallback: fn => fn,
    useEffect: () => {},
    useMemo: fn => fn(),
    useRef: v => ({ current: v }),
    useState: v => [typeof v === "function" ? v() : v, () => {}],
  };

  const { exports: localMenu } = await loadWorkspaceTsxInNode(
    "apps/elves-workspace/src/workspace/localFileMenuController.tsx",
    {
      ...baseReactScope,
      buildWorkspaceTargetMenuDescriptors,
      describeWorkspaceTarget,
      inferWorkspaceTargetFallbackCapabilities,
      normalizeWorkspaceRelativePath: fileRef.normalizeWorkspaceRelativePath,
      resolveActionableFileReference: fileRef.resolveActionableFileReference,
      FILE_MENU_CAPABILITY_CACHE_TTL_MS: openInModel.FILE_MENU_CAPABILITY_CACHE_TTL_MS,
      OPEN_IN_SUBMENU_WIDTH: openInModel.OPEN_IN_SUBMENU_WIDTH,
      renderOpenInTargetIcon: () => null,
      openAndroidBrowser: async () => {},
      registerDeferredLocalFileMenuDriver: markdownMod.registerDeferredLocalFileMenuDriver ?? noop,
    },
    ["inferFallbackFileMenuCapabilities", "buildLocalFileContextMenuOptions"],
  );

  // 1) 兜底能力推断必须由生产控制器经 core/object-capabilities.js 统一导出并拦截 0 字节 SVG
  assert.equal(typeof localMenu.inferFallbackFileMenuCapabilities, "function", "localFileMenuController.tsx 必须导出 inferFallbackFileMenuCapabilities");
  const svgEmpty = localMenu.inferFallbackFileMenuCapabilities({ path: "assets/a.svg", kind: "file", size: 0 });
  assert.equal(svgEmpty.canPreview, false);
  assert.equal(svgEmpty.canOpenBrowserDesktop, false);

  // 2) 完整 8 项菜单顺序、copyPath 分隔线与回调参数（原样搬回 ref/scripts/object-capabilities.test.mjs:947-976）
  const copied = [];
  const quoted = [];
  const options = localMenu.buildLocalFileContextMenuOptions({
    valid: true,
    path: "docs/guide.html",
    kind: "file",
    size: 1024,
    android: false,
    readOnly: false,
    canOpenFile: true,
    onOpenFile: noop,
    showIndependentWindow: true,
    canOpenIndependentWindow: true,
    onOpenIndependentWindow: noop,
    canOpenBrowser: true,
    onOpenBrowser: noop,
    opening: { disabled: false, submenu: [], revealFile: noop },
    canQuoteFile: true,
    onQuoteFile: (rel, info) => quoted.push({ rel, info }),
    fullPath: "E:\\repo\\docs\\guide.html",
    relativePath: "docs/guide.html",
    onCopyFullPath: text => copied.push(text),
    onCopyRelativePath: text => copied.push(text),
  });
  assert.deepEqual(
    options.map(item => item.value),
    ["openFile", "openPreviewWindow", "openBrowser", "revealFile", "openIn", "quoteFile", "copyPath", "copyRelativePath"],
  );
  assert.equal(options.find(item => item.value === "copyPath")?.separatorBefore, true);
  assert.equal(options.find(item => item.value === "quoteFile")?.separatorBefore, undefined);
  options.find(item => item.value === "quoteFile")?.action();
  options.find(item => item.value === "copyPath")?.action();
  assert.deepEqual(quoted, [{ rel: "docs/guide.html", info: { isDirectory: false } }]);
  assert.deepEqual(copied, ["E:\\repo\\docs\\guide.html"]);

  // 3) ReaderFileContextMenu 与 openInModel 同样经 core/object-capabilities.js 保持顺序、分隔线与 0 字节 SVG 拦截
  const { exports: readerMenu } = await loadWorkspaceTsxInNode(
    "apps/elves-workspace/src/workspace/reader/ReaderFileContextMenu.tsx",
    {
      ...baseReactScope,
      COMPACT_CONTEXT_MENU_MIN_WIDTH: 112,
      ContextMenu: () => null,
      Icon: () => null,
      copyClipboardText: noop,
      buildWorkspaceTargetMenuDescriptors,
      OPEN_IN_SUBMENU_WIDTH: openInModel.OPEN_IN_SUBMENU_WIDTH,
      renderOpenInTargetIcon: () => null,
      isHtmlFilePath: readerModels.isHtmlFilePath,
      normalizeReaderPath: readerModels.normalizeReaderPath,
    },
    ["buildReaderFileContextMenuItems"],
  );
  const readerCopied = [];
  const readerQuoted = [];
  const readerItems = readerMenu.buildReaderFileContextMenuItems({
    target: { kind: "file", path: "docs/guide.html", absolutePath: "E:\\repo\\docs\\guide.html" },
    targetSize: 1024,
    isDesktopClient: true,
    isAndroidContainer: false,
    allowHtmlPreview: false,
    readOnly: false,
    canOpenBrowser: true,
    openInApps: [{ target: "vscode", label: "VS Code" }],
    onOpenInRightTab: noop,
    onOpenIndependentWindow: noop,
    onOpenBrowser: noop,
    onRevealInFolder: noop,
    onOpenInApp: noop,
    onQuoteTarget: t => readerQuoted.push(t.path),
    copyText: v => readerCopied.push(v),
  });
  assert.deepEqual(
    readerItems.map(item => item.id),
    [
      "open-in-right-tab",
      "open-independent-window",
      "open-browser",
      "reveal-in-folder",
      "open-in-apps",
      "quote-target",
      "copy-absolute-path",
      "copy-relative-path",
    ],
  );
  assert.equal(readerItems.find(item => item.id === "copy-absolute-path")?.separatorBefore, true);
  assert.equal(readerItems.find(item => item.id === "quote-target")?.separatorBefore, undefined);
  readerItems.find(item => item.id === "quote-target")?.onSelect();
  readerItems.find(item => item.id === "copy-absolute-path")?.onSelect();
  assert.deepEqual(readerQuoted, ["docs/guide.html"]);
  assert.deepEqual(readerCopied, ["E:\\repo\\docs\\guide.html"]);

  const readerSvgEmpty = readerMenu.buildReaderFileContextMenuItems({
    target: { kind: "file", path: "assets/a.svg", absolutePath: "E:\\repo\\assets\\a.svg" },
    targetSize: 0,
    isDesktopClient: true,
    isAndroidContainer: false,
    readOnly: false,
    canOpenBrowser: true,
    onOpenInRightTab: noop,
    onOpenIndependentWindow: noop,
    onOpenBrowser: noop,
    copyText: noop,
  });
  assert.equal(
    readerSvgEmpty.some(item => ["open-in-right-tab", "open-independent-window", "open-browser"].includes(item.id)),
    false,
    "0 字节 SVG 必须禁用预览与桌面浏览器打开",
  );

  const openInSvgEmpty = openInModel.resolveLocalFileContextActions({
    path: "assets/a.svg",
    size: 0,
    isDesktopClient: true,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: true,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    canQuote: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.equal(
    openInSvgEmpty.actions.some(a => ["open-file", "open-window", "open-browser"].includes(a.id)),
    false,
    "openInModel 对 0 字节 SVG 必须同步禁用预览与桌面浏览器打开",
  );
});

test("LP-0641：openNotificationThread 在同步与异步切页后 selectThread 失败均提示「无法打开通知关联的会话：」", async () => {
  const notifMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/notificationOpen.ts");
  const notices = [];
  let switchResult = true;
  let nextError = new Error("目标会话已归档");
  const selected = [];
  const ctrl = notifMod.createNotificationOpenController({
    isAndroidContainer: () => true,
    isReady: () => true,
    showConversationPage: () => switchResult,
    selectThread: async tid => {
      selected.push(tid);
      if (nextError) throw nextError;
    },
    notice: (msg, isError) => notices.push({ msg, isError }),
  });

  // 1) 同步 showConversationPage 后 selectThread reject
  ctrl.openThread("thread-sync-fail");
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(notices.at(-1), { msg: "无法打开通知关联的会话：目标会话已归档", isError: true });

  // 2) 异步 Promise showConversationPage resolve(true) 后 selectThread reject
  switchResult = Promise.resolve(true);
  nextError = new Error("网络断开");
  ctrl.openThread("thread-async-fail");
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(notices.at(-1), { msg: "无法打开通知关联的会话：网络断开", isError: true });

  // 3) showConversationPage 返回 false / resolve(false) 时不调用 selectThread
  const beforeCount = selected.length;
  switchResult = false;
  ctrl.openThread("thread-cancel-sync");
  switchResult = Promise.resolve(false);
  ctrl.openThread("thread-cancel-async");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(selected.length, beforeCount);
});

test("LP-0808：SettingsPromptDialog 补齐 defaultValue=undefined 禁用恢复默认、取消直关、失败兜底文案与 visualViewport 适配", async () => {
  const states = [];
  const memos = [];
  const refs = [];
  let stateIdx = 0;
  let memoIdx = 0;
  let refIdx = 0;
  let dirtyState = false;
  const hooks = {
    useState(initial) {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
      const setState = next => {
        const resolved = typeof next === "function" ? next(states[i]) : next;
        if (!Object.is(states[i], resolved)) {
          states[i] = resolved;
          dirtyState = true;
        }
      };
      return [states[i], setState];
    },
    useMemo(factory, deps) {
      const i = memoIdx++;
      const prev = memos[i];
      if (!prev || !deps || prev.deps.length !== deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        memos[i] = { deps: deps ? [...deps] : [], value: factory() };
      }
      return memos[i].value;
    },
    useRef(initial) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
  };
  const ContainerDialog = Symbol("ContainerDialog");
  const ConfirmDialog = Symbol("ConfirmDialog");
  const Textarea = Symbol("Textarea");
  const Button = Symbol("Button");
  const Frag = Symbol("Fragment");
  const { exports: dialogMod } = await loadWorkspaceTsxInNode(
    "apps/elves-workspace/src/pages/settings/shared/SettingsPromptDialog.tsx",
    {
      ...hooks,
      Button,
      ConfirmDialog,
      ContainerDialog,
      Textarea,
      cn: (...parts) => parts.filter(Boolean).join(" "),
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: Frag,
    },
    ["SettingsPromptDialog"],
  );
  const SettingsPromptDialog = dialogMod.SettingsPromptDialog;
  const renderTree = props => {
    let tree = null;
    for (let pass = 0; pass < 10; pass += 1) {
      stateIdx = 0;
      memoIdx = 0;
      refIdx = 0;
      dirtyState = false;
      tree = SettingsPromptDialog(props);
      if (!dirtyState) return tree;
    }
    throw new Error("SettingsPromptDialog 状态未收敛");
  };
  const collectNodes = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (pred(node)) out.push(node);
    const propsChildren = [node.props?.children, node.props?.footer].flat(Infinity);
    for (const child of propsChildren) collectNodes(child, pred, out);
    return out;
  };
  const findButton = (tree, label) =>
    collectNodes(tree, n => n.type === Button).find(
      n => (Array.isArray(n.props?.children) ? n.props.children.join("") : String(n.props?.children ?? "")) === label,
    );

  // 1) defaultValue === undefined 时禁用「恢复默认」、隐藏默认预览、占位提示「暂未取得默认提示词」
  const openChanges = [];
  let saveError = null;
  const propsUndef = {
    open: true,
    onOpenChange: next => openChanges.push(next),
    title: "压缩提示词",
    value: "custom prompt",
    defaultValue: undefined,
    onSave: async () => {
      if (saveError) throw saveError;
    },
  };
  const tree1 = renderTree(propsUndef);
  assert.equal(findButton(tree1, "恢复默认")?.props.disabled, true, "defaultValue===undefined 时必须禁用「恢复默认」");
  assert.equal(collectNodes(tree1, n => n.type === "details").length, 0, "defaultValue===undefined 时必须隐藏默认预览");
  assert.equal(collectNodes(tree1, n => n.type === Textarea)[0]?.props.placeholder, "暂未取得默认提示词");

  // 2) 编辑草稿后点击「取消」直接关闭不写入、不弹二次确认框
  collectNodes(tree1, n => n.type === Textarea)[0].props.onChange({ target: { value: "edited prompt" } });
  const treeEdited = renderTree(propsUndef);
  findButton(treeEdited, "取消")?.props.onClick();
  const treeAfterCancel = renderTree(propsUndef);
  assert.deepEqual(openChanges, [false], "未保存修改点击取消应直接关闭，不弹二次确认框");
  assert.equal(collectNodes(treeAfterCancel, n => n.type === ConfirmDialog && n.props?.open === true).length, 0);

  // 3) 保存失败无 message 时展示旧版兜底文案「保存未能确认，请重新打开设置核对。」
  saveError = new Error("");
  await findButton(treeEdited, "保存")?.props.onClick();
  const treeAfterErr = renderTree(propsUndef);
  const alertText = collectNodes(treeAfterErr, n => n.props?.role === "alert")
    .map(n => (Array.isArray(n.props?.children) ? n.props.children.join("") : String(n.props?.children ?? "")))
    .join("");
  assert.equal(alertText, "保存未能确认，请重新打开设置核对。");

  // 4) visualViewport resize / scroll 实时更新 CSS 变量并在关闭时移除监听
  const vpListeners = new Map();
  const fakeViewport = {
    height: 520,
    offsetTop: 40,
    addEventListener(type, fn) {
      if (!vpListeners.has(type)) vpListeners.set(type, new Set());
      vpListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      vpListeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(vpListeners.get(type) ?? [])]) fn();
    },
  };
  const cssVars = new Map();
  const fakeDialogEl = {
    style: {
      setProperty(k, v) {
        cssVars.set(k, v);
      },
    },
  };
  const fakeBodyNode = { closest: sel => (sel === '[role="dialog"]' ? fakeDialogEl : null), style: fakeDialogEl.style };
  const prevWin = globalThis.window;
  globalThis.window = { visualViewport: fakeViewport };
  try {
    const refNodes = collectNodes(treeAfterErr, n => typeof n.props?.ref === "function");
    assert.ok(refNodes.length > 0, "SettingsPromptDialog 必须绑定 visualViewport 宿主回调 ref");
    refNodes[0].props.ref(fakeBodyNode);
    assert.equal(cssVars.get("--settings-prompt-viewport-height"), "520px");
    assert.equal(cssVars.get("--settings-prompt-viewport-top"), "40px");

    fakeViewport.height = 340;
    fakeViewport.offsetTop = 18;
    fakeViewport.emit("resize");
    assert.equal(cssVars.get("--settings-prompt-viewport-height"), "340px");
    assert.equal(cssVars.get("--settings-prompt-viewport-top"), "18px");

    fakeViewport.offsetTop = 26;
    fakeViewport.emit("scroll");
    assert.equal(cssVars.get("--settings-prompt-viewport-top"), "26px");

    // 关闭弹窗 / 卸载后必须移除监听
    refNodes[0].props.ref(null);
    assert.equal(vpListeners.get("resize")?.size ?? 0, 0);
    assert.equal(vpListeners.get("scroll")?.size ?? 0, 0);
  } finally {
    globalThis.window = prevWin;
  }
});

test("LP-0837：FilePreviewStandaloneApp 恢复代次竞态守卫、中止旧请求、15s 超时文案、严格能力开关与旧提示文案", async () => {
  const { src, exports: previewMod } = await loadWorkspaceTsxInNode(
    "apps/elves-workspace/src/workspace/FilePreviewStandaloneApp.tsx",
    {
      Button: () => null,
      GlobalTextContextMenu: () => null,
      StateBlock: () => null,
      StateStage: () => null,
      cn: (...a) => a.filter(Boolean).join(" "),
      copyClipboardText: noop,
      showToast: noop,
      useCallback: fn => fn,
      useEffect: noop,
      useMemo: fn => fn(),
      useRef: v => ({ current: v }),
      useState: v => [typeof v === "function" ? v() : v, noop],
      safeInlineImageSource: () => "",
      installThemeObserver: () => noop,
      DiffDetailView: () => null,
      FileDetailView: () => null,
      HtmlPreviewView: () => null,
      closeActiveMediaPreviews: noop,
      createReaderStore: () => ({ getState: () => ({}) }),
      validWorkspaceMediaPath: () => false,
      createReaderController: () => ({}),
      createFetchRuntimeTransport: () => ({}),
      createHostBridgedTransport: () => ({}),
      toRuntimeApiError: (e, fallback) => ({ status: 0, message: e instanceof Error && e.message ? e.message : fallback }),
      installWorkspaceInputGuards: () => noop,
      isNativeDesktopClient: () => true,
      readDesktopClientBridge: () => null,
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
    },
    [
      "STANDALONE_PREVIEW_LOADING_TEXT",
      "STANDALONE_PREVIEW_INVALID_AUTH_TEXT",
      "STANDALONE_PREVIEW_TIMEOUT_TEXT",
      "resolveStandalonePreviewCapabilities",
      "createStandalonePreviewLoader",
    ],
  );

  // 1) 文案对齐 6072e9be6 workspace-preview.js:403,419,454
  assert.equal(previewMod.STANDALONE_PREVIEW_LOADING_TEXT, "正在读取文件预览…");
  assert.equal(previewMod.STANDALONE_PREVIEW_INVALID_AUTH_TEXT, "远程授权响应无效。");
  assert.equal(previewMod.STANDALONE_PREVIEW_TIMEOUT_TEXT, "读取超时，请检查网络后重试。");
  assert.match(src, /正在读取文件预览…/);
  assert.match(src, /远程授权响应无效。/);

  // 2) 严格 === true 能力开关（旧后端省略字段不得误判为 true）
  assert.equal(typeof previewMod.resolveStandalonePreviewCapabilities, "function", "必须导出 resolveStandalonePreviewCapabilities");
  assert.deepEqual(previewMod.resolveStandalonePreviewCapabilities({}), {
    workspaceFilePreview: false,
    workspaceHtmlPreview: false,
    workspaceChangesLive: false,
    workspaceFilesLive: false,
  });
  assert.deepEqual(previewMod.resolveStandalonePreviewCapabilities({ workspaceFilePreview: true, workspaceHtmlPreview: true, workspaceChangesLive: true }), {
    workspaceFilePreview: true,
    workspaceHtmlPreview: true,
    workspaceChangesLive: true,
    workspaceFilesLive: false,
  });

  // 3) generation 代次竞态守卫、中止前一次在途请求、授权校验与 15s 超时
  assert.equal(typeof previewMod.createStandalonePreviewLoader, "function", "必须导出 createStandalonePreviewLoader");
  const pendingRequests = [];
  const statesLog = [];
  let clearChannelCount = 0;
  let disposeSessionCount = 0;
  let openedTabs = 0;
  const loader = previewMod.createStandalonePreviewLoader({
    hasDesktop: () => true,
    allowNonDesktop: () => false,
    getTarget: () => ({ kind: "file", path: "src/app.ts", threadId: "t1" }),
    getScopeKey: () => "thread:t1",
    requestSession: signal =>
      new Promise((resolveReq, rejectReq) => {
        pendingRequests.push({ signal, resolve: resolveReq, reject: rejectReq });
      }),
    activateRemoteChannels: noop,
    clearRemoteChannels: () => {
      clearChannelCount += 1;
    },
    disposePrevious: () => {
      disposeSessionCount += 1;
    },
    openTarget: async () => {
      openedTabs += 1;
      return "tab-1";
    },
    onState: s => statesLog.push(s),
    timeoutMs: 15_000,
  });

  const run1 = loader.load();
  const run2 = loader.load();
  assert.equal(pendingRequests.length, 2);
  assert.equal(pendingRequests[0].signal.aborted, true, "连续触发 load 时必须中止前一次在途请求");
  assert.ok(clearChannelCount >= 2 && disposeSessionCount >= 2, "每次 load 前须清理旧通道与旧渲染会话");

  // 第 2 次成功，第 1 次迟到失败不得覆写 ready 态
  pendingRequests[1].resolve({ transport: "desktop", device: { id: "dev-1" }, capabilities: { workspaceFilePreview: true } });
  await run2;
  assert.equal(statesLog.at(-1)?.bootState, "ready");
  assert.equal(openedTabs, 1);

  pendingRequests[0].reject(new Error("stale failure"));
  await run1;
  assert.equal(statesLog.at(-1)?.bootState, "ready", "旧代次迟到失败不得覆写当前 ready 状态");

  // device.id 缺失时报错「远程授权响应无效。」
  const run3 = loader.load();
  pendingRequests[2].resolve({ transport: "desktop", device: {} });
  await run3;
  assert.equal(statesLog.at(-1)?.bootState, "error");
  assert.equal(statesLog.at(-1)?.bootError, "远程授权响应无效。");

  // 15s 超时主动中止并提示「读取超时，请检查网络后重试。」
  let scheduledTimeoutFn = null;
  const timeoutLoader = previewMod.createStandalonePreviewLoader({
    hasDesktop: () => true,
    allowNonDesktop: () => false,
    getTarget: () => ({ kind: "file", path: "src/app.ts", threadId: "t1" }),
    getScopeKey: () => "thread:t1",
    requestSession: signal =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    activateRemoteChannels: noop,
    clearRemoteChannels: noop,
    disposePrevious: noop,
    openTarget: async () => "tab-1",
    onState: s => statesLog.push(s),
    setTimer: fn => {
      scheduledTimeoutFn = fn;
      return 1;
    },
    clearTimer: noop,
    timeoutMs: 15_000,
  });
  const runTimeout = timeoutLoader.load();
  assert.equal(typeof scheduledTimeoutFn, "function");
  scheduledTimeoutFn();
  await runTimeout;
  assert.equal(statesLog.at(-1)?.bootState, "error");
  assert.equal(statesLog.at(-1)?.bootError, "读取超时，请检查网络后重试。");

  // 4) 非桌面端无桌面桥接（hasDesktop=false）与非 desktop transport 均拒绝独立预览且不发起远端读取
  let nonDesktopSessionCalls = 0;
  const nonDesktopStates = [];
  const nonDesktopLoader = previewMod.createStandalonePreviewLoader({
    hasDesktop: () => false,
    allowNonDesktop: () => false,
    getTarget: () => ({ kind: "file", path: "src/app.ts", threadId: "t1" }),
    getScopeKey: () => "thread:t1",
    requestSession: async () => {
      nonDesktopSessionCalls += 1;
      return { transport: "remote", device: { id: "dev-r" } };
    },
    activateRemoteChannels: noop,
    clearRemoteChannels: noop,
    disposePrevious: noop,
    openTarget: async () => "tab-1",
    onState: s => nonDesktopStates.push(s),
  });
  await nonDesktopLoader.load();
  assert.equal(nonDesktopSessionCalls, 0, "无桌面桥接时不得发起 /api/session 请求");
  assert.deepEqual(nonDesktopStates.at(-1), {
    bootState: "permission",
    bootError: "独立预览仅可在 Elves 本机客户端使用。",
    retryable: false,
  });

  // 即使桌面外壳存在，session.transport !== "desktop" 也须被权限拦截
  const remoteTransportStates = [];
  const remoteTransportLoader = previewMod.createStandalonePreviewLoader({
    hasDesktop: () => true,
    allowNonDesktop: () => false,
    getTarget: () => ({ kind: "file", path: "src/app.ts", threadId: "t1" }),
    getScopeKey: () => "thread:t1",
    requestSession: async () => ({ transport: "remote", device: { id: "dev-r" } }),
    activateRemoteChannels: noop,
    clearRemoteChannels: noop,
    disposePrevious: noop,
    openTarget: async () => "tab-1",
    onState: s => remoteTransportStates.push(s),
  });
  await remoteTransportLoader.load();
  assert.deepEqual(remoteTransportStates.at(-1), {
    bootState: "permission",
    bootError: "独立预览仅可在 Elves 本机客户端使用。",
    retryable: false,
  });
});

test("LP-0727：移动端侧栏遮罩完整指针配对（保护期 timeStamp、主指针左键、pointerId、pointercancel、防穿透）", async () => {
  const { src, exports: wsAppMod } = await loadWorkspaceTsxInNode(
    "apps/elves-workspace/src/workspace/WorkspaceApp.tsx",
    {
      Button: () => null,
      GlobalTextContextMenu: () => null,
      Icon: () => null,
      Tooltip: () => null,
      cn: (...a) => a.filter(Boolean).join(" "),
      Suspense: () => null,
      lazy: () => () => null,
      useCallback: fn => fn,
      useEffect: noop,
      useMemo: fn => fn(),
      useRef: v => ({ current: v }),
      useState: v => [typeof v === "function" ? v() : v, noop],
      setCoreActiveRoute: noop,
      RemoteAccessPage: () => null,
      DEFAULT_LEFT_PANEL_WIDTH_PX: 260,
      createPanelPushController: () => ({ getState: () => ({}), subscribe: () => noop, dispose: noop }),
      ConversationPane: () => null,
      InstanceBackendIcon: () => null,
      READER_DEFAULT_WIDTH: 420,
      WorkspaceReader: () => null,
      installQuoteOverflowObserver: () => noop,
      resolveEffectiveReaderWidth: w => w,
      useReaderStore: () => false,
      MainNavigation: () => null,
      resolveSafeNavRoute: (_p, r) => r,
      ConnectionStateButton: () => null,
      RemoteBackgroundMirrorLayer: () => null,
      WorkspaceOpenInControl: () => null,
      WorkspaceRelatedHeader: () => null,
      WorkspaceSessionToolsTrigger: () => null,
      WorkspaceSidebar: () => null,
      createPanelMotionAnchorOrchestrator: () => ({ onLockAnchor: noop, onUnlockAnchor: noop, dispose: noop }),
      useElementClientWidth: () => 0,
      useSettingsStageTransition: () => ({ transition: null, beginEnter: noop, settle: noop }),
      useShellGlobalInput: noop,
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
    },
    ["MOBILE_SIDEBAR_BACKDROP_GUARD_MS", "createMobileSidebarBackdropController"],
  );

  assert.equal(wsAppMod.MOBILE_SIDEBAR_BACKDROP_GUARD_MS, 100);
  assert.match(src, /onPointerCancel=/, "mobile-sidebar-backdrop 必须绑定 onPointerCancel");
  assert.equal(typeof wsAppMod.createMobileSidebarBackdropController, "function", "必须导出 createMobileSidebarBackdropController");

  const backdrop = { tag: "backdrop" };
  const drawerChild = { tag: "drawer-child" };
  let isDrawerMode = true;
  let isOpen = true;
  let nowMs = 1000;
  const closedCalls = [];
  const ctrl = wsAppMod.createMobileSidebarBackdropController({
    isDrawerMode: () => isDrawerMode,
    isOpen: () => isOpen,
    onClose: opts => {
      closedCalls.push(opts);
      isOpen = false;
    },
    now: () => nowMs,
    guardMs: 100,
  });

  const makeEvent = (overrides = {}) => {
    let prevented = false;
    let stopped = false;
    return {
      target: backdrop,
      currentTarget: backdrop,
      isPrimary: true,
      button: 0,
      pointerId: 1,
      timeStamp: nowMs,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
      get prevented() {
        return prevented;
      },
      get stopped() {
        return stopped;
      },
      ...overrides,
    };
  };

  // 1) 打开抽屉进入 100ms 保护期：即使 nowMs 已走过 100ms，早期排队 timeStamp=1050 < 1100 仍须被拦截
  ctrl.markOpened();
  nowMs = 1300;
  ctrl.onPointerDown(makeEvent({ timeStamp: 1050, pointerId: 1 }));
  ctrl.onPointerUp(makeEvent({ timeStamp: 1300, pointerId: 1 }));
  const earlyClick = makeEvent({ timeStamp: 1305, pointerId: 1 });
  ctrl.onClick(earlyClick);
  assert.equal(earlyClick.prevented, true);
  assert.equal(earlyClick.stopped, true);
  assert.equal(closedCalls.length, 0, "保护期内早期事件不得关闭抽屉");

  // 2) 非主指针 / 右键不得关闭抽屉
  ctrl.onPointerDown(makeEvent({ isPrimary: false, pointerId: 2 }));
  ctrl.onPointerUp(makeEvent({ pointerId: 2 }));
  ctrl.onClick(makeEvent({ pointerId: 2 }));
  ctrl.onPointerDown(makeEvent({ button: 2, pointerId: 3 }));
  ctrl.onPointerUp(makeEvent({ pointerId: 3 }));
  ctrl.onClick(makeEvent({ pointerId: 3 }));
  assert.equal(closedCalls.length, 0);

  // 3) 从抽屉内拖出到遮罩松手（未在遮罩按下，仅 pointerup + click）不得关闭抽屉
  ctrl.onPointerDown(makeEvent({ target: drawerChild, pointerId: 4 }));
  ctrl.onPointerUp(makeEvent({ target: backdrop, pointerId: 4 }));
  ctrl.onClick(makeEvent({ target: backdrop, pointerId: 4 }));
  assert.equal(closedCalls.length, 0, "从抽屉内拖出到遮罩松手不得误关抽屉");

  // 4) pointercancel 必须清空按压记录，后续 click 不关闭
  ctrl.onPointerDown(makeEvent({ pointerId: 5 }));
  ctrl.onPointerCancel();
  ctrl.onPointerUp(makeEvent({ pointerId: 5 }));
  ctrl.onClick(makeEvent({ pointerId: 5 }));
  assert.equal(closedCalls.length, 0);

  // 5) pointerup 不提前关闭，且不同 pointerId 的 click 不关闭
  ctrl.onPointerDown(makeEvent({ pointerId: 6 }));
  ctrl.onPointerUp(makeEvent({ pointerId: 6 }));
  assert.equal(closedCalls.length, 0, "pointerup 阶段不得提前关闭抽屉以防点透");
  ctrl.onClick(makeEvent({ pointerId: 99 }));
  assert.equal(closedCalls.length, 0, "不同 pointerId 的 click 不得关闭抽屉");

  // 6) 完整配对：pointerdown -> pointerup -> click 阻止冒泡并关闭且归还焦点
  ctrl.onPointerDown(makeEvent({ pointerId: 7 }));
  ctrl.onPointerUp(makeEvent({ pointerId: 7 }));
  const validClick = makeEvent({ pointerId: 7 });
  ctrl.onClick(validClick);
  assert.equal(validClick.prevented, true);
  assert.equal(validClick.stopped, true);
  assert.deepEqual(closedCalls, [{ focus: true }]);
});
