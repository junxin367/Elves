import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { permissionLabel, permissionModeKnown, permissionOptions } from "../../assets/harness/permissions.js";
import {
  channels,
  deferred,
  devServerSource,
  eventsClient,
  jsonResponse,
  nodeVm,
  platform,
  remoteSource,
  sessionFiles,
  sessionMenuSource,
  sessionTools,
  sourceSection,
  storage,
  vm,
} from "./shared-core.mjs";
import {
  composerPermissionHarness,
  connectionDiagnosticsHarness,
  goalControlHarness,
  instructionSettingsHarness,
  permissionRecord,
  permissionSettingsHarness,
  selectComponentHarness,
  sessionFilterPopupHarness,
  sessionMenuPositionHarness,
  themeDiagnosticsHarness,
  workspaceChangeContract,
} from "./shared-harnesses.mjs";

test("会话菜单锚点隐藏、移除、禁用或移出视口时，即使 PC 固定显示也会清理", () => {
  for (const invalidate of [
    h => { h.context.trigger.hidden = true; },
    h => { h.context.trigger.isConnected = false; },
    h => { h.context.trigger.disabled = true; },
    h => h.move({ left: 0, top: 0, width: 0, height: 0 }),
    h => h.move({ left: -40 }),
    h => h.move({ top: 800 }),
  ]) {
    const h = sessionMenuPositionHarness(), { context, frames } = h;
    context.fit(); context.startPositionTracking();
    invalidate(h); h.frame();
    assert.equal(context.opened, false);
    assert.equal(context.layer.hidden, true);
    assert.equal(h.attributes.get("aria-expanded"), "false");
    assert.equal(frames.size, 0, "失去锚点后不能留下重试帧");
  }
});


test("关联整页覆盖原菜单，入口不可见时不隐藏或重定位，返回后保留阅读位置", () => {
  const h = sessionMenuPositionHarness({ width: 390, height: 844 }), { context, frames, writes } = h;
  context.fit(); context.startPositionTracking();
  context.menu.scrollTop = 86;
  const initialWrites = writes.length;
  context.setCovered(true);
  assert.equal(context.opened, true);
  assert.equal(context.layer.hidden, false, "原菜单节点仍在主会话层显示，由详情页覆盖");
  assert.equal(context.layer.inert, true, "下层菜单不得接收点击或键盘焦点");
  assert.equal(context.entries.get("parent").scrollTop, 86);
  assert.equal(frames.size, 0, "覆盖期间停止跟踪子页的入口和动画");
  context.trigger.hidden = true;
  h.move({ left: 0, top: 0, width: 0, height: 0 });
  context.fit(); context.startPositionTracking();
  h.visibility(true); h.visibility(false);
  assert.equal(context.opened, true);
  assert.equal(context.layer.hidden, false);
  assert.equal(writes.length, initialWrites);
  assert.equal(frames.size, 0);
  context.trigger.hidden = false;
  h.move({ left: 328, top: 20, width: 32, height: 32 });
  context.setCovered(false);
  assert.equal(context.layer.inert, false);
  assert.equal(context.menu.style.left, "124.5px");
  assert.equal(context.menu.scrollTop, 86);
  assert.equal(frames.size, 1);
  context.close(false, true);
  context.setCovered(true); context.setCovered(false);
  assert.equal(context.opened, false, "原来关闭的菜单不因子页返回而打开");
  assert.equal(context.layer.hidden, true);
});


test("菜单被覆盖时保留父会话归属并暂停读取，授权变化仍立即清理", async () => {
  const parent = { owner: "parent", authorization: "auth", threadId: "parent", connected: true };
  let next = { ...parent, owner: "child", threadId: "child" }, replacements = 0;
  const context = nodeVm.createContext({
    suspended: false, covered: true, opened: true, disposed: false,
    owner: parent.owner, authorization: parent.authorization, context: parent, cached: { data: "parent-data" },
    entries: new Map([["parent", { scrollTop: 86 }]]), times: [], mutationButtons: new Map(),
    readContext: () => next,
    menu: { scrollTop: 86, replaceChildren() { replacements++; } },
    close() { context.opened = false; },
    pinned: () => true, render: () => assert.fail("不能用子页内容重绘父菜单"), onData() {},
    entryFor: () => assert.fail("被覆盖时不能发起子页或父菜单补读"),
  });
  nodeVm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  function syncContext("),
    sessionMenuSource.indexOf("  const canRead"))
    + sessionMenuSource.slice(sessionMenuSource.indexOf("  function refresh("),
      sessionMenuSource.indexOf("  function open(")), context);
  assert.equal(context.syncContext(), parent);
  assert.equal(await context.refresh({ background: true }), "parent-data");
  assert.equal(context.owner, "parent");
  assert.equal(replacements, 0);
  next = { ...next, authorization: "other-auth" };
  context.syncContext();
  assert.equal(context.opened, false);
  assert.equal(context.entries.size, 0);
  assert.equal(context.cached, null);
  assert.equal(replacements, 1);
});


test("首次打开时锚点不可见，不会在定位清理后重新显示弹层", async () => {
  const h = sessionMenuPositionHarness(), { context } = h;
  context.opened = false; context.layer.hidden = true; context.trigger.hidden = true;
  Object.assign(context, { beforeOpen: null, syncContext: () => ({}), entryFor: () => ({}), restore() {},
    render: () => context.fit(), refresh: async () => null, focusEdge: () => assert.fail("隐藏菜单不能聚焦"),
    setInterval: () => assert.fail("隐藏菜单不能启动刷新"), report: error => { throw error; } });
  nodeVm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  function open("),
    sessionMenuSource.indexOf("  function toggle()")), context);
  await context.open();
  assert.equal(context.opened, false);
  assert.equal(context.layer.hidden, true);
  assert.equal(h.attributes.get("aria-expanded"), "false");
  assert.equal(h.frames.size, 0);
});


test("侧边会话操作子菜单随所属菜单行移动，保留右键位置的行内偏移", () => {
  const h = sessionMenuPositionHarness(), { context } = h;
  context.fit(); context.startPositionTracking();
  const row = { setAttribute() {}, getBoundingClientRect: () => {
    const left = parseFloat(context.menu.style.left) + 16, top = parseFloat(context.menu.style.top) + 240;
    return { left, top, right: left + 268, bottom: top + 32 };
  } };
  const original = row.getBoundingClientRect();
  context.showContext(row, { id: "side" }, "owner", { x: original.left + 12, y: original.top + 8 });
  assert.equal(context.actionMenu.style.left, "916px");
  assert.equal(context.actionMenu.style.top, "324px");
  h.moveConversation({ width: 700 }); h.moveHeader({ top: 10 }); h.frame();
  assert.equal(context.actionMenu.style.left, "696px");
  assert.equal(context.actionMenu.style.top, "334px");
  context.close(false, true);
  assert.equal(context.actionMenu.hidden, true);
});


test("侧边重命名入口把目标侧边交给共享弹窗，不因当前主会话不同而改名其他会话", () => {
  const { context } = sessionMenuPositionHarness(), opened = [];
  let click, focused = false;
  Object.assign(context, {
    owner: "owner", renameSideThread: item => opened.push(item),
    renameAction: { hidden: false, disabled: false, focus() { focused = true; } },
    report: error => { throw error; },
    listen: (target, name, handler) => { assert.equal(target, context.renameAction); assert.equal(name, "click"); click = handler; }
  });
  nodeVm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  function invoke("),
    sessionMenuSource.indexOf("  function itemButton("))
    + sessionMenuSource.slice(sessionMenuSource.indexOf('  listen(renameAction, "click"'),
      sessionMenuSource.indexOf('  listen(closeAction, "click"')), context);
  const item = { id: "target-side", title: "原侧边名称" };
  context.showContext({ setAttribute() {}, getBoundingClientRect: () => ({ left: 900, top: 200, right: 1050, bottom: 232 }) },
    item, "owner");
  assert.equal(focused, true);
  click({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, [item]);
  assert.equal(context.actionMenu.hidden, true);
  assert.equal(context.contextItem, null);
  for (const reject of [
    () => { context.renameAction.disabled = true; },
    () => { context.owns = () => false; },
    () => { context.canMutate = () => false; }
  ]) {
    context.contextItem = item; context.renameAction.disabled = false;
    context.owns = () => true; context.canMutate = () => true;
    reject(); click({ preventDefault() {}, stopPropagation() {} });
    assert.equal(opened.length, 1, "禁用、授权切换或只读后不能打开写入弹窗");
  }
});


test("三个 Claude 与两个 Codex 实例独立迁移、启用和筛选，新类型沿用同一逻辑", () => {
  const instances = [
    { id: "codex:local", backend: "codex", ready: true, legacyDefault: true },
    { id: "codex:wsl:3", backend: "codex", ready: false },
    { id: "claude:local", backend: "claude", ready: false },
    { id: "claude:wsl:1", backend: "claude", ready: true, legacyDefault: true },
    { id: "claude:wsl:2", backend: "claude", ready: true },
  ].map(instance => ({ ...instance, label: instance.id }));
  const preferences = { sessionTypes: { codex: true, claude: true }, sessionFilter: "all" };
  const context = vm.createContext({ nativeConnectionVersion: 1, sessionInstances: instances, appearance: preferences });
  assert.equal(context.migrateSessionInstances(preferences, instances), true);
  assert.deepEqual(Object.entries(preferences.sessionInstances).filter(([, enabled]) => enabled).map(([id]) => id),
    ["codex:local", "claude:wsl:1"]);
  preferences.sessionInstances["claude:wsl:1"] = false;
  preferences.sessionInstances["claude:wsl:2"] = true;
  preferences.sessionInstances["claude:local"] = true;
  assert.equal(context.migrateSessionInstances(preferences, instances), false);
  assert.equal(context.sessionTypeVisible({ backend: "claude", instanceId: "claude:wsl:1" }), false);
  assert.equal(context.sessionTypeVisible({ backend: "claude", instanceId: "claude:wsl:2" }), true);
  assert.deepEqual(Array.from(context.newChatBackendOptions(), option => option.value), ["codex:local", "claude:wsl:2"]);
  instances.push({ id: "future:wsl:4", backend: "future", ready: true, label: "Future · WSL4" });
  preferences.sessionInstances["future:wsl:4"] = true;
  assert.equal(context.newChatBackendOptions().at(-1).value, "future:wsl:4");
  assert.equal(context.sessionTypeVisible({ backend: "future", instanceId: "future:wsl:4" }), true);
  preferences.sessionFilter = "claude";
  assert.equal(context.sessionTypeVisible({ backend: "future", instanceId: "future:wsl:4" }), false);
  // 仅使用内存选项验证：环境名称不改变实例开关、列表和新建入口的规则。
  instances.push({ id: "claude:wsl:third", backend: "claude", ready: true,
    label: "Claude · WSL · claude-us", distribution: "claude-us" });
  preferences.sessionInstances["claude:wsl:third"] = true;
  assert.equal(context.enabledInstanceIds().includes("claude:wsl:third"), true);
  assert.equal(context.newChatBackendOptions().some(option => option.value === "claude:wsl:third"), true);
  for (const id of Object.keys(preferences.sessionInstances)) preferences.sessionInstances[id] = false;
  assert.equal(context.newChatBackendOptions().length, 0, "允许所有实例关闭，不暗中重新启用默认实例");
});


