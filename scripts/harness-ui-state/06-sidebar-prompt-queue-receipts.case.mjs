import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createSidebarPreferenceStore } from "../../assets/harness/recovery-store.js";
import { sessionStatusPresentation } from "../../assets/harness/session-status.js";
import {
  deferred,
  jsonResponse,
  markdownRendererSource,
  nodeVm,
  remoteSource,
  sessionFiles,
  settle,
  sourceSection,
  storage,
  vm,
} from "./shared-core.mjs";
import {
  independentPromptOptimizationHarness,
  installSentMessageDisplayHarness,
  lifecycle,
  loadSidebarStateSources,
  messageImageRefreshHarness,
  queueReloadHarness,
  queuedReceiptHarness,
  recentSidebarHarness,
  sidebarPreferenceSource,
  transportClient,
} from "./shared-harnesses.mjs";

test("动作HTTP错误保留明确未提交证据和原文，网关错误不能被当作明确拒绝", async () => {
  for (const result of [
    { ok: false, message: "  额度限制原文\n时间和换行保留  ", notSent: true },
    { ok: false, message: "  额度限制原文\n时间和换行保留  ", notSent: true, outcomeUnknown: true },
    { ok: false, message: "  额度限制原文\n时间和换行保留  " },
  ]) {
    const h = transportClient(() => jsonResponse(result, 503));
    await assert.rejects(h.context.api("/api/action/send", { threadId: "owned", prompt: "测试" }, "once"),
      error => error.message === result.message && (error.notSubmitted === true) === (result.notSent === true && result.outcomeUnknown !== true));
    assert.equal(h.calls.length, 1);
  }
});


function client(disk, extra = {}) {
  const context = {
    session: { device: { id: "device-a", createdAtMs: 1 }, readOnly: false },
    sidebar: { preferences: { mode: "list" } },
    sidebarFilters: { mode: null, chats: null, projects: null, pinned: null },
    sidebarPreferenceScope: null,
    sidebarPreferenceStore: createSidebarPreferenceStore({ storage: disk }), sharedServer: disk,
    privateInputScope: value => value?.device
      ? JSON.stringify([value.device.id, value.device.createdAtMs]) : null,
    rendered: [], notices: [], bridgeCalls: 0, connected: true,
    mutate: () => { context.bridgeCalls++; throw new Error("CDP 与 CLI 均不可用"); },
    notice: message => context.notices.push(message),
    renderSidebar: () => context.rendered.push(context.sidebarFilters.mode),
    ...extra,
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sidebarPreferenceSource, context);
  return context;
}


test("侧栏视图通过共享设置保存并刷新恢复，不调用会话引擎", () => {
  const disk = storage(), current = client(disk);
  current.changeSidebarView("project");
  assert.equal(current.sidebarFilters.mode, "project");
  assert.equal(current.bridgeCalls, 0);
  const reopened = client(disk);
  reopened.restoreSidebarPreferences();
  assert.equal(reopened.sidebarFilters.mode, "project");
  assert.equal(reopened.bridgeCalls, 0);
});


test("只读授权不能改写所有客户端共用的侧栏视图", async () => {
  const current = client(storage());
  current.session.readOnly = true;
  await current.changeSidebarView("project");
  await current.changeSidebarView("list");
  assert.equal(current.sidebarFilters.mode, null);
  assert.equal(current.bridgeCalls, 0);
  assert.equal(current.notices.length, 2);
});


test("快速切换以最后一次共享选择为准，不再依赖本地存储", () => {
  const current = client(storage());
  for (const mode of ["project", "list", "project"]) current.changeSidebarView(mode);
  current.sidebar.preferences.mode = "list";
  current.restoreSidebarPreferences();
  assert.equal(current.sidebarFilters.mode, "project");
  assert.equal(current.sharedSettingsState.settings.sidebar.mode, "project");
  assert.equal(current.sidebarPreferenceStore.read('["device-a",1]').mode, undefined);
  assert.equal(current.bridgeCalls, 0);
});


test("共享设置保存失败保留已确认值并明确提示，不只在本页生效", async () => {
  const disk = storage();
  disk.setItem = () => { throw Object.assign(new Error("quota"), { name: "QuotaExceededError" }); };
  const current = client(disk, { sharedSaveError: "共享设置保存失败" });
  await current.changeSidebarView("project");
  assert.equal(current.sidebarFilters.mode, null);
  assert.equal(current.notices.length, 1);
  assert.match(current.notices[0], /共享设置保存失败/);
  assert.equal(current.bridgeCalls, 0);
});


test("同一 Harness的不同设备授权共用侧栏偏好", () => {
  const current = client(storage());
  current.changeSidebarView("project");
  current.session = { device: { id: "device-b", createdAtMs: 1 } };
  current.restoreSidebarPreferences();
  assert.equal(current.sidebarFilters.mode, "project");
  current.changeSidebarView("list");
  current.session = { device: { id: "device-a", createdAtMs: 1 } };
  current.restoreSidebarPreferences();
  assert.equal(current.sidebarFilters.mode, "list");
});


test("最近置顶分组开关在可写时共享，只读与离线不产生本地覆盖", async () => {
  const disk = storage(), current = client(disk);
  current.restoreSidebarPreferences();
  assert.equal(current.sidebarFilters.showPinned, false);
  await current.setRecentPinnedVisible(true);
  assert.equal(current.sidebarFilters.showPinned, true);
  const reopened = client(disk); reopened.restoreSidebarPreferences();
  assert.equal(reopened.sidebarFilters.showPinned, true);
  reopened.session = { device: { id: "device-b", createdAtMs: 1 } };
  reopened.restoreSidebarPreferences();
  assert.equal(reopened.sidebarFilters.showPinned, true);
  reopened.session.readOnly = true;
  await reopened.setRecentPinnedVisible(false);
  assert.equal(reopened.sidebarFilters.showPinned, true);
  reopened.session.readOnly = false; reopened.connected = false;
  await reopened.setRecentPinnedVisible(false);
  assert.equal(reopened.sidebarFilters.showPinned, true);
  assert.equal(current.bridgeCalls + reopened.bridgeCalls, 0);
  assert.equal(current.notices.length, 0);
});


test("当前主会话的回复用三点气泡、审批用文本加勾，处理后恢复图标且不切换会话", () => {
  const h = recentSidebarHarness();
  h.context.selectedId = h.regular.id;
  h.context.thread = { ...h.regular, requests: [{ id: "question", method: "remote/requestUserInputAsync" }] };
  h.context.renderSidebar();
  const row = () => h.root.querySelectorAll(".thread-row").find(node => node.dataset.threadId === h.regular.id);
  assert.equal(row().querySelector(".thread-state").classList.contains("waiting"), true);
  assert.equal(row().querySelector(".thread-state").classList.contains("unread"), false);
  assert.equal(row().querySelector(".thread-state").dataset.icon, "chatMore");
  assert.equal(row().querySelector(".thread-state").title, "等待你的回复");
  assert.equal(row().querySelector(".thread-state").getAttribute("aria-hidden"), null);
  assert.match(row().querySelector(".thread-link").title, /等待你的回复$/);
  for (const [requests, label, icon] of [
    [[{ method: "item/commandExecution/requestApproval" }], "等待你的审批", "textCheck"],
    [[{ method: "item/tool/requestUserInput" }, { method: "item/fileChange/requestApproval" }], "等待你的回复或审批", "textCheck"],
    [[{ method: "mcpServer/elicitation/request" }], "等待你的回复或审批", "chatMore"],
  ]) {
    h.context.thread.requests = requests;
    h.context.renderSidebar();
    const state = row().querySelector(".thread-state");
    assert.equal(state.dataset.icon, icon);
    assert.equal(state.title, label);
    assert.equal(state.getAttribute("aria-label"), label);
  }
  h.context.thread.requests = [];
  h.context.renderSidebar();
  assert.equal(row().querySelector(".thread-state"), null);
  assert.equal(h.context.selectedId, h.regular.id);
  assert.deepEqual(h.selected, []);
});


// 选中会话的行状态以侧栏条目为准：thread.priority 只是上一次读取会话详情时的快照（Codex 会话详情带它，Claude 没有）。
function selectedRowStates(h, id) {
  return h.root.querySelectorAll(".thread-row").filter(node => node.dataset.threadId === id)
    .map(row => row.querySelector(".thread-state")?.className.split(/\s+/).find(name => ["active", "unread", "waiting", "error"].includes(name)) || "none");
}


test("主列表占用锁优先于审批和未读，详情确认释放后所有重复行恢复且旧目录失效", () => {
  const h = recentSidebarHarness();
  loadSidebarStateSources(h);
  h.context.sidebarVersion = 10;
  h.context.selectedId = h.unread.id;
  h.context.thread = { id: h.unread.id, requests: [{ method: "item/tool/requestUserInput" }] };
  assert.equal(h.context.applySidebarThreadOwnership({ id: h.unread.id, externalWriter: true }), true);
  h.context.renderSidebar();
  const rows = () => h.root.querySelectorAll(".thread-row").filter(node => node.dataset.threadId === h.unread.id);
  for (const row of rows()) {
    assert.equal(row.querySelector(".thread-state").dataset.icon, "sessionLock");
    assert.match(row.querySelector(".thread-link").title, /当前仅可查看/);
  }
  assert.equal(h.context.sidebarVersion, 11);
  assert.equal(h.context.applySidebarThreadOwnership({ id: h.unread.id, externalWriter: null }), false);
  assert.equal(h.unread.externalWriter, true, "未知不能充当确认释放");
  assert.equal(h.context.applySidebarThreadOwnership({ id: h.unread.id, externalWriter: false }), true);
  h.context.renderSidebar();
  assert.equal(h.context.sidebarVersion, 12);
  for (const row of rows()) assert.equal(row.querySelector(".thread-state").dataset.icon, "chatMore");
  h.context.thread.requests = [];
  h.context.renderSidebar();
  for (const row of rows()) assert.equal(row.querySelector(".thread-state").classList.contains("unread"), true);
  assert.equal(h.unread.hasUnreadTurn, true);
  assert.deepEqual(h.selected, []);
});


test("从其他会话点进未读会话：已读回执成功后选中会话的蓝点立即消失，不被会话详情里旧的 priority 留住", () => {
  const h = recentSidebarHarness();
  loadSidebarStateSources(h);
  const target = h.unread;
  // 进入目标会话时读取到的详情仍带着当时的 priority（未读），之后侧栏条目才被已读回执清除。
  h.context.selectedId = target.id;
  h.context.thread = { id: target.id, hasUnreadTurn: true, requests: [],
    priority: { attentionState: "unread", active: false, eligible: true } };
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, target.id).filter(state => state !== "unread"), [], "提交已读前仍显示蓝点");
  assert.ok(selectedRowStates(h, target.id).length > 0);
  h.context.markSidebarThreadReadLocally(target.id);
  h.context.thread.hasUnreadTurn = false;
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, target.id).filter(state => state !== "none"), [],
    "已读回执成功后，选中会话不能再显示蓝点；以前要切换到别的会话才会消失");
  // 切换到其他会话后同样没有蓝点（旧行为：此时才消失）。
  h.context.selectedId = h.regular.id; h.context.thread = { id: h.regular.id, requests: [] };
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, target.id).filter(state => state !== "none"), []);
});


test("当前会话执行时留在原会话：完成后不残留旧的执行圈，已读确认后也不残留蓝点", () => {
  const h = recentSidebarHarness();
  loadSidebarStateSources(h);
  const id = h.running.id;
  // 执行期间读取到的会话详情：priority 是执行中的旧快照，之后只靠事件更新侧栏条目。
  h.context.selectedId = id;
  h.context.thread = { id, requests: [], status: { type: "active" },
    priority: { attentionState: "active", active: true, eligible: true } };
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, id).filter(state => state !== "active"), [], "执行中显示执行圈");
  // 真实协议顺序：先 readState 变为未读，再 idle，最后 turn/completed；正在查看且跟随底部，所以 unread=false。
  h.context.applySidebarThreadReadState(id, { firstUnread: { type: "turn", turnId: "turn-1" }, revision: "r1" });
  h.context.applySidebarThreadOutcome(id, { id: "turn-1", status: "completed" }, { unread: false });
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, id).filter(state => state === "active"), [],
    "完成后选中会话不能还停在执行圈，不能等会话详情重新读取才恢复");
  // 已读确认成功后：蓝点消失，即使此时会话详情里还是读取时的旧快照。
  h.context.markSidebarThreadReadLocally(id);
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, id).filter(state => state !== "none"), [], "已读确认后没有蓝点也没有执行圈");
});


test("选中会话读取详情后收到新一轮开始事件，行上立即显示执行圈，不等待下一次读取", () => {
  const h = recentSidebarHarness();
  loadSidebarStateSources(h);
  const id = h.regular.id;
  h.context.selectedId = id;
  h.context.thread = { id, requests: [], priority: { attentionState: "idle", active: false, eligible: true } };
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, id), ["none", "none"].slice(0, selectedRowStates(h, id).length));
  h.context.applySidebarThreadStarted(id, { id: "turn-2", status: { type: "active" } });
  h.context.renderSidebar();
  assert.ok(selectedRowStates(h, id).length > 0);
  assert.deepEqual(selectedRowStates(h, id).filter(state => state !== "active"), []);
});


test("异常会话使用 warning 图标并保持危险红色，不被通用 muted 规则覆盖", async () => {
  const h = recentSidebarHarness();
  h.regular.lastTurnOutcome = { status: "failed", kind: "failed" };
  h.context.renderSidebar();
  const row = h.root.querySelectorAll(".thread-row").find(node => node.dataset.threadId === h.regular.id);
  const state = row.querySelector(".thread-state");
  assert.equal(state.classList.contains("error"), true);
  assert.equal(state.dataset.icon, "warning");
  assert.equal(state.title, "执行失败");
  // 通过结构化 rule.order 校验级联顺序，免疫多文件拆分与 @layer 包裹。
  const sheet = loadHarnessCss();
  const mutedRules = sheet.findRules(".thread-row > .ui-icon", { media: null });
  const errorRules = sheet
    .findRules(".thread-row > .thread-state.error", { media: null })
    .filter(rule => rule.declarations.some(decl => decl.prop === "color" && decl.value === "var(--danger)"));
  assert.ok(mutedRules.length > 0 && errorRules.length > 0);
  assert.ok(errorRules.at(-1).order > mutedRules.at(-1).order, "错误色覆盖必须位于通用 muted 规则之后");
});


test("完成会话的侧栏状态互斥，不同时显示执行圈和未读蓝点", () => {
  const h = recentSidebarHarness();
  h.unread.priority = { attentionState: "unread", active: true };
  h.unread.hasUnreadTurn = true;
  h.context.renderSidebar();
  const row = h.root.querySelectorAll(".thread-row").find(node => node.dataset.threadId === h.unread.id);
  const state = row.querySelector(".thread-state");
  assert.equal(row.querySelector(".thread-state").classList.contains("active"), true, "执行态优先于旧未读快照");
  assert.equal(state.classList.contains("unread"), false, "同一节点不得叠加 active 和 unread");
  assert.equal(state.dataset.icon, "sessionActive", "执行态统一使用方案 B 星轨彗星图标");
  assert.equal(state.title, "正在运行");
});


test("执行中状态统一采用方案 B 星轨彗星图标、主题状态色与三处入口样式契约", async () => {
  assert.deepEqual(sessionStatusPresentation({ running: true }), {
    state: "active",
    label: "正在运行",
    icon: "sessionActive",
  });
  const [iconsJs, sessionMenuJs, composerJs] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/icons.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/session-menu.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/session-composer.js", import.meta.url), "utf8"),
  ]);
  const sheet = loadHarnessCss();
  assert.match(iconsJs, /sessionActive:\s*'[^']*session-active-track[^']*session-active-rotor[^']*pathLength="100"[^']*session-active-halo/);
  const activeStatusProperty = sheet.getProperties("--session-status-active")[0];
  assert.ok(activeStatusProperty);
  assert.equal(activeStatusProperty.declarations.get("syntax"), '"<color>"');
  assert.equal(activeStatusProperty.declarations.get("inherits"), "true");
  assert.equal(activeStatusProperty.declarations.get("initial-value"), "#0078d4");
  const themeTransitionProps = (sheet.getDeclarationValue("html.theme-transition", "transition-property", { media: null }) || "")
    .split(",")
    .map(item => item.trim());
  for (const token of ["--session-status-active", "--session-status-scheduled", "--session-status-background"]) {
    assert.ok(themeTransitionProps.includes(token), `html.theme-transition 应包含 ${token}`);
  }
  const mutedRules = sheet.findRules(".thread-row > .ui-icon", { media: null });
  const activeRules = sheet
    .findRules(".thread-row > .thread-state.active", { media: null })
    .filter(rule => rule.declarations.some(decl => decl.prop === "color" && decl.value === "var(--session-status-active)"));
  assert.ok(mutedRules.length > 0 && activeRules.length > 0);
  assert.ok(activeRules.at(-1).order > mutedRules.at(-1).order, "执行中星轨彗星主色覆盖必须位于通用 muted 规则之后");
  assert.ok(sheet.hasDeclaration(".workspace-reader-tab-icon.active", "color", "var(--session-status-active)", { media: null }));
  assert.ok(
    sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "display", "inline-flex", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "width", "14px", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "height", "14px", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "border", "0", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "border-radius", "0", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "animation", "none", { media: null }),
  );
  assert.equal(sheet.hasAnyDeclaration(".workspace-reader-tab-icon.spinner > svg", "display", "none"), false);
  assert.ok(sheet.hasDeclaration(".session-related-menu-state.active", "color", "var(--session-status-active)", { media: null }));
  for (const selector of [
    ".thread-state.active .session-active-rotor",
    ".workspace-reader-tab-icon.active .session-active-rotor",
  ]) {
    assert.ok(
      sheet.hasDeclaration(selector, "animation", "session-active-orbit 1.4s linear infinite", {
        media: "(prefers-reduced-motion: reduce)",
        important: true,
      }),
    );
  }
  assert.doesNotMatch(sessionMenuJs, /mark\.classList\.add\("spinner",\s*"session-related-menu-running"\)/);
  assert.match(composerJs, /const indicator = sendLoading \? icon\("sessionActive"\) : icon\(sendIconKind\);/);
  assert.match(composerJs, /if \(sendLoading\) indicator\.classList\.add\("send-sending-icon"\);/);
  assert.ok(
    sheet.hasDeclaration(".send-button > .send-sending-icon", "width", "16px", { media: null })
      && sheet.hasDeclaration(".send-button > .send-sending-icon", "height", "16px", { media: null })
      && sheet.hasDeclaration(".send-button > .send-sending-icon", "color", "var(--primary-text)", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".send-button > .send-sending-icon .session-active-track", "stroke", "var(--primary-text)", { media: null })
      && sheet.hasDeclaration(".send-button > .send-sending-icon .session-active-track", "stroke-opacity", /^(?:0)?\.24$/, { media: null }),
  );
});


test("会话内容过程图标升级（星轨进行中、方案 A 无框终态微符、运行态微动效与回底流体三点）契约", async () => {
  const [iconsJs, itemsJs, toolInfoJs, mediaJs, activityStateJs, itemPresJs] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/icons.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/items.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/tool-info.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/media.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/activity-state.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/item-presentation.js", import.meta.url), "utf8"),
  ]);
  const sheet = loadHarnessCss();

  // 1. icons.js 注册全部新增与升级 SVG 图标
  for (const name of ["toolModules", "skillCard", "toolDone", "toolFailed", "toolInterrupted", "toolUnknown"]) {
    assert.match(iconsJs, new RegExp(`\\b${name}:\\s*'`), `ui/icons.js 必须注册 ${name}`);
  }
  assert.match(iconsJs, /thinking-bulb-core[\s\S]*thinking-bulb-spark/);
  assert.match(iconsJs, /skill-card-glow[\s\S]*skill-card-star/);
  assert.match(iconsJs, /compaction-arrow-top[\s\S]*compaction-mid-bar[\s\S]*compaction-arrow-bottom/);
  assert.match(iconsJs, /terminal-cursor/);
  assert.match(iconsJs, /globe-meridian/);
  assert.match(iconsJs, /search-lens-glint/);

  // 2. 正文渲染模块接入新图标（展开明细与看图进行中用 sessionActive，终态方案 A 无框矢量，通用工具 toolModules，技能使用与读取统一 skillCard）
  assert.match(itemsJs, /const stateIcon = active \? "sessionActive" : failed \? "toolFailed" : interrupted \? "toolInterrupted" : unknown \? "toolUnknown" : "toolDone";/);
  assert.match(toolInfoJs, /visual = icon\("skillCard"\);/);
  assert.match(itemPresJs, /case "Skill": return \{ icon: "skillCard"/);
  assert.match(mediaJs, /state\.visual\.className = running \? "image-view-icon is-active" : "image-view-icon";/);
  assert.match(mediaJs, /running \? icon\("sessionActive"\)\.innerHTML/);
  assert.match(activityStateJs, /tools\.length \? "toolModules"/);
  assert.match(itemPresJs, /icon:\s*"toolModules"/);

  // 3. 样式表动效与静态收敛契约（含回底优化 A 流体弹性波浪三点与方案 J 双层技能卡 J1 星辉柔呼吸）
  assert.ok(
    sheet.hasDeclaration(".scroll-working-dots", "display", "flex", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots", "align-items", "center", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots", "gap", "3.5px", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots", "color", /^var\(--text-secondary,\s*var\(--muted\)\)$/, { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".scroll-working-dots > span", "width", "3.5px", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots > span", "height", "3.5px", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots > span", "border-radius", "50%", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots > span", "background", "currentColor", { media: null })
      && sheet.hasDeclaration(
        ".scroll-working-dots > span",
        "animation",
        /^scroll-working-dot 1\.32s cubic-bezier\((?:0)?\.36,\s*(?:0)?\.07,\s*(?:0)?\.19,\s*(?:0)?\.97\) infinite$/,
        { media: null },
      ),
  );
  assert.ok(sheet.hasDeclaration(".tool-state.is-active", "color", "var(--session-status-active)", { media: null }));
  assert.ok(sheet.hasDeclaration(".tool-state.is-failed", "color", /^var\(--danger-text,\s*var\(--danger\)\)$/, { media: null }));
  for (const selector of [".thinking-bulb-core", ".thinking-bulb-spark", ".search-lens-glint", ".skill-card-glow"]) {
    assert.ok(sheet.hasDeclaration(selector, "opacity", "0", { media: null }));
  }
  const skillGlowSel = ":is(.command-group.running, .tool-item.running, .skill-read-item.running) .skill-card-glow";
  const skillStarSel = ":is(.command-group.running, .tool-item.running, .skill-read-item.running) .skill-card-star";
  assert.ok(sheet.hasDeclaration(skillGlowSel, "animation", "skill-card-glow 1.75s ease-in-out infinite", { media: null }));
  assert.ok(sheet.hasDeclaration(skillStarSel, "animation", "skill-card-star 1.75s ease-in-out infinite", { media: null }));
  assert.ok(
    sheet.hasDeclaration(skillGlowSel, "animation", "none", { media: "(prefers-reduced-motion: reduce)" })
      && sheet.hasDeclaration(skillGlowSel, "opacity", /^(?:0)?\.28$/, { media: "(prefers-reduced-motion: reduce)" }),
  );
  assert.ok(sheet.hasDeclaration(".context-compaction[role=status] .compaction-arrow-top", "animation", /^compaction-converge-top\b/, { media: null }));
  assert.ok(sheet.hasDeclaration(".subagent-item.running > .subagent-icon > svg", "animation", "thread-spin 6s linear infinite", { media: null }));
  assert.equal(sheet.findRules(".subagent-item.running > .subagent-icon::after").length, 0);
  assert.equal(sheet.getKeyframes(/subagent-live-ping/).length, 0);
  assert.equal(sheet.hasAnyDeclaration(null, "animation", /subagent-live-ping/), false);
  assert.equal(sheet.hasAnyDeclaration(null, "animation-name", /subagent-live-ping/), false);
});


test("技能读取行（renderSkillReadItem）读取中与终态共用 skillCard 且流式刷新复用图标节点", async () => {
  const [iconsSrc, toolInfoSrc, itemPresSrc] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/icons.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/tool-info.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/item-presentation.js", import.meta.url), "utf8"),
  ]);
  const stripEsm = src => src.replace(/^import[\s\S]*?;\s*$/gm, "").replace(/^export /gm, "");
  const makeEl = tag => {
    const el = {
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      attrs: new Map(),
      childNodes: [],
      textContent: "",
      innerHTML: "",
      classList: {
        add(...names) {
          const set = new Set(String(el.className || "").split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          el.className = [...set].join(" ");
        },
        contains(name) {
          return String(el.className || "").split(/\s+/).includes(name);
        }
      },
      setAttribute(k, v) { el.attrs.set(k, String(v)); },
      getAttribute(k) { return el.attrs.get(k) ?? null; },
      replaceChildren(...nodes) {
        el.childNodes = nodes;
        el.firstChild = nodes[0] ?? null;
        el.lastChild = nodes.at(-1) ?? null;
      },
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        return el.childNodes.find(child => cls && child.classList?.contains(cls)) || null;
      }
    };
    return el;
  };
  const element = (tag, className = "", text = "") => {
    const node = makeEl(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const ctx = rawVm.createContext({ element, URL, document: { createElement: makeEl } });
  vm.runInContext([
    stripEsm(iconsSrc),
    stripEsm(toolInfoSrc),
    stripEsm(itemPresSrc),
  ].join("\n"), ctx);

  assert.deepEqual(
    { ...ctx.claudeToolPresentation({ tool: "Skill", arguments: { skill: "fai-ops" } }) },
    { icon: "skillCard", description: "使用技能 · fai-ops" }
  );

  const runningNode = ctx.renderSkillReadItem({ status: "inProgress" }, null, { name: "fai-ops" });
  assert.equal(runningNode.classList.contains("running"), true);
  const iconEl = runningNode.firstChild;
  assert.equal(iconEl.dataset.icon, "skillCard");
  assert.match(iconEl.innerHTML, /skill-card-glow/);
  assert.match(iconEl.innerHTML, /skill-card-star/);
  assert.equal(runningNode.lastChild.textContent, "正在读取 fai-ops 技能");

  const stillRunningNode = ctx.renderSkillReadItem({ status: "running" }, runningNode, { name: "fai-ops" });
  assert.equal(stillRunningNode, runningNode);
  assert.equal(stillRunningNode.firstChild, iconEl, "流式刷新须复用同一图标节点以防重置 J1 呼吸动画");

  const doneNode = ctx.renderSkillReadItem({ status: "completed", exitCode: 0 }, runningNode, { name: "fai-ops" });
  assert.equal(doneNode.classList.contains("running"), false);
  assert.equal(doneNode.firstChild, iconEl, "读取完成后继续沿用同一 skillCard 节点自然回归静态");
  assert.equal(doneNode.lastChild.textContent, "已读取 fai-ops 技能");
});


test("主壳与工作区在 overflow:clip 下必须锁定单行网格高度与 min-height:0，防止撑破视口顶出输入框与设置按钮", () => {
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(".remote-shell", "display", "grid", { media: null })
      && sheet.hasDeclaration(".remote-shell", "grid-template-rows", /^minmax\(0,\s*1fr\)$/, { media: null })
      && sheet.hasDeclaration(".remote-shell", "height", "100dvh", { media: null }),
    ".remote-shell 必须声明 grid-template-rows:minmax(0,1fr) 约束主导航与工作区行高",
  );
  assert.ok(
    sheet.hasDeclaration(".remote-shell > .workspace", "height", "100%", { media: null })
      && sheet.hasDeclaration(".remote-shell > .workspace", "min-height", "0", { media: null }),
    ".remote-shell>.workspace 必须声明 min-height:0 防止 overflow:clip 退化为内容最小高度",
  );
  // 使用 getDeclarationValues 保留同名属性回退链（overflow: hidden -> overflow: clip）并校验生效顺序。
  const workspaceOverflows = sheet.getDeclarationValues(".workspace", "overflow", { media: null });
  const hiddenIndex = workspaceOverflows.indexOf("hidden");
  const clipIndex = workspaceOverflows.lastIndexOf("clip");
  assert.ok(
    sheet.hasDeclaration(".workspace", "display", "grid", { media: null })
      && sheet.hasDeclaration(".workspace", "grid-template-rows", /^minmax\(0,\s*1fr\)$/, { media: null })
      && sheet.hasDeclaration(".workspace", "height", "100dvh", { media: null })
      && sheet.hasDeclaration(".workspace", "min-height", "0", { media: null })
      && hiddenIndex >= 0
      && clipIndex > hiddenIndex,
    ".workspace 在启用 overflow:clip 时必须同时锁定 grid-template-rows:minmax(0,1fr) 与 min-height:0",
  );
});


test("会话列表定时时钟位于未读之后，保留更高状态并随摘要清除", () => {
  const h = recentSidebarHarness(), item = h.regular;
  item.scheduledMessageSummary = { count: 2, nextSendAtMs: Date.now() + 60_000 };
  const state = () => {
    h.context.renderSidebar();
    return h.root.querySelectorAll(".thread-row")
      .find(row => row.dataset.threadId === item.id).querySelector(".thread-state");
  };
  assert.equal(state().dataset.icon, "clock");
  assert.equal(state().classList.contains("scheduled"), true);
  assert.equal(state().classList.contains("unread"), false);
  assert.match(state().title, /^待定时发送 2 条，最近：/);
  assert.equal(h.ids(h.section("优先事项")).includes(item.id), false, "定时不会自动提升到优先事项");
  item.hasUnreadTurn = true;
  assert.equal(state().classList.contains("unread"), true, "未读覆盖定时");
  item.lastTurnOutcome = { status: "failed" };
  assert.equal(state().classList.contains("error"), true);
  item.priority = { attentionState: "active", active: true };
  assert.equal(state().classList.contains("active"), true);
  item.requests = [{ method: "item/tool/requestUserInput" }];
  assert.equal(state().dataset.icon, "chatMore");
  item.requests = []; item.priority = { attentionState: "idle", active: false };
  item.lastTurnOutcome = null; item.hasUnreadTurn = false;
  item.scheduledMessageSummary = { count: 1, nextSendAtMs: Date.now() + 60_000 };
  assert.match(state().title, /^待定时发送 · /);
  h.context.sidebar.recentPriorityIds.push(item.id);
  h.context.sidebar.recentPriorityClearableIds = [item.id];
  state();
  assert.ok(h.node("clear-recent-priority"), "时钟不阻止清除服务已确认空闲且已读的会话");
  for (const summary of [null, { count: 0, nextSendAtMs: null }, { count: 1, nextSendAtMs: null }]) {
    item.scheduledMessageSummary = summary;
    assert.equal(state(), null, "取消、取回、到期或缺少可靠摘要时不残留时钟");
  }
  item.scheduledAtMs = Date.now() + 60_000;
  assert.equal(state(), null, "未提交的草稿时间不能作为定时状态");
});


test("任意会话的定时变化均刷新列表，只有当前会话补读定时消息正文", () => {
  let refreshes = 0;
  const reloads = [], context = nodeVm.createContext({
    selectedId: "current", handleRemoteChannelEvent: () => false,
    sessionMenu: null,
    scheduleSidebarRefresh: () => refreshes++,
    reloadScheduledMessages: id => reloads.push(id)
  });
  nodeVm.runInContext(sourceSection("function receive(event) {\n  if (handleRemoteChannelEvent(event))"), context);
  for (const reason of ["created", "updated", "withdrawn", "canceled", "sending", "triggered", "failed"]) {
    context.receive({ method: "remote/scheduledMessagesChanged", params: { threadId: "other", reason } });
  }
  assert.equal(refreshes, 7);
  assert.deepEqual(reloads, []);
  context.receive({ method: "remote/scheduledMessagesChanged", params: { threadId: "current", reason: "created" } });
  assert.equal(refreshes, 8);
  assert.deepEqual(reloads, ["current"]);
});


test("完成事件先清除旧运行态，迟到的同轮 started 不得复活会话", () => {
  const item = { id: "thread", status: { type: "active" }, hasUnreadTurn: false,
    priority: { active: true, attentionState: "active" } };
  const context = nodeVm.createContext({
    sidebar: { recent: [item], pinnedThreads: [], projects: [] }
  });
  nodeVm.runInContext([
    sourceSection("function forEachSidebarThread(", "function normalizeTurnOutcome("),
    sourceSection("function normalizeTurnOutcome(", "function applySidebarThreadOutcome("),
    sourceSection("function applySidebarThreadOutcome(", "function applySidebarThreadStarted("),
    sourceSection("function applySidebarThreadStarted(", "function applySidebarThreadReadState("),
    sourceSection("function applySidebarThreadReadState(", "function applySidebarThreadTitle("),
    sourceSection("function sidebarAttentionState(")
  ].join("\n"), context);
  assert.equal(context.applySidebarThreadOutcome("thread",
    { id: "turn", status: "completed" }, { unread: true }), true);
  assert.equal(item.priority.active, false);
  assert.equal(item.priority.attentionState, "unread");
  assert.equal(context.sidebarAttentionState(item), "unread");
  assert.equal(context.applySidebarThreadStarted("thread",
    { id: "turn", status: { type: "active" } }), false);
  assert.equal(item.priority.active, false);
  assert.equal(item.lastTurnOutcome.status, "completed");
  assert.equal(context.applySidebarThreadReadState("thread",
    { firstUnread: null, revision: "read" }), true);
  assert.equal(item.hasUnreadTurn, false);
  assert.equal(context.sidebarAttentionState(item), "idle");
});


test("最近会话更名优先事项，双滑杆固定为最后一个操作，清除已读位于其左侧", async () => {
  const h = recentSidebarHarness();
  assert.equal(h.sections()[0].label, "优先事项");
  assert.equal(h.sections().some(section => section.label === "优先级"), false);
  assert.equal(h.node("recent-priority-options").children[0].dataset.icon, "slidersHorizontal");
  h.context.sidebar.recent[0].priority = { attentionState: "idle", active: false };
  h.context.sidebar.recentPriorityClearableIds = ["running"];
  h.context.mutate = async (action, payload) => {
    assert.equal(action, "clearRecentPriority");
    assert.deepEqual(Array.from(payload.threadIds), ["running"]);
    return { ok: true, removed: 1 };
  };
  h.context.loadSidebar = async (_cursor, options) => {
    assert.equal(options.fresh, true);
    h.context.sidebar.recentPriorityIds = ["pinned-unread"];
    h.context.sidebar.recentPriorityClearableIds = [];
  };
  h.context.renderSidebar();
  assert.deepEqual(h.section("优先事项").heading.querySelector(".priority-section-actions").children.map(node => node.id),
    ["clear-recent-priority", "recent-priority-options"]);
  await h.node("clear-recent-priority").onclick();
  assert.equal(h.node("clear-recent-priority"), null);
  assert.equal(h.section("优先事项").heading.querySelector(".priority-section-actions").children.at(-1).id,
    "recent-priority-options");
  assert.equal(h.context.selectedId, "running");
  assert.deepEqual(h.selected, []);
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(".priority-section-actions", "flex", "0 0 auto", { media: null })
      && sheet.hasDeclaration(".priority-section-actions", "margin-left", "auto", { media: null }),
  );
});


test("另一端冷启动保留已读优先事项，同步清除后不因本地已读恢复或旧目录重新加入", async () => {
  const desktop = recentSidebarHarness(), mobile = recentSidebarHarness();
  desktop.running.priority = { attentionState: "idle", active: false };
  desktop.running.hasUnreadTurn = false;
  const server = structuredClone(desktop.context.sidebar);
  server.recentPriorityClearableIds = [desktop.running.id];
  const apply = (client, snapshot) => {
    client.context.sidebar = structuredClone(snapshot);
    client.context.renderSidebar();
  };
  apply(desktop, server);
  mobile.context.session.device.id = "mobile";
  // Android 共用网页资源；冷启动可先读取只展示的缓存，再接受服务名单。
  vm.runInContext(sourceSection("function sidebarSnapshot(", "function clearReadViews("), mobile.context);
  apply(mobile, mobile.context.sidebarSnapshot(server));
  assert.deepEqual(mobile.ids(mobile.section("优先事项")), ["running", "pinned-unread"]);
  assert.equal(mobile.node("clear-recent-priority"), null, "展示缓存不能触发共享写操作");
  apply(mobile, server);
  mobile.context.session.readOnly = true;
  mobile.context.renderSidebar();
  assert.equal(mobile.node("clear-recent-priority").disabled, true);
  let sent = 0;
  mobile.context.mutate = async () => ++sent;
  await mobile.node("clear-recent-priority").onclick();
  assert.equal(sent, 0);

  let finish;
  desktop.context.mutate = () => new Promise(resolve => { finish = resolve; });
  desktop.context.loadSidebar = async () => apply(desktop, server);
  const pending = desktop.node("clear-recent-priority").onclick();
  assert.equal(desktop.node("clear-recent-priority").disabled, true);
  assert.ok(desktop.ids(desktop.section("优先事项")).includes("running"), "确认前不乐观移除");
  server.recentPriorityIds = ["pinned-unread"];
  server.recentPriorityClearableIds = [];
  finish({ ok: true, removed: 1 });
  await pending;
  apply(mobile, server);
  assert.deepEqual(mobile.ids(mobile.section("优先事项")), ["pinned-unread"]);
  assert.deepEqual(desktop.ids(desktop.section("优先事项")), ["pinned-unread"]);
  assert.ok(mobile.ids(mobile.section("今天")).includes("running"));
  assert.deepEqual(desktop.selected, []);
});