test("实例偏好重新打开后保留全部关闭，新建草稿全局统一且模型上下文不跨 WSL 实例", () => {
  const disk = storage();
  const context = vm.createContext({ nativeConnectionVersion: 1, localStorage: disk, matchMedia: () => ({ matches: false }),
    creating: true, creationBackend: "claude", creationInstanceId: "claude:wsl:1",
    session: { claudeInstanceId: "claude:wsl:1" } });
  vm.runInContext((sourceSection("const APPEARANCE_COLOR_FIELDS =", "let ambientLightStatus =") + sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue(")), context);
  disk.setItem("elves-web-appearance", JSON.stringify({ sessionInstances: {}, sessionTypes: { codex: true, claude: true } }));
  context.appearance = { ...context.readAppearance(), ...context.legacySharedAppearance() };
  assert.equal(context.sessionInstanceEnabled("codex:local"), false);
  assert.equal(context.newChatBackendOptions().length, 0);
  const a = context.newDraftKey("project", "claude", "claude:wsl:1");
  const b = context.newDraftKey("project", "claude", "claude:wsl:2");
  assert.equal(a, "$new");
  assert.equal(b, "$new", "对齐 Codex App：新建会话采用全局单一草稿槽位");
  assert.equal(context.newDraftKey("other-project", "codex", "codex:local"), "$new");
  const modelsA = context.modelContextKey();
  context.creationInstanceId = "claude:wsl:2";
  assert.notEqual(context.modelContextKey(), modelsA);
  assert.equal(context.modelContext().instanceId, "claude:wsl:2");
});


test("设置强制切换新建类型时共用单一草稿保留文字图片，并清理跨后端 Skill 与旧模型目标", () => {
  const selector = { value: "codex" }, saved = new Map();
  const initial = { text: "继续这项工作", attachments: [{ name: "proof.png" }],
    skills: [{ name: "codex-skill", path: "/skill" }], goalMode: "goal-id" };
  let current = structuredClone(initial);
  const context = vm.createContext({ nativeConnectionVersion: 1,
    creating: true, creationBackend: "codex", creationProject: "original-project", selectionVersion: 2,
    selectedSkills: initial.skills, selectedGoal: initial.goalMode, selectedModel: "codex-model", selectedEffort: "xhigh",
    appearance: { sessionTypes: { codex: false, claude: true } },
    $: id => id === "#new-chat-backend" ? selector : null,
    snapshotDraft: () => structuredClone(current),
    rememberDraft: () => saved.set(context.draftKey(), structuredClone(current)),
    storeDraft: (key, value) => saved.set(key, structuredClone(value)),
    deleteDraft: key => saved.delete(key),
    restoreDraft: key => { current = structuredClone(saved.get(key) || { text: "", attachments: [], skills: [], goalMode: null }); },
    resetComposerOptions: () => { context.selectedModel = context.selectedEffort = ""; },
    closePopup() {}, closeComposerMenus() {}, renderMessages() {}, updateComposer() {}, renderApprovals() {},
    setSelectOptions: (node, options, value) => { node.value = value; node.selectOptions = options; },
    randomId: () => "new-selection",
  });
  vm.runInContext(sourceSection("function draftKey()", "function storedDraft("), context);
  vm.runInContext(sourceSection("function changeCreationB", "function res"), context);
  context.setCreationBackend("claude");
  assert.equal(context.creationProject, "original-project");
  assert.equal(context.creationBackend, "claude");
  assert.equal(selector.value, "claude:wsl:test");
  assert.equal(context.selectionVersion, 3);
  assert.equal(context.selectedModel, "");
  assert.equal(context.selectedEffort, "");
  assert.equal(context.selectedGoal, null);
  assert.equal(context.selectedSkills.length, 0);
  assert.deepEqual(current, { ...initial, skills: [], goalMode: null });
  assert.deepEqual(saved.get("$new"), { ...initial, skills: [], goalMode: null }, "跨后端切换原位更新单一 $new 草稿");
  context.creating = false;
  context.setCreationBackend("codex");
  assert.equal(context.creationBackend, "claude", "已创建会话不能通过此入口切换类型");
});


test("新建会话在 Codex、Claude 与 Antigravity 间双向切换共用单一草稿保留文字图片且不串权限", () => {
  const selector = { value: "codex:local" };
  const drafts = new Map(), attachmentDrafts = new Map(), skillDrafts = new Map(), goalDrafts = new Map();
  const draftPermissionChoices = new Map(), draftPermissionBackends = new Map();
  let current = { text: "", attachments: [], skills: [], goalMode: null };
  const context = vm.createContext({
    nativeConnectionVersion: 1,
    creating: true, creationBackend: "codex", creationInstanceId: "codex:local",
    creationProject: "proj-a", selectionVersion: 1,
    sessionInstances: [
      { id: "codex:local", backend: "codex", label: "Codex", ready: true, legacyDefault: true },
      { id: "claude:wsl:us", backend: "claude", label: "Claude · claude-us", ready: true, legacyDefault: true },
      { id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, legacyDefault: false },
    ],
    appearance: { sessionInstances: { "codex:local": true, "claude:wsl:us": true, "antigravity:local": true } },
    drafts, attachmentDrafts, skillDrafts, goalDrafts, draftPermissionChoices, draftPermissionBackends,
    $: id => id === "#new-chat-backend" ? selector : null,
    snapshotDraft: () => structuredClone(current),
    rememberDraft: () => {
      const k = context.draftKey();
      drafts.set(k, current.text);
      attachmentDrafts.set(k, structuredClone(current.attachments));
      skillDrafts.set(k, structuredClone(current.skills));
      if (current.goalMode) goalDrafts.set(k, current.goalMode); else goalDrafts.delete(k);
      if (current.permissionMode) draftPermissionChoices.set(k, current.permissionMode);
    },
    storeDraft: (key, value) => {
      drafts.set(key, value.text);
      attachmentDrafts.set(key, structuredClone(value.attachments || []));
      skillDrafts.set(key, structuredClone(value.skills || []));
      if (value.goalMode) goalDrafts.set(key, value.goalMode); else goalDrafts.delete(key);
      const backend = value.permissionBackend || context.draftKeyBackend(key);
      if (backend && typeof value.permissionMode === "string" && permissionModeKnown(backend, value.permissionMode)) {
        draftPermissionChoices.set(key, value.permissionMode);
        draftPermissionBackends.set(key, backend);
      } else {
        draftPermissionChoices.delete(key);
        draftPermissionBackends.delete(key);
      }
    },
    deleteDraft: key => {
      drafts.delete(key); attachmentDrafts.delete(key); skillDrafts.delete(key);
      goalDrafts.delete(key); draftPermissionChoices.delete(key); draftPermissionBackends.delete(key);
    },
    restoreDraft: key => {
      current = {
        text: drafts.get(key) || "",
        attachments: structuredClone(attachmentDrafts.get(key) || []),
        skills: structuredClone(skillDrafts.get(key) || []),
        goalMode: goalDrafts.get(key) || null,
        ...(draftPermissionChoices.has(key) ? { permissionMode: draftPermissionChoices.get(key) } : {}),
      };
    },
    resetComposerOptions() {}, closePopup() {}, closeComposerMenus() {}, renderMessages() {},
    updateComposer() {}, renderApprovals() {},
    setSelectOptions: (node, options, value) => { node.value = value; node.selectOptions = options; },
    randomId: () => "sel-next",
  });
  vm.runInContext(sourceSection("function draftKey()", "function storedDraft("), context);
  vm.runInContext(sourceSection("function draftKeyBackend(", "function storeDraft("), context);
  vm.runInContext(sourceSection("function changeCreationB", "function res"), context);

  // 1) 空态切实例后不留下空草稿记录
  context.setCreationBackend("claude:wsl:us");
  assert.equal(drafts.has("$new"), false);
  context.setCreationBackend("codex:local");
  // 2) Codex 输入文字 + staged-image + Codex 权限 full-access -> 切到 Claude
  current = {
    text: "请分析截图",
    attachments: [{ kind: "staged-image", name: "a.png", mime: "image/png", size: 120,
      staged: { id: "00000000-0000-4000-8000-000000000099", index: 0, entries: 1 } }],
    skills: [{ name: "s", path: "/s" }],
    goalMode: "g",
    permissionMode: "full-access",
  };
  context.setCreationBackend("claude:wsl:us");
  assert.equal(context.creationBackend, "claude");
  assert.equal(current.text, "请分析截图");
  assert.equal(current.attachments.length, 1);
  assert.equal(current.permissionMode, undefined, "Codex 专属权限不得带入 Claude");
  assert.equal(draftPermissionChoices.has("$new"), false);
  // 3) Claude 转为 inline 图片并设置 Claude 专属 bypassPermissions -> 切回 Codex
  current = {
    text: "切回 Codex 发送",
    attachments: [{ kind: "inline", name: "a.png", mime: "image/png", size: 120, dataUrl: "data:image/png;base64,AAAA" }],
    skills: [], goalMode: null, permissionMode: "bypassPermissions",
  };
  context.setCreationBackend("codex:local");
  assert.equal(context.creationBackend, "codex");
  assert.equal(current.text, "切回 Codex 发送");
  assert.equal(current.attachments[0].kind, "inline");
  assert.equal(current.permissionMode, undefined, "Claude 专属权限 bypassPermissions 不得带入 Codex");
  assert.equal(draftPermissionChoices.has("$new"), false);
  // 4) 从 Codex 切到 Antigravity 同样保留文字和附件且隔离权限
  context.setCreationBackend("antigravity:local");
  assert.equal(context.creationBackend, "antigravity");
  assert.equal(current.text, "切回 Codex 发送");
  assert.equal(current.attachments[0].kind, "inline");
  assert.equal(draftPermissionChoices.has("$new"), false);
});

test("新建会话切换项目或清空项目时保留全局单一草稿内容、附件与模型选择", () => {
  const projectSelect = { value: "proj-b", closest: () => null };
  let restored = 0, remembered = 0, refreshedDisplays = 0, bumpArgs = null, resetOpts = null;
  const context = vm.createContext({
    nativeConnectionVersion: 1,
    creating: true, creationBackend: "codex", creationInstanceId: "codex:local",
    creationProject: "proj-a",
    getMainPaneRef: name => name === "projectSelect" ? projectSelect : null,
    getMainConversationPane: () => ({ bumpBinding: args => { bumpArgs = args; } }),
    getPromptPmView: () => ({ refreshFileMentionDisplays: () => { refreshedDisplays += 1; } }),
    syncNewChatProjectPicker() {},
    refreshNewChatBranch() {},
    syncReceiptSelection() {},
    sessionTools: { updateContext() {} },
    rememberDraft: () => { remembered += 1; },
    restoreDraft: () => { restored += 1; },
    resetComposerOptions: opts => { resetOpts = opts; },
    updateComposer() {},
  });
  vm.runInContext(sourceSection("function changeCreationProject()", "function changeCreationBackend()"), context);
  context.changeCreationProject();
  assert.equal(context.creationProject, "proj-b");
  assert.equal(remembered, 1);
  assert.equal(restored, 0, "切项目不得用空草稿覆盖当前编辑区");
  assert.equal(refreshedDisplays, 1, "切项目应同步刷新编辑区跨项目文件提及芯片的项目提示");
  assert.deepEqual({ ...bumpArgs }, { resetToken: true, expectDraftRestore: false });
  assert.deepEqual({ ...resetOpts }, { preserveModelChoice: true });
});


test("Claude 输入区自动适配暂存原图期间不闪现错误提示，适配完成后放行发送", () => {
  const context = vm.createContext({
    nativeConnectionVersion: 1,
    creating: true, creationBackend: "claude", creationInstanceId: "claude:wsl:test",
    session: { capabilities: { claudeSessions: true, desktopCodexImageInput: true } },
    editing: false, editingQueuedMessage: null, deleting: false, busy: false, stopping: false,
    threadReadOnly: () => false,
    composerAttachmentsPayload: () => [{
      name: "shot.png", mime: "image/png", size: 128,
      staged: { id: "00000000-0000-4000-8000-000000000020", index: 0, entries: 1 }
    }],
    composerConvertingStagedImages: () => false,
    composerStagedImageConversionNote: () => "",
    composerCanInlineStagedImages: () => true,
  });
  const evaluate = vm.runInContext(`() => {
    const attachments = {
      imagesPayload: () => composerAttachmentsPayload(),
      isConvertingStagedImages: () => composerConvertingStagedImages(),
      stagedImageConversionNote: () => composerStagedImageConversionNote(),
      canInlineStagedImages: () => composerCanInlineStagedImages(),
    };
    const backend = creationBackend, readOnly = threadReadOnly(), busySending = busy, busyStopping = stopping;
    const id = null, t = null, editingQueued = editingQueuedMessage;
    ${sourceSection("    const inputImages =", "    const queueImageNote =")}
    return { adaptingStagedImages, unsupportedStagedImages, unsupportedImages }; }`, context);
  assert.deepEqual(JSON.parse(JSON.stringify(evaluate())), { adaptingStagedImages: true, unsupportedStagedImages: false, unsupportedImages: false });
  // 转换失败后停止自动适配并标为 unsupportedStagedImages
  context.composerCanInlineStagedImages = () => false;
  context.composerStagedImageConversionNote = () => "shot.png：单张图片不能超过 5 MiB。";
  assert.deepEqual(JSON.parse(JSON.stringify(evaluate())), { adaptingStagedImages: false, unsupportedStagedImages: true, unsupportedImages: true });
  // 转换成功后变为 inline 图片，放行发送
  context.composerAttachmentsPayload = () => [{ name: "shot.png", mime: "image/png", size: 128, dataUrl: "data:image/png;base64,AAAA" }];
  context.composerStagedImageConversionNote = () => "";
  assert.deepEqual(JSON.parse(JSON.stringify(evaluate())), { adaptingStagedImages: false, unsupportedStagedImages: false, unsupportedImages: false });
});


test("Claude 队列编辑使用会话图片能力，桌面离线不禁用保存且不借用其他会话能力", () => {
  const id = "claude-01234567-89ab-4cde-8fab-0123456789ab";
  const context = vm.createContext({ nativeConnectionVersion: 1,
    selectedId: id, thread: { id, backend: "claude", capabilities: { queuedImageEditing: true, queueEditRecovery: true } },
    session: { capabilities: { queuedImageEditing: false, queueEditRecovery: false } },
    editing: true, hasAttachments: true, editingQueuedMessage: { imageEditing: true },
    composerAttachmentsPayload: () => [{ name: "new.png" }],
  });
  const unsupported = vm.runInContext(`() => {
    const attachments = {
      imagesPayload: () => composerAttachmentsPayload(),
      isConvertingStagedImages: () => false,
      stagedImageConversionNote: () => "",
      canInlineStagedImages: () => false,
    };
    const backend = thread.backend, readOnly = false, deleting = false, busySending = false, busyStopping = false;
    const creating = false, id = selectedId, t = thread, editingQueued = editingQueuedMessage;
    ${sourceSection("    const inputImages =", "    const queueImageNote =")}
    return unsupportedImages; }`, context);
  assert.equal(unsupported(), false);
  assert.equal(context.queueCapability("queueEditRecovery"), true);
  assert.equal(context.queueCapability("queueEditRecovery", "claude-11111111-1111-4111-8111-111111111111"), false);
  context.thread.capabilities.queuedImageEditing = false;
  context.session.capabilities.queuedImageEditing = true;
  assert.equal(unsupported(), true, "Codex 的能力不能冒充 Claude 支持");
});


test("指令编辑将CRLF规范为textarea文本并恢复原换行，不制造未保存变更", () => {
  const context = vm.createContext();
  vm.runInContext(sourceSection("const normalizeInstructionText =", "const instructionDrafts ="), context);
  context.original = "# 全局指令\r\n中文说明。\r\n";
  assert.equal(vm.runInContext('instructionFileText(normalizeInstructionText(original), "\\r\\n")', context), context.original);
  assert.equal(vm.runInContext('normalizeInstructionText(original)', context), "# 全局指令\n中文说明。\n");
});


test("统一 Select 的程序同步不触发 change，用户选择只触发一次并拒绝禁用项", () => {
  const h = selectComponentHarness();
  const node = h.selectControl("weight", "界面字重", [
    { value: "400", label: "常规" }, { value: "500", label: "中等" }, { value: "600", label: "半粗", disabled: true },
  ], 400);
  assert.equal(node.value, "400");
  assert.equal(node.children[0].textContent, "常规");
  assert.equal(node.getAttribute("aria-haspopup"), "listbox");
  assert.equal(h.commitSelectValue(node, 500), true);
  assert.equal(node.value, "500"); assert.equal(node.events.length, 1);
  assert.equal(node.events[0].bubbles, true);
  assert.equal(h.commitSelectValue(node, "500"), false);
  assert.equal(h.commitSelectValue(node, "600"), false);
  assert.equal(h.commitSelectValue(node, "missing"), false);
  h.setSelectValue(node, "400");
  assert.equal(node.events.length, 1);
  node.disabled = true;
  assert.equal(h.commitSelectValue(node, "500"), false);
  assert.equal(node.events.length, 1);
});


test("统一 Select 保留失效目标及空状态，键盘打开不越过禁用或输入法状态", () => {
  const h = selectComponentHarness(), node = h.selectControl("environment", "指令环境", [], "");
  assert.equal(node.children[0].textContent, "暂无可用选项");
  h.setSelectOptions(node, [{ value: "old", label: "原环境（暂不可用）", disabled: true },
    { value: "local", label: "本机" }], "old");
  assert.equal(node.value, "old");
  assert.equal(node.children[0].textContent, "原环境（暂不可用）");
  assert.equal(h.commitSelectValue(node, "old"), false);
  let prevented = 0;
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End"])
    node.onkeydown({ key, preventDefault() { ++prevented; } });
  assert.equal(prevented, 4);
  assert.deepEqual(h.opened.map(entry => entry.edge), [null, null, "first", "last"]);
  node.disabled = true;
  node.onkeydown({ key: "Home", preventDefault() { throw new Error("禁用时不能打开"); } });
  node.disabled = false;
  node.onkeydown({ key: "Home", isComposing: true, preventDefault() { throw new Error("输入法组合时不能打开"); } });
  assert.equal(h.opened.length, 4);
});


function claudeRecapHarness(api) {
  const select = selectComponentHarness();
  const element = (tag, className = "", text = "") => ({ ...select.element(tag, className, text), className });
  const page = element("section"); page.isConnected = true;
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex" },
    { id: "claude-a", backend: "claude", label: "Claude · A", ready: true },
    { id: "claude-b", backend: "claude", label: "Claude · B", ready: true }
  ];
  let scope = "device-a", readOnly = false;
  const context = nodeVm.createContext();
  nodeVm.runInContext(sourceSection("function mountClaudeRecapSettings("), context);
  const settings = context.mountClaudeRecapSettings({
    page, element, selectControl: select.selectControl, setSelectOptions: select.setSelectOptions, api,
    getInstances: () => instances, loadInstances: async () => {},
    readOnly: () => readOnly, authorizationScope: () => scope
  });
  const find = predicate => {
    const visit = node => predicate(node) ? node : node.children?.map(visit).find(Boolean);
    return visit(page);
  };
  return { settings, instances, page,
    control: () => find(node => node.id === "claude-recap-enabled"),
    status: () => find(node => node.id === "claude-recap-status").textContent,
    async toggle(enabled) { const control = this.control(); control.checked = enabled; await control.onchange(); },
    revoke() { scope = "device-b"; }, setReadOnly() { readOnly = true; }
  };
}

const recapRecord = (id, enabled = true, revision = "r1") =>
  ({ instanceId: id, backend: "claude", enabled, revision, explicit: true, readOnly: false });


test("Claude 回顾默认关闭失败按实例提示，不冒充成功并按授权隔离重复提示", () => {
  const notices = [], context = nodeVm.createContext({ notice: (...value) => notices.push(value) });
  nodeVm.runInContext(sourceSection("const claudeRecapDef", "function new"), context);
  const result = {
    instances: [{ id: "claude-a", label: "Claude · A" }],
    claudeRecapDefaults: [{ instanceId: "claude-a", initialized: false, error: "配置为只读" }]
  };
  context.reportClaudeRecapDefaults(result, "device-a");
  assert.match(notices[0][0], /Claude · A.*未能默认关闭.*配置为只读/);
  assert.equal(notices[0][1], true);
  context.reportClaudeRecapDefaults(result, "device-a");
  assert.equal(notices.length, 1);
  context.reportClaudeRecapDefaults(result, "device-b");
  assert.equal(notices.length, 2);
  context.reportClaudeRecapDefaults({ claudeRecapDefaults: [{ instanceId: "claude-a", initialized: true }] }, "device-a");
  context.reportClaudeRecapDefaults(result, "device-a");
  assert.equal(notices.length, 3, "恢复成功后再次失败需要重新提示");
  context.reportClaudeRecapDefaults({}, "device-a");
  assert.equal(notices.length, 3, "兼容没有初始化结果字段的旧服务");
});


test("Claude 回顾实例目录的迟到结果不能向新授权显示默认关闭失败提示", async () => {
  const response = deferred(), notices = [], catalogs = [];
  const context = nodeVm.createContext({
    session: { device: { id: "same-device" }, scope: "authorization-a" }, sessionInstanceRequest: null,
    privateInputScope: value => value.scope, api: () => response.promise,
    applySessionCatalog: result => catalogs.push(result), notice: (...value) => notices.push(value)
  });
  nodeVm.runInContext((sourceSection("const claudeRecapDef", "function new") + "\n" + sourceSection("async function loadSessi", "function ren")), context);
  const reading = context.loadSessionInstances();
  context.session.scope = "authorization-b";
  response.resolve({ claudeRecapDefaults: [{ instanceId: "claude-a", error: "旧授权失败" }] });
  await reading;
  assert.equal(catalogs.length, 0);
  assert.equal(notices.length, 0);
});


test("Claude 回顾开关只保存所选实例的原生配置，确认回执后才改变开关状态", async () => {
  const requests = [], save = deferred();
  const h = claudeRecapHarness(async (path, body) => {
    assert.equal(path, "/api/settings/claude-recap");
    requests.push(JSON.parse(JSON.stringify(body)));
    return body.operation === "save" ? save.promise : recapRecord(body.instanceId);
  });
  await h.settings.show("claude-b");
  assert.equal(h.control().checked, true);
  const pending = h.toggle(false);
  assert.equal(h.control().disabled, true);
  assert.equal(h.control().checked, true, "等待保存时保持最后确认的原生状态");
  assert.deepEqual(requests, [{ instanceId: "claude-b" }, {
    instanceId: "claude-b", operation: "save", enabled: false, expectedRevision: "r1"
  }]);
  save.resolve(recapRecord("claude-b", false, "r2"));
  await pending;
  assert.equal(h.control().checked, false);
  assert.equal(h.control().disabled, false);
  assert.match(h.status(), /已关闭/);
});


test("Claude 回顾读取按实例及授权隔离，迟到回包不能覆盖另一个实例或已关闭窗口", async () => {
  const late = deferred();
  const h = claudeRecapHarness(async (_path, body) =>
    body.instanceId === "claude-a" ? late.promise : recapRecord("claude-b", false));
  const pending = h.settings.show("claude-a");
  await new Promise(resolve => setImmediate(resolve));
  await h.settings.show("claude-b");
  late.resolve(recapRecord("claude-a", true));
  await pending;
  assert.equal(h.control().checked, false);
  const saving = deferred();
  const revoked = claudeRecapHarness(async (_path, body) =>
    body.operation === "save" ? saving.promise : recapRecord(body.instanceId));
  await revoked.settings.show("claude-a");
  const write = revoked.toggle(false);
  revoked.revoke();
  saving.resolve(recapRecord("claude-a", false, "r2"));
  await write;
  assert.doesNotMatch(revoked.status(), /已关闭/);
  h.settings.dispose();
  await h.toggle(true);
  assert.equal(h.control().disabled, true);
});


test("Claude 回顾保存结果未知时禁止重复写入，重新读取后才恢复操作；只读访问不能修改", async () => {
  let saves = 0;
  const h = claudeRecapHarness(async (_path, body) => {
    if (body.operation === "save") { saves++; throw new Error("结果未知"); }
    return recapRecord(body.instanceId, false, "r2");
  });
  await h.settings.show("claude-a");
  await h.toggle(true);
  assert.equal(h.control().checked, false);
  assert.equal(h.control().disabled, true);
  assert.match(h.status(), /重新读取核对/);
  await h.toggle(true);
  assert.equal(saves, 1);
  await h.settings.show();
  assert.equal(h.control().disabled, false);
  h.setReadOnly();
  await h.toggle(true);
  assert.equal(saves, 1);
  assert.equal(h.control().disabled, true);
});


test("Claude 回顾读取失败或实例不可用时保持未知，不能冒用 Codex 或虚报关闭", async () => {
  let reads = 0;
  const h = claudeRecapHarness(async () => { reads++; throw new Error("配置格式无效"); });
  await h.settings.show("claude-a");
  assert.equal(h.control().disabled, true);
  assert.equal(h.control().indeterminate, true);
  assert.match(h.status(), /配置格式无效/);
  h.instances.splice(1);
  await h.settings.show();
  assert.equal(reads, 1);
  assert.match(h.status(), /所选 Claude 实例暂不可用/);
  const empty = claudeRecapHarness(async () => { throw new Error("不应读取 Codex 配置"); });
  empty.instances.splice(1);
  await empty.settings.show("codex:local");
  assert.match(empty.status(), /尚未检测到 Claude/);
});


test("实例全局权限草稿按实例隔离，保存只包含所选实例改动的字段", async () => {
  const requests = [];
  const h = permissionSettingsHarness(async (path, body) => {
    assert.equal(path, "/api/settings/permissions");
    requests.push(body);
    return body.instanceId.startsWith("claude:")
      ? permissionRecord(body.instanceId, { permissionMode: body.settings?.permissionMode || "manual" }, body.operation ? "r2" : "r1")
      : permissionRecord(body.instanceId, { approvalPolicy: "on-request", sandboxMode: "workspace-write" });
  });
  await h.settings.show("codex:local");
  h.edit("approvalPolicy", "never");
  assert.equal(h.save().disabled, false);
  await h.settings.show("claude:wsl:fixture");
  h.edit("permissionMode", "acceptEdits");
  await h.save().onclick();
  assert.deepEqual(requests.at(-1), { operation: "save", instanceId: "claude:wsl:fixture",
    expectedRevision: "r1", settings: { permissionMode: "acceptEdits" } });
  assert.equal(h.save().disabled, true);
  await h.settings.show("codex:local");
  assert.equal(h.get("permission-global-approvalPolicy").value, "never");
  assert.equal(h.get("permission-global-sandboxMode").value, "workspace-write");
});


test("实例权限迟到读取与保存不能污染另一实例或新的授权", async () => {
  const pendingRead = deferred(), pendingSave = deferred();
  const h = permissionSettingsHarness((_, body) => body.operation === "save" ? pendingSave.promise
    : body.instanceId === "codex:local" ? pendingRead.promise
      : Promise.resolve(permissionRecord(body.instanceId, { permissionMode: "manual" })));
  const first = h.settings.show("codex:local");
  await h.settings.show("claude:wsl:fixture");
  pendingRead.resolve(permissionRecord("codex:local", { approvalPolicy: "on-request", sandboxMode: "workspace-write" }));
  await first;
  assert.equal(h.get("permission-global-approvalPolicy"), undefined);
  h.edit("permissionMode", "acceptEdits");
  const saving = h.save().onclick();
  h.revoke();
  pendingSave.resolve(permissionRecord("claude:wsl:fixture", { permissionMode: "acceptEdits" }, "r2"));
  await saving;
  assert.equal(h.get("permission-global-permissionMode").value, "acceptEdits");
  assert.doesNotMatch(h.status().textContent, /已保存/);
});


test("权限配置未知、只读或使用命名权限配置时不能误覆盖", async () => {
  const failed = permissionSettingsHarness(async () => { throw new Error("隔离读取失败"); });
  await failed.settings.show();
  assert.equal(failed.save().disabled, true);
  assert.match(failed.status().textContent, /隔离读取失败/);
  const profile = permissionSettingsHarness(async (_, body) => permissionRecord(body.instanceId,
    { approvalPolicy: "", sandboxMode: "", permissionProfile: "managed", customApproval: true }));
  await profile.settings.show();
  assert.equal(profile.get("permission-global-sandboxMode").disabled, true);
  assert.equal(profile.get("permission-global-approvalPolicy").value, "__custom__");
  assert.equal(profile.save().disabled, true);
  const readonly = permissionSettingsHarness(async (_, body) => permissionRecord(body.instanceId,
    { approvalPolicy: "on-request", sandboxMode: "workspace-write" }));
  readonly.setReadOnly();
  await readonly.settings.show();
  assert.equal(readonly.get("permission-global-approvalPolicy").disabled, true);
  assert.equal(readonly.save().disabled, true);
});


test("全局权限保存失败保留原草稿且不会自动重试", async () => {
  let saves = 0;
  const h = permissionSettingsHarness(async (_, body) => {
    if (body.operation) { ++saves; throw new Error("原配置已变化"); }
    return permissionRecord(body.instanceId, { approvalPolicy: "on-request", sandboxMode: "workspace-write" });
  });
  await h.settings.show();
  h.edit("approvalPolicy", "never");
  await h.save().onclick();
  assert.equal(saves, 1);
  assert.equal(h.get("permission-global-approvalPolicy").value, "never");
  assert.match(h.status().textContent, /未自动重复保存/);
});


test("设置页默认权限模式菜单复用会话区权限菜单配置，公共菜单项描述统一单行隐藏截断", async () => {
  const h = permissionSettingsHarness(async (_, body) => {
    if (body.instanceId.startsWith("antigravity:")) {
      return {
        instanceId: body.instanceId, backend: "antigravity", path: "Elves 实例偏好（默认权限模式）",
        revision: "r1", settings: { permissionMode: "" },
        supportedModes: ["default", "accept-edits", "auto", "bypassPermissions"]
      };
    }
    return permissionRecord(body.instanceId, body.instanceId.startsWith("claude:")
      ? { permissionMode: "manual" }
      : { approvalPolicy: "on-request", sandboxMode: "workspace-write" });
  });
  h.instances.push({ id: "antigravity:wsl:fixture", backend: "antigravity", label: "Antigravity · fixture" });

  await h.settings.show("antigravity:wsl:fixture");
  const agyControl = h.get("permission-global-permissionMode");
  assert.equal(agyControl.popupClassName, "composer-permissions-popup composer-antigravity-permissions-popup");
  assert.equal(agyControl.popupWidth, 340);
  assert.equal(agyControl.popupMaxHeight, 340);
  assert.equal(agyControl.popupNote, "", "设置页默认权限模式菜单不展示顶部说明");
  assert.equal(agyControl.value, "default", "后端未显式配置空值时归一化为默认询问确认模式");
  assert.equal(h.save().disabled, true, "空值归一化为默认模式不得误触发未保存状态");
  assert.deepEqual(agyControl.selectOptions.map(o => o.value), ["default", "accept-edits", "auto", "bypassPermissions"]);

  await h.settings.show("claude:wsl:fixture");
  const claudeControl = h.get("permission-global-permissionMode");
  assert.equal(claudeControl.popupClassName, "composer-permissions-popup composer-claude-permissions-popup");
  assert.equal(claudeControl.popupWidth, 340);
  assert.equal(claudeControl.popupMaxHeight, 440);
  assert.equal(claudeControl.popupNote, "", "设置页 Claude 默认权限模式菜单不展示顶部说明");
  assert.equal(claudeControl.selectOptions.some(o => o.value === ""), false, "设置页默认权限模式不再包含使用原生默认项");

  await h.settings.show("codex:local");
  assert.equal(h.get("permission-global-approvalPolicy").popupWidth, undefined);
  assert.equal(h.get("permission-global-sandboxMode").popupWidth, undefined);

  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(".menu-item-label > .menu-description", "display", "block", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "max-width", "100%", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "min-width", "0", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "overflow", "hidden", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "text-overflow", "ellipsis", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "white-space", "nowrap", { media: null }),
  );
  assert.equal(
    sheet.hasAnyDeclaration(".composer-permissions-popup .popup-option-label small", "text-wrap", "pretty"),
    false,
  );
});


test("Android 内置浏览器打开入口支持传递当前会话 threadId 并优先传工作区相对路径", async () => {
  const [platformSrc, shellSrc, localFilesSrc, previewJava, routeJava, sessionJava, activityJava, mainJava] = await Promise.all([
    readFile(new URL("../../assets/harness/platform.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/local-files.js", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/WorkspacePreview.java", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserRoutePolicy.java", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserSession.java", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserActivity.java", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/MainActivity.java", import.meta.url), "utf8")
  ]);
  assert.match(shellSrc, /return openAndroidBrowser\("", \{ threadId \}\);/);
  assert.match(localFilesSrc, /typeof isAndroidContainer === "function" && isAndroidContainer\(\)\s+&& capabilities\?\.outsideWorkspace !== true && capabilities\?\.workspaceRelativePath/);
  assert.match(previewJava, /resolveRootSegments\(WorkspaceDocumentClient\.ParsedWorkspacePath parsed\)/);
  assert.match(routeJava, /static boolean isRelativeLocalFileInput\(String input\)/);
  assert.match(sessionJava, /void setWorkspaceThreadId\(String threadId\)/);
  assert.match(sessionJava, /void clearWorkspaceThreadId\(\)/);
  assert.match(activityJava, /session\.setWorkspaceThreadId\(pendingThreadId\)/);
  assert.match(mainJava, /parameters\.putString\("threadId", threadId\)/);

  // 实际运行 openAndroidBrowser 验证桥接载荷结构（无 initialUrl 时带 threadId，有 initialUrl 时不重复带 threadId）
  const sent = [];
  const listeners = new Set();
  const prevElvesAndroid = globalThis.ElvesAndroid;
  const prevLocation = globalThis.location;
  const prevNavigator = globalThis.navigator;
  const prevWindow = globalThis.window;
  try {
    globalThis.ElvesAndroid = {
      addEventListener(type, fn) { if (type === "message") listeners.add(fn); },
      removeEventListener(type, fn) { if (type === "message") listeners.delete(fn); },
      postMessage(raw) {
        const msg = JSON.parse(raw);
        sent.push(msg);
        if (msg.type === "app-info") {
          for (const fn of [...listeners]) {
            fn({ data: JSON.stringify({ type: "app-info", versionName: "1.0.0", versionCode: 1, updateSupported: true, browserVersion: 1 }) });
          }
        } else if (msg.type === "browser-open") {
          for (const fn of [...listeners]) {
            fn({ data: JSON.stringify({ type: "browser-open-result", requestId: msg.requestId, ok: true }) });
          }
        }
        return true;
      }
    };
    Object.defineProperty(globalThis, "location", { value: new URL("https://harness.example/"), configurable: true });
    Object.defineProperty(globalThis, "navigator", { value: { userAgent: "ElvesAndroid/1.0" }, configurable: true });
    globalThis.window = globalThis;

    const platform = await import(new URL(`../../assets/harness/platform.js?t=${Date.now()}`, import.meta.url));
    await platform.openAndroidBrowser("", { threadId: "thread_42" });
    await platform.openAndroidBrowser("/api/workspace/view/thread_42/temp/preview.html", { threadId: "thread_42" });
    await platform.openAndroidBrowser("", { threadId: "" });

    const opens = sent.filter(m => m.type === "browser-open");
    assert.equal(opens.length, 3);
    assert.equal(opens[0].threadId, "thread_42");
    assert.equal("initialUrl" in opens[0], false);
    assert.equal(opens[1].initialUrl, "https://harness.example/api/workspace/view/thread_42/temp/preview.html");
    assert.equal("threadId" in opens[1], false);
    assert.equal("threadId" in opens[2], false);
    assert.equal("initialUrl" in opens[2], false);
  } finally {
    if (prevElvesAndroid === undefined) delete globalThis.ElvesAndroid;
    else globalThis.ElvesAndroid = prevElvesAndroid;
    if (prevLocation === undefined) delete globalThis.location;
    else Object.defineProperty(globalThis, "location", { value: prevLocation, configurable: true });
    if (prevNavigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});


test("编辑区权限覆盖只保存当前会话，迟到版本不能覆盖新的选择", async () => {
  const h = composerPermissionHarness();
  h.context.updateComposerPermissions();
  h.button.value = "full-access";
  await h.context.changeComposerPermissions();
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests)), [["setPermissions",
    { threadId: "thread-a", instanceId: "codex:local", permissionMode: "full-access" }]]);
  assert.equal(h.button.value, "full-access");
  h.context.rememberPermissionSelection("thread-a", "read-only", 1);
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "full-access");
  h.context.selectedId = "thread-b"; h.context.thread = { id: "thread-b" };
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "configured");
  h.context.session.device.id = "device-b";
  h.context.selectedId = "thread-a"; h.context.thread = { id: "thread-a" };
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "configured", "新授权不能使用旧授权的会话选择");
});