test("置顶选项开启后在优先事项下方列出会话，日期分组去重且刷新保持同一菜单", () => {
  const h = recentSidebarHarness();
  assert.equal(h.section("置顶"), undefined);
  h.node("recent-priority-options").onclick();
  const popup = h.context.activePopup;
  h.node("recent-priority-options").menuOptions[0].action();
  assert.deepEqual(h.sections().slice(0, 2).map(section => section.label), ["优先事项", "置顶"]);
  assert.deepEqual(h.ids(h.section("置顶")), ["pinned", "pinned-unread"]);
  assert.ok(h.ids(h.section("优先事项")).includes("pinned-unread"), "保留未读置顶会话的原有优先显示");
  assert.equal(h.ids(h.section("今天")).includes("pinned"), false);
  assert.equal(h.node("recent-priority-options").menuOptions[0].selected, true);
  assert.equal(h.context.activePopup, popup);
  assert.equal(popup.trigger, h.node("recent-priority-options"));
  assert.equal(h.renders.length, 1);
  assert.equal(h.context.sidebarFilters.showPinned, true);
  h.node("recent-priority-options").menuOptions[0].action();
  assert.equal(h.section("置顶"), undefined);
  assert.ok(h.ids(h.section("今天")).includes("pinned"));
  assert.equal(h.context.sidebar.pinnedThreads.length, 2, "显隐不修改真实置顶会话");
  assert.deepEqual(h.selected, []);
});


test("最近置顶分组遵循实例与搜索筛选，取消置顶后同步移回日期分组", () => {
  const h = recentSidebarHarness({ showPinned: true });
  h.unread.instanceId = "claude:wsl:test"; h.unread.backend = "claude";
  h.context.enabled = new Set(["codex:local"]);
  h.context.renderSidebar();
  assert.deepEqual(h.ids(h.section("置顶")), ["pinned"]);
  h.context.search = "普通";
  h.context.renderSidebar();
  assert.deepEqual(h.ids(h.section("置顶")), []);
  assert.ok(h.ids(h.section("今天")).includes("regular"));
  h.context.search = "";
  h.context.sidebar.pinnedThreads = [h.unread]; h.pinned.pinned = false;
  h.context.renderSidebar();
  assert.deepEqual(h.ids(h.section("置顶")), []);
  assert.ok(h.ids(h.section("今天")).includes("pinned"));
});


test("空优先事项仍可开启置顶分组，折叠和切换项目视图不遗失显示偏好", () => {
  const h = recentSidebarHarness();
  h.context.sidebar.recent = [h.pinned, h.regular]; h.context.sidebar.pinnedThreads = [h.pinned];
  h.context.sidebar.recentPriorityIds = [];
  h.context.renderSidebar();
  assert.equal(h.ids(h.section("优先事项")).length, 0);
  h.node("recent-priority-options").menuOptions[0].action();
  h.section("置顶").heading.querySelector(".section-toggle").onclick();
  assert.equal(h.section("置顶").body.hidden, true);
  h.context.changeSidebarView("project");
  assert.equal(h.node("recent-priority-options"), null);
  assert.equal(h.context.sidebarFilters.showPinned, true);
  h.context.changeSidebarView("list");
  assert.equal(h.section("置顶").body.hidden, true, "返回最近视图仍保留原折叠");
  const stale = h.node("recent-priority-options").menuOptions[0];
  h.context.session.device.id = "device-b";
  h.context.renderSidebar();
  stale.action();
  assert.equal(h.context.sidebarFilters.showPinned, true, "旧菜单不能改写同一服务已经共享的偏好");
});


test("最近会话优先事项分组右键菜单在删除上方提供带分割线的“移出分组”，仅空闲且已读会话可移出", async () => {
  const iconsSource = await readFile(new URL("../../assets/harness/ui/icons.js", import.meta.url), "utf8");
  assert.match(iconsSource, /removeFromGroup:\s*'<path /, "移出分组须在 icons.js 登记独立线框图标");

  // 1. threadMenuOptions 顺序与分割线契约（本机与远程均在删除会话上方、上下带分割线）
  const menuCtx = nodeVm.createContext({ copyText() {} });
  nodeVm.runInContext(sourceSection("function threadMenuOptions(", "function syncClientUnreadBadge("), menuCtx);
  const callbacks = { openWindow() {}, togglePinned() {}, rename() {}, deleteThread() {} };
  const desktopPriority = menuCtx.threadMenuOptions({ id: "t-1", cwd: "E:\\repo" }, {
    ...callbacks, independentWindow: true, openIn: { submenu: [], disabled: false },
    removeFromPriority: { disabled: false, disabledReason: "", action() {} }
  });
  assert.deepEqual(Array.from(desktopPriority, o => o.label), [
    "重命名", "置顶", "独立窗口打开", "复制", "打开方式", "移出分组", "删除会话"
  ]);
  const desktopRemove = desktopPriority.find(o => o.value === "removeFromPriority");
  const desktopDelete = desktopPriority.find(o => o.value === "deleteThread");
  assert.equal(desktopRemove.icon, "removeFromGroup");
  assert.equal(desktopRemove.separatorBefore, true, "移出分组上方须有分割线");
  assert.equal(desktopDelete.separatorBefore, true, "移出分组下方（删除会话上方）须有分割线");
  assert.equal(desktopRemove.disabled, false);

  const remotePriority = menuCtx.threadMenuOptions({ id: "t-1" }, {
    ...callbacks,
    removeFromPriority: { disabled: true, disabledReason: "仅空闲且已读的会话可移出分组", action() {} }
  });
  assert.deepEqual(Array.from(remotePriority, o => o.label), [
    "重命名", "置顶", "复制", "移出分组", "删除会话"
  ]);
  assert.equal(remotePriority[3].separatorBefore, true);
  assert.equal(remotePriority[4].separatorBefore, true);
  assert.equal(remotePriority[3].disabled, true);
  assert.equal(remotePriority[3].accessibleLabel, "移出分组：仅空闲且已读的会话可移出分组");

  const deletingPriority = menuCtx.threadMenuOptions({ id: "t-1" }, {
    ...callbacks, deletion: { state: "confirming" },
    removeFromPriority: { disabled: false, disabledReason: "", action() {} }
  });
  assert.equal(deletingPriority.find(o => o.value === "removeFromPriority").disabled, true,
    "删除确认/删除中时须禁用移出分组");

  // 2. renderSidebar 集成：仅优先事项分组显示移出分组，置顶/日期/项目分组不显示；仅空闲且已读可点，且单条移出不影响其他空闲项
  const h = recentSidebarHarness({ showPinned: true });
  h.context.copyText = () => {};
  h.context.threadOpenInMenu = () => null;
  nodeVm.runInContext(sourceSection("function threadMenuOptions(", "function syncClientUnreadBadge("), h.context);
  const idleSecond = {
    id: "idle-second", title: "另一条空闲会话", projectId: "project-a",
    updatedAt: Date.now(), createdAt: Date.now() - 1000,
    hasUnreadTurn: false, status: { type: "idle" },
    priority: { attentionState: "idle", active: false }
  };
  h.running.priority = { attentionState: "idle", active: false };
  h.running.hasUnreadTurn = false;
  h.running.status = { type: "idle" };
  h.context.sidebar.recent.push(idleSecond);
  h.context.sidebar.recentPriorityIds = ["running", "idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["running", "idle-second"];
  const notices = [], mutations = [];
  h.context.notice = (message, error) => notices.push({ message, error });
  h.context.renderSidebar();

  const rowMenuOptions = (sectionLabel, threadId) => {
    const row = h.section(sectionLabel).body.querySelectorAll(".thread-row")
      .find(node => node.dataset.threadId === threadId);
    assert.ok(row, `${sectionLabel} 缺少会话行 ${threadId}`);
    return row.querySelector(".row-menu-button").menuOptions;
  };
  const runningMenu = rowMenuOptions("优先事项", "running");
  const unreadPriorityMenu = rowMenuOptions("优先事项", "pinned-unread");
  const pinnedSectionMenu = rowMenuOptions("置顶", "pinned-unread");
  const datedMenu = rowMenuOptions("今天", "regular");

  const runningRemove = runningMenu.find(o => o.value === "removeFromPriority");
  assert.ok(runningRemove && runningRemove.separatorBefore === true && runningRemove.disabled === false,
    "优先事项内空闲且已读会话可点击移出分组");
  assert.equal(runningMenu[runningMenu.indexOf(runningRemove) + 1].value, "deleteThread");

  const unreadRemove = unreadPriorityMenu.find(o => o.value === "removeFromPriority");
  assert.ok(unreadRemove && unreadRemove.disabled === true,
    "优先事项内未读会话须置灰禁用移出分组");
  assert.equal(unreadRemove.accessibleLabel, "移出分组：仅空闲且已读的会话可移出分组");

  assert.equal(pinnedSectionMenu.some(o => o.value === "removeFromPriority"), false,
    "置顶分组内的同一会话不显示移出分组");
  assert.equal(datedMenu.some(o => o.value === "removeFromPriority"), false,
    "日期分组内不显示移出分组");

  // 点击单条移出：只提交当前单条 ID，期间禁用，刷新后保留另一条空闲会话且不切换当前会话
  let resolveMutate;
  h.context.mutate = (action, payload) => {
    mutations.push({ action, payload });
    return new Promise(resolve => { resolveMutate = resolve; });
  };
  h.context.loadSidebar = async (_cursor, options) => {
    assert.equal(options.fresh, true);
    h.context.sidebar.recentPriorityIds = ["idle-second", "pinned-unread"];
    h.context.sidebar.recentPriorityClearableIds = ["idle-second"];
  };
  const pending = runningRemove.action();
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].action, "clearRecentPriority");
  assert.deepEqual(Array.from(mutations[0].payload.threadIds), ["running"],
    "单条移出分组只能提交当前右键会话 ID，不得顺带清掉同组其他空闲会话");
  assert.equal(rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").disabled, true,
    "移出请求在途时禁用同范围的移出分组入口");
  resolveMutate({ ok: true, removed: 1 });
  await pending;
  assert.deepEqual(h.ids(h.section("优先事项")), ["idle-second", "pinned-unread"]);
  assert.ok(h.ids(h.section("今天")).includes("running"), "移出后回归日期分组");
  assert.equal(h.context.selectedId, "running", "移出分组不得切换当前会话");
  assert.deepEqual(h.selected, []);

  // 服务端核对已变为非空闲/未读返回 removed=0 时给出明确单条提示
  h.context.mutate = async () => ({ ok: true, removed: 0 });
  h.context.loadSidebar = async () => {};
  await rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").action();
  assert.equal(notices.at(-1)?.message, "该会话当前非空闲或存在未读，未移出分组。");

  // 切换到项目视图后不显示移出分组
  h.context.changeSidebarView("project");
  assert.equal(rowMenuOptions("置顶", "pinned-unread").some(o => o.value === "removeFromPriority"), false,
    "项目视图不显示移出分组");
});


test("优先事项移出与清除拿到服务端权威名单后直接渲染，跳过阻塞式二次侧栏刷新并去重自身广播回声", async () => {
  const h = recentSidebarHarness();
  h.context.copyText = () => {};
  h.context.threadOpenInMenu = () => null;
  vm.runInContext(sourceSection("function threadMenuOptions(", "function syncClientUnreadBadge("), h.context);
  const idleSecond = {
    id: "idle-second", title: "另一条空闲会话", projectId: "project-a",
    updatedAt: Date.now(), createdAt: Date.now() - 1000,
    hasUnreadTurn: false, status: { type: "idle" },
    priority: { attentionState: "idle", active: false }
  };
  h.running.priority = { attentionState: "idle", active: false };
  h.running.hasUnreadTurn = false;
  h.running.status = { type: "idle" };
  h.context.sidebar.recent.push(idleSecond);
  h.context.sidebar.recentPriorityIds = ["running", "idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["running", "idle-second"];
  h.context.sidebarPriorityRefreshSuppressions = new Map();
  h.context.sidebarVersion = 10;
  h.context.setSidebarVersion = v => (h.context.sidebarVersion = v);
  let reqSeq = 0;
  h.context.randomId = () => `priority-req-${++reqSeq}`;
  const loads = [];
  h.context.loadSidebar = async (_cursor, options) => {
    loads.push(options);
  };
  h.context.renderSidebar();

  const rowMenuOptions = (sectionLabel, threadId) => {
    const row = h.section(sectionLabel).body.querySelectorAll(".thread-row")
      .find(node => node.dataset.threadId === threadId);
    assert.ok(row, `${sectionLabel} 缺少会话行 ${threadId}`);
    return row.querySelector(".row-menu-button").menuOptions;
  };

  let refreshCalls = 0;
  const eventsContext = vm.createContext({
    session: { device: { id: h.context.session.device.id } },
    sidebarReadRefreshSuppressions: new Set(),
    sidebarPriorityRefreshSuppressions: h.context.sidebarPriorityRefreshSuppressions,
    scheduleSidebarRefresh: () => { refreshCalls++; },
    scheduleRelatedMenuRefresh: () => {},
    readMainSessionState: () => ({ selectedId: null, followMessages: true }),
    dispatchBusEvent: () => {},
    backendAvailable: () => true,
    connected: true,
    stream: { readyState: 1 },
    EventSource: { OPEN: 1 },
    Date, Number, Set, Map, Array, Object, Boolean, String
  });
  vm.runInContext(
    remoteSource.section(
      "  const isOwnAppliedPriorityEcho = event.method === \"remote/sidebarChanged\"",
      "  scheduleRelatedMenuRefresh(event, { suppressReadRefresh: suppressSidebarRefresh });"
    ).replace(
      /const isOwnAppliedPriorityEcho/,
      "function checkPriorityEcho(event, rawParams, eventThreadId) {\n  const isOwnAppliedPriorityEcho"
    ) + "\n  return suppressSidebarRefresh;\n}",
    eventsContext
  );

  // 1) 单条移出：发起 mutate 前即预登记 originRequestId，即便 WS 广播早于 HTTP 回执到达也能精准抑制，且不触发阻塞式 loadSidebar
  let resolveFirstMutate, seenReceiptId = null;
  h.context.mutate = (_action, _payload, options) => {
    seenReceiptId = options?.receiptId;
    return new Promise(resolve => { resolveFirstMutate = resolve; });
  };
  const firstPending = rowMenuOptions("优先事项", "running").find(o => o.value === "removeFromPriority").action();
  assert.equal(seenReceiptId, "priority-req-1");
  assert.equal(h.context.sidebarPriorityRefreshSuppressions.has("req:priority-req-1"), true,
    "发起请求前必须预先登记 req:<receiptId>，防止 WS 广播抢跑 HTTP 回执");
  assert.equal(
    eventsContext.checkPriorityEcho(
      { method: "remote/sidebarChanged" },
      { reason: "priority", priorityRevision: 42, originDeviceId: h.context.session.device.id, originRequestId: "priority-req-1" },
      undefined
    ),
    true,
    "早于 HTTP 响应到达的同请求 WS 回声广播必须被抑制"
  );
  assert.equal(
    eventsContext.checkPriorityEcho(
      { method: "remote/sidebarChanged" },
      { reason: "priority", priorityRevision: 42, originDeviceId: h.context.session.device.id, originRequestId: "other-tab-req" },
      undefined
    ),
    false,
    "同设备另一标签页的 priority 变更不得被误抑制"
  );
  resolveFirstMutate({
    ok: true,
    removed: 1,
    removedIds: ["running"],
    recentPriorityIds: ["idle-second", "pinned-unread"],
    priorityRevision: 42
  });
  await firstPending;
  assert.equal(loads.length, 0, "全部按预期移出且已收到服务端权威名单时不应再发二次全量 loadSidebar");
  assert.deepEqual(h.ids(h.section("优先事项")), ["idle-second", "pinned-unread"]);
  assert.deepEqual(h.context.sidebar.recentPriorityClearableIds, ["idle-second"]);
  assert.equal(h.context.sidebar.priorityRevision, 42);
  assert.equal(h.context.sidebarVersion, 11, "应用权威名单须递增 sidebarVersion 屏蔽更早发出的在途旧侧栏");

  // 2) 验证其他设备广播不被抑制
  h.context.sidebarPriorityRefreshSuppressions.set("req:priority-req-other", Date.now() + 10_000);
  assert.equal(
    eventsContext.checkPriorityEcho(
      { method: "remote/sidebarChanged" },
      { reason: "priority", priorityRevision: 43, originDeviceId: "other-device", originRequestId: "priority-req-other" },
      undefined
    ),
    false,
    "其他设备触发的 priority 变更不得被抑制"
  );
  assert.equal(refreshCalls, 0);

  // 3) 防倒退：WS 快车道侧栏已推进到 priorityRevision=45 时，较慢 HTTP 回执（priorityRevision=43）不得覆写最新名单
  h.context.sidebar.priorityRevision = 45;
  h.context.sidebar.recentPriorityIds = ["idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-second"];
  h.context.renderSidebar();
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["stale-rev-43-only"],
    priorityRevision: 43
  });
  await rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").action();
  assert.deepEqual(h.context.sidebar.recentPriorityIds, ["idle-second", "pinned-unread"],
    "更低 priorityRevision 的回执不得倒退覆盖已同步的更新侧栏名单");
  assert.equal(loads.length, 0);

  // 4) 批量清除仅部分移出（如服务端发现另一条刚变未读）：立即移除已清项，并后台非阻塞补拉最新行状态
  const thirdIdle = {
    id: "idle-third", title: "第三条空闲会话", projectId: "project-a",
    updatedAt: Date.now() - 500, createdAt: Date.now() - 1500,
    hasUnreadTurn: false, status: { type: "idle" },
    priority: { attentionState: "idle", active: false }
  };
  h.context.sidebar.recent.push(thirdIdle);
  h.context.sidebar.priorityRevision = 45;
  h.context.sidebar.recentPriorityIds = ["idle-second", "idle-third", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-second", "idle-third"];
  h.context.renderSidebar();
  let releaseBackgroundLoad;
  h.context.loadSidebar = async (_cursor, options) => {
    loads.push(options);
    await new Promise(resolve => { releaseBackgroundLoad = resolve; });
  };
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["idle-third", "pinned-unread"],
    priorityRevision: 46
  });
  await h.node("clear-recent-priority").onclick();
  assert.deepEqual(h.ids(h.section("优先事项")), ["idle-third", "pinned-unread"],
    "部分移出时已确认移出的项应立即从界面移除，不阻塞等待后台刷新完成");
  assert.equal(loads.length, 1, "部分移出须在后台非阻塞触发一次 fresh loadSidebar 同步保留项最新状态");
  assert.equal(loads[0]?.fresh, true);
  releaseBackgroundLoad?.();

  // 5) 在途旧 sidebarRequest 被 clearRecentPriority 递增 sidebarVersion 作废时，主动 abort 并转后台补拉
  let aborted = false;
  h.context.sidebarRequest = {
    deviceId: h.context.session.device.id,
    version: h.context.sidebarVersion,
    controller: { abort() { aborted = true; } }
  };
  h.context.setSidebarRequest = v => (h.context.sidebarRequest = v);
  h.context.sidebar.priorityRevision = 46;
  h.context.sidebar.recentPriorityIds = ["idle-third", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-third"];
  h.context.renderSidebar();
  h.context.loadSidebar = async (_cursor, options) => { loads.push(options); };
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-third"],
    recentPriorityIds: ["pinned-unread"],
    priorityRevision: 47
  });
  await rowMenuOptions("优先事项", "idle-third").find(o => o.value === "removeFromPriority").action();
  assert.equal(aborted, true, "递增 sidebarVersion 时必须中止旧在途 sidebarRequest");
  assert.equal(h.context.sidebarRequest, null);
  assert.equal(loads.length, 2, "中止旧在途侧栏请求后必须在后台补发 fresh loadSidebar，不丢非优先事项更新");

  // 6) 服务重启导致 priorityEpoch 切换且 priorityRevision 归零（1 <= 500）时不得被 staleByRev 误丢弃；
  // 且 sidebarSnapshot 必须剥离 priorityRevision / priorityEpoch / recentPriorityClearableComplete。
  vm.runInContext(sourceSection("function sidebarSnapshot(", "function clearReadViews("), h.context);
  const stripped = h.context.sidebarSnapshot({
    ...h.context.sidebar,
    priorityRevision: 500,
    priorityEpoch: "epoch-old",
    recentPriorityClearableComplete: true
  });
  assert.equal("priorityRevision" in stripped, false, "冷启动缓存不得持久化进程内 priorityRevision");
  assert.equal("priorityEpoch" in stripped, false, "冷启动缓存不得持久化进程内 priorityEpoch");
  assert.equal("recentPriorityClearableComplete" in stripped, false);

  h.context.sidebar.priorityEpoch = "epoch-old";
  h.context.sidebar.priorityRevision = 500;
  h.context.sidebar.recentPriorityIds = ["idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-second"];
  h.context.renderSidebar();
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["pinned-unread"],
    priorityRevision: 1,
    priorityEpoch: "epoch-restarted"
  });
  await rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").action();
  assert.deepEqual(h.ids(h.section("优先事项")), ["pinned-unread"],
    "跨服务重启（priorityEpoch 变化）即使 priorityRevision 归零也必须立即应用新权威名单");
  assert.equal(h.context.sidebar.priorityEpoch, "epoch-restarted");
  assert.equal(h.context.sidebar.priorityRevision, 1);
  assert.equal(loads.length, 3, "跨服务重启后应在后台补拉一次全量侧栏");

  // 7) 并发在途 loadSidebar 抢先落入同 priorityRevision 但 recentPriorityClearableComplete=false 时，
  // clearRecentPriority 的 staleByRev 分支必须触发后台补拉恢复清除按钮与移出分组入口。
  h.context.sidebar.priorityEpoch = "epoch-restarted";
  h.context.sidebar.priorityRevision = 50;
  h.context.sidebar.recentPriorityClearableComplete = false;
  h.context.sidebar.recentPriorityIds = ["idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-second"];
  h.context.renderSidebar();
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["pinned-unread"],
    priorityRevision: 50,
    priorityEpoch: "epoch-restarted"
  });
  await rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").action();
  assert.equal(loads.length, 4, "staleByRev 且 recentPriorityClearableComplete=false 时必须触发后台补拉");
});