test("PC 侧边与手机关联侧边均隐藏权限入口，回主会话恢复且隐藏入口不能提交", async () => {
  for (const view of [
    { thread: { id: "thread-a", serviceSide: true } },
    { thread: { id: "thread-a", viewKind: "side" } },
    { thread: { id: "thread-a" }, relatedSessionView: { kind: "side", threadId: "thread-a" } },
  ]) {
    const h = composerPermissionHarness();
    h.context.thread = view.thread;
    h.context.relatedSessionView = view.relatedSessionView || null;
    h.context.updateComposerPermissions();
    assert.equal(h.button.hidden, true);
    assert.equal(h.button.disabled, true);
    assert.equal(h.button.dataset.saving, "false");
    h.button.value = "full-access";
    await h.context.changeComposerPermissions();
    assert.equal(h.requests.length, 0);
    h.context.thread = { id: "thread-a", permissionMode: "auto" };
    h.context.relatedSessionView = null;
    h.context.updateComposerPermissions();
    assert.equal(h.button.hidden, false);
    assert.equal(h.button.disabled, false);
    assert.equal(h.button.value, "auto");
  }
});


test("主会话权限保存提供完成结果，供侧边创建等待成功且失败不误报已保存", async () => {
  for (const fail of [false, true]) {
    const h = composerPermissionHarness();
    let finish;
    h.context.mutate = () => new Promise((resolve, reject) => {
      finish = () => fail ? reject(new Error("权限保存失败"))
        : resolve({ threadId: "thread-a", instanceId: "codex:local", permissionMode: "auto", permissionRevision: 2 });
    });
    h.context.updateComposerPermissions();
    h.button.value = "auto";
    const change = h.context.changeComposerPermissions();
    const writing = h.context.permissionWrites.get("thread-a");
    assert.ok(writing.completion);
    finish();
    await change;
    assert.equal(await writing.completion, !fail);
    assert.equal(h.context.permissionWrites.size, 0);
  }
});


test("Codex 权限只展示 App 四项，旧只读归类展示但不修改已保存权限", () => {
  const h = composerPermissionHarness();
  h.context.thread.permissionMode = "read-only";
  h.context.thread.permissionRevision = 3;
  h.context.updateComposerPermissions();
  assert.deepEqual(Array.from(h.button.options, option => [option.value, option.label, option.icon]), [
    ["auto", "请求批准", "permissionAsk"],
    ["guardian-approvals", "帮我批准", "shield"],
    ["full-access", "完全访问权限", "permissionFull"],
    ["configured", "自定义 (config.toml)", "settings"]
  ]);
  assert.equal(h.button.value, "auto");
  assert.equal(h.context.permissionSelections.get("thread-a").mode, "read-only");
  assert.equal(h.context.thread.permissionMode, "read-only");
  assert.equal(h.requests.length, 0, "展示归类不能静默保存或扩大权限");
  assert.equal(permissionLabel("codex", "read-only"), "请求批准");
  assert.equal(permissionLabel("codex", "configured"), "自定义");
  assert.equal(permissionLabel("codex", "full-access"), "完全访问");
  assert.equal(h.button.popupTitle, "应如何批准 Codex 操作？");
  assert.equal(h.button.popupWidth, 340);
  assert.equal(h.button.popupHelp.label, "了解更多");
  assert.equal(h.button.popupHelpAfterTitle, true);
  assert.equal(h.button.popupNotePosition, "bottom");
});


test("菜单搜索默认关闭，自动在第九个候选出现且保持到本次展开结束", () => {
  const h = sessionFilterPopupHarness();
  const choices = Array.from({ length: 9 }, (_, index) => ({
    value: String(index), label: `候选 ${index}`, action() {}
  }));
  h.trigger.menuOptions = choices;
  h.context.openPopup(h.trigger);
  assert.equal(h.context.activePopup.input, null, "未配置搜索时，条目再多也不能自动开启");
  h.context.closePopup();
  Object.assign(h.trigger, {
    searchMode: "auto", popupNote: "顶部说明", popupNotePosition: "top",
    menuOptions: [...choices.slice(0, 8), { label: "当前值占位", disabled: true }, { label: "底部操作", footer: true, action() {} }]
  });
  h.context.openPopup(h.trigger);
  const popup = h.context.activePopup;
  assert.equal(popup.input, null, "八个候选加占位、底部操作不越过门槛");
  h.trigger.menuOptions.push(choices[8]);
  h.context.renderPopup();
  const input = popup.input;
  assert.ok(input);
  assert.ok(popup.searchWrap, "菜单搜索框应通过公共 ui/input.js 容器挂载");
  assert.equal(popup.node.children[0], popup.searchWrap, "异步加入搜索仍放在顶部说明之前");
  assert.ok(popup.searchWrap.contains(input));
  const clearBtn = popup.searchWrap.querySelector(".ui-input-search-clear");
  assert.ok(clearBtn, "菜单搜索框应内置公共清除按钮");
  assert.equal(clearBtn.hidden, true, "空态时隐藏菜单搜索清除按钮");
  input.value = "候选 1"; input.oninput({ isComposing: false });
  assert.equal(clearBtn.hidden, false, "输入搜索词后显示菜单搜索清除按钮");
  // Tab / Shift+Tab 须可在搜索输入框与可见清除按钮间往返而不误关弹层
  input.focus();
  let tabPrevented = false;
  popup.node.onkeydown({ key: "Tab", shiftKey: false, isComposing: false, target: input, preventDefault() { tabPrevented = true; } });
  assert.equal(tabPrevented, true, "有可见清除按钮时在菜单搜索框按 Tab 应阻止默认跳出");
  assert.equal(h.context.activePopup, popup, "按 Tab 切到清除按钮不得关闭弹层");
  assert.equal(h.context.document.activeElement, clearBtn, "按 Tab 应聚焦菜单搜索清除按钮");
  let shiftTabPrevented = false;
  popup.node.onkeydown({ key: "Tab", shiftKey: true, isComposing: false, target: clearBtn, preventDefault() { shiftTabPrevented = true; } });
  assert.equal(shiftTabPrevented, true, "在清除按钮按 Shift+Tab 应阻止默认跳出");
  assert.equal(h.context.activePopup, popup, "在清除按钮按 Shift+Tab 不得关闭弹层");
  assert.equal(h.context.document.activeElement, input, "在清除按钮按 Shift+Tab 应回焦搜索输入框");
  assert.equal(popup.choices.filter(option => !option.footer).length, 1);
  assert.equal(popup.input, input, "筛选后只有一个结果仍保留搜索");
  h.trigger.menuOptions = choices.slice(0, 1);
  h.context.renderPopup();
  assert.equal(popup.input, input, "目录刷新减少候选也不能移除已出现的搜索");
  clearBtn.dispatchEvent({ type: "click" });
  assert.equal(input.value, "", "点击清除按钮应清空菜单搜索词");
  assert.equal(clearBtn.hidden, true, "清空后清除按钮重新隐藏");
  assert.equal(popup.input, input, "清空查询后仍保留到关闭");
  h.context.closePopup();
  h.context.openPopup(h.trigger);
  assert.equal(h.context.activePopup.input, null, "重新打开时按最新数量判断");
});


test("显示模式保留空目录的自定义输入，关闭模式清除隐藏查询并恢复选项焦点", () => {
  const h = sessionFilterPopupHarness(), commits = [];
  Object.assign(h.trigger, { searchMode: "on", selectOptions: [], value: "",
    selectCustomOption: value => value ? { value, label: value } : null });
  h.context.commitSelection = (_trigger, value) => commits.push(value);
  h.context.openPopup(h.trigger);
  const input = h.context.activePopup.input;
  assert.ok(input, "显示模式不受空目录影响");
  input.value = "custom-model"; input.oninput({ isComposing: false });
  h.context.activePopup.list.querySelector("button").click();
  assert.deepEqual(commits, ["custom-model"]);

  h.trigger.selectOptions = [{ value: "one", label: "第一个" }, { value: "two", label: "第二个" }];
  h.context.openPopup(h.trigger);
  const popup = h.context.activePopup;
  const previousInput = popup.input;
  popup.input.value = "第一个"; popup.input.oninput({ isComposing: false }); popup.input.focus();
  h.trigger.searchMode = "off"; h.context.renderPopup();
  assert.equal(popup.input, null);
  assert.equal(popup.query, "");
  assert.equal(popup.choices.length, 2);
  assert.ok(popup.list.contains(h.context.document.activeElement));
  h.trigger.searchMode = "on"; h.context.renderPopup();
  previousInput.value = "迟到查询"; previousInput.oninput({ isComposing: false });
  assert.equal(popup.query, "", "同一弹层关闭再启用搜索后，旧输入节点不能污染新查询");
  assert.equal(popup.input.value, "");
});


test("公共菜单搜索等待输入法完成、通过标准 compositionend 监听上屏去重且旧输入不能污染新菜单", async () => {
  const h = sessionFilterPopupHarness();
  h.trigger.searchMode = "on";
  h.open();
  const oldPopup = h.context.activePopup, input = oldPopup.input;
  assert.equal(input.oncompositionend, undefined, "不得依赖真实浏览器不存在的 input.oncompositionend 属性");
  const render = h.context.renderPopup;
  let renders = 0;
  h.context.renderPopup = () => { renders++; render(); };
  input.value = "中文";
  input.oninput({ isComposing: true });
  assert.equal(oldPopup.query, "");
  assert.equal(renders, 0);
  input.dispatchEvent({ type: "compositionend" });
  input.oninput({ isComposing: false });
  assert.equal(oldPopup.query, "中文");
  assert.equal(renders, 1, "组合结束和随后的 input 只提交一次查询");
  // 兼容部分中文输入法在 compositionend 当刻尚未写完最终值、紧随微任务才刷新的场景
  input.dispatchEvent({ type: "compositionend" });
  input.value = "git";
  await Promise.resolve();
  assert.equal(oldPopup.query, "git");
  assert.equal(renders, 2, "微任务兜底应在 compositionend 晚写值时提交查询且不重复触发");
  const another = h.element("button");
  another.menuOptions = [{ label: "另一个菜单", action() {} }];
  h.context.openPopup(another);
  const current = h.context.activePopup;
  input.value = "迟到输入"; input.oninput({ isComposing: false });
  assert.equal(h.context.activePopup, current);
  assert.equal(current.query, "");
});


test("公共菜单重绘保留有效焦点和列表阅读位置", () => {
  const h = sessionFilterPopupHarness();
  h.open();
  const popup = h.context.activePopup;
  popup.list.scrollTop = 120;
  h.find("claude:wsl:a").focus();
  h.context.renderPopup();
  assert.equal(h.context.activePopup, popup);
  assert.equal(popup.list.scrollTop, 120);
  assert.equal(h.context.document.activeElement.dataset.value, "claude:wsl:a");
  assert.ok(popup.list.contains(h.context.document.activeElement));
});


test("弹层标题与顶部帮助同行，说明位置及帮助唯一性保持不变", () => {
  const h = sessionFilterPopupHarness();
  Object.assign(h.trigger, {
    popupTitle: "标题", popupHelp: { label: "了解更多", href: "https://example.com" },
    popupHelpAfterTitle: true, popupNote: "顶部说明", popupNotePosition: "top",
  });
  h.open();
  const children = h.context.activePopup.node.children;
  const popupKind = node => node.className.split(" ").find(name => name.startsWith("popup-"));
  assert.deepEqual(children.map(popupKind), ["popup-header", "popup-note", "popup-list"]);
  assert.deepEqual(children[0].children.map(popupKind), ["popup-title", "popup-help"]);
  assert.equal(h.context.activePopup.node.querySelectorAll(".popup-help").length, 1);
  assert.equal(children.filter(node => popupKind(node) === "popup-note").length, 1);
  const bottom = sessionFilterPopupHarness();
  Object.assign(bottom.trigger, { popupTitle: "标题", popupNote: "底部说明",
    popupHelp: { label: "了解更多", href: "https://example.com" } });
  bottom.open();
  assert.deepEqual(bottom.context.activePopup.node.children.map(popupKind),
    ["popup-title", "popup-list", "popup-note", "popup-help"], "未启用顶部定位的普通弹层保持原布局");
});


test("控件与菜单字号从界面设置统一取整，外观变化后重新定位已打开菜单", () => {
  const values = new Map();
  let refits = 0;
  const context = vm.createContext({
    document: { documentElement: { dataset: {}, style: { setProperty: (key, value) => values.set(key, value) } } },
    appearance: { theme: "dark", colors: { dark: { background: "#222" } }, fontSize: 14,
      uiFont: "系统", uiFontWeight: 500, codeFont: "等宽", codeFontWeight: 400, codeFontSize: 12, conversationWidth: 950 },
    appearanceTransition: null, appearanceButtonColor: () => null, appearanceThemeColors: () => ({}),
    fontStack: value => value, defaultUiFont: "", defaultCodeFont: "", currentFileReadingFontSize: () => 12,
    $: () => null, syncRemoteBackground() {}, localAppearance: () => ({}),
    resizeComposerInput() {}, resizeEditorInput() {}, editingMessage: null,
    refitComposerMenus: () => { refits++; },
  });
  vm.runInContext(sourceSection("function applyAppearance(", "function settleAppearanceTransition("), context);
  for (const [base, main, detail, search] of [
    [10, 9, 8, 9], [11, 10, 9, 9], [12, 11, 9, 10], [13, 12, 10, 11],
    [14, 13, 11, 12], [15, 14, 12, 13], [16, 15, 13, 14], [17, 16, 13, 15],
    [18, 17, 14, 15], [19, 18, 15, 16], [20, 19, 16, 17],
  ]) {
    context.appearance.fontSize = base;
    context.applyAppearance();
    assert.equal(values.get("--font-size"), `${base}px`);
    assert.equal(values.get("--control-font-size-lg"), `${base}px`);
    assert.equal(values.get("--control-font-size-md"), `${main}px`);
    assert.equal(values.get("--control-font-size-sm"), `${search}px`);
    assert.equal(values.get("--menu-font-size"), `${main}px`);
    assert.equal(values.get("--menu-description-font-size"), `${detail}px`);
    assert.equal(values.get("--menu-search-font-size"), `${search}px`);
    assert.equal(values.get("--ui-font-weight"), "500");
  }
  assert.equal(refits, 11);
});


test("权限菜单复用公共字号和选中规则，保留顶部说明边界与外部入口", async () => {
  const sheet = loadHarnessCss();
  assert.ok(sheet.hasDeclaration(".permission-button > .ui-icon:last-child", "display", "none", { media: null }));
  // 按权限菜单选择器前缀筛选规则集合（替代原源码物理位置切片），解除对文件排布顺序的依赖并免疫多文件拆分与 @layer 包裹。
  const permissionPopupRules = sheet.findRules(/\.composer-(?:[a-z-]+-)?permissions-popup\b/);
  assert.ok(permissionPopupRules.length > 0);
  for (const rule of permissionPopupRules) {
    assert.equal(
      rule.declarations.some(decl => decl.prop === "font-size"),
      false,
      `权限菜单规则不得覆写公共字号：${rule.selectorText}`,
    );
    assert.equal(
      rule.declarations.some(decl => decl.prop === "width" && decl.value === "20px"),
      false,
      `权限菜单规则不得写死 20px 图标宽度：${rule.selectorText}`,
    );
    assert.equal(
      /aria-selected\s*=\s*["']?true["']?/.test(rule.selectorText),
      false,
      `权限菜单规则不得另写 aria-selected=true 选中态：${rule.selectorText}`,
    );
  }
  assert.ok(sheet.hasDeclaration(".menu-item", "font-size", "var(--menu-font-size)", { media: null }));
  assert.ok(sheet.hasDeclaration(".menu-description", "font-size", "var(--menu-description-font-size)", { media: null }));
  assert.ok(sheet.hasDeclaration(".menu-search", "font-size", "var(--menu-search-font-size)", { media: null }));
  assert.ok(
    sheet.hasDeclaration(".ui-menu .menu-icon", "width", "1em", { media: null })
      && sheet.hasDeclaration(".ui-menu .menu-icon", "height", "1em", { media: null }),
  );
  assert.ok(sheet.hasDeclaration(".popup-header", "border-bottom", /^1px solid\b/, { media: null }));
  // 结构化查询按单个选择器匹配，无论多个后端共享逗号规则或拆分为独立规则均稳定生效。
  for (const backend of ["claude", "antigravity"]) {
    const selector = `.composer-${backend}-permissions-popup .popup-note`;
    assert.ok(sheet.hasDeclaration(selector, "border-top", "0", { media: null }), `缺少 ${selector} border-top:0`);
    assert.ok(sheet.hasDeclaration(selector, "border-bottom", /^1px solid\b/, { media: null }), `缺少 ${selector} border-bottom`);
  }
});


test("公共菜单全端统一采用 32px 行高与 5px 10px 内边距，且不影响菜单外页面控件变量", () => {
  const sheet = loadHarnessCss();
  assert.ok(sheet.hasDeclaration(":root", "--control-menu-height", "36px", { media: null }));
  assert.ok(
    sheet.hasDeclaration(":root", "--control-menu-height", "44px", {
      media: "(hover: none), (pointer: coarse), (max-width: 760px)",
    }),
  );
  assert.ok(sheet.hasDeclaration(":root", "--menu-padding", "4px", { media: null }));
  assert.ok(sheet.hasDeclaration(":root", "--menu-item-height", "32px", { media: null }));
  assert.ok(sheet.hasDeclaration(":root", "--menu-item-padding-block", "5px", { media: null }));
  assert.ok(sheet.hasDeclaration(":root", "--menu-item-padding-inline", "10px", { media: null }));
  assert.equal(
    sheet.hasAnyDeclaration(null, "--menu-item-height", "36px"),
    false,
    "窄屏与触屏不再将公共菜单行高撑高到 36px",
  );
  assert.ok(
    sheet.hasDeclaration(".menu-item", "min-height", "var(--menu-item-height)", { media: null })
      && sheet.hasDeclaration(
        ".menu-item",
        "padding",
        "var(--menu-item-padding-block) var(--menu-item-padding-inline)",
        { media: null },
      ),
  );
  assert.ok(sheet.hasDeclaration(".menu-button", "min-height", "var(--menu-item-height)", { media: null }));
  assert.ok(sheet.hasDeclaration(".popup-header > .popup-help", "min-height", "var(--menu-item-height)", { media: null }));
  assert.ok(
    sheet.hasDeclaration(".menu-search-wrap", "--ui-input-height", "32px", { media: null })
      && sheet.hasDeclaration(".menu-search-wrap", "--ui-input-pad-x", "8px", { media: null })
      && sheet.hasDeclaration(".menu-search-wrap", "min-height", "32px", { media: null }),
  );
});


test("触发按钮、标准按钮、输入框与工具栏字号对齐 Codex App 视觉层级且保留正文与代码字号边界", () => {
  const sheet = loadHarnessCss();
  for (const [token, value] of [
    ["--control-font-size-lg", "14px"],
    ["--control-font-size-md", "13px"],
    ["--control-font-size-sm", "12px"],
    ["--menu-font-size", "13px"],
    ["--menu-description-font-size", "11px"],
    ["--menu-search-font-size", "12px"],
  ]) {
    assert.ok(sheet.hasDeclaration(":root", token, value, { media: null }), `:root 应声明 ${token}: ${value}`);
  }
  // 标准控件与触发器：92.86% 取整，与下拉菜单主文字同档
  for (const selector of [
    ".select-trigger",
    ".appearance-screen :is(input:not([type=range],[type=checkbox],[type=radio],[type=file],[type=color],[type=hidden],.popup-search,.ui-datetime-input),.select-trigger)",
    /^:is\(\.appearance-screen,\s*\.settings-prompt-dialog\) button:not\([^)]+\)$/,
    ".composer-toolbar .model-button",
    ".composer-toolbar .permission-button",
    "#project-select.new-chat-project-select",
    ".new-chat-project > .new-chat-backend",
    ".remote-action-button",
    ".remote-secondary-button",
    ".ui-input",
    ".ui-input-action-wrap",
    ".scheduled-primary-button",
    ".scheduled-editor-actions .primary-button",
    ".ui-textarea",
    ".scheduled-select",
    ".scheduled-editor-actions button",
    ".confirmation-actions button",
    ".goal-edit-actions button",
    ".approval-actions button",
    ".prompt-optimization-settings-footer button",
    ".new-chat",
    ".thread-link",
    ".message-editor-actions > button",
    ".ui-datetime-trigger",
    ".scheduled-send-actions button",
    ".goal-edit-input",
  ]) {
    assert.ok(
      sheet.hasDeclaration(selector, "font-size", "var(--control-font-size-md)", { media: null }),
      `${selector} 应采用标准控件字号 var(--control-font-size-md)`,
    );
  }
  // 紧凑控件与搜索框：85.71% 取整，与菜单搜索框同档
  for (const selector of [
    ".search",
    ".sidebar-search-control",
    ".session-tools-file-search-control",
    ".session-tools-file-search",
    "#related-session-back",
    ".session-tools-back",
    ".workspace-reader-tab-select",
    ".queued-steer-button",
    ".question-card .question-options button",
    ".question-card .approval-actions button",
    ".composer-tooltip",
  ]) {
    assert.ok(
      sheet.hasDeclaration(selector, "font-size", "var(--control-font-size-sm)", { media: null }),
      `${selector} 应采用紧凑控件字号 var(--control-font-size-sm)`,
    );
  }
  // 大号登录控件保留 100%，正文、代码与设置控件高度边界不变
  assert.ok(sheet.hasDeclaration(".pair-key-field", "font-size", "var(--control-font-size-lg)", { media: null }));
  assert.ok(sheet.hasDeclaration(".pair-key-field > .ui-input-action-field", "font-size", "var(--control-font-size-lg)", { media: null }));
  assert.ok(sheet.hasDeclaration(".pair-submit", "font-size", "var(--control-font-size-lg)", { media: null }));
  assert.ok(sheet.hasDeclaration(".composer .prompt-editor", "font-size", "var(--font-size)", { media: null }));
  assert.ok(sheet.hasDeclaration(".instruction-content", "font-size", /^var\(--code-font-size,\s*12px\)$/, { media: null }));
  // 会话 Markdown 表格字号对齐 Codex App：max(代码字号, 正文 × 0.875)；文件查看器 .session-files-markdown 全部相对 --file-reading-font-size（默认 13px）独立缩放并对齐比例
  // 通过结构化 rule.order 校验级联顺序，避免依赖单文件字节偏移。
  const markdownTableRules = sheet.findRules(".markdown table", { media: null });
  const baseMarkdownTableRule = markdownTableRules.find(rule =>
    rule.declarations.some(decl => decl.prop === "border-collapse" && decl.value === "collapse"),
  );
  const markdownTableFallbackRule = markdownTableRules.find(rule =>
    rule.declarations.some(decl => decl.prop === "font-size" && /^max\(var\(--code-font-size,\s*12px\),\s*(?:0)?\.875em\)$/.test(decl.value)),
  );
  const sessionFilesTableRule = sheet
    .findRules(".session-files-markdown table", { media: null })
    .find(rule => rule.declarations.some(decl => decl.prop === "font-size" && /^(?:0)?\.875em$/.test(decl.value)));
  assert.ok(baseMarkdownTableRule, "须存在基础 .markdown table 规则以验证层叠顺序");
  assert.ok(markdownTableFallbackRule);
  assert.ok(sessionFilesTableRule);
  const globalMarkdownCodeSelectors = [
    ".markdown code",
    ".code-block pre",
    ".tool-output",
    ".approval-command-code",
    ".appearance-code-preview",
  ];
  const globalMarkdownCodeRules = globalMarkdownCodeSelectors.map(selector => {
    const matched = sheet
      .findRules(selector, { media: null })
      .filter(rule => rule.declarations.some(decl => decl.prop === "font-size" && /^var\(--code-font-size,\s*12px\)$/.test(decl.value)));
    assert.ok(matched.length > 0, `缺少全局代码字号规则：${selector}`);
    return matched.at(-1);
  });
  const sessionFilesCodeSelectors = [
    ".markdown.session-files-markdown code",
    ".markdown.session-files-markdown .code-block pre",
    ".markdown.session-files-markdown a.message-file-reference.message-file-reference--code",
  ];
  const sessionFilesCodeRules = sessionFilesCodeSelectors.map(selector => {
    const matched = sheet
      .findRules(selector, { media: null })
      .filter(rule => rule.declarations.some(decl => decl.prop === "font-size" && /^(?:0)?\.92em$/.test(decl.value)));
    assert.ok(matched.length > 0, `缺少文件查看器代码相对字号规则：${selector}`);
    return matched.at(-1);
  });
  assert.ok(sheet.hasDeclaration(".session-files-markdown", "font-size", /^var\(--file-reading-font-size,\s*13px\)$/, { media: null }));
  assert.equal(
    sheet.findRules(/\.session-files-markdown\s+h[1-6]\b/).length,
    0,
    "文件 Markdown 标题应直接继承 .markdown 的 1.5/1.25/1.125/1em 比例，不再使用旧版覆写",
  );
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .code-block pre code", "font-size", "inherit", { media: null }));
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .code-header", "font-size", /^(?:0)?\.85em$/, { media: null }));
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .copy-code", "font-size", "inherit", { media: null }));
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .attachment-placeholder", "font-size", /^(?:0)?\.85714em$/, { media: null }));
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .markdown-deferred", "font-size", /^(?:0)?\.85714em$/, { media: null }));
  assert.ok(
    markdownTableFallbackRule.order > baseMarkdownTableRule.order,
    "会话 Markdown 表格兜底规则须覆写基础 0.85714rem 规则",
  );
  assert.ok(
    markdownTableFallbackRule.order < sessionFilesTableRule.order,
    "会话 Markdown 表格规则须位于文件查看器 .session-files-markdown table 之前",
  );
  const globalMarkdownCodeMaxOrder = Math.max(...globalMarkdownCodeRules.map(rule => rule.order));
  const sessionFilesCodeMinOrder = Math.min(...sessionFilesCodeRules.map(rule => rule.order));
  assert.ok(
    sessionFilesCodeMinOrder > globalMarkdownCodeMaxOrder,
    "文件 Markdown 代码相对字号规则须位于全局 .markdown code 规则之后，确保完全跟随 --file-reading-font-size",
  );
  assert.ok(sheet.hasDeclaration(".appearance-screen .appearance-reading-font-hint > .text-button", "font-size", "inherit", { media: null }));
  assert.ok(sheet.hasAnyDeclaration(null, "--settings-control-height", "36px", { media: null }));
  // 右上角常驻会话菜单同样按统一比例取整缩放：条目用 --menu-font-size，分组名称与标题动作按最小比例 --menu-description-font-size
  assert.ok(sheet.hasDeclaration(".session-related-menu", "font-size", "var(--menu-font-size)", { media: null }));
  assert.ok(sheet.hasDeclaration(".session-related-menu-heading", "font-size", "var(--menu-description-font-size)", { media: null }));
  assert.ok(
    sheet.hasDeclaration(
      ".session-related-menu-item.session-related-menu-heading-action",
      "font-size",
      "var(--menu-description-font-size)",
      { media: null },
    ),
  );
  assert.equal(
    sheet.hasAnyDeclaration(
      /\.session-related-menu-item\.session-related-menu-thread/,
      "font-size",
      /^calc\(var\(--font-size\)\s*-\s*1px\)$/,
    ),
    false,
  );
  // 手机端变更/文件等全屏工具页顶栏采用方案 A 紧凑等高布局：gap 6px、左 12px 右 8px、返回按钮 48×32px 与 32×32px 刷新按钮同行等高
  const mobileMedia = { media: "(max-width: 760px)" };
  assert.ok(
    sheet.hasDeclaration(".session-tools-heading", "gap", "6px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-heading", "padding-inline", "12px 8px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-heading-copy", "gap", "3px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-heading-location", "gap", "6px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "--ui-button-height", "32px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "--ui-button-pad-x", "5px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "min-width", "48px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "height", "32px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "min-height", "32px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "padding", "0 5px", mobileMedia),
  );
  // 三实例统一问答卡片：选项卡片自然换行杜绝长文案爆框，底部按钮统一 32px 等高，同时保留 .is-checked Android 兼容类
  assert.ok(
    sheet.hasDeclaration(".question-card .approval-actions button", "height", "32px", { media: null })
      && sheet.hasDeclaration(".question-card .approval-actions button", "min-height", "32px", { media: null }),
  );
  for (const selector of [".question-card .question-options .question-option", ".question-option"]) {
    assert.ok(
      sheet.hasDeclaration(selector, "height", "auto", { media: null })
        && sheet.hasDeclaration(selector, "min-height", "34px", { media: null })
        && sheet.hasDeclaration(selector, "white-space", "normal", { media: null }),
    );
  }
  assert.ok(sheet.findRules(/\.async-question-option\.is-checked/).length > 0);
});


test("聊天、设置及定时任务的模型菜单统一最小宽度 250px 与 350px 自适应上限", async () => {
  const menuParts = await import(new URL("../../assets/harness/ui/menu-parts.js", import.meta.url));
  assert.equal(menuParts.MODEL_MENU_MIN_WIDTH, 250);
  assert.equal(menuParts.MODEL_MENU_MAX_WIDTH, 350);

  // 1) 输入区模型菜单（桌面、手机与极窄视口）
  const runFitComposer = viewportWidth => {
    const effort = { style: { setProperty() {} } };
    const menu = {
      id: "model-settings", hidden: false, style: {}, dataset: {},
      getBoundingClientRect: () => ({ width: 250, height: 260 }),
    };
    const anchor = { getBoundingClientRect: () => ({ top: 400, bottom: 432, left: 20, right: 120, width: 100, height: 32 }) };
    const context = vm.createContext({
      MODEL_MENU_MIN_WIDTH: menuParts.MODEL_MENU_MIN_WIDTH,
      MODEL_MENU_MAX_WIDTH: menuParts.MODEL_MENU_MAX_WIDTH,
      menuHorizontalLeft: () => 20,
      window: { innerWidth: viewportWidth, innerHeight: 800, visualViewport: null },
    });
    menu.querySelector = selector => selector === ".effort-options" ? effort : null;
    vm.runInContext(sourceSection("function fitFloatingModelMenu(", "function fitFloatingApprovalArea("), context);
    context.fitFloatingModelMenu(menu, anchor);
    return menu.style;
  };
  for (const vw of [1280, 390]) {
    const style = runFitComposer(vw);
    assert.equal(style.width, "max-content", `vw=${vw} 应按内容自适应`);
    assert.equal(style.minWidth, "250px", `vw=${vw} 模型菜单最小宽度应为 250px`);
    assert.equal(style.maxWidth, "350px", `vw=${vw} 模型菜单最大宽度应为 350px`);
  }
  const narrowStyle = runFitComposer(240);
  assert.equal(narrowStyle.minWidth, "224px", "极窄视口须保留两侧各 8px 安全边距");
  assert.equal(narrowStyle.maxWidth, "224px");

  // 2) 公共 Popup（设置/定时任务模型菜单使用 configureModelMenuWidth）
  const runFitPopup = (triggerConfig, viewportWidth) => {
    const node = { style: {}, dataset: {}, getBoundingClientRect: () => ({ width: 250, height: 200 }) };
    const trigger = {
      isConnected: true, hidden: false, disabled: false,
      closest: () => null,
      getBoundingClientRect: () => ({ top: 100, bottom: 136, left: 40, right: 280, width: 240, height: 36 }),
      ...triggerConfig,
    };
    const context = vm.createContext({
      activePopup: { node, trigger, position: null, submenu: null },
      closePopup() {},
      fitPopupSubmenu() {},
      menuHorizontalLeft: () => 40,
      window: { innerWidth: viewportWidth, innerHeight: 800, visualViewport: null },
    });
    vm.runInContext(sourceSection("function fitPopup(", "function closePopupSubmenu("), context);
    context.fitPopup();
    return node.style;
  };
  const modelTrigger = menuParts.configureModelMenuWidth({ searchMode: "auto" });
  const popupDesktop = runFitPopup(modelTrigger, 1280);
  assert.equal(popupDesktop.width, "max-content");
  assert.equal(popupDesktop.minWidth, "250px");
  assert.equal(popupDesktop.maxWidth, "350px");
  const popupUltraNarrow = runFitPopup(modelTrigger, 240);
  assert.equal(popupUltraNarrow.minWidth, "224px");
  assert.equal(popupUltraNarrow.maxWidth, "224px");
  // 未设 popupMaxWidth 的自适应菜单（如会话类型）仍保持原视口可用上限
  const backendPopup = runFitPopup({ popupWidth: 200, popupAutoWidth: true }, 1280);
  assert.equal(backendPopup.minWidth, "200px");
  assert.equal(backendPopup.maxWidth, "1264px");
  // 右键指针锚定在整行/大图触发器（如 680px 宽文件行）上时，不得继承整行 box.width 把菜单无意义拉宽
  const runContextPopup = ({ triggerConfig = {}, position = { x: 260, y: 120 }, scrollerRect = null, hiddenAncestor = false, inertAncestor = false } = {}) => {
    let closed = 0;
    const node = { style: {}, dataset: {}, getBoundingClientRect: () => ({ width: 172, height: 42 }) };
    const trigger = {
      isConnected: true, hidden: false, disabled: false,
      closest: selector => selector === "[hidden]" ? (hiddenAncestor ? {} : null)
        : selector === "[inert]" ? (inertAncestor ? {} : null)
        : scrollerRect ? { getBoundingClientRect: () => scrollerRect } : null,
      getBoundingClientRect: () => ({ top: 100, bottom: 130, left: 40, right: 720, width: 680, height: 30 }),
      ...triggerConfig,
    };
    const context = vm.createContext({
      activePopup: { node, trigger, position, submenu: null },
      closePopup() { closed++; },
      fitPopupSubmenu() {},
      menuHorizontalLeft: () => 40,
      window: { innerWidth: 1280, innerHeight: 800, visualViewport: null },
    });
    vm.runInContext(sourceSection("function fitPopup(", "function closePopupSubmenu("), context);
    context.fitPopup();
    return { style: node.style, closed };
  };
  const pointerContext = runContextPopup({ triggerConfig: { popupWidth: 172 } });
  assert.equal(pointerContext.style.width, "172px", "指针右键菜单只按偏好宽度排版，不拉伸到 680px 整行宽");
  const autoFileContext = runContextPopup({ triggerConfig: { popupWidth: 172, popupAutoWidth: true }, position: null });
  assert.equal(autoFileContext.style.width, "max-content");
  assert.equal(autoFileContext.style.minWidth, "172px", "键盘打开文件右键菜单也保持紧凑自适应宽度");
  const scrolledOut = runContextPopup({ scrollerRect: { top: 140, bottom: 700, left: 0, right: 800 } });
  assert.equal(scrolledOut.closed, 1, "文件行滚出 .session-tools-file-list 可视区时自动关闭右键菜单");
  const hiddenView = runContextPopup({ hiddenAncestor: true });
  assert.equal(hiddenView.closed, 1, "所属标签视图隐藏时自动关闭右键菜单");
  const inertView = runContextPopup({ inertAncestor: true });
  assert.equal(inertView.closed, 1, "所属列表容器进入 inert 惰性态时自动关闭右键菜单");

  // role="treeitem" 打开与关闭上下文菜单不得污染其 aria-expanded / aria-controls / aria-label
  {
    const attrs = new Map([["role", "treeitem"], ["aria-selected", "false"]]);
    const trigger = {
      isConnected: true, disabled: false, popupLabel: "AGENTS.md 文件操作",
      menuOptions: [{ value: "openPreviewWindow", label: "在独立窗口中打开", action() {} }],
      closest: () => null, focus() {},
      getAttribute: k => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: k => attrs.delete(k),
    };
    const makeEl = (tag, className = "") => {
      const a = new Map();
      const el = { tag, className, children: [], style: {}, dataset: {},
        append(...n) { this.children.push(...n); },
        remove() {},
        setAttribute: (k, v) => a.set(k, String(v)),
        getAttribute: k => a.get(k) ?? null,
        hasAttribute: k => a.has(k),
        matches: () => false,
        querySelectorAll: () => [],
      };
      return el;
    };
    const ctx = rawVm.createContext({
      activePopup: null, closeAppMenus() {}, renderPopup() {}, fitPopup() {},
      createMenuSurface: c => makeEl("div", c),
      createMenuGroup: (_, c) => makeEl("div", c),
      createMenuTitle: t => makeEl("div", t),
      createMenuDescription: t => makeEl("div", t),
      createMenuHelp: () => makeEl("a"),
      element: makeEl,
      document: { body: makeEl("body") },
    });
    vm.runInContext(sourceSection("function closePopup(", "function renderPopup("), ctx);
    ctx.openPopup(trigger, { position: { x: 100, y: 120 }, focus: false });
    assert.equal(attrs.has("aria-expanded"), false, "treeitem 打开右键菜单不得写入 aria-expanded");
    assert.equal(attrs.has("aria-controls"), false, "treeitem 打开右键菜单不得写入 aria-controls");
    assert.equal(ctx.activePopup.node.getAttribute("aria-label"), "AGENTS.md 文件操作");
    ctx.closePopup(false);
    assert.equal(attrs.has("aria-expanded"), false, "treeitem 关闭右键菜单后不得残留 aria-expanded=false");
  }

  // 3) 核对设置与定时任务全部 5 处模型菜单均已接入统一宽度配置
  const [instanceSettings, naming, promptOpt, scheduledTasks] = await Promise.all([
    readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/conversation-naming.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/prompt-optimization.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/scheduled-tasks.js", import.meta.url), "utf8"),
  ]);
  assert.match(instanceSettings, /configureModelMenuWidth\(visibilityTrigger\)/);
  assert.match(instanceSettings, /configureModelMenuWidth\(modelSelect\)/);
  assert.match(naming, /configureModelMenuWidth\(models\)/);
  assert.match(promptOpt, /configureModelMenuWidth\(modelControl\)/);
  assert.match(scheduledTasks, /configureModelMenuWidth\(modelSelect\)/);
});


test("Claude 权限待生效时说明实际权限和原因，不阻断消息或继续选择", () => {
  const h = composerPermissionHarness({ backend: "claude" });
  h.context.thread.permissionMode = "plan";
  h.context.thread.nativeSettings = { permissionMode: "acceptEdits",
    changes: { permissionMode: { requested: "plan", state: "pending", reason: "原生正在等待审批" } } };
  h.context.updateComposerPermissions();
  assert.equal(h.button.dataset.permissionPending, "true");
  assert.equal(h.button.disabled, false);
  assert.match(h.button.title, /待生效/);
  assert.match(h.button.title, /接受编辑/);
  assert.match(h.button.title, /已选“计划”/);
  assert.match(h.button.title, /当前“接受编辑”/);
  assert.match(h.button.popupNote, /原生正在等待审批/);
  assert.equal(h.context.permissionWrites.size, 0);
  h.context.thread.nativeSettings = { permissionMode: "plan",
    changes: { permissionMode: { requested: "plan", state: "applied" } } };
  h.context.updateComposerPermissions();
  assert.equal(h.button.dataset.permissionPending, "false");
  assert.doesNotMatch(h.button.popupNote, /待生效/);
});