test("完成正文继续保护内容，新历史可恢复同源图片且旧缓存和迟到历史不能退回媒体 URL", () => {
  const h = messageImageRefreshHarness(), c = h.context;
  c.reconcileConfirmedInputOrder = () => false;
  vm.runInContext((sourceSection("function mergeLi") + "\n" + sourceSection("function mergeRe") + "\n" + sourceSection("function mergeHi", "async functi")), c);
  const history = { id: h.turn.id, status: "completed", items: [{
    id: h.item.id, type: h.item.type, text: "较早的不完整正文", completed: true,
    remoteImages: [{ source: h.source, url: h.newUrl }]
  }] };
  const restored = c.mergeHistoryTurn(history, 0, { mediaReadVersion: 2 });
  assert.equal(restored.items[0].text, h.item.text);
  assert.equal(restored.items[0].remoteItemCompleted, true);
  assert.equal(restored.items[0].remoteImages[0].url, h.newUrl);
  c.turns.set(h.turn.id, restored);
  const stale = { ...history, items: [{ ...history.items[0], text: h.item.text,
    remoteImages: [{ source: h.source, url: h.oldUrl }] }] };
  for (const options of [{ mediaReadVersion: 1 }, { cached: true }, {}]) {
    const current = c.turns.get(h.turn.id);
    c.turns.set(h.turn.id, { ...current, items: current.items.map(item => ({ ...item })) });
    const next = c.mergeHistoryTurn(stale, 0, options);
    assert.equal(next.items[0].remoteImages[0].url, h.newUrl);
    c.turns.set(h.turn.id, next);
  }
  const event = c.mergeItemProjection(c.turns.get(h.turn.id).items[0], stale.items[0]);
  assert.equal(event.remoteImages[0].url, h.newUrl, "迟到单条投影同样不能撤回已刷新图片");
});


test("旧轮图片重试按真实轮次和消息重读，同轮多图与重复进入复用读取且只更新媒体映射", async () => {
  const h = messageImageRefreshHarness(), c = h.context;
  let respond;
  h.respond = () => new Promise(resolve => { respond = resolve; });
  const message = { dataset: { key: `${h.turn.id}:${h.item.id}` },
    closest: () => ({ dataset: { turnId: h.turn.id } }) };
  c.renderedItems.set(message.dataset.key, { item: h.item });
  const owner = c.messageImageOwner({ closest: () => message }, h.oldUrl);
  assert.equal(owner.itemId, h.item.id);
  const one = c.refreshMessageImageAsset(owner), repeated = c.refreshMessageImageAsset(owner),
    two = c.refreshMessageImageAsset(h.owner(h.otherSource));
  await Promise.resolve();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, "/api/read/history");
  assert.equal(h.calls[0].payload.threadId, "thread-images");
  assert.equal(h.calls[0].payload.turnId, "old-turn");
  assert.equal(h.calls[0].payload.itemCursor, null);
  assert.equal(Object.hasOwn(h.calls[0].payload, "source"), false, "不能发送任意文件路径");
  respond(h.page());
  const result = await Promise.all([one, repeated, two]);
  assert.ok(result.every(asset => asset.url === h.newUrl));
  const current = c.turns.get(h.turn.id);
  assert.equal(current.items[0].text, h.item.text);
  assert.equal(current.items[0].remoteItemCompleted, true);
  assert.equal(current.status, h.turn.status);
  assert.equal(current.itemsNextCursor, h.turn.itemsNextCursor);
  assert.equal(current.items.length, 1);
  assert.equal(h.renders, 1);
  assert.equal(h.remembered, 1);
  assert.equal(c.messageImageRefreshes.size, 0);
});


test("图片重试沿本轮分页找到原图，重复游标和没有新增条目时停止并保留已有内容", async () => {
  const h = messageImageRefreshHarness();
  h.respond = async payload => payload.itemCursor == null
    ? { ...h.page([]), data: [{ id: "later-item" }], itemsNextCursor: "older-images" } : h.page();
  assert.equal((await h.context.refreshMessageImageAsset(h.owner())).url, h.newUrl);
  assert.deepEqual(h.calls.map(call => call.payload.itemCursor), [null, "older-images"]);
  for (const mode of ["repeated-cursor", "repeated-items", "page-limit"]) {
    const missing = messageImageRefreshHarness(), before = JSON.stringify([...missing.context.turns]);
    missing.respond = async () => ({ ...missing.page([]),
      data: [{ id: mode === "repeated-items" ? "same-item" : `unrelated-${missing.calls.length}` }],
      itemsNextCursor: mode === "repeated-cursor" ? "same-cursor" : `cursor-${missing.calls.length}` });
    assert.equal(await missing.context.refreshMessageImageAsset(missing.owner()), null);
    assert.equal(missing.calls.length, mode === "page-limit" ? 12 : 2);
    assert.equal(JSON.stringify([...missing.context.turns]), before);
    assert.equal(missing.renders, 0);
    assert.equal(missing.remembered, 0);
  }
});


test("图片重读期间切换会话、重新进入或授权变化后丢弃迟到结果", async () => {
  for (const change of [
    c => { c.selectedId = "another-thread"; },
    c => { ++c.selectionVersion; },
    c => { c.session = { device: { id: "image-device", createdAtMs: 2 } }; },
    c => { c.session = null; },
  ]) {
    const h = messageImageRefreshHarness(), c = h.context;
    let respond;
    h.respond = () => new Promise(resolve => { respond = resolve; });
    const before = JSON.stringify([...c.turns]), pending = c.refreshMessageImageAsset(h.owner());
    await Promise.resolve();
    change(c); respond(h.page());
    assert.equal(await pending, null);
    assert.equal(JSON.stringify([...c.turns]), before);
    assert.equal(h.renders, 0);
    assert.equal(h.remembered, 0);
  }
});


test("内联图片重启后按相同 SHA-256 URL 重新注册时，推进读取序号可自动替换重试占位且不反复触发 404", async () => {
  const sameUrl = `/api/images/${"2".repeat(64)}`, inlineSource = `inline:${"2".repeat(64)}`;
  const h = messageImageRefreshHarness(), c = h.context;
  const cachedAsset = { source: inlineSource, url: sameUrl, mime: "image/png" };
  const cachedItem = { id: "agy-turn-32-user", type: "userMessage",
    content: [{ type: "text", text: "这个是什么问题" }, { type: "image", url: inlineSource }],
    remoteImages: [cachedAsset] };
  const cachedTurn = { id: "agy-turn-32", status: "interrupted", items: [cachedItem] };
  c.turns = new Map([[cachedTurn.id, cachedTurn]]);
  c.reconcileConfirmedInputOrder = () => false;
  c.desktopImagePattern = /^\/api\/desktop\/input-files\//;
  c.safeInlineImageSource = () => null;
  const loaded = [];
  c.loadAttachmentThumbnail = (img, src) => { img.src = src; loaded.push(src); };
  c.bindMessageImages = () => {};
  c.openImagePreview = () => {};
  c.element = (tag, className = "") => ({
    tagName: tag.toUpperCase(),
    className,
    classList: { contains: name => className.split(/\s+/).includes(name) },
    children: [],
    append(...nodes) { this.children.push(...nodes); }
  });
  vm.runInContext([
    sourceSection("function mergeLi"),
    sourceSection("function mergeRe"),
    sourceSection("function mergeHi", "async functi"),
    sourceSection("function messageImage(", "function setMarkdown("),
  ].join("\n"), c);

  // 1) 缓存恢复阶段 mediaVersion=0，首轮 404 后形成失败占位按钮。
  assert.equal(c.itemMediaReadVersion(cachedItem), 0);
  assert.equal(c.assetMediaReadVersion(cachedAsset), 0);
  const failedPlaceholder = {
    classList: { contains: name => name === "image-load-retry" },
    messageImageSource: sameUrl,
    messageImageLabel: "图片附件",
    messageImageMediaVersion: 0
  };
  assert.equal(
    c.messageImage(cachedAsset, "图片附件", inlineSource, failedPlaceholder),
    failedPlaceholder,
    "未收到新历史读取时保留失败占位，避免重绘时反复 404"
  );

  // 2) /api/read/history 返回相同 SHA-256 URL（mediaReadVersion=1），必须打破短路并重建 <img>。
  const snapshotTurn = {
    id: cachedTurn.id,
    status: "interrupted",
    items: [{
      id: cachedItem.id,
      type: "userMessage",
      content: [{ type: "text", text: "这个是什么问题" }, { type: "image", url: inlineSource }],
      remoteImages: [{ source: inlineSource, url: sameUrl, mime: "image/png" }]
    }]
  };
  const v1 = c.setMessageImageReadSequence(c.messageImageReadSequence + 1);
  const merged = c.mergeHistoryTurn(snapshotTurn, 0, { cached: true, mediaReadVersion: v1 });
  const mergedItem = merged.items[0];
  const mergedAsset = mergedItem.remoteImages[0];
  assert.equal(c.itemMediaReadVersion(mergedItem), 1);
  assert.equal(c.assetMediaReadVersion(mergedAsset), 1);

  const rebuilt = c.messageImage(mergedAsset, "图片附件", inlineSource, failedPlaceholder);
  assert.notEqual(rebuilt, failedPlaceholder, "服务端重新注册后必须放弃旧的失败占位按钮");
  assert.equal(rebuilt.messageImageSource, sameUrl);
  assert.equal(rebuilt.children[0].messageImageMediaVersion, 1);
  assert.equal(loaded.length, 1);

  // 3) 正常已加载的图片链接在后续版本推进时仍应复用，不闪烁重建。
  c.turns.set(cachedTurn.id, merged);
  h.respond = async () => ({
    ok: true,
    scope: "items",
    threadId: c.selectedId,
    turnId: cachedTurn.id,
    data: [{ id: cachedItem.id, type: "userMessage", remoteImages: [{ source: inlineSource, url: sameUrl, mime: "image/png" }] }],
    itemsNextCursor: null
  });
  const owner = { threadId: c.selectedId, turnId: cachedTurn.id, itemId: cachedItem.id,
    source: inlineSource, scope: c.privateInputScope(c.session), selection: c.selectionVersion };
  const retriedAsset = await c.refreshMessageImageAsset(owner);
  assert.equal(retriedAsset.url, sameUrl);
  assert.equal(h.renders, 1, "点击重试返回同 URL 内联图时也必须触发重绘刷新失败占位");
  assert.equal(h.remembered, 1);
  assert.equal(
    c.messageImage(retriedAsset, "图片附件", inlineSource, rebuilt),
    rebuilt,
    "正常图片链接在版本号递增后仍复用原节点"
  );
  // 4) 若在新版本下该图仍失败，同版本重绘继续复用新占位而不反复请求。
  const failedAtV2 = {
    classList: { contains: name => name === "image-load-retry" },
    messageImageSource: sameUrl,
    messageImageLabel: "图片附件",
    messageImageMediaVersion: c.assetMediaReadVersion(retriedAsset)
  };
  assert.equal(c.messageImage(retriedAsset, "图片附件", inlineSource, failedAtV2), failedAtV2);
});


test("输入区菜单按定时发送、压缩、目标、文件和文件夹、图片排序，附件入口直接调用选择窗口", async () => {
  const h = independentPromptOptimizationHarness("codex"), c = h.context, selected = [];
  c.session.capabilities.localFileInput = true;
  c.composerLocalInputsSupported = () => true;
  c.composerCanAddLocalInputs = () => true;
  c.chooseComposerLocalInputs = (...args) => selected.push(args);
  c.updateComposer();
  assert.deepEqual(Array.from(h.add.menuOptions, option => option.label), ["压缩", "目标", "文件和文件夹", "图片"]);
  const files = h.add.menuOptions.find(option => option.value === "files");
  assert.equal(files.disabled, false);
  assert.equal(files.submenu, undefined);
  files.action();
  assert.deepEqual(selected, [[]]);
  c.session.capabilities.localFileInput = false;
  c.updateComposer();
  assert.equal(h.add.menuOptions.find(option => option.value === "files").disabled, true, "旧服务不能把附件静默丢弃");
  c.composerLocalInputsSupported = () => false;
  c.updateComposer();
  assert.deepEqual(Array.from(h.add.menuOptions, option => option.label), ["压缩", "目标", "图片"]);
  // 用户要求“定时发送”放在“压缩”上方；仅服务端声明能力时出现。
  Object.assign(c, { scheduledMessagesSupported: () => true, creating: false, selectedGoal: null,
    editingMessage: null, editingQueuedMessage: null, selectedId: "thread-a", connected: true,
    threadReadOnly: () => false, openScheduledMessagePicker() {}, scheduledTimeLabel: () => "今天 23:00" });
  c.updateComposer();
  assert.deepEqual(Array.from(h.add.menuOptions, option => option.label), ["定时发送", "压缩", "目标", "图片"]);
  assert.equal(h.add.menuOptions[0].disabled, false);
  c.selectedGoal = "goal";
  c.updateComposer();
  assert.equal(h.add.menuOptions[0].disabled, true, "目标模式不支持定时发送");
});


test("Antigravity 左侧 + 菜单按会话压缩能力显示“压缩”，与 / 菜单保持一致并在子智能体/旧服务隐藏", () => {
  const h = independentPromptOptimizationHarness("antigravity"), c = h.context;
  const compacted = [];
  Object.assign(c, {
    isAntigravity: () => true,
    antigravityCommandSupported: name => name === "goal",
    scheduledMessagesSupported: () => true,
    creating: false,
    selectedGoal: null,
    editingMessage: null,
    editingQueuedMessage: null,
    selectedId: "antigravity-thread-1",
    connected: true,
    threadReadOnly: () => false,
    openScheduledMessagePicker() {},
    scheduledTimeLabel: () => "今天 23:00",
    composerLocalInputsSupported: () => true,
    composerCanAddLocalInputs: () => true,
    chooseComposerLocalInputs() {},
    compactCommandAvailable: () => !c.creating && c.thread?.capabilities?.compact !== false,
    compactContext: () => compacted.push(c.selectedId),
    thread: { id: "antigravity-thread-1", backend: "antigravity", capabilities: { compact: true } },
  });
  c.session.capabilities.localFileInput = true;
  c.updateComposer();
  assert.deepEqual(Array.from(h.add.menuOptions, option => option.label), ["定时发送", "压缩", "目标", "文件和文件夹", "图片"]);
  const compact = h.add.menuOptions.find(option => option.value === "compact");
  assert.equal(compact.disabled, false);
  compact.action();
  assert.deepEqual(compacted, ["antigravity-thread-1"]);

  // 子智能体或旧服务端显式声明 compact: false 时，+ 菜单同步隐藏“压缩”。
  c.thread = { id: "antigravity-agent-1__child", backend: "antigravity", viewKind: "subagent", capabilities: { compact: false } };
  c.updateComposer();
  assert.equal(h.add.menuOptions.some(option => option.value === "compact"), false);

  // 新建会话页（thread 为 null）保留“压缩”占位并处于禁用态，与 Codex 及 / 菜单一致。
  c.creating = true;
  c.selectedId = null;
  c.thread = null;
  c.updateComposer();
  const creatingCompact = h.add.menuOptions.find(option => option.value === "compact");
  assert.ok(creatingCompact);
  assert.equal(creatingCompact.disabled, true);
});


test("新建会话时 Claude 与 Codex/AGY 在 + 与 / 菜单均稳定展示禁用态“压缩”，仅目录明确 compact:false 时隐藏", () => {
  const capCtx = nodeVm.createContext({
    creating: true,
    selectedId: null,
    thread: null,
    readMainSessionState: () => ({ creating: capCtx.creating, selectedId: capCtx.selectedId, thread: capCtx.thread }),
    modelsScope: "claude:wsl:test",
    modelContextKey: () => "claude:wsl:test",
    modelDefaults: { nativeCapabilities: null },
  });
  nodeVm.runInContext(
    sourceSection("function claudeCommandSupported(", "function antigravitySkillCatalogRecord("),
    capCtx,
  );
  // 模型目录尚未返回时，新建页应已显示禁用态“压缩”，避免目录到达前后菜单跳动。
  assert.equal(capCtx.claudeCompactMenuVisible(), true);
  capCtx.modelDefaults = { nativeCapabilities: { compact: true, goal: true } };
  assert.equal(capCtx.claudeCompactMenuVisible(), true);
  capCtx.modelDefaults = { nativeCapabilities: { compact: false, goal: true } };
  assert.equal(capCtx.claudeCompactMenuVisible(), false, "实例目录明确不支持压缩时应隐藏");
  // 已有会话仍严格走 claudeCommandSupported：旧 print 会话（queue !== true）保持隐藏。
  capCtx.creating = false;
  capCtx.selectedId = "claude-1";
  capCtx.thread = { id: "claude-1", backend: "claude", capabilities: { queue: false, compact: true } };
  capCtx.modelDefaults = { nativeCapabilities: { compact: true, goal: true } };
  assert.equal(capCtx.claudeCompactMenuVisible(), false);
  capCtx.thread.capabilities.queue = true;
  assert.equal(capCtx.claudeCompactMenuVisible(), true);

  // 验证 + 菜单在 Claude 新建页（目录未到达前）稳定展示禁用态“压缩”。
  const h = independentPromptOptimizationHarness("claude"), c = h.context;
  Object.assign(c, {
    creating: true,
    selectedId: null,
    thread: null,
    readMainSessionState: () => ({ creating: c.creating, selectedId: c.selectedId, thread: c.thread }),
    claudeCommandSupported: () => false,
    claudeCompactMenuVisible: () => true,
    compactCommandAvailable: () => false,
  });
  c.updateComposer();
  const compact = h.add.menuOptions.find(option => option.value === "compact");
  assert.ok(compact, "Claude 新建页 + 菜单应稳定展示压缩占位");
  assert.equal(compact.disabled, true);
});


test("AGY 进入新建/未探测历史会话或打开 + 菜单时主动探测命令目录，避免须先输入 / 才显示目标", () => {
  const loaded = [], applied = [];
  const catalogs = new Map(), requests = new Map(), retryAt = new Map();
  let usable = false;
  const ctx = nodeVm.createContext({
    isAntigravity: () => true,
    session: { device: { id: "dev-1" } },
    connected: true,
    threadReadOnly: () => false,
    creating: true,
    selectedId: null,
    thread: null,
    readMainSessionState: () => ({ creating: ctx.creating, selectedId: ctx.selectedId, thread: ctx.thread }),
    activeSkillCatalogContext: () => ({
      scope: "antigravity:antigravity:local:project:proj-a",
      payload: { projectId: "proj-a", backend: "antigravity", instanceId: "antigravity:local" },
    }),
    skillScopeKey: s => s,
    skillCatalogUsable: () => usable,
    skillCatalogs: catalogs,
    skillCatalogRequests: requests,
    skillCatalogRetryAt: retryAt,
    applySkillCatalog: (rec, scope) => applied.push([rec, scope]),
    loadSkillChoices: (scope, payload) => {
      loaded.push([scope, payload]);
      return Promise.resolve();
    },
  });
  nodeVm.runInContext(sourceSection("function ensureAntigravityCommandCatalog("), ctx);

  // 1) 新建页冷启动：首次触发加载，不要求先输入 /。
  ctx.ensureAntigravityCommandCatalog();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0][0], "antigravity:antigravity:local:project:proj-a");

  // 2) 在途去重：同作用域请求未结束时不重复发起。
  requests.set("antigravity:antigravity:local:project:proj-a", Promise.resolve());
  ctx.ensureAntigravityCommandCatalog({ interactive: true });
  assert.equal(loaded.length, 1);
  requests.clear();

  // 3) 失败退避期：后台自动探测尊重退避，用户主动点开 + 菜单（interactive: true）立即重试。
  retryAt.set("antigravity:antigravity:local:project:proj-a", Date.now() + 60_000);
  ctx.ensureAntigravityCommandCatalog();
  assert.equal(loaded.length, 1);
  ctx.ensureAntigravityCommandCatalog({ interactive: true });
  assert.equal(loaded.length, 2);
  retryAt.clear();

  // 4) 缓存可用时直接 applySkillCatalog，不再发网络请求。
  usable = true;
  catalogs.set("antigravity:antigravity:local:project:proj-a", { nativeCapabilities: { goal: true } });
  ctx.ensureAntigravityCommandCatalog();
  assert.equal(loaded.length, 2);
  assert.equal(applied.length, 1);
  usable = false;

  // 5) 已有会话已明确 nativeCapabilities.goal、fork 与 side（true/false）时直接跳过，不重复探测。
  ctx.creating = false;
  ctx.selectedId = "antigravity-t1";
  ctx.thread = { id: "antigravity-t1", nativeCapabilities: { goal: true, fork: true, side: true } };
  ctx.ensureAntigravityCommandCatalog({ interactive: true });
  assert.equal(loaded.length, 2);

  // 6) 已有会话尚未探测（goal 为 null）时触发探测。
  ctx.thread = { id: "antigravity-t1", nativeCapabilities: { goal: null } };
  ctx.ensureAntigravityCommandCatalog();
  assert.equal(loaded.length, 3);

  // 校验 session-composer.js（+ 点击/键盘，由 shell.js 挂载）、new-chat.js（新建切实例/项目）与 history.js/shell.js（未探测历史会话）均已接线。
  assert.match(remoteSource.moduleText("features/shell.js"), /mountComposer:\s*createSessionComposer/);
  assert.match(remoteSource.moduleText("features/shell.js"), /createMainSessionPanelCallbacks\(\{\s*ensureAntigravityCommandCatalog\s*\}\)/);
  assert.match(remoteSource.moduleText("features/composer/session-menu-controller.js"), /function refreshAntigravityCatalogForMenu\(\)[\s\S]*?ensureAntigravityCommandCatalog\(\{ interactive: true \}\);[\s\S]*?addBtn\.onclick = \(\) => \{\s*refreshAntigravityCatalogForMenu\(\);/);
  assert.match(remoteSource.moduleText("features/composer/new-chat.js"), /ensureAntigravityCommandCatalog\(\)/);
  assert.match(remoteSource.moduleText("features/conversation/history.js"), /ensureAntigravityCommandCatalog\?\.\(\)/);
});


test("Claude 与 Codex 均显示独立提示词优化，不依赖原生连接并保留恢复、附件和写入限制", async () => {
  for (const backend of ["claude", "codex"]) {
    const h = independentPromptOptimizationHarness(backend), { context, control, prompt } = h;
    const skills = JSON.stringify(context.selectedSkills), images = JSON.stringify(h.attachments);
    assert.equal(control.hidden, false);
    assert.equal(control.disabled, false, "未连接原生服务也可以使用独立优化");
    assert.deepEqual(Array.from(h.add.menuOptions, option => option.value || option.label),
      backend === "claude" ? ["images"] : ["compact", "goal", "images"]);
    await context.activatePromptOptimization();
    assert.equal(prompt.value, "优化后的需求");
    assert.equal(control.dataset.state, "optimized");
    assert.equal(h.calls.length, 1);
    assert.deepEqual(Object.keys(h.calls[0].payload).sort(), ["input", "recentContext"]);
    assert.deepEqual(h.calls[0].payload.recentContext, { user: "先前需求", assistant: "已有解释" });
    await context.activatePromptOptimization();
    assert.equal(prompt.value, "请整理这段需求");
    assert.equal(h.calls.length, 1, "恢复原文不能再次调用优化服务");
    assert.equal(JSON.stringify(context.selectedSkills), skills);
    assert.equal(JSON.stringify(h.attachments), images);
    for (const lock of ["readOnly", "input", "busy", "stopping", "pending", "capability"]) {
      const blocked = independentPromptOptimizationHarness(backend);
      if (lock === "input") blocked.prompt.disabled = true;
      else if (lock === "capability") blocked.context.session.capabilities.promptOptimization = false;
      else blocked.context[lock] = lock === "pending" ? {} : true;
      blocked.context.updateComposer();
      assert.equal(blocked.control.hidden, false);
      assert.equal(blocked.control.disabled, true, lock);
      await blocked.context.activatePromptOptimization();
      assert.equal(blocked.calls.length, 0, lock);
    }
  }
});


test("Claude 独立优化取消、继续编辑或切换实例与授权后，迟到结果不能覆盖新草稿，切换草稿仍写回原草稿", async () => {
  for (const change of ["cancel", "edit", "scope", "device", "skills"]) {
    const h = independentPromptOptimizationHarness(), { context, prompt } = h, response = deferred();
    const originalScope = context.scope;
    h.respond = () => response.promise;
    const running = context.activatePromptOptimization();
    assert.equal(h.control.dataset.state, "loading");
    if (change === "cancel") await context.activatePromptOptimization();
    if (change === "edit") prompt.value = "用户继续编辑";
    if (change === "scope") {
      context.scope = "new:project:claude:fixture-b"; context.selectionVersion++;
      prompt.value = "另一个实例的草稿";
    }
    if (change === "device") { context.session.device = { id: "device-b" }; prompt.value = "新授权的草稿"; }
    if (change === "skills") context.selectedSkills.push({ name: "new-skill", path: "/fixtures/new-skill" });
    context.updateComposer();
    const currentText = prompt.value, currentImages = JSON.stringify(h.attachments);
    response.resolve({ state: "completed", result: { state: "completed", text: "优化后的原草稿" } });
    await running;
    assert.equal(prompt.value, currentText, change);
    assert.equal(JSON.stringify(h.attachments), currentImages);
    assert.equal(h.calls.filter(call => call.path === "/api/action/optimizePrompt").length, 1);
    assert.equal(h.calls.filter(call => call.path === "/api/action/cancelPromptOptimize").length,
      (change === "device" || change === "scope") ? 0 : 1,
      change === "scope" ? "切换草稿/实例不应取消原草稿的优化任务" : "新授权不能取消旧设备的请求");
    if (change === "scope") {
      assert.equal(h.draftMap.get(originalScope)?.text, "优化后的原草稿", "切离后原草稿的后台记录应正常替换为优化结果");
    }
  }
  const failed = independentPromptOptimizationHarness();
  failed.respond = async () => ({ state: "completed", result: { state: "failed", message: "优化配置不可用" } });
  await failed.context.activatePromptOptimization();
  assert.equal(failed.prompt.value, "请整理这段需求");
  assert.equal(failed.notices.at(-1).error, true);
  assert.equal(failed.control.hidden, false);
  assert.equal(failed.control.disabled, false);
});