test("Claude 未切换权限或原生已应用时不显示待生效说明", () => {
  const h = composerPermissionHarness({ backend: "claude" });
  h.context.thread.permissionMode = "bypassPermissions";
  // 只有目标值和原生值不同，但没有实际切换记录时不显示待生效。
  h.context.thread.nativeSettings = { permissionMode: "acceptEdits" };
  h.context.updateComposerPermissions();
  assert.equal(h.button.dataset.permissionPending, "false");
  assert.equal(h.button.popupNote, "“绕过权限”仅在该实例 CLI 支持且已允许时显示");
  assert.doesNotMatch(h.button.title, /待生效/);
  // 即使残留 pending 记录，原生已经达到目标时也不能继续显示等待说明。
  h.context.thread.nativeSettings = { permissionMode: "bypassPermissions",
    changes: { permissionMode: { requested: "bypassPermissions", state: "pending",
      reason: "当前轮次尚未结束，绕过权限将在会话空闲后自动应用" } } };
  h.context.updateComposerPermissions();
  assert.equal(h.button.dataset.permissionPending, "false");
  assert.equal(h.button.popupNote, "“绕过权限”仅在该实例 CLI 支持且已允许时显示");
  assert.doesNotMatch(h.button.title, /待生效/);
});


test("Claude 权限保存分别提示立即生效与等待原生安全切换", async () => {
  for (const immediate of [true, false]) {
    const h = composerPermissionHarness({ backend: "claude" });
    h.context.updateComposerPermissions();
    h.context.mutate = async (_action, payload) => ({ ...payload, permissionRevision: 2,
      appliesTo: immediate ? "immediate" : "whenReady", permissionPending: !immediate });
    h.button.value = "plan";
    await h.context.changeComposerPermissions();
    assert.match(h.notices.at(-1)[0], immediate ? /已生效/ : /等待原生可安全切换/);
    assert.equal(h.context.permissionWrites.size, 0);
  }
});


test("新会话权限保留在本实例草稿中，执行与已有队列均允许保存后续权限", async () => {
  const h = composerPermissionHarness({ creating: true });
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "configured");
  h.button.value = "guardian-approvals";
  await h.context.changeComposerPermissions();
  assert.equal(h.context.draftPermissionChoices.get("$new:fixture"), "guardian-approvals");
  assert.equal(h.requests.length, 0, "新建草稿选择不能提前写入全局配置或原生会话");
  h.context.creating = false;
  h.context.isActiveThread = () => true;
  h.context.updateComposerPermissions();
  assert.equal(h.button.disabled, false);
  h.context.isActiveThread = () => false;
  h.context.thread.queuedMessages = [{ id: "awaiting" }];
  h.context.updateComposerPermissions();
  assert.equal(h.button.disabled, false);
  h.context.thread.queuedMessages = [];
  h.context.pending = { state: "unknown" };
  h.context.updateComposerPermissions();
  assert.equal(h.button.disabled, true);
});


test("新建及已有会话的权限按钮单击只切换一次，鼠标和键盘均可打开并选择", async () => {
  for (const backend of ["codex", "claude"]) {
    for (const creating of [true, false]) {
      const select = selectComponentHarness(), h = composerPermissionHarness({ backend, creating });
      const reads = [];
      h.context.selectControl = select.selectControl;
      h.context.icon = name => select.element("span", "ui-icon", name);
      h.context.element = select.element;
      h.context.togglePopup = select.togglePopup;
      h.context.lifecycleAbort = { signal: undefined };
      h.context.capabilities = { permissions: true };
      h.context.semanticIds = true;
      h.context.activePaneBackend = () => h.context.activeBackend();
      h.context.activePaneInstanceId = () => h.context.activeInstanceId();
      h.context.loadInstancePermissionCatalog = id => { reads.push(id); };
      nodeVm.runInContext(
        "let permissionsBtn = null;\n"
        + sourceSection("  if (capabilities?.permissions === true) {", "  const optimizeBtn =")
        + "\n"
        + sourceSection("  if (permissionsBtn) {", "  if (backendSelect)")
        + "\nglobalThis.__permissionsBtn = permissionsBtn;",
        h.context
      );
      const control = h.context.__permissionsBtn;
      h.context.$ = () => control;
      h.context.setSelectOptions = select.setSelectOptions;
      h.context.updateComposerPermissions();
      assert.equal(control.disabled, false, `${backend} ${creating ? "新建" : "已有"}会话可操作`);
      control.click();
      assert.equal(select.activePopup()?.trigger, control, "单击后菜单必须保持打开");
      assert.equal(select.opened.length, 1, "单次点击只能切换一次");
      assert.equal(reads.length, backend === "claude" ? 1 : 0);
      control.click();
      assert.equal(select.activePopup(), null, "再次单击关闭菜单");
      control.onkeydown({ key: "ArrowDown", preventDefault() {} });
      assert.equal(select.activePopup()?.trigger, control, "键盘仍可打开菜单");
      assert.equal(reads.length, backend === "claude" ? 3 : 0);
      if (backend === "claude") {
        h.context.instancePermissionCatalogs.set("claude:wsl:fixture", {
          scope: "device-a", modes: ["default", "acceptEdits", "plan"]
        });
        h.context.updateComposerPermissions();
      }
      const mode = backend === "claude" ? "acceptEdits" : "guardian-approvals";
      assert.equal(select.commitSelectValue(control, mode), true);
      await Promise.resolve();
      assert.equal(control.value, mode);
      assert.equal(h.requests.length, creating ? 0 : 1);
      if (creating) assert.equal(h.context.draftPermissionChoices.get("$new:fixture"), mode);
    }
  }
});


test("Codex 四种权限选择后编辑区入口同步图标和短标题，重复选择不重新保存", async () => {
  const select = selectComponentHarness(), h = composerPermissionHarness({ creating: true });
  h.context.selectControl = select.selectControl;
  h.context.icon = name => select.element("span", "ui-icon", name);
  h.context.element = select.element;
  h.context.lifecycleAbort = { signal: undefined };
  h.context.capabilities = { permissions: true };
  h.context.semanticIds = true;
  h.context.activePaneBackend = () => h.context.activeBackend();
  h.context.activePaneInstanceId = () => h.context.activeInstanceId();
  nodeVm.runInContext(
    "let permissionsBtn = null;\n"
    + sourceSection("  if (capabilities?.permissions === true) {", "  const optimizeBtn =")
    + "\n"
    + sourceSection("  if (permissionsBtn) {", "  if (backendSelect)")
    + "\nglobalThis.__permissionsBtn = permissionsBtn;",
    h.context
  );
  const control = h.context.__permissionsBtn;
  h.context.$ = () => control;
  h.context.setSelectOptions = select.setSelectOptions;
  h.context.updateComposerPermissions();
  for (const [mode, icon, label] of [
    ["auto", "permissionAsk", "请求批准"],
    ["guardian-approvals", "shield", "帮我批准"],
    ["full-access", "permissionFull", "完全访问"],
    ["configured", "settings", "自定义"]
  ]) {
    assert.equal(select.commitSelectValue(control, mode), true);
    await Promise.resolve();
    assert.deepEqual(control.children.map(node => node.textContent), [icon, label, "chevron"]);
    assert.equal(control.dataset.permissionMode, mode);
    assert.equal(select.commitSelectValue(control, mode), false);
    assert.equal(h.context.draftPermissionChoices.get("$new:fixture"), mode);
  }
  assert.equal(h.requests.length, 0);
});


test("Claude 菜单按 CLI 和原生会话开放能力筛选模式", () => {
  const h = composerPermissionHarness({ backend: "claude" });
  h.context.instancePermissionCatalogs.set("claude:wsl:fixture", {
    scope: "device-a", modes: ["manual", "acceptEdits", "plan", "bypassPermissions"]
  });
  h.context.thread.permissionModes = ["default", "acceptEdits", "plan"];
  h.context.updateComposerPermissions();
  assert.equal(h.button.popupWidth, 340);
  assert.equal(h.button.popupTitle, "");
  assert.equal(h.button.popupHelp, null);
  assert.equal(h.button.popupNotePosition, "top");
  assert.deepEqual(Array.from(h.button.options, option => option.value),
    ["manual", "acceptEdits", "plan"]);
  h.context.creating = true;
  h.context.updateComposerPermissions();
  assert.ok(h.button.options.some(option => option.value === "bypassPermissions"));
});


test("Claude 菜单只提供五种 App 模式，手动别名只显示一次，旧值仅兼容保存记录", () => {
  assert.deepEqual(permissionOptions("claude").map(option => [option.value, option.label, option.icon]), [
    ["default", "手动", "claudeManual"],
    ["acceptEdits", "接受编辑", "claudeEdits"],
    ["plan", "计划", "claudePlan"],
    ["auto", "自动", "claudeAuto"],
    ["bypassPermissions", "绕过权限", "claudeBypass"]
  ]);
  assert.deepEqual(permissionOptions("claude", ["manual", "default", "plan"]).map(option => option.value),
    ["default", "plan"]);
  assert.deepEqual(permissionOptions("claude", ["manual", "plan"]).map(option => option.value), ["manual", "plan"]);
  for (const mode of ["configured", "manual", "dontAsk"]) assert.equal(permissionModeKnown("claude", mode), true);
  assert.equal(permissionLabel("claude", "manual"), "手动");
  assert.equal(permissionModeKnown("claude", "full-access"), false);
});


test("Claude 入口按原生实际模式和实例默认显示，不写入隐式权限覆盖", () => {
  const h = composerPermissionHarness({ backend: "claude" });
  h.context.thread.nativeSettings = { permissionMode: "acceptEdits" };
  h.context.instancePermissionCatalogs.get("claude:wsl:fixture").defaultMode = "plan";
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "acceptEdits");
  assert.match(h.attributes.get("aria-label"), /接受编辑/);
  h.context.thread.permissionMode = "configured";
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "acceptEdits", "配置继承会话仍以原生实际模式为准");
  h.context.creating = true;
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "plan", "新建草稿显示所选实例配置");
  assert.equal(h.context.draftPermissionChoices.size, 0);
  assert.equal(h.requests.length, 0);
  h.context.thread.permissionMode = "dontAsk";
  h.context.thread.permissionRevision = 5;
  h.context.creating = false;
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "", "旧 CLI 专有模式保留占位，不伪装为手动或绕过权限");
  assert.equal(h.context.permissionSelections.get("thread-a").mode, "dontAsk");
  assert.equal(h.button.options.some(option => ["dontAsk", "configured", ""].includes(option.value)), false);
});


test("Claude 五种模式选择后入口同步原生图标和标题", async () => {
  const select = selectComponentHarness(), h = composerPermissionHarness({ backend: "claude", creating: true });
  Object.assign(h.context, {
    selectControl: select.selectControl, icon: name => select.element("span", "ui-icon", name),
    element: select.element, lifecycleAbort: { signal: undefined },
    capabilities: { permissions: true }, semanticIds: true,
    activePaneBackend: () => h.context.activeBackend(),
    activePaneInstanceId: () => h.context.activeInstanceId(),
  });
  nodeVm.runInContext(
    "let permissionsBtn = null;\n"
    + sourceSection("  if (capabilities?.permissions === true) {", "  const optimizeBtn =")
    + "\n"
    + sourceSection("  if (permissionsBtn) {", "  if (backendSelect)")
    + "\nglobalThis.__permissionsBtn = permissionsBtn;",
    h.context
  );
  const control = h.context.__permissionsBtn;
  h.context.$ = () => control;
  h.context.setSelectOptions = select.setSelectOptions;
  h.context.updateComposerPermissions();
  for (const [mode, name, label] of [
    ["acceptEdits", "claudeEdits", "接受编辑"], ["plan", "claudePlan", "计划"],
    ["auto", "claudeAuto", "自动"], ["bypassPermissions", "claudeBypass", "绕过权限"],
    ["default", "claudeManual", "手动"]
  ]) {
    assert.equal(select.commitSelectValue(control, mode), true);
    await Promise.resolve();
    assert.deepEqual(control.children.map(node => node.textContent), [name, label, "chevron"]);
    assert.equal(control.dataset.permissionMode, mode);
    assert.equal(h.context.draftPermissionChoices.get("$new:fixture"), mode);
  }
  assert.equal(h.requests.length, 0);
});


test("Claude 权限读取失败不自动循环重试，实例不匹配不接收，显式重读可恢复", async () => {
  const h = composerPermissionHarness({ backend: "claude", creating: true });
  h.context.instancePermissionCatalogs.clear();
  let reads = 0;
  h.context.api = async () => {
    ++reads;
    return { instanceId: "claude:wsl:other", backend: "claude",
      supportedModes: ["bypassPermissions"], settings: { permissionMode: "bypassPermissions" } };
  };
  h.context.updateComposerPermissions();
  await h.context.instancePermissionReads.get("claude:wsl:fixture");
  assert.equal(reads, 1);
  assert.equal(h.button.value, "");
  assert.equal(h.button.options.length, 0);
  assert.match(h.notices.at(-1)[0], /不匹配/);
  h.context.updateComposerPermissions();
  await Promise.resolve();
  assert.equal(reads, 1, "失败后的页面刷新不得形成读取循环");
  h.context.api = async (_, body) => {
    ++reads;
    return { instanceId: body.instanceId, backend: "claude",
      supportedModes: ["manual", "acceptEdits", "plan"], settings: { permissionMode: "manual" } };
  };
  await h.context.loadInstancePermissionCatalog("claude:wsl:fixture");
  assert.equal(reads, 2);
  assert.equal(h.button.value, "manual");
  assert.match(h.attributes.get("aria-label"), /手动/);
});


test("权限选择器可保留未确认占位，显式选择才触发 change", () => {
  const h = selectComponentHarness();
  const control = h.selectControl("permission", "权限", permissionOptions("claude"), "default");
  control.selectAllowEmpty = true;
  h.setSelectValue(control, "");
  assert.equal(control.value, "");
  assert.equal(control.events.length, 0);
  assert.equal(h.commitSelectValue(control, "plan"), true);
  assert.equal(control.value, "plan");
  assert.equal(control.events.length, 1);
});


test("权限入口紧邻加号，手机固定图标宽度且底栏强制单行", async () => {
  assert.match(remoteSource.moduleText("features/composer/session-composer.js"),
    /controls\.append\(addBtn,\s*\.\.\.\(permissionsBtn \? \[permissionsBtn\] : \[\]\),/);
  assert.match(remoteSource.moduleText("features/shell.js"), /mountComposer:\s*createSessionComposer/);
  assert.match(devServerSource, /"\/api\/settings\/permissions"/);
  const sheet = loadHarnessCss();
  const mobileMedia = { media: "(max-width: 760px)" };
  assert.ok(
    sheet.hasDeclaration(".composer-toolbar", "gap", "6px", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar", "flex-wrap", "nowrap", mobileMedia),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-toolbar > .composer-controls", "gap", "0", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar > .composer-controls", "flex-wrap", "nowrap", mobileMedia),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-toolbar .permission-button", "flex", "0 0 28px", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar .permission-button", "width", "28px", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar .permission-button", "max-width", "28px", mobileMedia),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-toolbar > .composer-send", "flex", "0 0 auto", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar > .composer-send", "flex-wrap", "nowrap", mobileMedia),
  );
});


test("指令保存迟到不能清掉重新打开窗口后的新草稿", async () => {
  const pendingSave = deferred();
  let stored = { content: "旧指令\n", revision: "r1", exists: true, path: "/fixture/AGENTS.md" };
  const h = instructionSettingsHarness((path, body) => {
    if (path.endsWith("environments")) return Promise.resolve({ environments: [
      { id: "local", label: "本机" },
      { id: "wsl:claude-us", label: "WSL · claude-us", executables: { claude: "/fixture/bin/claude" } },
      { id: "wsl:unavailable", label: "不可用环境", error: "模拟环境不可用" },
    ], instances: [
      { id: "codex:local", label: "Codex · 本机", backend: "codex", environmentId: "local" },
      { id: "claude:wsl:fixture", label: "Claude · WSL · claude-us", backend: "claude", environmentId: "wsl:claude-us" },
      { id: "claude:wsl:unavailable", label: "Claude · 不可用环境", backend: "claude", environmentId: "wsl:unavailable" },
    ] });
    return Object.hasOwn(body, "content") ? pendingSave.promise : Promise.resolve(stored);
  });
  const a = h.mount();
  await a.settings.show("instructions");
  assert.deepEqual(Array.from(a.get("instruction-instance").selectOptions.filter(option => !option.disabled), option => option.value),
    ["codex:local", "claude:wsl:fixture"], "所有正常实例均可编辑全局指令，不按发行版名称限制");
  a.edit("第一次保存\n");
  const save = a.get("instruction-save").onclick();
  a.settings.dispose(); a.dialog.isConnected = false;
  const b = h.mount();
  await b.settings.show("instructions");
  b.edit("第二个窗口尚未保存的新草稿\n");
  stored = { ...stored, content: "第一次保存\n", revision: "r2" };
  pendingSave.resolve(stored);
  await save;
  b.settings.dispose(); b.dialog.isConnected = false;
  const c = h.mount();
  await c.settings.show("instructions");
  assert.equal(c.get("instruction-content").value, "第二个窗口尚未保存的新草稿\n");
  assert.match(c.get("instruction-status").textContent, /原文件也已变化/);
});


test("重新检测实例失效时保留明确的目标与草稿，并禁用保存", async () => {
  let available = true, writes = 0;
  const h = instructionSettingsHarness(async (path, body) => {
    if (path.endsWith("environments")) return { environments: available
      ? [{ id: "wsl:test", label: "测试 WSL", executables: { claude: "/fixture/bin/claude" } }, { id: "local", label: "本机" }]
      : [{ id: "local", label: "本机" }], instances: [
        ...(available ? [{ id: "claude:wsl:test", backend: "claude", label: "Claude · 测试 WSL", environmentId: "wsl:test" }] : []),
        { id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local" },
      ] };
    if (Object.hasOwn(body, "content")) ++writes;
    return { content: "WSL 指令", revision: "r1", exists: true, path: "/test/AGENTS.md" };
  });
  const page = h.mount({ withDetectionControls: true });
  await page.settings.show("instructions");
  await page.chooseInstance("claude:wsl:test");
  page.edit("保留 WSL 草稿");
  available = false;
  await page.get("appearance-detect-environments").onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.get("instruction-instance").value, "claude:wsl:test", "不能自动跳成本机并保留旧实例的正文");
  assert.equal(page.get("instruction-instance").selectOptions.find(option => option.value === "claude:wsl:test").disabled, true);
  assert.equal(page.get("instruction-content").value, "保留 WSL 草稿");
  assert.equal(page.get("instruction-save").disabled, true);
  await page.get("instruction-save").onclick();
  assert.equal(writes, 0);
});


test("全局指令只按实例读写，实例开关不限制编辑，草稿和换行各自保留", async () => {
  const catalog = { environments: [
    { id: "local", user: "" }, { id: "wsl:fixture", user: "fixture-user", executables: { claude: "/fixture/bin/claude" } },
  ], instances: [
    { id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local", user: "" },
    { id: "claude:wsl:fixture", backend: "claude", label: "Claude · WSL · fixture", environmentId: "wsl:fixture", user: "fixture-user" },
  ] };
  const stored = new Map([
    ["codex:local", { content: "Codex 原文\r\n", revision: "c1", exists: true, path: "/fixture/.codex/AGENTS.md" }],
    ["claude:wsl:fixture", { content: "Claude 原文\r\n", revision: "a1", exists: true, path: "/fixture/.claude/CLAUDE.md" }],
  ]), requests = [];
  const h = instructionSettingsHarness(async (path, body) => {
    if (path.endsWith("environments")) return catalog;
    requests.push({ ...body });
    if (Object.hasOwn(body, "content")) stored.set(body.instanceId,
      { ...stored.get(body.instanceId), content: body.content, revision: "saved" });
    return stored.get(body.instanceId);
  });
  h.context.appearance.sessionInstances = { "codex:local": true, "claude:wsl:fixture": false };
  const page = h.mount();
  await page.settings.show("instructions");
  const description = "保存至所选实例的用户级全局指令文件，重新加载后生效。";
  const status = page.get("instruction-status");
  assert.equal(status.textContent, description);
  page.edit("Codex 未保存草稿\n");
  assert.equal(status.textContent, "未保存的草稿", "有提示时替换默认说明");
  page.edit("Codex 原文\n");
  assert.equal(status.textContent, description, "撤销编辑后恢复默认说明");
  page.edit("Codex 未保存草稿\n");
  await page.chooseInstance("claude:wsl:fixture");
  assert.equal(status.textContent, description, "切换至没有草稿的实例时恢复说明");
  assert.equal(page.get("instruction-content").value, "Claude 原文\n");
  page.edit("Claude 全局新指令\n");
  await page.get("instruction-save").onclick();
  assert.equal(status.textContent, "已保存至原生指令文件。", "保存结果仍显示在同一个说明节点");
  assert.deepEqual(requests.at(-1), { instanceId: "claude:wsl:fixture",
    content: "Claude 全局新指令\r\n", expectedRevision: "a1" });
  assert.equal(page.get("instruction-save").disabled, true);
  await page.chooseInstance("codex:local");
  assert.equal(status.textContent, "未保存的草稿");
  assert.equal(page.get("instruction-content").value, "Codex 未保存草稿\n");
  assert.equal(stored.get("codex:local").content, "Codex 原文\r\n");
  assert.ok(requests.filter(body => !Object.hasOwn(body, "content"))
    .every(body => Object.keys(body).join() === "instanceId"));
});


test("切换指令实例后忽略旧实例的迟到回包，不能覆盖当前文件", async () => {
  const pending = deferred();
  const h = instructionSettingsHarness(async (path, body) => {
    if (path.endsWith("environments")) return { environments: [{ id: "local" },
      { id: "wsl:fixture", executables: { claude: "/fixture/bin/claude" } }], instances: [
      { id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local" },
      { id: "claude:wsl:fixture", backend: "claude", label: "Claude · WSL · fixture", environmentId: "wsl:fixture" },
    ] };
    if (body.instanceId === "codex:local") return pending.promise;
    return { content: "当前 Claude 指令", revision: "a1", exists: true, path: "/fixture/CLAUDE.md" };
  });
  const page = h.mount(), initialRead = page.settings.show("instructions");
  await new Promise(resolve => setImmediate(resolve));
  await page.chooseInstance("claude:wsl:fixture");
  pending.resolve({ content: "迟到 Codex 指令", revision: "c1", exists: true, path: "/fixture/AGENTS.md" });
  await initialRead;
  assert.equal(page.get("instruction-content").value, "当前 Claude 指令");
  assert.equal(page.get("instruction-path").textContent, "/fixture/CLAUDE.md");
});


test("历史保留实例缺少安装或用户不匹配时不能读取全局指令", async () => {
  let reads = 0;
  const h = instructionSettingsHarness(async (path, body) => {
    if (path.endsWith("environments")) return { environments: [
      { id: "local", user: "" }, { id: "wsl:uninstalled", user: "fixture", executables: {} },
      { id: "wsl:other-user", user: "current", executables: { claude: "/fixture/bin/claude" } },
    ], instances: [
      { id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local", user: "" },
      { id: "claude:wsl:uninstalled", backend: "claude", label: "Claude · 已卸载", environmentId: "wsl:uninstalled", user: "fixture" },
      { id: "claude:wsl:other-user", backend: "claude", label: "Claude · 其他用户", environmentId: "wsl:other-user", user: "saved" },
    ] };
    ++reads;
    assert.equal(body.instanceId, "codex:local");
    return { content: "Codex 全局指令", revision: "c1", exists: true, path: "/fixture/AGENTS.md" };
  });
  const page = h.mount();
  await page.settings.show("instructions");
  for (const id of ["claude:wsl:uninstalled", "claude:wsl:other-user"]) {
    assert.equal(page.get("instruction-instance").selectOptions.find(option => option.value === id).disabled, true);
    await page.chooseInstance(id);
    assert.equal(page.get("instruction-instance").value, "codex:local");
  }
  assert.equal(reads, 1);
});


test("Claude 中断修复退役旧气泡并重算分页，同时保留待发送输入和较新的原生消息", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1,
    turns: new Map([
      ["real", { _nativeUserId: "real" }],
      ["interruption", { _nativeUserId: "interruption", items: [{ id: "control-item" }] }],
      ["pending", { items: [{ id: "pending-item", remotePendingInput: true }] }],
      ["new-live", { _nativeUserId: "new-live" }],
    ]),
    turnVersions: new Map([["new-live", 20]]), itemVersions: new Map(), partialItems: new Set(["interruption:control-item"]),
    transcriptEvents: new Map([["old-event", { turnId: "interruption" }]]), messageVersion: 20,
  });
  assert.equal(context.retireNativeHistoryTurns(["older", "real"], 10, 21), true);
  assert.deepEqual([...context.turns.keys()], ["real", "pending", "new-live"]);
  assert.equal(context.turnVersions.get("interruption"), 21);
  assert.equal(context.itemVersions.get("interruption:control-item"), 21);
  assert.equal(context.partialItems.size, 0); assert.equal(context.transcriptEvents.size, 0);
  assert.equal(context.claudeHistoryCursor(["older", "real"]), "1");
  context.turns.set("older", { _nativeUserId: "older" });
  assert.equal(context.claudeHistoryCursor(["older", "real"]), null);
  assert.equal(context.claudeHistoryCursor(undefined), undefined);
});


test("自动主题浅色阈值默认10，旧设置兼容且保存值收敛至5至40", () => {
  const disk = storage();
  const context = vm.createContext({ nativeConnectionVersion: 1, localStorage: disk, matchMedia: () => ({ matches: false }) });
  vm.runInContext((sourceSection("const APPEARANCE_COLOR_FIELDS =", "let ambientLightStatus =") + sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue(")), context);
  for (const [saved, expected] of [
    [undefined, 10], [null, 10], [5, 5], [10, 10], [25, 25], [35, 35], [40, 40],
    [4, 5], [24, 24], [41, 40], [45, 40], [50, 40], ["40", 10], [35.5, 10],
  ]) {
    disk.setItem("elves-web-appearance", JSON.stringify({ themeMode: "auto", automaticThemeLightLux: saved }));
    context.appearance = context.readAppearance();
    assert.equal(context.currentAutomaticThemeLightLux(), expected);
    assert.equal(context.appearance.themeMode, "auto");
  }
  assert.equal(context.defaultAppearance().automaticThemeLightLux, 10);
});


function previewControlsScrollHarness() {
  class PreviewElement {
    constructor() {
      this.children = []; this.parentElement = null; this.hidden = false; this.inert = false;
      this.scrollTop = 0; this.scrollHeight = 40; this.clientHeight = 40; this.listeners = new Map();
      this.properties = new Map();
      this.style = {
        setProperty: (key, value) => this.properties.set(key, value),
        removeProperty: key => this.properties.delete(key)
      };
    }
    append(...children) {
      for (const child of children) {
        if (child.parentElement) child.parentElement.children.splice(child.parentElement.children.indexOf(child), 1);
        this.children.push(child); child.parentElement = this;
      }
    }
    before(child) {
      const parent = this.parentElement;
      parent.children.splice(parent.children.indexOf(this), 0, child); child.parentElement = parent;
    }
    replaceWith(child) {
      const parent = this.parentElement;
      if (child.parentElement) child.parentElement.children.splice(child.parentElement.children.indexOf(child), 1);
      parent.children.splice(parent.children.indexOf(this), 1, child);
      child.parentElement = parent; this.parentElement = null;
    }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    removeEventListener(name) { this.listeners.delete(name); }
  }
  const screen = new PreviewElement(), controls = new PreviewElement(), body = new PreviewElement();
  body.scrollHeight = 2000; body.clientHeight = 600; body.scrollTop = 100;
  screen.append(controls, body);
  let active = true;
  const context = vm.createContext({ nativeConnectionVersion: 1,
    Element: PreviewElement, node: () => new PreviewElement(),
    getComputedStyle: element => ({ overflowY: element.overflowY || "visible" })
  });
  vm.runInContext(sessionFiles.slice(sessionFiles.indexOf("export function mountPreviewControlsScroll"),
    sessionFiles.indexOf("export function mountSessionFiles")).replace(/^export /gm, ""), context);
  const controller = context.mountPreviewControlsScroll({ body, controls, isActive: () => active });
  const shell = screen.children[0];
  const wheel = options => body.listeners.get("wheel")({
    deltaY: 0, deltaX: 0, deltaMode: 0, target: body, ...options
  });
  return { controller, screen, shell, controls, body, wheel, PreviewElement,
    reveal: () => Number(shell.properties.get("--preview-controls-reveal") ?? 1),
    active: value => { active = value; } };
}


test("文件预览第二行在80px手势内收展，聚焦与重新打开恢复完整工具行", () => {
  const h = previewControlsScrollHarness();
  h.wheel({ deltaY: 40 });
  assert.equal(h.reveal(), .5);
  h.wheel({ deltaY: 120 });
  assert.equal(h.reveal(), 0); assert.equal(h.shell.inert, true);
  h.wheel({ deltaY: -80 });
  assert.equal(h.reveal(), 1); assert.equal(h.shell.inert, false);
  h.wheel({ deltaY: 80 });
  assert.equal(h.reveal(), 0);
  h.controls.listeners.get("focusin")();
  assert.equal(h.reveal(), 1);
  assert.equal(h.shell.properties.has("--preview-controls-rows"), false);
  h.wheel({ deltaY: 500 }); h.controller.reset();
  assert.equal(h.reveal(), 1);
  h.controller.dispose();
  assert.deepEqual(h.screen.children, [h.controls, h.body]);
  assert.equal(h.body.listeners.size, 0);
  assert.equal(h.controls.listeners.size, 0);
});


test("文件预览只响应正文纵向手势，短文件、横向滚动、缩放及内层滚动不会误收起", () => {
  const h = previewControlsScrollHarness();
  h.body.scrollHeight = 600; h.body.scrollTop = 0;
  h.wheel({ deltaY: 100 }); assert.equal(h.reveal(), 1);
  h.body.scrollHeight = 2000;
  h.wheel({ deltaX: 200, deltaY: 50 });
  h.wheel({ ctrlKey: true, deltaY: 200 });
  assert.equal(h.reveal(), 1);
  const nested = new h.PreviewElement();
  nested.scrollHeight = 800; nested.clientHeight = 100; nested.scrollTop = 100; nested.overflowY = "auto";
  h.body.append(nested);
  h.wheel({ deltaY: 200, target: nested }); assert.equal(h.reveal(), 1);
  h.active(false); h.wheel({ deltaY: 200 }); assert.equal(h.reveal(), 1);
  h.active(true);
  h.body.listeners.get("touchstart")({ touches: [{ clientX: 100, clientY: 300 }] });
  h.body.listeners.get("touchmove")({ touches: [{ clientX: 100, clientY: 260 }], target: h.body });
  assert.equal(h.reveal(), .5);
  h.body.listeners.get("touchmove")({ touches: [{ clientX: 200, clientY: 250 }], target: h.body });
  assert.equal(h.reveal(), .5);
  h.body.scrollTop = 800;
  assert.equal(h.reveal(), .5, "恢复滚动位置不应改变工具行展开比例");
  h.controller.dispose();
});


function newChatBranchHarness() {
  const reads = [], label = { textContent: "" }, attributes = new Map();
  const badge = { hidden: false, title: "", querySelector: () => label, setAttribute: (name, value) => attributes.set(name, value) };
  let now = 1000;
  const context = vm.createContext({ nativeConnectionVersion: 1,
    AbortController, Date: class extends Date { static now() { return now; } },
    creationBranchRead: null, creationBranchSnapshot: null,
    session: { device: { id: "branch-device", createdAtMs: 1 }, runtime: { revision: 1 } },
    creating: true, creationProject: "alpha", selectionToken: "selection-alpha",
    $: selector => selector === "#new-chat-branch" ? badge : null,
    privateInputScope: value => JSON.stringify([value.device.id, value.device.createdAtMs]),
    api: (path, payload, _id, signal) => {
      const response = deferred();
      reads.push({ path, payload, signal, response });
      return response.promise;
    },
  });
  vm.runInContext(sessionFiles.slice(sessionFiles.indexOf("export function workspaceBranchLabel("),
    sessionFiles.indexOf("export function createWorkspaceBranch(")).replace(/^export /gm, "")
    + "\n" + (sourceSection("function resetNe") + "\n" + sourceSection("function refreshNewC", "function sel")), context);
  return { context, reads, badge, label, attributes, advance: ms => { now += ms; } };
}


test("新建页切换项目或授权时不显示旧请求的分支，查询只携带项目身份", async () => {
  const h = newChatBranchHarness();
  const first = h.context.refreshNewChatBranch();
  assert.equal(h.label.textContent, "读取分支…");
  h.context.creationProject = "beta"; h.context.selectionToken = "selection-beta";
  const second = h.context.refreshNewChatBranch();
  assert.equal(h.reads[0].signal.aborted, true);
  h.reads[0].response.resolve({ ok: true, git: { branch: "old-alpha", detachedHead: null } });
  await first;
  assert.equal(h.label.textContent, "读取分支…");
  h.reads[1].response.resolve({ ok: true, git: { branch: "feature/界面优化", detachedHead: null } });
  await second;
  assert.equal(h.label.textContent, "feature/界面优化");
  assert.equal(h.badge.title, "当前分支：feature/界面优化");
  assert.equal(h.attributes.get("aria-label"), h.badge.title);
  assert.equal(h.reads.every(read => read.path === "/api/workspace/context"), true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.reads[1].payload)), { projectId: "beta" });

  h.advance(15000);
  const previousAuthorization = h.context.refreshNewChatBranch();
  h.context.session.device.createdAtMs = 2;
  const newAuthorization = h.context.refreshNewChatBranch();
  h.reads[2].response.resolve({ ok: true, git: { branch: "old-authorization", detachedHead: null } });
  await previousAuthorization;
  assert.equal(h.label.textContent, "读取分支…");
  h.reads[3].response.resolve({ ok: true, git: { branch: "main", detachedHead: null } });
  await newAuthorization;
  assert.equal(h.label.textContent, "main");
});


test("分支随现有轮询刷新，未选项目、读取失败和重新打开不沿用错误状态", async () => {
  const h = newChatBranchHarness();
  const first = h.context.refreshNewChatBranch();
  h.context.refreshNewChatBranch();
  assert.equal(h.reads.length, 1, "并发渲染应共享当前读取");
  h.reads[0].response.resolve({ ok: true, git: { branch: "main", detachedHead: null } });
  await first;
  h.context.refreshNewChatBranch();
  assert.equal(h.reads.length, 1, "15 秒内重复渲染不重复启动 Git");
  h.advance(15000);
  const updated = h.context.refreshNewChatBranch();
  h.reads[1].response.resolve({ ok: true, git: { branch: "release/next", detachedHead: null } });
  await updated;
  assert.equal(h.label.textContent, "release/next");
  h.context.selectionToken = "reopened-new-chat";
  const reopened = h.context.refreshNewChatBranch();
  h.reads[2].response.reject(new Error("后台暂不可用"));
  await reopened;
  assert.equal(h.label.textContent, "分支不可用", "查询失败不能继续冒充当前分支");
  h.context.creationProject = "";
  h.context.refreshNewChatBranch();
  assert.equal(h.label.textContent, "");
  assert.equal(h.badge.hidden, true, "不在项目中工作时分支标签不占布局");
  assert.equal(h.reads.length, 3);
});


test("路径仅在展示时去掉长路径前缀，分离 HEAD 与无分支状态清楚区分", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1,});
  vm.runInContext(sessionFiles.slice(sessionFiles.indexOf("export function displayWorkspacePath("),
    sessionFiles.indexOf("export function setWorkspaceBranch(")).replace(/^export /gm, ""), context);
  for (const [input, expected] of [
    [String.raw`\\?\E:\workspace\project`, String.raw`E:\workspace\project`],
    ["//?/E:/workspace/project", "E:/workspace/project"],
    [String.raw`\\?\UNC\server\share\project`, String.raw`\\server\share\project`],
    ["/home/workspace/project", "/home/workspace/project"],
    ["E\uf03a\uf05cAppData\uf05cLocal\uf05cnpm-cache", String.raw`E:\AppData\Local\npm-cache`],
    ["C:/项目/中文\uf03a缓存/报告\uf03f.md", "C:/项目/中文:缓存/报告?.md"],
    ["\\\\?\\C:\\项目\\E\uf03a\uf05ccache", String.raw`C:\项目\E:\cache`],
    ["图标\ue000\uf000\uf009\uf020\uf02f\uf8ff", "图标\ue000\uf000\uf009\uf020\uf02f\uf8ff"],
  ]) assert.equal(context.displayWorkspacePath(input), expected);
  assert.equal(context.displayWorkspaceName("\uf022\uf02a\uf03a\uf03c\uf03e\uf03f\uf05c\uf07c"), '"*:<>?\\|');
  assert.equal(context.workspaceBranchLabel({ branch: null, detachedHead: "a".repeat(40) }), "分离 HEAD · aaaaaaaa");
  assert.equal(context.workspaceBranchLabel({ branch: null, detachedHead: null }), "无 Git 分支");
  assert.equal(context.workspaceBranchLabel({ unavailable: true }), "分支不可用");
  assert.equal(context.workspaceBranchLabel(undefined), "", "旧后台没有分支字段时不能伪造分支");
  assert.equal(context.workspaceBranchLabel({ branch: "\nmain" }), "分支不可用");
});


test("harness 文件相对链接沿实际引擎目录解析，并继续拒绝越出读取根目录", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1, contentResponse: null, renderedFile: "" });
  vm.runInContext(sessionFiles.slice(sessionFiles.indexOf("const parentPath ="), sessionFiles.indexOf("const revisionValid ="))
    + "\n" + sessionFiles.slice(sessionFiles.indexOf("  function resolveDocumentReference("),
      sessionFiles.indexOf("  function renderContent(")), context);
  for (const root of ["C:/Users/fixture/.codex", "//wsl.localhost/Fixture/home/user/.claude", "/home/user/.agents"]) {
    context.contentResponse = { root, path: "skills/example/SKILL.md" };
    assert.equal(context.resolveDocumentReference("references/example.md"), `${root}/skills/example/references/example.md`);
    assert.equal(context.resolveDocumentReference("../other/SKILL.md"), `${root}/skills/other/SKILL.md`);
    assert.equal(context.resolveDocumentReference("../../../private.txt"), null);
    assert.equal(context.resolveDocumentReference(String.raw`C:\Users\fixture\.codex\config.toml`),
      "C:/Users/fixture/.codex/config.toml");
  }
  context.contentResponse = { root: "E:/project", path: "docs/readme.md" };
  assert.equal(context.resolveDocumentReference("../src/main.rs"), "E:/project/src/main.rs");
});


test("WSL 映射文件名只在界面还原，展开目录与打开文件仍保留原始路径和目录层级", () => {
  const node = (tag, className = "", text = "") => ({
    tag, className, textContent: text, children: [], dataset: {}, attributes: new Map(), events: new Map(),
    style: { setProperty() {} }, classList: { toggle() {} },
    append(...children) { this.children.push(...children); },
    setAttribute(name, value) { this.attributes.set(name, value); },
    addEventListener(name, callback) { this.events.set(name, callback); },
  });
  const list = node("div"), opened = [];
  const context = vm.createContext({ nativeConnectionVersion: 1,
    node, list, expanded: new Set(), renderedFile: "",
    control: (_label, action, className) => Object.assign(node("button", className), { click: action }),
    fileTwisty: () => node("span"), fileIcon: () => node("span"), fileIconKind: () => "text",
    createWorkspaceRepository: () => null, bytesLabel: size => `${size} B`,
    toggleDirectory: path => opened.push(["directory", path]),
    openFile: path => opened.push(["file", path]),
    getContext: () => ({ threadId: "original-thread" }),
    onFileContextMenu: (event, preview, owner) => opened.push(["menu", preview.path, owner.threadId]),
    embedded: null,
  });
  vm.runInContext(sessionFiles.slice(sessionFiles.indexOf("export function displayWorkspacePath("),
    sessionFiles.indexOf("export function workspaceBranchLabel(")).replace(/^export /gm, "")
    + "\n" + sessionFiles.slice(sessionFiles.indexOf("const parentPath ="), sessionFiles.indexOf("const revisionValid ="))
    + "\n" + sessionFiles.slice(sessionFiles.indexOf("  function renderTreeRow("), sessionFiles.indexOf("  function toggleDirectory("))
    + "\n" + sessionTools.slice(sessionTools.indexOf("  function fileParts("), sessionTools.indexOf("  function setDetailNotice(")), context);

  const rawDirectory = "E\uf03a\uf05cAppData\uf05cLocal\uf05cnpm-cache";
  const readableDirectory = String.raw`E:\AppData\Local\npm-cache`;
  context.renderTreeRow({ name: rawDirectory, path: rawDirectory, kind: "directory" }, 0, false);
  const directoryButton = list.children[0];
  assert.equal(directoryButton.children[2].children[0].textContent, readableDirectory);
  assert.equal(directoryButton.title, readableDirectory);
  assert.equal(directoryButton.dataset.path, rawDirectory);
  assert.equal(directoryButton.attributes.get("aria-level"), "1");
  directoryButton.click();
  assert.deepEqual(opened[0], ["directory", rawDirectory]);
  assert.equal(directoryButton.events.has("contextmenu"), true, "目录节点应支持右键菜单");
  directoryButton.events.get("contextmenu")({});
  assert.deepEqual(opened[1], ["menu", rawDirectory, "original-thread"], "目录右键菜单保留原始路径和来源会话");

  const rawName = "报告\uf05c第一版\uf03f.md", rawPath = `${rawDirectory}/${rawName}`;
  context.renderTreeRow({ name: rawName, path: rawPath, kind: "file", size: 128 }, 1, true);
  const fileButton = list.children[1];
  assert.equal(fileButton.children[2].children[0].textContent, String.raw`报告\第一版?.md`);
  assert.equal(fileButton.children[2].children[1].textContent, readableDirectory);
  assert.equal(fileButton.dataset.path, rawPath);
  assert.equal(fileButton.attributes.get("aria-level"), "2");
  fileButton.click();
  assert.deepEqual(opened[2], ["file", rawPath]);
  fileButton.events.get("contextmenu")({});
  assert.deepEqual(opened[3], ["menu", rawPath, "original-thread"], "右键预览保留原始文件路径和来源会话");

  context.renderTreeRow({ name: "broken.lnk", path: `${rawDirectory}/broken.lnk`, kind: "unsupported" }, 1, true);
  assert.equal(list.children[2].events.has("contextmenu"), false, "不支持条目不挂载右键菜单");

  const parts = context.fileParts({ path: rawPath });
  assert.equal(parts.name, String.raw`报告\第一版?.md`);
  assert.equal(parts.directory, readableDirectory, "显示用的反斜杠不能被重新拆成真实目录");
  const changes = workspaceChangeContract();
  const change = { repository: "tools", path: rawPath, section: "unstaged" };
  assert.equal(changes.displayedPath(change), `tools/${readableDirectory}/报告\\第一版?.md`);
  assert.equal(JSON.parse(changes.detailKey(change))[2], rawPath, "变更详情的身份不能使用显示路径");
});