test("提示词优化跨会话替换回归：切走后台完成、切回前完成、重绑中间态、并发优化、排队编辑与删除/换授权清理", async () => {
  // 1) 会话 A 触发优化 -> 切到会话 B -> 后台完成 -> B 不受影响 -> 切回 A 已有优化正文且保留“恢复原提示词”与原 Skill 偏移
  {
    const h = independentPromptOptimizationHarness("codex"), { context, prompt, control } = h;
    context.scope = "thread-a";
    prompt.value = "这是一段很长的原始提示词草稿";
    context.selectedSkills = [{ name: "fixture-skill", path: "/fixtures/skill", _offset: 14 }];
    const respA = deferred();
    h.respond = () => respA.promise;

    const taskA = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");

    // 切到会话 B（完整模拟 selectThread: rememberDraft -> rebind -> updateComposer -> restoreDraft -> updateComposer）
    context.rememberDraft();
    context.scope = "thread-b";
    context.selectionVersion++;
    context.simulateRebind();
    context.updateComposer();
    context.simulateRestoreDraft("thread-b");
    prompt.value = "会话 B 正在写的消息";
    context.rememberDraft();
    context.updateComposer();
    assert.equal(control.dataset.state, "idle", "会话 B 按钮应独立为 idle");
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0, "切会话绝不能取消原优化");

    // 优化在后台完成（且结果比原文短，测试 Skill 偏移钳位与签名一致）
    respA.resolve({ state: "completed", result: { state: "completed", text: "精简优化稿", totalTokens: 88 } });
    await taskA;
    assert.equal(prompt.value, "会话 B 正在写的消息", "后台完成绝不能覆盖当前会话 B 的输入框");
    assert.equal(h.draftMap.get("thread-a")?.text, "精简优化稿", "后台原会话草稿应已替换为优化结果");
    assert.equal(h.draftMap.get("thread-a")?.skills?.[0]?._offset, 5, "后台写回后 Skill 偏移应钳位到新正文长度");

    // 切回会话 A（先经历 rebind -> 中间帧 updateComposer -> restoreDraft -> updateComposer）
    context.rememberDraft();
    context.scope = "thread-a";
    context.selectionVersion++;
    context.simulateRebind();
    context.updateComposer(); // 中间帧 DOM 仍是 B 的文本，不能清除 A 的 optimized 状态
    context.simulateRestoreDraft("thread-a");
    context.updateComposer();
    assert.equal(prompt.value, "精简优化稿");
    assert.equal(control.dataset.state, "optimized", "切回会话 A 后应保留淡绿色恢复原提示词状态");

    // 再次点击恢复原提示词与原始 Skill 偏移
    await context.activatePromptOptimization();
    assert.equal(prompt.value, "这是一段很长的原始提示词草稿");
    assert.equal(context.selectedSkills[0]._offset, 14, "恢复原文时应还原原始 Skill 偏移");
    assert.equal(control.dataset.state, "idle");
  }

  // 2) 会话 A 触发优化 -> 切到 B -> 在完成前切回 A（bindingEpoch 递增 + 经历 rebind 中间帧）-> 完成后直接替换 A 前景编辑器
  {
    const h = independentPromptOptimizationHarness("claude"), { context, prompt, control } = h;
    context.scope = "thread-a";
    prompt.value = "待优化 A";
    const respA = deferred();
    h.respond = () => respA.promise;

    const taskA = context.activatePromptOptimization();
    // 切到 B
    context.rememberDraft();
    context.scope = "thread-b";
    context.selectionVersion++;
    context.simulateRebind();
    context.simulateRestoreDraft("thread-b");
    prompt.value = "会话 B 文本";
    context.rememberDraft();
    context.updateComposer();

    // 在完成前切回 A（此时 bindingEpoch 已变，且中间帧 DOM 仍残留 "会话 B 文本"）
    context.scope = "thread-a";
    context.selectionVersion++;
    context.simulateRebind();
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0,
      "rebind 后 restoreDraft 前的中间帧不得把旧会话残留文本误判为用户改稿而取消优化");
    context.simulateRestoreDraft("thread-a");
    context.updateComposer();
    assert.equal(control.dataset.state, "loading", "切回仍在优化中的会话 A 应继续显示 loading");

    // 完成后直接替换当前前景编辑器
    respA.resolve({ state: "completed", result: { state: "completed", text: "A 前景优化结果", totalTokens: 42 } });
    await taskA;
    assert.equal(prompt.value, "A 前景优化结果", "切回后即使 bindingEpoch 变更也必须正常替换前景编辑器");
    assert.equal(control.dataset.state, "optimized");
  }

  // 3) 会话 A 与会话 B 并发发起提示词优化，各自互不干扰
  {
    const h = independentPromptOptimizationHarness("codex"), { context, prompt, control } = h;
    const pendingByInput = new Map();
    h.respond = payload => {
      const d = deferred();
      pendingByInput.set(payload.input, d);
      return d.promise;
    };

    context.scope = "thread-a";
    prompt.value = "原文 A";
    const taskA = context.activatePromptOptimization();

    context.rememberDraft();
    context.scope = "thread-b";
    context.selectionVersion++;
    context.simulateRebind();
    context.simulateRestoreDraft("thread-b");
    prompt.value = "原文 B";
    context.updateComposer();
    const taskB = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");

    pendingByInput.get("原文 A").resolve({ state: "completed", result: { state: "completed", text: "优化 A" } });
    await taskA;
    assert.equal(h.draftMap.get("thread-a")?.text, "优化 A");
    assert.equal(prompt.value, "原文 B", "A 完成不得影响正在优化中的 B");
    assert.equal(control.dataset.state, "loading");

    pendingByInput.get("原文 B").resolve({ state: "completed", result: { state: "completed", text: "优化 B" } });
    await taskB;
    assert.equal(prompt.value, "优化 B");
    assert.equal(control.dataset.state, "optimized");
  }

  // 4) 排队消息编辑中触发优化 -> 切到其他会话 -> 后台完成写回 queuedEdits 并落盘 sessionStorage/IDB
  {
    const h = independentPromptOptimizationHarness("codex"), { context, prompt } = h;
    context.scope = "thread-q";
    const edit = {
      threadId: "thread-q",
      editId: "qedit-1",
      deviceId: "device-a",
      state: "editing",
      text: "排队原稿",
      skills: [{ name: "fixture-skill", path: "/fixtures/skill", _offset: 4 }]
    };
    context.queuedEdits.set("thread-q", edit);
    context.editingQueuedMessage = edit;
    prompt.value = "排队原稿";
    context.selectedSkills = [{ name: "fixture-skill", path: "/fixtures/skill", _offset: 4 }];
    h.draftMap.set("thread-q", { text: "普通草稿不应被覆盖", skills: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null });
    const respQ = deferred();
    h.respond = () => respQ.promise;

    const taskQ = context.activatePromptOptimization();
    // 切到会话 B
    context.editingQueuedMessage = null;
    context.scope = "thread-other";
    context.selectionVersion++;
    context.simulateRebind();
    context.simulateRestoreDraft("thread-other");
    prompt.value = "其他会话草稿";
    context.updateComposer();

    respQ.resolve({ state: "completed", result: { state: "completed", text: "优化后的排队消息" } });
    await taskQ;
    assert.equal(edit.text, "优化后的排队消息", "排队编辑优化完成后应写回对应 queuedEdit 记录");
    assert.equal(h.draftMap.get("thread-q")?.text, "普通草稿不应被覆盖", "排队编辑优化不得覆盖普通草稿");
    assert.equal(prompt.value, "其他会话草稿");
    assert.ok(h.queuedEditPersistCalls.includes("session") && h.queuedEditPersistCalls.includes("idb:qedit-1"),
      "后台排队编辑更新后应持久化到 sessionStorage 与 IndexedDB");
  }

  // 5) 删除后台会话取消在途优化并通知服务端；切换授权仅本地丢弃不发取消请求
  {
    const h = independentPromptOptimizationHarness("codex"), { context, prompt } = h;
    context.scope = "thread-del";
    prompt.value = "待删会话草稿";
    const respDel = deferred();
    h.respond = () => respDel.promise;
    const taskDel = context.activatePromptOptimization();

    context.rememberDraft();
    context.scope = "thread-keep";
    context.selectionVersion++;
    context.simulateRebind();
    context.simulateRestoreDraft("thread-keep");
    context.updateComposer();

    context.cancelPromptOptimizationsForThread("thread-del");
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 1,
      "删除后台会话应主动取消该会话的在途优化");
    respDel.resolve({ state: "completed", result: { state: "completed", text: "不应写回" } });
    await taskDel;
    assert.equal(h.draftMap.get("thread-del")?.text, "待删会话草稿");

    // 换授权清空（notifyServer: false）
    context.scope = "thread-auth";
    prompt.value = "旧授权草稿";
    const respAuth = deferred();
    h.respond = () => respAuth.promise;
    const taskAuth = context.activatePromptOptimization();
    const cancelCountBefore = h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length;
    context.clearPromptOptimizations({ notifyServer: false });
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, cancelCountBefore,
      "切换授权清理不得携带新凭据发送 cancelPromptOptimize");
    respAuth.resolve({ state: "completed", result: { state: "completed", text: "旧授权结果" } });
    await taskAuth;
    assert.equal(prompt.value, "旧授权草稿");
  }

  // 6) R1 回归（Bug 1）：新建页 startNewChat(proj-B) 先 rebind 再改 creationProject，随后 setConnection->updateComposer 早于 restoreDraft，不得误取消 proj-B 优化
  {
    const h = independentPromptOptimizationHarness("codex"), { context, prompt, control } = h;
    context.scope = "$new:proj-B";
    prompt.value = "项目 B 的新建草稿";
    const respB = deferred();
    h.respond = () => respB.promise;
    const taskB = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");

    // 切到项目 A 的新建页
    context.rememberDraft();
    context.scope = "$new:proj-A";
    context.selectionVersion++;
    context.simulateRebind({ expectDraftRestore: true });
    context.simulateRestoreDraft("$new:proj-A");
    prompt.value = "项目 A 的草稿";
    context.rememberDraft();
    context.updateComposer();

    // 模拟 startNewChat("proj-B") 真实时序：先 rebind（此时 currentKey 仍是 $new:proj-A），再改 scope 为 $new:proj-B，
    // 接着 setConnection->updateComposer（此时 DOM 仍是项目 A 文本），最后 restoreDraft("$new:proj-B")
    context.selectionVersion++;
    context.simulateRebind({ expectDraftRestore: true });
    context.scope = "$new:proj-B";
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0,
      "startNewChat 先 rebind 后改项目时，中间帧 updateComposer 不得误取消目标项目的新建草稿优化");
    context.simulateRestoreDraft("$new:proj-B");
    context.updateComposer();
    assert.equal(control.dataset.state, "loading");
    respB.resolve({ state: "completed", result: { state: "completed", text: "项目 B 优化结果" } });
    await taskB;
    assert.equal(prompt.value, "项目 B 优化结果");
    assert.equal(control.dataset.state, "optimized");
  }

  // 7) R1 回归（Bug 2）：排队编辑期间触发同会话 selectThread(id, { force: true })，先清 editingQueuedMessage 再同键 rebind，不得误取消普通草稿优化
  {
    const h = independentPromptOptimizationHarness("codex"), { context, prompt, control } = h;
    context.scope = "thread-force";
    prompt.value = "普通草稿待优化";
    const respPlain = deferred();
    h.respond = () => respPlain.promise;
    const taskPlain = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");

    // 进入排队消息编辑态
    context.rememberDraft();
    const qEdit = { threadId: "thread-force", editId: "qe-force", deviceId: "device-a", state: "editing", text: "排队消息正文", skills: [] };
    context.queuedEdits.set("thread-force", qEdit);
    context.editingQueuedMessage = qEdit;
    prompt.value = "排队消息正文";
    context.updateComposer();

    // 模拟 selectThread("thread-force", { force: true })：先清 editingQueuedMessage，再同键 rebind，
    // 接着 setConnection->updateComposer（此时 DOM 仍是排队消息正文），最后 restoreDraft + restoreQueuedMessageEdit
    context.editingQueuedMessage = null;
    context.selectionVersion++;
    context.simulateRebind({ expectDraftRestore: true });
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0,
      "排队编辑中同会话 force 重载不得误取消该会话普通草稿的在途优化");
    context.simulateRestoreDraft("thread-force");
    context.editingQueuedMessage = qEdit;
    prompt.value = qEdit.text;
    context.updateComposer();

    // 普通草稿优化完成后写回后台 storedDraft，不覆盖排队编辑
    respPlain.resolve({ state: "completed", result: { state: "completed", text: "普通草稿已优化" } });
    await taskPlain;
    assert.equal(h.draftMap.get("thread-force")?.text, "普通草稿已优化");
    assert.equal(prompt.value, "排队消息正文");
  }

  // 8) 非切草稿的 bumpBinding({ resetToken: false })（如 disconnect）不置 awaitingDraftRestore，后续真实改稿仍能正常取消优化
  {
    const h = independentPromptOptimizationHarness("codex"), { context, prompt } = h;
    context.scope = "thread-disc";
    prompt.value = "断线前草稿";
    const respD = deferred();
    h.respond = () => respD.promise;
    const taskD = context.activatePromptOptimization();
    context.selectionVersion++;
    context.simulateRebind({ expectDraftRestore: false });
    prompt.value = "用户真实修改了草稿";
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 1,
      "resetToken:false 的 bumpBinding 后用户真实编辑仍须取消在途优化");
    respD.resolve({ state: "completed", result: { state: "completed", text: "迟到结果" } });
    await taskD;
    assert.equal(prompt.value, "用户真实修改了草稿");
  }

  // 9) R2 回归：主/侧双面板同会话共存（隐藏陈旧侧边标签不得自取消主面板优化；侧边发起后切到隐藏标签仍静默同步其 DOM 并在切回后显示优化态）
  {
    const h = independentPromptOptimizationHarness("codex"), { context, prompt, control } = h;
    const optState = {
      hosts: context.promptOptimizationHosts,
      map: context.promptOptimizations
    };
    assert.ok(optState.hosts && optState.map);
    context.scope = "side-shared-1";
    prompt.value = "主面板新草稿";
    // 模拟已缓存但被隐藏的同会话侧边面板（DOM 残留旧草稿）
    let staleSideVisible = false;
    let staleSideText = "侧边残留旧草稿";
    let staleSideSyncs = 0;
    const staleSideHost = {
      matchesScope: (scopeKey, { requireVisible = false } = {}) => (!requireVisible || staleSideVisible)
        && scopeKey === JSON.stringify(["scope:device-a", "side-shared-1", null]),
      isPaneVisible: () => staleSideVisible,
      isVisible: () => staleSideVisible,
      readSnapshot: () => ({ text: staleSideText, skills: [], blocked: false }),
      writeOptimizationContent: nextText => { staleSideText = nextText; return ""; },
      afterOptimizationApplied: () => {},
      syncButton: () => { staleSideSyncs++; }
    };
    optState.hosts.add(staleSideHost);

    const respS = deferred();
    h.respond = () => respS.promise;
    const taskS = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading", "隐藏陈旧侧边面板不得导致主面板优化瞬间自取消");
    assert.equal(staleSideSyncs, 0, "隐藏面板不应被 syncOptimizationHosts 触发被动重算");
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0);

    // 即使该陈旧侧边面板后续切回可见（仍持旧 DOM），也不得干扰主面板在途优化
    staleSideVisible = true;
    respS.resolve({ state: "completed", result: { state: "completed", text: "主面板优化完成稿", totalTokens: 20 } });
    await taskS;
    assert.equal(prompt.value, "主面板优化完成稿", "主面板应正常替换为优化结果");
    assert.equal(staleSideText, "侧边残留旧草稿", "未同步的陈旧侧边面板不得被意外覆写");
    assert.equal(control.dataset.state, "optimized");
    optState.hosts.delete(staleSideHost);

    // 反向场景：侧边面板发起优化后切到文件标签（仅隐藏未销毁），优化完成应同步更新其隐藏 DOM 且不抢焦
    context.scope = "side-hidden-2";
    prompt.value = "侧边原稿";
    let focusCount = 0;
    const origPane = context.testPane;
    context.testFocusHook = () => { focusCount++; };
    const respH = deferred();
    h.respond = () => respH.promise;
    const taskH = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");
    origPane.visible = false;
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0, "隐藏侧边标签不得取消优化");
    respH.resolve({ state: "completed", result: { state: "completed", text: "侧边优化完成稿", totalTokens: 15 } });
    await taskH;
    assert.equal(prompt.value, "侧边优化完成稿", "隐藏但仍保留原草稿 DOM 的侧边面板应在完成时同步更新");
    assert.equal(h.draftMap.get("side-hidden-2")?.text, "侧边优化完成稿");
    assert.equal(focusCount, 0, "隐藏面板更新绝不能抢焦");
    origPane.visible = true;
    context.updateComposer();
    assert.equal(control.dataset.state, "optimized", "切回侧边标签后应立即呈现淡绿色恢复原提示词态");
  }

  // 静态契约核对：conversation-pane.js 区分 rebind/bumpBinding(resetToken) 的 expectDraftRestore，queued-edit.js 与 draft-restore.js 同步清理优化态
  assert.match(remoteSource.moduleText("features/conversation/conversation-pane.js"),
    /composerController\?\.onRebind\?\.\(\{\s*expectDraftRestore:\s*resetToken !== false\s*\}\)/);
  assert.match(remoteSource.moduleText("features/composer/session-send-controller.js"),
    /function onRebind\(\{\s*expectDraftRestore = true\s*\} = \{\}\)/);
  assert.match(remoteSource.moduleText("features/queue/queued-edit.js"),
    /cancelPromptOptimizationForScope\(promptOptimizationScopeKey\(privateInputScope\(session\), edit\.threadId, edit\.editId\)/);
  assert.match(remoteSource.moduleText("features/composer/draft-restore.js"),
    /clearPromptOptimizations\(\{\s*notifyServer:\s*false\s*\}\)/);
});


function mermaidRootsHarness() {
  const observers = [], rendered = [];
  class Observer {
    constructor(callback, options) {
      this.callback = callback; this.options = options; this.blocks = new Set(); this.disconnected = false;
      observers.push(this);
    }
    observe(block) { this.blocks.add(block); }
    unobserve(block) { this.blocks.delete(block); }
    disconnect() { this.disconnected = true; this.blocks.clear(); }
  }
  const context = vm.createContext({ nativeConnectionVersion: 1,
    IntersectionObserver: Observer, document: { documentElement: { dataset: { theme: "light" } } },
    renderMermaidBlock: (block, callback) => { rendered.push(block); callback?.(); },
  });
  vm.runInContext(markdownRendererSource.slice(markdownRendererSource.indexOf("  const diagramRoots ="),
    markdownRendererSource.indexOf("  function renderMermaidBlock(")), context);
  const root = name => {
    const block = { name, isConnected: true, querySelector: () => ({ textContent: "flowchart TD; A --> B" }) };
    return { isConnected: true, blocks: [block], querySelectorAll() { return this.blocks; },
      contains(value) { return this.blocks.includes(value); } };
  };
  return { context, observers, rendered, root };
}


test("消息与文件分别观察 Mermaid，打开文件不会取消消息里的离屏图表", () => {
  const h = mermaidRootsHarness(), messages = h.root("message"), files = h.root("file");
  h.context.renderMermaidBlocks(messages);
  h.context.renderMermaidBlocks(files);
  assert.equal(h.observers.length, 2);
  assert.equal(h.observers[0].disconnected, false);
  assert.equal(h.observers[0].options.root, messages);
  assert.equal(h.observers[1].options.root, files);
  for (const observer of h.observers)
    observer.callback([...observer.blocks].map(target => ({ target, isIntersecting: true })));
  assert.deepEqual(h.rendered.map(block => block.name), ["message", "file"]);
  h.context.renderMermaidBlocks(messages);
  assert.equal(h.observers.length, 2, "重新扫描复用当前容器的观察器");
});


test("文件关闭、容器移除或主题更新后，旧 Mermaid 任务不能写回新内容", () => {
  const h = mermaidRootsHarness(), messages = h.root("message"), files = h.root("file");
  h.context.renderMermaidBlocks(messages); h.context.renderMermaidBlocks(files);
  const message = messages.blocks[0], file = files.blocks[0];
  message.mermaidKey = "message-key"; file.mermaidKey = "file-key";
  h.context.releaseMermaidBlocks(files);
  assert.equal(h.observers[1].disconnected, true);
  assert.equal(h.context.currentDiagramBlock(file, "file-key"), false);
  assert.equal(h.context.currentDiagramBlock(message, "message-key"), true);
  message.mermaidKey = "new-theme";
  assert.equal(h.context.currentDiagramBlock(message, "old-theme"), false);
  assert.equal(message.mermaidKey, "new-theme", "旧任务不能清除新主题标识");
  h.context.renderMermaidBlocks(files);
  files.isConnected = false;
  h.context.renderMermaidBlocks(messages);
  assert.equal(h.observers[2].disconnected, true);
});


test("文件图表只在当前 Markdown 预览扫描，并使用文件自己的布局事务", () => {
  const calls = [], body = {};
  const context = vm.createContext({ nativeConnectionVersion: 1,
    disposed: false, route: { kind: "file" }, contentResponse: { kind: "text" }, sourceMode: false, body,
    renderMermaidBlocks: (root, _onRender, withLayout) => { calls.push(root); withLayout(() => calls.push("change")); },
    withStableMessageLayout: (root, change) => { assert.equal(root, body); calls.push("layout"); change(); },
  });
  const source = awaitSource => awaitSource.slice(awaitSource.indexOf("  function refreshFileDiagrams()"),
    awaitSource.indexOf("  const diagramThemeObserver ="));
  vm.runInContext(source(sessionFiles), context);
  context.refreshFileDiagrams();
  assert.deepEqual(calls, [body, "layout", "change"]);
  for (const change of [
    () => { context.sourceMode = true; },
    () => { context.sourceMode = false; context.route = { kind: "list" }; },
    () => { context.route = { kind: "file" }; context.disposed = true; },
  ]) { change(); context.refreshFileDiagrams(); }
  assert.equal(calls.length, 3, "源码、目录和已销毁页面不继续渲染");
});


test("首次目录尚未返回时可以搜索文件，不把两侧空 root 当成缓存命中", async () => {
  for (const listResponse of [null, undefined]) {
    const results = [{ name: "diagram.md", path: "docs/diagram.md", kind: "file" }];
    const reads = [];
    const context = vm.createContext({ nativeConnectionVersion: 1,
      responses: new Map(), listResponse, searchMatches: null, searchEpoch: 0, searchController: null,
      route: { kind: "list" }, AbortController, listStatus: {},
      listing: { location: { set() {} } }, renderDirectory() {}, message() {},
      read: async (...input) => { reads.push(input); return { root: "/project", files: results, truncated: false }; },
    });
    vm.runInContext(sessionFiles.slice(sessionFiles.indexOf("  async function searchProject("),
      sessionFiles.indexOf("  async function openFile(")), context);
    await context.searchProject("diagram.md");
    assert.equal(reads.length, 1);
    assert.equal(reads[0][3], "diagram.md");
    assert.equal(context.searchMatches, results);
  }
});