test("文件树触屏长按 500ms 弹出右键菜单并抑制合成 click 与迟发 contextmenu，滑动取消不误吞正常点击", () => {
  const node = (tag, className = "", text = "") => ({
    tag, className, textContent: text, children: [], dataset: {}, attributes: new Map(), events: new Map(),
    isConnected: true, style: { setProperty() {} }, classList: { toggle() {} },
    append(...children) { this.children.push(...children); },
    setAttribute(name, value) { this.attributes.set(name, value); },
    addEventListener(name, callback) { this.events.set(name, callback); },
  });
  const list = node("div"), opened = [], timers = [], scrollSignals = [];
  let now = 10000;
  const context = vm.createContext({
    nativeConnectionVersion: 1,
    node, list, expanded: new Set(), renderedFile: "",
    listResponse: { root: "E:/repo" }, lastKnownRoot: "E:/repo",
    Date: { now: () => now },
    AbortController,
    window: { addEventListener(name, _cb, options) { if (name === "scroll" && options?.signal) scrollSignals.push(options.signal); } },
    setTimeout: (cb, delay) => { const timer = { cb, delay, cleared: false }; timers.push(timer); return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    control: (_label, action, className) => Object.assign(node("button", className), { click: action }),
    fileTwisty: () => node("span"), fileIcon: () => node("span"), fileIconKind: () => "text",
    createWorkspaceRepository: () => null, bytesLabel: size => `${size} B`,
    toggleDirectory: path => opened.push(["directory", path]),
    openFile: path => opened.push(["file", path]),
    getContext: () => ({ threadId: "mobile-thread" }),
    onFileContextMenu: (event, preview, owner) => opened.push(["menu", preview.path, preview.root, owner.threadId]),
    embedded: null,
  });
  vm.runInContext(sessionFiles.slice(sessionFiles.indexOf("export function displayWorkspacePath("),
    sessionFiles.indexOf("export function workspaceBranchLabel(")).replace(/^export /gm, "")
    + "\n" + sessionFiles.slice(sessionFiles.indexOf("const parentPath ="), sessionFiles.indexOf("const revisionValid ="))
    + "\n" + sessionFiles.slice(sessionFiles.indexOf("  function renderTreeRow("), sessionFiles.indexOf("  function toggleDirectory(")), context);

  context.renderTreeRow({ name: "app.ts", path: "src/app.ts", kind: "file", size: 64 }, 1, false);
  const button = list.children[0];
  // 1) 长按 500ms 触发同款菜单，松手后的合成 click 与迟发 contextmenu 均被抑制。
  button.events.get("pointerdown")({ isPrimary: true, button: 0, pointerType: "touch", pointerId: 1, clientX: 40, clientY: 60 });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 500);
  now += 500;
  timers[0].cb();
  assert.deepEqual(opened, [["menu", "src/app.ts", "E:/repo", "mobile-thread"]]);
  let upPrevented = 0;
  button.events.get("pointerup")({ pointerId: 1, preventDefault() { upPrevented++; } });
  assert.equal(upPrevented, 1);
  let ctxPrevented = 0;
  now += 50;
  button.events.get("contextmenu")({ preventDefault() { ctxPrevented++; }, stopPropagation() {} });
  assert.equal(ctxPrevented, 1, "长按松手后迟发的 contextmenu 不得重复弹出");
  assert.equal(opened.length, 1);
  let clickPrevented = 0;
  button.click({ preventDefault() { clickPrevented++; } });
  assert.equal(clickPrevented, 1, "长按触发菜单后的合成 click 必须被抑制");
  assert.equal(opened.length, 1);

  // 2) 移动超过 10px 取消长按，不弹菜单，且不误吞随后的正常点击。
  now += 2000;
  button.events.get("pointerdown")({ isPrimary: true, button: 0, pointerType: "touch", pointerId: 2, clientX: 40, clientY: 60 });
  button.events.get("pointermove")({ pointerId: 2, clientX: 40, clientY: 80 });
  assert.equal(timers.at(-1).cleared, true);
  assert.equal(scrollSignals.at(-1).aborted, true);
  button.click({});
  assert.deepEqual(opened.at(-1), ["file", "src/app.ts"]);

  // 3) 长按 500ms 期间按钮所在列表进入 inert 惰性态或被移出 DOM，定时器触发时必须中止 scroll 监听且不弹菜单。
  now += 2000;
  button.closest = selector => selector.includes("[inert]") ? {} : null;
  button.events.get("pointerdown")({ isPrimary: true, button: 0, pointerType: "touch", pointerId: 3, clientX: 40, clientY: 60 });
  const inertSignal = scrollSignals.at(-1);
  assert.equal(inertSignal.aborted, false);
  now += 500;
  timers.at(-1).cb();
  assert.equal(inertSignal.aborted, true, "inert 容器内按钮长按到期必须中止 scroll 监听");
  assert.equal(opened.length, 2, "inert 容器内按钮不得弹出菜单");

  now += 2000;
  button.closest = () => null;
  button.events.get("pointerdown")({ isPrimary: true, button: 0, pointerType: "touch", pointerId: 4, clientX: 40, clientY: 60 });
  const pendingSignal = scrollSignals.at(-1);
  assert.equal(pendingSignal.aborted, false);
  button.isConnected = false;
  now += 500;
  timers.at(-1).cb();
  assert.equal(pendingSignal.aborted, true, "按钮移出 DOM 后必须中止 window scroll 捕获监听");
  assert.equal(opened.length, 2, "已离树按钮不得弹出菜单");
});


test("文件树右侧显示各仓库的分支和图标，缺失分支时不使用仓库名兜底", () => {
  const node = (tag, className = "", text = "") => {
    const element = {
      tag, className, textContent: text, children: [], attributes: new Map(),
      append(...children) { this.children.push(...children); },
      setAttribute(name, value) { this.attributes.set(name, value); },
      querySelector(selector) {
        const name = selector.slice(1);
        for (const child of this.children) {
          if (child.className.split(" ").includes(name)) return child;
          const match = child.querySelector(selector);
          if (match) return match;
        }
        return null;
      },
    };
    element.classList = { add: name => { element.className += ` ${name}`; } };
    return element;
  };
  const context = vm.createContext({ nativeConnectionVersion: 1, node });
  vm.runInContext(sessionFiles.slice(sessionFiles.indexOf("export function workspaceBranchLabel("),
    sessionFiles.indexOf("export function createWorkspaceLocation(")).replace(/^export /gm, ""), context);
  for (const [name, branch] of [
    ["core", "pre-production"], ["sc-video-engine", "feature/render"],
    ["仓库-前端", "feature/界面优化"], ["<img src=x>", "<img src=branch>"],
  ]) {
    const badge = context.createWorkspaceRepository({ name, git: { branch, detachedHead: null } });
    assert.equal(badge.querySelector(".workspace-branch-label").textContent, branch);
    assert.equal(badge.querySelector(".workspace-branch-icon").attributes.get("aria-hidden"), "true");
    assert.ok(badge.querySelector(".workspace-branch-icon").innerHTML.includes("<svg"));
    assert.equal(badge.title, `当前分支：${branch}`);
    assert.equal(badge.attributes.get("aria-label"), badge.title);
    assert.equal(badge.hidden, false);
    assert.ok(badge.className.includes("session-files-repository"));
  }
  for (const [git, label] of [
    [undefined, "分支不可用"], [{ unavailable: true }, "分支不可用"],
    [{ branch: null, detachedHead: "a".repeat(40) }, "分离 HEAD · aaaaaaaa"],
    [{ branch: "\nmain" }, "分支不可用"],
  ]) {
    const badge = context.createWorkspaceRepository({ name: "不能冒充当前分支的仓库名", git });
    assert.equal(badge.querySelector(".workspace-branch-label").textContent, label);
    assert.equal(badge.title, label);
    assert.equal(badge.attributes.get("aria-label"), label);
    assert.equal(badge.hidden, false);
  }
  for (const input of [undefined, null, {}, { name: "" }, { name: "core\nmain" }])
    assert.equal(context.createWorkspaceRepository(input), null);
});


test("诊断快照兼容旧APK并接收一万条日志，拒绝超量和超大桥消息", async () => {
  const h = await connectionDiagnosticsHarness();
  await vm.runInContext("support", h.context);
  const events = Array.from({ length: 10000 }, (_, index) => ({
    timeMs: index, source: "web", name: "http.complete",
    fields: { path: "/api/read/history", requestId: `history-${index}`, phase: "complete", status: 200 }
  }));
  const snapshot = (requestId, value) => JSON.stringify({
    type: "diagnostics-snapshot", requestId,
    bundle: { schemaVersion: 1, capturedAtMs: 10000, app: {}, events: value }
  });
  for (const count of [400, 10000]) {
    const operation = h.context.nativeRequest("diagnostics-snapshot");
    await new Promise(resolve => setImmediate(resolve));
    const { requestId } = h.bridgeMessages.at(-1);
    const data = snapshot(requestId, events.slice(0, count));
    if (count === 10000) assert.ok(data.length > 384 * 1024, "大快照不能再被旧桥消息上限丢弃");
    h.bridgeListeners.get("message")({ data });
    const result = await operation;
    assert.equal(result.events.length, count);
    assert.equal(result.events[0].timeMs, 0);
    assert.equal(result.events.at(-1).timeMs, count - 1);
  }
  for (const kind of ["count", "bytes"]) {
    let completed = false;
    const operation = h.context.nativeRequest("diagnostics-snapshot").then(result => {
      completed = true; return result;
    });
    await new Promise(resolve => setImmediate(resolve));
    const { requestId } = h.bridgeMessages.at(-1);
    const data = kind === "count" ? snapshot(requestId, [...events, events[0]])
      : snapshot(requestId, []) + " ".repeat(4 * 1024 * 1024 + 64 * 1024);
    h.bridgeListeners.get("message")({ data });
    await Promise.resolve();
    assert.equal(completed, false, "超限桥消息不能作为成功快照交付");
    h.bridgeListeners.get("message")({ data: snapshot(requestId, []) });
    assert.equal((await operation).events.length, 0);
  }
  assert.equal(h.timers.size, 0);
});


test("连接诊断关联标识只附加到状态探测，保留业务请求和既有查询参数", async () => {
  const h = await connectionDiagnosticsHarness(), origin = h.context.location.origin;
  const options = { method: "GET" };
  const trace = h.context.traceDiagnosticRequest("/api/session?existing=1", options, origin);
  const url = new URL(trace.path, origin);
  const requestId = url.searchParams.get("diag");
  assert.match(requestId, /^http-[A-Za-z0-9_-]+$/);
  assert.equal(url.searchParams.get("existing"), "1");
  trace.response(jsonResponse({ ok: true }));
  trace.finish();
  assert.deepEqual(h.logs.map(event => event.fields.requestId), [requestId, requestId, requestId]);
  assert.equal(h.logs[0].fields.path, "/api/session");
  assert.equal(JSON.stringify(h.logs).includes("existing"), false);
  const action = h.context.traceDiagnosticRequest("/api/action/send", { method: "POST" }, origin);
  assert.equal(action.path, "/api/action/send");
  assert.deepEqual(options, { method: "GET" });
  const browser = await connectionDiagnosticsHarness({ android: false });
  assert.equal(browser.context.traceDiagnosticRequest("/api/session", options, origin).path, "/api/session");
});


test("连接诊断保留关闭码与恢复状态，剔除消息凭证、原始关闭文本和越界字段", async () => {
  const h = await connectionDiagnosticsHarness();
  h.context.recordDiagnostic("socket.closed", {
    path: "/api/events/ws?channel_token=secret", requestId: "ws-test", closeCode: 1006, wasClean: false,
    isTrusted: true, delayMs: 500, backgroundMs: 4 * 60 * 60 * 1000, attempt: 2,
    prompt: "private-message", token: "secret", cookie: "secret", closeReason: "private-server-text",
    reason: "private-server-text"
  });
  assert.deepEqual(h.logs[0].fields, {
    path: "/api/events/ws", requestId: "ws-test", closeCode: 1006, wasClean: false,
    isTrusted: true, delayMs: 500, backgroundMs: 14400000, attempt: 2
  });
  h.context.recordDiagnostic("socket.closed", {
    closeCode: 65536, wasClean: "false", isTrusted: 1, delayMs: 86400001, backgroundMs: -1, attempt: 1.5
  });
  assert.deepEqual(h.logs[1].fields, {});
  h.context.setDiagnosticSink(() => { throw new Error("diagnostic failure"); });
  assert.doesNotThrow(() => h.context.recordDiagnostic("socket.error", { reason: "network-error" }));
});


test("主题日志保留小数光照和固定判断字段，未知文本及非法年龄不会上传", async () => {
  const h = await connectionDiagnosticsHarness();
  h.context.recordDiagnostic("theme.transition", {
    lux: 44.99, previousLux: 10.01, theme: "dark", previousTheme: "light", targetTheme: "dark",
    themeMode: "auto", decision: "applied", reason: "sensor", phase: "after",
    sampleAgeMs: 2100, stableMs: 5000, themeSequence: 1, localHour: 21, timezoneOffsetMinutes: -480,
    lightLux: 5, darkLux: 4, effectiveLightLux: 13.125, themeLuxShift: 8.125,
    supported: true, registered: false, token: "private", message: "private"
  });
  assert.deepEqual(h.logs[0].fields, {
    lux: 44.99, previousLux: 10.01, theme: "dark", previousTheme: "light", targetTheme: "dark",
    themeMode: "auto", decision: "applied", reason: "sensor", phase: "after",
    sampleAgeMs: 2100, stableMs: 5000, themeSequence: 1, localHour: 21, timezoneOffsetMinutes: -480,
    lightLux: 5, darkLux: 4, effectiveLightLux: 13.125, themeLuxShift: 8.125,
    supported: true, registered: false
  });
  h.context.recordDiagnostic("theme.sample", {
    lux: Infinity, previousLux: -1, sampleAgeMs: -1, themeSequence: NaN, localHour: 24,
    timezoneOffsetMinutes: -841, theme: "private", themeMode: "private", phase: "private", reason: "private",
    lightLux: 41, darkLux: -1, effectiveLightLux: -1, themeLuxShift: Infinity
  });
  assert.deepEqual(h.logs[1].fields, {});
});


test("光照桥兼容旧APK，非法诊断年龄不改变原有光照回调", () => {
  const values = [], messages = [], listeners = new Map();
  const context = vm.createContext({ nativeConnectionVersion: 1,
    values, ElvesAndroid: { postMessage: value => messages.push(JSON.parse(value)) },
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: name => listeners.delete(name)
  });
  vm.runInContext(platform.replace(/^export /gm, ""), context);
  vm.runInContext(`
    globalThis.unsubscribe = subscribeAndroidAmbientLight(status => values.push(status));
    globalThis.emit = json => onAmbientLight({ detail: JSON.parse(json) });
  `, context);
  for (const detail of [
    { type: "ambient-light", supported: true, lux: 9.99 },
    { type: "ambient-light", supported: true, lux: 45.125, sampleAgeMs: 90000 },
    { type: "ambient-light", supported: true, lux: 20.5, sampleAgeMs: -1 },
    { type: "ambient-light", supported: false }
  ]) context.emit(JSON.stringify(detail));
  assert.deepEqual(values.map(value => ({ ...value })), [
    { supported: true, lux: 9.99, sampleAgeMs: null },
    { supported: true, lux: 45.125, sampleAgeMs: 90000 },
    { supported: true, lux: 20.5, sampleAgeMs: null },
    { supported: false, lux: null, sampleAgeMs: null }
  ]);
  assert.ok(values.every(Object.isFrozen));
  context.emit(JSON.stringify({ type: "ambient-light", supported: true, lux: -1 }));
  assert.equal(values.length, 4);
  context.unsubscribe();
  assert.equal(listeners.size, 0);
  assert.deepEqual(messages.map(value => value.type), ["ambient-light-subscribe", "ambient-light-unsubscribe"]);
});


test("主题切换保留前后真实光照及年龄，延迟采证不会提前应用下一次切换", async () => {
  const h = await themeDiagnosticsHarness();
  h.sensor(60.25);
  h.advance(2000); h.sensor(8.5);
  assert.equal(h.appearance.theme, "light");
  assert.equal([...h.timers.values()].filter(timer => !timer.interval).length, 0);
  h.advance(4999); h.context.applyAutomaticAppearance(true);
  assert.equal(h.appearance.theme, "light");
  h.advance(1); h.context.applyAutomaticAppearance(true);
  assert.equal(h.appearance.theme, "dark");
  const before = h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "before");
  assert.deepEqual(before.map(event => event.fields.lux), [60.25, 8.5]);
  const after = h.logs.find(event => event.name === "theme.transition" && event.fields.phase === "after").fields;
  assert.deepEqual({ ...after }, {
    theme: "dark", themeMode: "auto", themeSequence: 1, supported: true, lux: 8.5, previousLux: 60.25,
    sampleAgeMs: 5000, localHour: 21, timezoneOffsetMinutes: -480, visible: true,
    lightLux: 10, darkLux: 9, effectiveLightLux: 10, themeLuxShift: 0,
    previousTheme: "light", targetTheme: "dark", reason: "timer", phase: "after"
  });
  h.advance(2000); h.sensor(12.25); h.runAfter(2000);
  h.advance(3000); h.sensor(60.125); h.runAfter(5000);
  h.advance(5000); h.runAfter(10000);
  const samples = h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "after");
  assert.deepEqual(samples.map(event => event.fields.lux), [12.25, 60.125, 60.125]);
  assert.deepEqual(samples.map(event => event.fields.durationMs), [2000, 5000, 10000]);
  assert.deepEqual(samples.map(event => event.fields.sampleAgeMs), [0, 0, 5000]);
  assert.equal(h.appearance.theme, "dark", "诊断回调不能推进已满 5 秒的切换候选");
  h.context.applyAutomaticAppearance(true);
  assert.equal(h.appearance.theme, "light", "原有业务触发仍可应用稳定候选");
  h.windowListeners.get("pagehide")();
  assert.equal([...h.timers.values()].filter(timer => !timer.interval).length, 0);
});


test("自动主题使用21:00至次日08:00夜间范围，默认9/10lux滞回并保留候选取消规则", async () => {
  const h = await themeDiagnosticsHarness();
  for (const hour of [7, 8, 19, 20, 21, 22]) {
    h.hour(hour);
    for (const lux of [null, 0, 9, 9.01, 9.99, 10, 35, 100]) {
      h.context.ambientLightStatus = { supported: lux !== null, lux };
      for (const current of ["light", "dark"]) {
        const expected = hour >= 8 && hour < 21 ? "light"
          : lux === null || lux <= 9 ? "dark" : lux >= 10 ? "light" : current;
        assert.equal(h.context.automaticAppearanceTheme(undefined, current), expected);
      }
    }
  }
  h.hour(20); h.sensor(0); h.advance(5000); h.sensor(0);
  assert.equal(h.appearance.theme, "light", "21:00 前即使光线为 0 lux 也不得切深色");
  h.hour(21); h.sensor(5); h.advance(3000); h.sensor(50);
  assert.equal(h.appearance.theme, "light");
  assert.equal(h.logs.find(event => event.fields.decision === "cancelled").fields.durationMs, 3000);
  const browser = await themeDiagnosticsHarness({ android: false, systemDark: false });
  browser.hour(21); browser.sensor(0); browser.advance(5000); browser.context.applyAutomaticAppearance(true);
  assert.equal(browser.appearance.theme, "light", "PC 与独立 Harness 在系统为浅色时不得按夜间时间或光线切深色");
  browser.hour(12); browser.setSystemDark(true);
  assert.equal(browser.appearance.theme, "dark", "PC 与独立 Harness 系统切换深色时应即时跟随，不等待 5 秒且不受白天时间限制");
  browser.hour(22); browser.setSystemDark(false);
  assert.equal(browser.appearance.theme, "light", "PC 与独立 Harness 系统切回浅色时应即时恢复浅色");
  assert.equal(browser.logs.length, 0);
  assert.equal([...browser.timers.values()].filter(timer => !timer.interval).length, 0);
});


test("自定义光照阈值按所选数值切回浅色，修改后重新累计五秒稳定时间", async () => {
  const h = await themeDiagnosticsHarness();
  for (const threshold of [5, 10, 25, 35, 40]) {
    h.appearance.automaticThemeLightLux = threshold;
    const darkLux = Math.min(10, threshold - 1);
    for (const [lux, current, expected] of [
      [darkLux, "light", "dark"], [darkLux + .01, "light", "light"],
      [threshold - .01, "dark", "dark"], [threshold - .01, "light", "light"],
      [threshold, "dark", "light"], [threshold + .01, "dark", "light"],
    ]) {
      h.context.ambientLightStatus = { supported: true, lux };
      assert.equal(h.context.automaticAppearanceTheme(undefined, current), expected, `${threshold} lux/${lux} lux`);
    }
  }
  h.appearance.theme = "dark"; h.appearance.automaticThemeLightLux = 35;
  h.sensor(37); h.advance(4000);
  assert.equal(h.context.setAutomaticThemeLightLux(40), true);
  h.advance(5000); h.context.applyAutomaticAppearance(true);
  assert.equal(h.appearance.theme, "dark", "升高阈值后原有切亮候选必须失效");
  assert.equal(h.context.setAutomaticThemeLightLux(35), true);
  h.advance(4999); h.context.applyAutomaticAppearance(true);
  assert.equal(h.appearance.theme, "dark");
  h.advance(1); h.context.applyAutomaticAppearance(true);
  assert.equal(h.appearance.theme, "light");
  for (const invalid of [4, 41, 35.5, NaN, "40", null]) {
    assert.equal(h.context.setAutomaticThemeLightLux(invalid), false);
    assert.equal(h.appearance.automaticThemeLightLux, 35);
  }
});