test("显式历史回退后迟到成功回执不能复活旧输入，新消息仍可正常确认", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1,
    session: { device: { id: "device" } }, selectedId: "main",
    privateInputScope: () => "scope",
  });
  installSentMessageDisplayHarness(context);
  const old = { threadId: "main", clientUserMessageId: "old-client", prompt: "旧问题" };
  const result = { ok: true, threadId: "main", clientUserMessageId: "old-client", deliveryState: "accepted" };
  assert.equal(context.confirmSendDisplay(old, result), true);
  context.clearSentMessageDisplays("main", { retire: true });
  assert.equal(context.confirmSendDisplay(old, result), false);
  assert.equal(context.sentMessageDisplays.size, 0);
  const next = { threadId: "main", clientUserMessageId: "new-client", prompt: "新问题" };
  const nextResult = { ...result, clientUserMessageId: "new-client" };
  assert.equal(context.confirmSendDisplay(next, nextResult), true);
  context.clearSentMessageDisplays("main");
  assert.equal(context.confirmSendDisplay(next, nextResult), true, "普通展示缓存清理不撤销有效发送");
});


test("详情错误已进入展示队列后再删除会话，也不能覆盖成功提示", async () => {
  for (const retire of [true, false]) {
    const h = queueReloadHarness(), { context } = h;
    const failure = Object.assign(new Error("Codex 操作失败：thread not loaded: main"), { code: 409 });
    context.reloadThread = () => {
      const promise = Promise.reject(failure);
      if (retire) queueMicrotask(() => {
        context.threadDeleted = id => id === "main";
        context.selectedId = null; context.selectionVersion++;
      });
      return promise;
    };
    context.scheduleReload(); h.runTimers();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.notices, retire ? [] : [failure.message]);
  }
});


test("pauseQueued 与 resumeQueued 回执核对校验 messageId、兼容旧快照、空闲恢复补刷且 404 不误判引导成功", async () => {
  // 1) pauseQueued 走回执恢复（服务端带 messageId）：正常落盘并清除 pending。
  const h1 = queuedReceiptHarness();
  const op1 = h1.invoke("pauseQueued");
  h1.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await op1;
  assert.equal(h1.context.pending.action, "pauseQueued");
  const check1 = h1.context.resolvePending();
  h1.receipt(1, "completed", {
    ok: true, threadId: "main", messageId: "queued-a", queueEpoch: "current", queueRevision: 2,
    queuedMessages: [{ id: "queued-a", text: "原队列正文", manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复" }],
  });
  await check1;
  assert.equal(h1.context.pending, null);
  assert.equal(h1.context.thread.queuedMessages[0].manualPaused, true);

  // 2) resumeQueued 走回执恢复（兼容旧版无 messageId 但有 queuedMessages 快照）且空闲态补调 scheduleReload。
  const h2 = queuedReceiptHarness();
  h2.context.isActiveThread = () => false;
  h2.context.thread.queuedMessages = [{ id: "queued-a", text: "原队列正文", manualPaused: true }];
  const op2 = h2.invoke("resumeQueued");
  h2.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await op2;
  const check2 = h2.context.resolvePending();
  h2.receipt(1, "completed", {
    ok: true, threadId: "main", queueEpoch: "current", queueRevision: 3,
    queuedMessages: [{ id: "queued-a", text: "原队列正文", manualPaused: false, pausedReason: null }],
  });
  await check2;
  assert.equal(h2.context.pending, null, "兼容无 messageId 但含队列快照的旧版 resumeQueued 回执不得死锁");
  assert.ok(h2.refreshes.includes("scheduleReload"), "空闲态回执恢复 resumeQueued 应触发 scheduleReload");

  // 3) messageId 显式不匹配时仍保持拒绝并保留 pending；steerQueued 缺少 messageId 仍严格拒绝。
  const h3 = queuedReceiptHarness();
  const op3 = h3.invoke("pauseQueued");
  h3.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await op3;
  const check3 = h3.context.resolvePending();
  h3.receipt(1, "completed", {
    ok: true, threadId: "main", messageId: "other-msg", queueEpoch: "current", queueRevision: 2, queuedMessages: [],
  });
  await check3;
  assert.equal(h3.context.pending?.action, "pauseQueued", "messageId 不匹配必须拒绝放行");

  // 4) Antigravity / Claude 场景下 pauseQueued 查回执 404 时，绝不误走 steerQueued 历史确认。
  const h4 = queuedReceiptHarness({ side: "agy-thread-1" });
  let steerConfirmed = 0;
  h4.context.confirmQueuedSteerDisplay = () => { steerConfirmed++; };
  const op4 = h4.context.pauseQueuedMessage("agy-thread-1", "queued-a");
  h4.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await op4;
  const check4 = h4.context.resolvePending();
  h4.requests[1].reject(Object.assign(new Error("not found"), { code: 404 }));
  await check4;
  assert.equal(steerConfirmed, 0, "pauseQueued 遇 404 不得误判为引导成功");
  assert.equal(h4.context.pending?.receiptMissing, true);
  assert.equal(h4.requests.length, 2, "非 steerQueued 遇 404 不应再发 /api/read/queue 或 /api/read/history");

  // 5) 404 (receiptMissing) 与损坏 (unavailable) 终态必须开放“已人工确认”入口，弹窗使用队列语义文案，
  // 确认解锁后刷新队列避免死锁；若弹窗打开期间切换授权代次则拒绝误解锁。
  const confirmTitles = [];
  h4.context.confirmAction = async title => { confirmTitles.push(title); return true; };
  h4.context.renderPending();
  const banner404 = h4.area.children.at(-1);
  const manualBtn404 = banner404.children.find(node => node.label === "已人工确认");
  assert.ok(manualBtn404, "pauseQueued 404 终态必须提供已人工确认入口");
  await manualBtn404.action();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(confirmTitles[0], "解除队列操作锁定");
  assert.equal(h4.context.pending, null);
  assert.ok(h4.refreshes.includes("queue"), "人工确认解锁队列回执后应刷新队列同步服务端状态");

  const h5 = queuedReceiptHarness();
  h5.context.confirmAction = async () => { h5.context.recoveryGeneration++; return true; };
  h5.context.savePending({
    id: "corrupted-rec", action: "resumeQueued", payload: { threadId: "main", messageId: "queued-a" },
    deviceId: "device-a", receiptSurface: "main", invalid: true, time: Date.now() - 60000,
  });
  h5.context.renderPending();
  const bannerUnavailable = h5.area.children.at(-1);
  const manualBtnUnavailable = bannerUnavailable.children.find(node => node.label === "已人工确认");
  assert.ok(manualBtnUnavailable, "损坏的 resumeQueued 回执必须提供已人工确认解锁入口");
  await manualBtnUnavailable.action();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h5.context.pending, "确认弹窗期间切换授权代次不得误清 pending 或刷新队列");
  assert.deepEqual(h5.refreshes, []);

  // 6) resumeQueued 直接返回 409 或经回执核对返回 failed 时自动刷新队列；但 401 恢复期及 notSubmitted 本地拦截不得误刷队列。
  const h6 = queuedReceiptHarness();
  h6.context.thread.queuedMessages = [{ id: "queued-a", text: "原队列正文", paused: true, manualPaused: true }];
  const op6 = h6.invoke("resumeQueued");
  h6.requests[0].reject(Object.assign(new Error("该消息因异常或重启已暂停，请直接重试或引导"), { code: 409 }));
  await op6;
  assert.equal(h6.context.pending, null);
  assert.deepEqual(h6.refreshes, ["queue"], "resumeQueued 直接 409 失败后必须刷新队列同步为系统暂停态");

  const h7 = queuedReceiptHarness();
  const op7 = h7.invoke("resumeQueued");
  h7.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await op7;
  const check7 = h7.context.resolvePending();
  h7.receipt(1, "failed", { ok: false, code: 409, message: "该消息因异常或重启已暂停，请直接重试或引导" });
  await check7;
  assert.equal(h7.context.pending, null);
  assert.deepEqual(h7.refreshes, ["queue"], "resumeQueued 回执核对 failed 后必须刷新队列同步状态");

  const h8 = queuedReceiptHarness();
  const op8 = h8.invoke("resumeQueued");
  h8.context.connected = false;
  h8.requests[0].reject(Object.assign(new Error("登录已失效"), { code: 401 }));
  await op8;
  assert.deepEqual(h8.refreshes, [], "401/断连恢复期不得误触发 reloadQueue");

  const h9 = queuedReceiptHarness();
  const op9 = h9.invoke("pauseQueued");
  h9.requests[0].reject(Object.assign(new Error("会话正在删除"), { code: 409, notSubmitted: true }));
  await op9;
  assert.deepEqual(h9.refreshes, [], "notSubmitted 本地拦截不得误触发 reloadQueue");
});


test("排队压缩仅在空闲时重试，成功回执也不伪造用户正文或引导占位", async () => {
  const h = queuedReceiptHarness();
  h.context.thread.queuedMessages[0].action = "compact";
  await h.invoke("steerQueued");
  assert.equal(h.requests.length, 0);
  h.context.isActiveThread = () => false;
  h.context.confirmQueuedSteerDisplay("main", "queued-a", { confirmed: true, deliveryState: "accepted" });
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  const operation = h.invoke("steerQueued");
  assert.equal(h.context.pendingSteer, null);
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  h.receipt(0, "completed", { ok: true, threadId: "main",
    queueEpoch: "current", queueRevision: 2, queuedMessages: [] });
  await operation;
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  assert.equal(h.context.thread.queuedMessages.length, 0);
  assert.equal(h.draft.text, "操作期间保留的普通草稿");
});


test("历史编辑提交前持久保存修改文字，不能把普通输入框草稿误作编辑内容", async () => {
  const h = queuedReceiptHarness(), writes = [];
  h.context.setRecoveryScope = value => { h.context.recoveryScope = value; };
  h.context.recoveryStore.put = async (_scope, entries) => { writes.push(...entries); };
  const ordinary = h.draft.text;
  const payload = { threadId: "main", turnId: "old-turn", messageId: "old-message",
    prompt: "修改后的历史问题", historyHead: "native-head", clientUserMessageId: "edited-client" };
  const submission = h.context.mutate("editMessage", payload, { reliable: true });
  await new Promise(resolve => setImmediate(resolve));
  const record = writes.find(entry => entry.kind === "pending").value;
  assert.equal(record.draft.text, payload.prompt);
  assert.equal(record.payload.clientUserMessageId, "edited-client");
  assert.equal(h.draft.text, ordinary, "编辑不能覆盖原有普通草稿");
  assert.equal(h.context.ordinaryInputRecord(record), true, "失败后的编辑文字可沿用草稿恢复");
  h.receipt(0, "completed", { ok: true, threadId: "main", deliveryState: "accepted",
    clientUserMessageId: "edited-client" });
  await submission;
  assert.equal(h.draft.text, ordinary);
});


test("Claude 引导确认前不展示正文，成功后保留一份消息", async () => {
  const h = queuedReceiptHarness();
  h.context.thread.backend = "claude";
  const operation = h.invoke("steerQueued");
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  h.receipt(0, "completed", { ok: true, threadId: "main", scope: "all",
    queuedMessages: h.context.thread.queuedMessages, queuedEdits: [] });
  await operation;
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 1);
  assert.equal(h.context.pendingSteer, null);
  assert.equal(h.context.pending, null);
  assert.equal(h.requests.length, 1);
  assert.equal(h.draft.text, "操作期间保留的普通草稿");
});


test("引导原生正文早于回执时按身份接收，确认前不凭同文问题展示消息", async () => {
  const h = queuedReceiptHarness();
  h.context.thread.queuedMessages[0].clientUserMessageId = "old-client";
  const operation = h.invoke("steerQueued"), preview = h.context.pendingSteer;
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  h.context.turns.set("active-turn", { id: "active-turn", status: "inProgress", items: [
    { id: "original", type: "userMessage", clientId: "initial-client",
      content: [{ type: "text", text: preview.text }] },
  ] });
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 1,
    "同文初始问题不能被误判为引导已送达");
  h.context.turns.get("active-turn").items.push({
    id: "server-steer", type: "userMessage", clientId: "restored-client",
    restoreMessage: { id: "queued-a" }, content: [{ type: "text", text: preview.text }],
  });
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 2);
  h.completed(0);
  await operation;
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 2, "成功回执不能重复插入引导正文");
  assert.equal(h.context.pendingSteer, null);
  assert.equal(h.requests.length, 1);
});


test("引导成功后历史空档和迟到读取不移除正文，也不影响后续引导", async () => {
  const reload = deferred(), h = queuedReceiptHarness({ refresh: () => reload.promise });
  const operation = h.invoke("steerQueued"), preview = h.context.pendingSteer;
  h.completed(0);
  await operation;
  assert.equal(h.context.pendingSteer, null);
  const displayed = h.context.withSentMessageDisplays().flatMap(turn => turn.items);
  assert.equal(displayed.length, 1);
  assert.equal(displayed[0].content[0].text, preview.text);
  reload.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 1,
    "成功后的读取缺项不能清掉已确认内容");
  const laterReload = deferred(), later = queuedReceiptHarness({ refresh: () => laterReload.promise });
  const laterOperation = later.invoke("steerQueued");
  later.completed(0);
  await laterOperation;
  const nextPreview = { threadId: "main", messageId: "queued-b", text: "下一条消息" };
  later.context.pendingSteer = nextPreview;
  laterReload.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(later.context.pendingSteer, nextPreview);
});


test("已收到原生消息时回执立即确认，慢查询、旧授权和发送占位不能误判", async () => {
  const reads = [], late = deferred();
  const current = { action: "send", deviceId: "device-a",
    payload: { threadId: "thread-a", clientUserMessageId: "client-a" } };
  const context = vm.createContext({ nativeConnectionVersion: 1,
    session: { device: { id: "device-a" }, capabilities: { queueSendRecovery: true } },
    selectedId: "thread-a", turns: new Map(), pendingSendRequest: null,
    api: async (...args) => { reads.push(args); return late.promise; },
  });
  vm.runInContext(sourceSection("function acc"), context);
  const waiting = context.confirmPendingSend(current);
  assert.equal(reads.length, 1);
  context.turns.set("turn", { id: "turn", items: [
    { type: "userMessage", id: "server-user", clientId: "client-a" },
  ] });
  const accepted = await context.confirmPendingSend(current);
  assert.equal(accepted.deliveryState, "accepted");
  assert.equal(accepted.messageId, "server-user");
  assert.equal(reads.length, 1, "无需再查询已确认的原生消息");
  assert.equal(await context.confirmPendingSend({ ...current, deviceId: "other-device" }), null);
  assert.equal(await context.confirmPendingSend(current, { threadId: "other-thread" }), null);
  late.resolve({ confirmed: false });
  await waiting;
  for (const patch of [
    { pendingUserMessageAdmission: true },
    { id: null },
    { items: [{ type: "userMessage", clientId: "client-a", remotePendingInput: true }] },
    { items: [{ type: "steeringUserMessage", clientId: "client-a", status: "pending" }] },
  ]) {
    context.turns.set("turn", { id: "turn", items: [
      { type: "userMessage", id: "server-user", clientId: "client-a" },
    ], ...patch });
    assert.equal(await context.confirmPendingSend(current), null);
  }
});


test("侧边引导在实时轮次、重进历史与迟到旧状态中只显示一份正文", () => {
  const h = vm.createContext({ nativeConnectionVersion: 1,
    turns: new Map(), itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(),
    partialItems: new Map(), enrichTurnTranscriptEvents: value => value,
    reconcileConfirmedInputOrder: () => false,
  });
  vm.runInContext((sourceSection("function normalizeDi") + "\n" + sourceSection("function mergeRe") + "\n" + sourceSection("function mergeHi", "async functi")), h);
  const steer = { id: "local", type: "steeringUserMessage", status: "accepted",
    serverUserMessageId: "server", clientUserMessageId: "logical", input: [{ type: "text", text: "补充正文" }] };
  const marker = { id: "server", type: "steered" };
  for (const items of [[steer, marker], [marker, steer]]) {
    const turn = h.mergeHistoryTurn({ id: "turn", status: "completed", items }, 0);
    assert.equal(turn.items.length, 1);
    assert.equal(turn.items[0].type, "userMessage");
    assert.equal(turn.items[0].content[0].text, "补充正文");
    h.turns.set(turn.id, turn);
    assert.equal(h.mergeItemProjection(turn.items[0], marker).type, "userMessage");
    const stale = h.mergeHistoryTurn({ id: "turn", status: "completed", items: [marker] }, 100);
    assert.equal(stale.items[0].type, "userMessage", "迟到旧分页不能再次抹掉正文");
    h.turns.clear();
  }
});


test("定时消息撤回先可靠保存原输入，未知回执刷新后只查询原请求并回填一次", async () => {
  const first = queuedReceiptHarness(), writes = [], restored = [];
  first.context.setRecoveryScope = value => { first.context.recoveryScope = value; };
  first.context.recoveryStore.put = async (_scope, entries) => { writes.push(...entries); };
  first.context.applyScheduledMessageWithdrawal = async (record, result) => { restored.push([record.id, result]); };
  const payload = { threadId: "main", messageId: "scheduled-a", expectedUpdatedAtMs: 10 };
  const original = { ok: true, threadId: "main", messageId: "scheduled-a", sendAtMs: Date.now() + 60_000,
    draft: { threadId: "main", prompt: "完整原输入", files: [{ kind: "file", name: "原附件.txt" }] } };
  const operation = first.context.mutate("withdrawScheduledMessage", payload, { reliable: true, recoveryData: original });
  await settle();
  assert.equal(writes[0].kind, "pending");
  assert.deepEqual(writes[0].value.scheduledMessageData, original);
  assert.equal(writes[0].value.draft.text, first.draft.text);
  assert.equal(first.requests.length, 1);
  const id = first.requests[0].requestId;
  first.receipt(0, "unknown", { outcomeUnknown: true });
  await assert.rejects(operation, /未知/);
  assert.equal(first.requests[1].path, `/api/receipts/${id}`);
  first.receipt(1, "unknown", { outcomeUnknown: true }); await settle();
  assert.equal(restored.length, 0);
  first.context.renderPending();
  assert.match(first.area.children[0].text, /定时消息撤回/);
  assert.deepEqual(first.area.children[0].children.map(node => node.label), ["查回执"]);
  const reopened = queuedReceiptHarness({ disk: first.disk });
  reopened.context.applyScheduledMessageWithdrawal = first.context.applyScheduledMessageWithdrawal;
  reopened.context.reloadScheduledMessages = async () => {};
  assert.equal(reopened.context.pending.invalid, undefined);
  const check = reopened.context.resolvePending();
  reopened.receipt(0, "completed", original);
  await check;
  assert.equal(restored.length, 1);
  assert.equal(restored[0][0], id);
  assert.equal(reopened.context.pending, null);
  assert.equal(reopened.requests.filter(request => request.path.startsWith("/api/action/")).length, 0);
  assert.equal(reopened.clearedDrafts.length, 0, "撤回不能走普通发送的清稿分支");
});


test("定时消息撤回无法可靠备份时不提交，回填失败继续保留原请求", async () => {
  const h = queuedReceiptHarness();
  const payload = { threadId: "main", messageId: "scheduled-a", expectedUpdatedAtMs: 10 };
  h.context.recoveryStore.put = async () => { throw new Error("磁盘不可写"); };
  await assert.rejects(h.context.mutate("withdrawScheduledMessage", payload,
    { reliable: true, recoveryData: { draft: { prompt: "原文" } } }), /磁盘不可写/);
  assert.equal(h.requests.length, 0);
  const next = queuedReceiptHarness();
  next.context.applyScheduledMessageWithdrawal = async () => { throw new Error("草稿保存失败"); };
  const operation = next.context.mutate("withdrawScheduledMessage", payload, { reliable: true });
  await settle();
  next.receipt(0, "completed", { ok: true });
  await assert.rejects(operation, /草稿保存失败/);
  assert.ok(next.context.pending);
  assert.ok(next.timers.size);
});


test("队列引导和删除unknown保留原回执，刷新只读恢复且不清普通草稿", async () => {
  for (const action of ["steerQueued", "removeQueued"]) {
    const first = queuedReceiptHarness(), original = structuredClone(first.draft);
    const operation = first.invoke(action);
    assert.equal(first.requests.length, 1);
    const id = first.requests[0].requestId;
    assert.equal(first.context.pending.id, id);
    first.receipt(0, "unknown", { ok: false, outcomeUnknown: true });
    await operation;
    assert.equal(first.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0,
      "未知引导回执不能展示正文");
    assert.equal(first.notices.length, 0, "快速返回未确认时不得抢先弹出错误提示");
    assert.equal(first.requests[1].path, `/api/receipts/${id}`);
    await first.invoke(action);
    await first.invoke(action === "steerQueued" ? "removeQueued" : "steerQueued");
    assert.equal(first.requests.length, 2, "未知期间不能再次引导、删除或普通发送补偿");
    first.receipt(1, "unknown", { ok: false, outcomeUnknown: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(first.context.pending.id, id);
    first.context.renderPending();
    assert.equal(first.area.children.length, 1, "真实 unknown 可以立即核对，不按等待时长推断异常");
    const banner = first.area.children[0];
    assert.match(banner.text, /正在确认队列.*结果/);
    assert.deepEqual(banner.children.map(node => node.label), ["查回执"]);
    assert.match(banner.children[0].aria, /只查询原队列操作回执/);
    assert.deepEqual(first.draft, original);

    const reopened = queuedReceiptHarness({ disk: first.disk });
    assert.equal(reopened.context.pending.id, id, "刷新必须接受这两个既有动作的原记录");
    assert.equal(reopened.context.pending.invalid, undefined);
    reopened.draft.text = "刷新后继续编辑的新普通稿";
    const retained = structuredClone(reopened.draft);
    const recovery = reopened.context.resolvePending();
    assert.equal(reopened.requests.length, 1);
    assert.equal(reopened.requests[0].path, `/api/receipts/${id}`);
    reopened.completed(0);
    await recovery;
    assert.equal(reopened.context.pending, null);
    assert.equal(reopened.disk.getItem("elves-pending"), null);
    assert.deepEqual(reopened.draft, retained);
    assert.deepEqual(reopened.clearedDrafts, []);
    assert.equal(reopened.requests.filter(request => request.path.startsWith("/api/action/")).length, 0);
    assert.deepEqual(reopened.refreshes, [action === "steerQueued" ? "thread" : "queue"]);
    assert.equal(reopened.context.withSentMessageDisplays().flatMap(turn => turn.items).length,
      action === "steerQueued" ? 1 : 0, "原回执恢复后才确认引导正文，删除不产生正文");
  }
});


test("队列写回包中断仍只查同一原回执，明确失败解锁且保留普通草稿", async () => {
  for (const action of ["steerQueued", "removeQueued"]) {
    const fixture = queuedReceiptHarness(), original = structuredClone(fixture.draft);
    const operation = fixture.invoke(action), id = fixture.requests[0].requestId;
    fixture.requests[0].reject(new TypeError("response body interrupted"));
    await operation;
    assert.equal(fixture.notices.length, 0, "传输中断不等于原生操作失败，等待原回执期间不立即弹红提示");
    assert.equal(fixture.context.pending.id, id);
    assert.equal(fixture.requests[1].path, `/api/receipts/${id}`);
    fixture.receipt(1, "failed", { ok: false, code: 409, message: "原队列已过期" });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(fixture.notices.some(item => item.error === true && item.message === "原队列已过期"));
    assert.equal(fixture.context.pending, null);
    assert.deepEqual(fixture.draft, original);
    assert.deepEqual(fixture.clearedDrafts, []);
    assert.equal(fixture.requests.filter(request => request.path.startsWith("/api/action/")).length, 1);
    assert.deepEqual(fixture.refreshes, []);
  }
});


test("队列写请求仍在途时并发读取的404不显示未确认，不重复提交", async () => {
  const h = queuedReceiptHarness(), operation = h.invoke("steerQueued");
  const current = h.context.pending, read = h.context.resolvePending(current);
  assert.equal(h.requests[1].path, `/api/receipts/${current.id}`);
  h.requests[1].reject(Object.assign(new Error("未找到"), { code: 404 }));
  await read;
  current.time -= 300000;
  h.context.renderPending();
  assert.equal(h.area.children.length, 0);
  assert.equal(h.context.pending, current);
  assert.deepEqual(h.notices, []);
  h.completed(0);
  await operation;
  assert.equal(h.context.pending, null);
  assert.equal(h.requests.filter(r => r.path.startsWith("/api/action/")).length, 1);
});


test("可靠权限提交明确409失败直接释放原回执，不留查回执横幅", async () => {
  const h = queuedReceiptHarness();
  const action = h.context.mutate("setPermissions", { threadId: "main", permissionMode: "default" }, { reliable: true });
  h.requests[0].reject(Object.assign(new Error("权限配置已变化"), { code: 409 }));
  await assert.rejects(action, /权限配置已变化/);
  assert.equal(h.context.pending, null);
  assert.equal(h.requests.length, 1, "明确失败不需要查询原回执");
});


test("发送已明确失败时恢复草稿出错，不得再次改成送达未知", async () => {
  const h = queuedReceiptHarness();
  h.context.pending = { id: "original", action: "send", deviceId: "device-a", receiptState: "unknown",
    payload: { threadId: "main", clientUserMessageId: "message", prompt: "保留原输入" } };
  h.context.recoverFailedInput = async () => { throw new Error("存储暂时不可用"); };
  const check = h.context.resolvePending();
  h.receipt(0, "failed", { ok: false, notSent: true, message: "原生明确拒绝" });
  await check;
  assert.equal(h.context.pending.receiptState, "failed");
  h.context.renderPending();
  assert.equal(h.area.children.length, 0, "失败后只保留草稿恢复错误，不再要求核对送达");
});


test("队列原回执404或结果身份不符继续保锁，不重复写入", async () => {
  for (const action of ["steerQueued", "removeQueued"]) {
    const fixture = queuedReceiptHarness(), operation = fixture.invoke(action);
    const id = fixture.requests[0].requestId;
    fixture.receipt(0, "unknown", { ok: false, outcomeUnknown: true });
    await operation;
    fixture.requests[1].reject(Object.assign(new Error("original receipt missing"), { code: 404 }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.context.pending.id, id);
    assert.equal(fixture.context.pending.receiptMissing, true);
    assert.deepEqual(fixture.notices, [], "不存在的回执保持页内提示，不反复弹红色错误");
    const check = fixture.context.resolvePending();
    fixture.receipt(2, "completed", { ok: true, threadId: "other-thread", messageId: "queued-a" });
    await check;
    assert.equal(fixture.context.pending.id, id);
    await fixture.invoke(action);
    assert.equal(fixture.requests.filter(request => request.path.startsWith("/api/action/")).length, 1);
    assert.deepEqual(fixture.clearedDrafts, []);
  }
});


test("队列明确未派发的409立即结束等待，保留普通草稿且不查询不存在的回执", async () => {
  const h = queuedReceiptHarness(), original = structuredClone(h.draft);
  const operation = h.invoke("steerQueued");
  h.requests[0].reject(Object.assign(new Error("验收入口未开放此操作"),
    { code: 409, notSubmitted: true }));
  await operation;
  assert.equal(h.context.pending, null);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.draft, original);
  assert.deepEqual(h.clearedDrafts, []);
});


test("Claude 旧队列回执缺失时，以原生接收记录和当前队列核对残留，不能凭404假定完成", async () => {
  for (const delivered of [true, false]) {
    const h = queuedReceiptHarness(), original = structuredClone(h.draft);
    const threadId = "claude-12345678-1234-1234-1234-123456789abc";
    h.context.selectedId = threadId;
    h.context.thread.id = threadId;
    h.context.thread.backend = "claude";
    const operation = h.context.steerQueuedMessage(threadId, "queued-a");
    h.receipt(0, "unknown", { ok: false, outcomeUnknown: true });
    await operation;
    h.requests[1].reject(Object.assign(new Error("missing"), { code: 404 }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.requests[2].path, "/api/read/queue");
    h.requests[2].resolve({ ok: true, threadId, queuedMessages: [{ id: "other-message" }], queuedEdits: [] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.requests[3].path, "/api/read/history");
    h.requests[3].resolve({ ok: true, threadId, data: [{ items: [{
      type: "userMessage", clientId: delivered ? "queued-a" : "unrelated-message"
    }] }] });
    await new Promise(resolve => setImmediate(resolve));
    if (delivered) {
      assert.equal(h.context.pending, null);
      assert.deepEqual(h.context.thread.queuedMessages.map(message => message.id), ["other-message"]);
    } else {
      assert.equal(h.context.pending.receiptMissing, true);
      assert.equal(h.context.thread.queuedMessages[0].id, "queued-a");
    }
    assert.equal(h.requests.filter(request => request.path.startsWith("/api/action/")).length, 1);
    assert.deepEqual(h.notices, []);
    assert.deepEqual(h.draft, original);
    assert.deepEqual(h.clearedDrafts, []);
  }
});


test("正常可靠引导不等待后续会话读取，也不额外查询原回执", async () => {
  const read = deferred(), fixture = queuedReceiptHarness({ refresh: () => read.promise });
  const operation = fixture.invoke("steerQueued"), original = structuredClone(fixture.draft);
  fixture.completed(0);
  await operation;
  assert.equal(fixture.context.pending, null);
  assert.deepEqual(fixture.refreshes, ["thread"]);
  assert.equal(fixture.requests.length, 1, "正常成功不串行追加回执或队列读取");
  assert.deepEqual(fixture.draft, original);
  read.resolve();
});


test("旧授权的可靠请求错误不显示旧提示，不查询回执或改新pending", async () => {
  for (const action of ["send", "steerQueued", "removeQueued"]) {
    for (const change of ["device", "created-at", "generation"]) {
      const fixture = queuedReceiptHarness(), original = structuredClone(fixture.draft);
      const operation = fixture.context.mutate(action,
        { threadId: "main", messageId: "queued-a", prompt: "原提交", skills: [] }, { reliable: true }).catch(error => error);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(fixture.requests.length, 1);
      if (change === "generation") ++fixture.context.recoveryGeneration;
      else fixture.context.session = { ...fixture.context.session, device: {
        id: change === "device" ? "device-b" : "device-a", createdAtMs: change === "created-at" ? 2 : 1,
      } };
      const newPending = { id: "new-original-receipt", action: "send" };
      fixture.context.pending = newPending;
      fixture.requests[0].reject(Object.assign(new Error("old response failed"), { code: 503 }));
      await operation;
      assert.equal(fixture.context.pending, newPending);
      assert.deepEqual(fixture.notices, []);
      assert.equal(fixture.requests.length, 1);
      assert.deepEqual(fixture.refreshes, []);
      assert.deepEqual(fixture.draft, original);
    }
  }
});


test("停止回执cleanupPending仅提示清理尚未确认，正常清理仍显示原成功提示", async () => {
  for (const cleanupPending of [true, false]) {
    const fixture = queuedReceiptHarness(), operation = fixture.context.stopGeneration();
    assert.equal(fixture.requests[0].path, "/api/action/stop");
    fixture.receipt(0, "completed", { ok: true, threadId: "main", cleanupPending });
    await operation;
    assert.equal(fixture.notices.length, 1);
    assert.match(fixture.notices[0].message, cleanupPending ? /后台终端清理尚未确认/ : /已请求停止并清理/);
    assert.equal(fixture.context.stopping, false);
    assert.equal(fixture.requests.length, 1);
  }
});


function sidebarReadHarness() {
  const reads = [], notices = [];
  const context = {
    AbortController, pageLeaving: false, document: { hidden: false, activeElement: {} },
    foregroundReadGeneration: 0, sidebarVersion: 0, sidebarRequest: null,
    session: { device: { id: "device-a" }, readOnly: false },
    sidebarFilterDeviceId: "device-a", sidebar: null, selectedId: null,
    sidebarBusy: false, connected: true, sidebarReadRefreshSuppressions: new Set(),
    promoteReadPriority: () => {}, filterDeletedSidebar: () => {}, filterSideThreadSidebar: () => {},
    cacheDisplayData: () => {}, sidebarSnapshot: value => value, renderSidebar: () => {},
    threadDeletionLocked: () => false, threadDeleted: () => false,
    $: () => ({ contains: () => false }),
    notice: message => notices.push(message),
    mutate: async () => ({ ok: true }),
    api: async (path, payload) => {
      assert.equal(path, "/api/read/sidebar");
      const request = { ...deferred(), payload };
      reads.push(request);
      return request.promise;
    },
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    (sourceSection("function mergeIn", "function set") + "\n" + sourceSection("function clientUnreadBad", "async function l") + "\n" + sourceSection("function clientUnreadThr", "function sid")),
    (sourceSection("async function loadSideb", "function ren") + "\n" + sourceSection("function sidebarTime", "function sid")),
    sourceSection("async function changeSidebar("),
  ].join("\n"), context);
  const snapshot = pinned => ({
    recent: pinned ? [] : [{ id: "main", title: "主会话" }],
    pinnedThreads: pinned ? [{ id: "main", title: "主会话" }] : [],
    projects: [], nextCursor: null,
  });
  return { context, reads, notices, snapshot };
}


test("并发侧栏普通读取共享原请求，不在完成后重复读取", async () => {
  const { context, reads, snapshot } = sidebarReadHarness();
  const first = context.loadSidebar();
  const second = context.loadSidebar();
  const poll = context.loadSidebar(null, { resourcePriority: "background" });
  assert.equal(reads.length, 1);
  reads[0].resolve(snapshot(false));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 1);
  await Promise.all([first, second, poll]);
  assert.equal(context.sidebar.recent[0].id, "main");
});


test("置顶完成时已有旧侧栏读取，必须补读并显示新的置顶结果", async () => {
  const { context, reads, snapshot, notices } = sidebarReadHarness();
  const oldRead = context.loadSidebar();
  const pin = context.changeSidebar({ threadId: "main", pinned: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 1);
  reads[0].resolve(snapshot(false));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 2);
  reads[1].resolve(snapshot(true));
  await Promise.all([oldRead, pin]);
  assert.equal(context.sidebar.pinnedThreads[0].id, "main");
  assert.equal(context.sidebar.recent.length, 0);
  assert.equal(context.sidebarBusy, false);
  assert.deepEqual(notices, []);
});


test("侧栏旧请求失败后仍完成已要求的新读取，普通并发读不增加第三次请求", async () => {
  const { context, reads, snapshot } = sidebarReadHarness();
  const first = context.loadSidebar();
  const fresh = context.loadSidebar(null, { fresh: true });
  reads[0].reject(new Error("旧读取失败"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 2);
  const poll = context.loadSidebar();
  reads[1].resolve(snapshot(true));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 2);
  await Promise.all([first, fresh, poll]);
  assert.equal(context.sidebar.pinnedThreads[0].id, "main");
});


// [M1 VM 迁移] 原 2 条切片旧 history.js:loadHistory / historyRequest.latestPending 的前后台测试已改写为单源行为测试，
// 见 scripts/session-model.test.mjs“[M1] 单源 fetchSessionHistory 前后台代次隔离...”与 scripts/conversation-pane-parity.test.mjs Suite 7。

test("后台刷新任务退役后不阻挡前台刷新，也不覆盖新刷新所有权", async () => {
  const { context, refreshes } = lifecycle();
  const oldRefresh = context.refreshAll();
  context.refreshRequest.again = true;
  context.retireForegroundReads();
  const newRefresh = context.refreshAll({ fresh: true });
  const newRequest = context.refreshRequest;
  assert.equal(refreshes.length, 2);
  refreshes[0].resolve();
  await oldRefresh;
  assert.equal(context.refreshRequest, newRequest);
  assert.equal(refreshes.length, 2);
  refreshes[1].resolve();
  await newRefresh;
});


test("后台只取消显示读取，保留原写请求、未知回执、草稿和已显示内容", () => {
  const { context, pendingWrite } = lifecycle();
  const selection = new AbortController(), sidebar = new AbortController();
  const abortedReasons = [];
  const origMainPane = context.getMainConversationPane();
  context.getMainConversationPane = () => ({ ...origMainPane, abortReads: reason => abortedReasons.push(reason) });
  context.selectionController = selection;
  context.sidebarRequest = { controller: sidebar };
  const pending = context.pending, drafts = context.drafts, turns = context.turns;
  context.retireForegroundReads();
  assert.equal(selection.signal.aborted, true);
  assert.equal(sidebar.signal.aborted, true);
  assert.equal(abortedReasons.length, 1, "退后台必须通过主面板 abortReads 取消前台显示读取");
  assert.equal(pendingWrite.signal.aborted, false);
  assert.equal(context.pending, pending);
  assert.equal(context.pending.state, "unknown");
  assert.equal(context.drafts, drafts);
  assert.equal(context.turns, turns);
  assert.equal(context.drafts.get("thread-a"), "保留原草稿");
});