function enterAutomaticDarkTheme(h, beforeLux = 0, afterLux = 8) {
  h.appearance.automaticThemeLightLux = 5;
  h.sensor(beforeLux); h.advance(5000); h.sensor(beforeLux);
  assert.equal(h.appearance.theme, "dark");
  h.advance(1000); h.sensor(afterLux);
  h.advance(2001); h.sensor(afterLux);
}


test("自动主题从第一次切换补偿0到8lux偏移，环境继续变亮仍按原五秒切回浅色", async () => {
  const h = await themeDiagnosticsHarness();
  enterAutomaticDarkTheme(h);
  for (let sample = 0; sample < 40; sample++) {
    h.advance(2000); h.sensor(8);
  }
  const applied = h.logs.filter(event => event.name === "theme.decision" && event.fields.decision === "applied");
  assert.deepEqual(applied.map(event => event.fields.theme), ["dark"]);
  assert.equal(h.appearance.theme, "dark");
  assert.equal(h.appearance.automaticThemeLightLux, 5, "补偿不能改写用户保存的浅色阈值");
  const calibration = h.logs.filter(event => event.name === "theme.calibration");
  assert.equal(calibration.length, 1, "稳定读数不重复校准或刷日志");
  assert.equal(calibration[0].fields.previousLux, 0);
  assert.equal(calibration[0].fields.themeLuxShift, 8);
  assert.equal(calibration[0].fields.effectiveLightLux, 13);
  h.sensor(12.99); h.advance(6000); h.sensor(12.99);
  assert.equal(h.appearance.theme, "dark");
  h.sensor(13);
  h.advance(4999); h.sensor(13);
  assert.equal(h.appearance.theme, "dark");
  h.advance(1); h.sensor(13);
  assert.equal(h.appearance.theme, "light");
});


test("自动主题偏移按变化量计算，正负及零偏移都保留原阈值间隔", async () => {
  for (const [before, after, expectedShift] of [[4, 12, 8], [4, 0, -4], [0, 0, 0]]) {
    const h = await themeDiagnosticsHarness();
    enterAutomaticDarkTheme(h, before, after);
    assert.equal(h.appearance.theme, "dark");
    assert.equal(h.logs.find(event => event.name === "theme.calibration").fields.themeLuxShift, expectedShift);
    const target = 5 + expectedShift;
    h.sensor(target - .01); h.advance(6000); h.sensor(target - .01);
    assert.equal(h.appearance.theme, "dark");
    h.sensor(target); h.advance(5000); h.sensor(target);
    assert.equal(h.appearance.theme, "light");
  }
});


test("自动主题校准排除切换前缓存，三秒后环境变化不再归为界面偏移，手动和白天可重置", async () => {
  const cached = await themeDiagnosticsHarness();
  cached.appearance.automaticThemeLightLux = 5;
  cached.sensor(0); cached.advance(5000); cached.sensor(0);
  cached.advance(1000); cached.sensor(8, 6000);
  assert.equal(cached.logs.filter(event => event.name === "theme.calibration").length, 0);
  cached.advance(500); cached.sensor(8);
  assert.equal(cached.logs.find(event => event.name === "theme.calibration").fields.themeLuxShift, 8);
  cached.advance(2000); cached.sensor(9);
  assert.equal(cached.logs.filter(event => event.name === "theme.calibration").length, 1);
  for (const action of ["manual", "threshold", "daytime"]) {
    const h = await themeDiagnosticsHarness();
    enterAutomaticDarkTheme(h);
    if (action === "manual") h.context.setAppearanceThemeMode("manual", { theme: "light" });
    else if (action === "threshold") {
      h.context.setAutomaticThemeLightLux(6);
      h.sensor(8); h.advance(5000); h.sensor(8);
    } else {
      h.hour(8);
      h.context.applyAutomaticAppearance(true, { immediate: true });
    }
    assert.equal(h.appearance.theme, "light", action);
    assert.equal(h.logs.at(-1).fields.themeLuxShift, 0, action);
  }
});


test("自动主题支持深色切浅色白屏压低双向补偿，读数归零仍可切深色且单次偏移受20lux上限保护", async () => {
  const h = await themeDiagnosticsHarness();
  h.appearance.theme = "dark";
  h.appearance.automaticThemeLightLux = 12;
  h.sensor(13.97); h.advance(5000); h.sensor(13.97);
  assert.equal(h.appearance.theme, "light", "深色下 13.97 lux 满 5 秒应切到浅色");
  // 模拟屏下白屏过扣：切浅色 2 秒后读数从 13.97 压低至 3.74（非零）
  h.advance(2000); h.sensor(3.74);
  const lightCalibration = h.logs.filter(event => event.name === "theme.calibration").at(-1);
  assert.ok(lightCalibration, "切浅色后的白屏压低应记录 theme.calibration");
  assert.equal(Number(lightCalibration.fields.themeLuxShift.toFixed(2)), -10.23);
  for (let sample = 0; sample < 6; sample++) {
    h.advance(2000); h.sensor(3.51);
  }
  assert.equal(h.appearance.theme, "light", "补回 10.23 lux 压低量后 3.51 -> 13.74 > 10，不得在灯光下反弹回深色");
  // 真正关灯读数跌至 0（饱和截断）时不能继续加回压低量，须在 5 秒后切回深色
  h.advance(2000); h.sensor(0);
  h.advance(4999); h.sensor(0);
  assert.equal(h.appearance.theme, "light");
  h.advance(1); h.sensor(0);
  assert.equal(h.appearance.theme, "dark", "读数归零时必须允许切回深色");

  // 验证切深色后手移开/开灯引起的大幅上升（如 4.89 -> 35.12）受 20 lux 上限约束
  const capped = await themeDiagnosticsHarness();
  capped.appearance.automaticThemeLightLux = 12;
  capped.sensor(4.89); capped.advance(5000); capped.sensor(4.89);
  assert.equal(capped.appearance.theme, "dark");
  capped.advance(1000); capped.sensor(35.12);
  const darkCalibration = capped.logs.filter(event => event.name === "theme.calibration").at(-1);
  assert.equal(darkCalibration.fields.themeLuxShift, 20, "正向偏移上限应收敛为 20 lux");
  assert.equal(darkCalibration.fields.effectiveLightLux, 32, "35.12 应大于 12 + 20，不应锁死深色");
  capped.advance(5000); capped.sensor(35.12);
  assert.equal(capped.appearance.theme, "light");
});


test("Android 主容器主题变更通过 system-bars 桥接同步状态栏与导航栏背景色并去重", () => {
  const posted = [];
  const context = vm.createContext({
    ElvesAndroid: { postMessage: message => { posted.push(JSON.parse(message)); } }
  });
  context.globalThis = context;
  vm.runInContext(platform.replace(/^export /gm, ""), context);
  assert.equal(context.syncAndroidSystemBars("#222222"), true);
  assert.equal(context.syncAndroidSystemBars("#222222"), true, "同色重复调用应去重不重复发桥消息");
  assert.equal(context.syncAndroidSystemBars("#FFFFFF"), true);
  assert.equal(context.syncAndroidSystemBars("rgb(0,0,0)"), false, "非法色值不得发往原生");
  assert.deepEqual(posted, [
    { type: "system-bars", background: "#222222" },
    { type: "system-bars", background: "#ffffff" },
  ]);
  const desktopContext = vm.createContext({});
  desktopContext.globalThis = desktopContext;
  vm.runInContext(platform.replace(/^export /gm, ""), desktopContext);
  assert.equal(desktopContext.syncAndroidSystemBars("#222222"), false, "非 Android 容器不得发送 system-bars");
});


test("光照滑块仅在自动主题下显示，5至40可保存并在切换模式后保留", async () => {
  const h = await themeDiagnosticsHarness(), disk = storage();
  const element = (tag, className = "", textContent = "") => ({
    tag, className, textContent, children: [], attributes: new Map(), properties: new Map(),
    append(...children) { this.children.push(...children); },
    setAttribute(name, value) { this.attributes.set(name, value); },
    style: { values: new Map(), setProperty(name, value) { this.values.set(name, value); } },
  });
  Object.assign(h.context, {
    element, localStorage: disk, matchMedia: () => ({ matches: false }),
    applyAppearance: save => { if (save) disk.setItem("elves-web-appearance", JSON.stringify(h.appearance)); },
  });
  h.appearance.themeMode = "manual";
  const host = element("div");
  const sync = h.context.mountAutomaticThemeLightSetting(host);
  h.context.syncAppearanceThemeControls = sync;
  const input = host.children[0].children[1].children[0];
  const output = host.children[0].children[1].children[1];
  const hint = host.children[1];
  assert.equal(host.hidden, true);
  assert.equal(input.disabled, true);
  assert.equal(input.min, "5"); assert.equal(input.max, "40"); assert.equal(input.step, "1");
  assert.equal(output.attributes.get("for"), input.id);
  h.context.setAppearanceThemeMode("auto");
  assert.equal(host.hidden, false); assert.equal(input.disabled, false);
  assert.equal(input.value, "10"); assert.equal(output.textContent, "10 lux");
  assert.equal(input.style.values.get("--range-fill"), `${5 / 35 * 100}%`);
  assert.equal(hint.textContent, "光线达到此数值后切换为浅色，当前 -- lux");
  for (const [lux, displayed] of [[26.544523, "26.54"], [79.308532, "79.31"], [0, "0"], [null, "--"]]) {
    h.sensor(lux);
    assert.equal(hint.textContent, `光线达到此数值后切换为浅色，当前 ${displayed} lux`);
    assert.equal(input.value, "10", "实时光照不能覆盖设置的切换阈值");
  }
  for (const value of [5, 40]) {
    input.value = String(value); input.oninput();
    assert.equal(output.textContent, `${value} lux`);
    assert.equal(h.context.readAppearance().automaticThemeLightLux, value);
    assert.equal(input.style.values.get("--range-fill"), value === 5 ? "0%" : "100%");
  }
  h.context.setAppearanceThemeMode("manual");
  assert.equal(host.hidden, true); assert.equal(input.disabled, true);
  assert.equal(h.context.readAppearance().automaticThemeLightLux, 40);
  h.context.setAppearanceThemeMode("auto");
  assert.equal(input.value, "40");
  Object.assign(h.appearance, h.context.defaultAppearance());
  sync();
  assert.equal(input.value, "10");

  // 非 Android 端（PC 与独立 Harness 网页）：不挂载且始终隐藏光照阈值设置，外观标题为“主题模式”。
  const pc = await themeDiagnosticsHarness({ android: false, systemDark: true });
  const pcHost = element("div");
  pcHost.replaceChildren = () => { pcHost.children.length = 0; };
  const pcSync = pc.context.mountAutomaticThemeLightSetting(pcHost);
  pc.context.syncAppearanceThemeControls = pcSync;
  assert.equal(pcHost.hidden, true);
  assert.equal(pcHost.children.length, 0);
  pc.context.setAppearanceThemeMode("auto");
  assert.equal(pcHost.hidden, true, "非 Android 切换自动主题模式后也不应显示光照阈值");
  assert.equal(pcHost.children.length, 0);
  assert.equal(pc.appearance.theme, "dark", "非 Android 切换自动主题模式时应按系统颜色立即生效");
  pc.setSystemDark(false);
  assert.equal(pc.appearance.theme, "light");
  pc.context.setAppearanceThemeMode("manual", { theme: "dark" });
  pc.setSystemDark(false);
  assert.equal(pc.appearance.theme, "dark", "手动深色模式不应受系统颜色变化覆盖");

  const appearanceDialogSource = remoteSource.moduleText("features/appearance/dialog.js");
  assert.match(appearanceDialogSource, /<span id="appearance-theme-label">主题模式<\/span>/);
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(
      ".appearance-card > .appearance-field:has(+#appearance-auto-light-setting[hidden])",
      "border-bottom",
      "0",
      { media: null },
    )
      && sheet.hasDeclaration(
        ".appearance-card > .appearance-field:has(+#appearance-auto-light-setting[hidden])",
        "min-height",
        /^calc\(var\(--settings-control-height,\s*36px\)\s*\+\s*24px\)$/,
        { media: null },
      ),
  );
});


test("主题诊断限制前序采样数量，缓存及旧APK缺少的采样时间不会伪装成新读数", async () => {
  const h = await themeDiagnosticsHarness();
  for (let index = 0; index < 12; index++) { h.sensor(60 + index, 90_000); h.advance(1000); }
  h.context.setAppearanceThemeMode("manual");
  const samples = h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "before");
  assert.equal(samples.length, 8);
  assert.equal(samples[0].fields.sampleAgeMs, 98_000);
  const transitions = h.logs.filter(event => event.name === "theme.transition");
  assert.deepEqual(transitions.map(event => event.fields.themeMode), ["auto", "manual"]);
  h.advance(31_000); h.context.setAppearanceThemeMode("auto");
  const latest = h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "before").at(-1);
  assert.equal(latest.fields.sampleAgeMs, 122_000);
  assert.equal(h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "before").length, 9);
  h.sensor(80, null);
  assert.equal(h.logs.filter(event => event.name === "theme.ambient").at(-1).fields.sampleAgeMs, undefined);
});


test("前后台日志保留后台时长及网络事件来源，online值仍反映当前浏览器状态", async () => {
  const h = await connectionDiagnosticsHarness();
  h.context.configureAndroidDiagnostics({ getSession: () => null, upload: async () => {} });
  h.context.document.hidden = true;
  h.documentListeners.get("visibilitychange")({ isTrusted: true });
  h.advance(14400000);
  h.context.document.hidden = false;
  h.documentListeners.get("visibilitychange")({ isTrusted: true });
  h.windowListeners.get("offline")({ isTrusted: true });
  const events = h.logs.filter(event => event.name === "page.lifecycle");
  assert.equal(events[1].fields.backgroundMs, 14400000);
  assert.equal(events[1].fields.isTrusted, true);
  assert.deepEqual(events[2].fields, { reason: "offline", visible: true, online: true, isTrusted: true });
});


test("WebSocket异常关闭及重试记录同一握手标识，诊断不修改原有500毫秒退避", async () => {
  const h = await connectionDiagnosticsHarness(), sockets = [];
  class Socket {
    constructor(url) { this.url = new URL(url); this.listeners = new Map(); sockets.push(this); }
    addEventListener(type, callback) { this.listeners.set(type, callback); }
    close() { this.closed = true; }
  }
  h.context.WebSocket = Socket;
  h.load(channels);
  const stream = h.context.createChannelEventStream();
  let errors = 0;
  stream.onerror = () => { errors++; };
  await Promise.resolve();
  const socket = sockets[0], requestId = socket.url.searchParams.get("diag");
  assert.match(requestId, /^ws-[A-Za-z0-9_-]+$/);
  socket.onopen();
  assert.equal(stream.readyState, 1);
  const logsBeforeMessage = h.logs.length;
  socket.onmessage({ data: JSON.stringify({ method: "remote/heartbeat" }) });
  assert.equal(h.logs.length, logsBeforeMessage, "每条消息及心跳不刷诊断日志");
  socket.onerror();
  socket.listeners.get("close")({ code: 1006, wasClean: false, reason: "private text" });
  assert.equal(errors, 1);
  assert.equal(stream.readyState, 0);
  const close = h.logs.find(event => event.name === "socket.closed");
  assert.equal(close.fields.requestId, requestId);
  assert.equal(close.fields.closeCode, 1006);
  assert.equal(close.fields.wasClean, false);
  assert.equal(JSON.stringify(h.logs).includes("private text"), false);
  assert.equal(h.logs.find(event => event.name === "socket.retry").fields.delayMs, 500);
  const retry = [...h.timers.values()].find(timer => !timer.interval && timer.delay === 500);
  assert.ok(retry);
  h.advance(500); retry.callback();
  assert.equal(sockets.length, 2);
  assert.notEqual(sockets[1].url.searchParams.get("diag"), requestId);
  stream.close();
});


test("SharedWorker转交日志不算作心跳，也不推迟原有失联降级", async () => {
  const h = await connectionDiagnosticsHarness();
  let worker, fallbacks = 0;
  h.context.SharedWorker = class {
    constructor() {
      worker = this;
      this.port = { postMessage() {}, start() {}, close() {} };
    }
  };
  h.context.observeChannelConfiguration = () => () => {};
  h.context.createChannelEventStream = () => {
    fallbacks++;
    return { readyState: 0, close() {} };
  };
  h.load(eventsClient);
  const stream = h.context.createRemoteEventStream();
  worker.port.onmessage({ data: { type: "ready" } });
  for (let tick = 1; tick <= 18; tick++) {
    h.advance(5000);
    worker.port.onmessage({ data: {
      type: "diagnostic", event: { name: "socket.retry", fields: { requestId: "ws-test", delayMs: 500 } }
    } });
    const watcher = [...h.timers.entries()].find(([, timer]) => timer.delay === 5000);
    assert.ok(watcher);
    h.timers.delete(watcher[0]); watcher[1].callback();
  }
  assert.equal(fallbacks, 1);
  assert.equal(stream.transport, "fallback");
  assert.ok(h.logs.some(event => event.name === "worker.timeout" && event.fields.reason === "worker-response-timeout"));
  stream.close();
});


test("Claude 目标回执只确认原生命令受理，不提前改写目标或正文", async () => {
  const h = goalControlHarness(), before = JSON.stringify(h.context.thread);
  h.context.respond = (_path, _payload, receiptId) => ({ requestId: receiptId, state: "completed",
    result: { ok: true, backend: "claude", threadId: "main",
      nativeCommand: { id: "native-clear", name: "goal", state: "pending" }, goal: null } });
  await h.context.changeGoalState("delete", h.context.thread.goal);
  assert.equal(JSON.stringify(h.context.thread), before, "受理不能冒充已经清除原生目标");
  assert.equal(h.pending(), null);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.notices, [], "已受理不另发回执通知");
});


test("Claude 新目标已受理后读取失败不恢复发送锁，也不提前展示目标正文", async () => {
  const notices = [], cleared = [];
  const context = vm.createContext({ nativeConnectionVersion: 1, session: { device: { id: "device" } },
    selectedId: "claude-fixture", thread: { id: "claude-fixture", goal: null },
    selectionToken: "selection", pending: { id: "receipt" },
    goalComposerAction: () => true, validRelatedThreadId: id => id === "claude-fixture",
    draftKey: () => "claude-fixture", clearSubmittedDraft: (...value) => cleared.push(value),
    goalComposerRecoveries: new Map(), persistGoalComposerRecoveries() {},
    savePending: value => { context.pending = value; },
    reloadThread: async () => { throw new Error("暂时离线"); }, loadSidebar: async () => {},
    notice: value => notices.push(value), updateComposer() {},
  });
  vm.runInContext(sourceSection("async function applyGoalComposerReceipt(", "async function manuallyResolveGoalComposer("), context);
  const result = await context.applyGoalComposerReceipt({ id: "receipt", deviceId: "device",
    action: "setGoal", selectionToken: "selection", payload: { threadId: "claude-fixture", goalMode: true } },
    { state: "completed", result: { ok: true, backend: "claude", threadId: "claude-fixture",
      nativeCommand: { id: "native-goal", name: "goal", state: "pending" } } });
  assert.equal(result, "succeeded");
  assert.equal(context.pending, null);
  assert.equal(context.thread.goal, null);
  assert.equal(cleared.length, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /状态读取失败：暂时离线/);
});


test("Claude 原生命令能力按实例目录读取，压缩回执未知也不强制排队普通消息", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1, thread: { id: "claude-fixture", backend: "claude",
    instanceId: "claude:wsl:test", capabilities: { goalComposer: true, compact: true, queue: true } },
    selectedId: "claude-fixture", modelsScope: "claude:wsl:test",
    modelDefaults: { nativeCapabilities: { goal: true, compact: false } },
    currentCompaction: () => ({ state: "unknown" }) });
  assert.equal(context.claudeCommandSupported("goal"), true);
  assert.equal(context.claudeCommandSupported("compact"), false, "新目录明确不支持时不借用历史能力");
  context.modelsScope = "codex";
  assert.equal(context.claudeCommandSupported("compact"), true, "其他实例目录不能覆盖此会话");
  vm.runInContext(sourceSection("function compactionQueueSendReason(", "function persistCompactions("), context);
  assert.equal(context.compactionQueueSendReason(), "");
  assert.equal(context.compactionInProgress({ state: "pending", acknowledged: true }), false);
  assert.equal(context.compactionInProgress({ state: "running" }), true);
  context.thread.capabilities.queue = false;
  assert.equal(context.claudeCommandSupported("goal"), false, "旧 print 会话不能借用目录能力开放控制入口");
});


test("目标暂停、开始、删除提交准确目标，保留计数、预算和会话消息", async () => {
  const { context, calls } = goalControlHarness();
  for (const [operation, status] of [["pause", "paused"], ["resume", "active"]]) {
    await context.changeGoalState(operation, context.thread.goal);
    assert.equal(context.thread.goal.status, status);
    assert.equal(context.thread.goal.tokensUsed, 1200);
    assert.equal(context.thread.goal.tokenBudget, 8000);
    assert.equal(context.thread.goal.createdAt, 100);
  }
  await context.changeGoalState("delete", context.thread.goal);
  assert.equal(context.thread.goal, null);
  assert.deepEqual(context.thread.messages, ["保留原会话消息"]);
  assert.deepEqual(calls.map(call => call.payload.operation), ["pause", "resume", "delete"]);
  assert.ok(calls.every(call => call.path === "/api/action/updateGoal"
    && call.payload.threadId === "main" && call.payload.expectedCreatedAt === 100));
});
