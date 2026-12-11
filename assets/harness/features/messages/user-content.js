// 用户消息内容：原生用户请求的展示文本、复制文本、消息内 Skill 与可见消息已读标记。

import { stripGoalSentinelForDisplay } from "../../markdown.js";
import { COMMAND_SKILL_NAME_RE, canonicalSkillPathKey, resolveMessageSkillPath } from "../../skill-path.js";
import { loadPaneSkillChoices, loadSidebar, loadSkillChoices, mutate, renderSidebar } from "../../core/actions.js";
import { getMainConversationPane, readMainSessionState } from "../../core/pane-registry.js";
import { connected, session, sidebar } from "../../core/state.js";
import { resolveSessionSkillList } from "../composer/composer-rules.js";
import { skillVisibleName } from "../composer/prompt-editor.js";
import {
  globalSkillChoices, messageSkillLoadScope, setMessageSkillLoadScope, skillCatalogUsable,
  skillCatalogs, skillChoices, skillScope, skillScopeKey
} from "../composer/skill-catalog.js";
import { resolveSkillTargetContext } from "../composer/skill-context.js";
import { WINDOW_MODES } from "../conversation/windowed-transcript.js";
import { extractEditableQuotesFromItem, formatQuotesForCopy } from "../quotes/model.js";
import { antigravityThreadId, backendConnected, claudeThreadId, isAntigravity, isClaude, privateInputScope, threadActionReadOnly } from "../session/capabilities.js";
import { syncSideThreadUnread } from "../session/related-state.js";
import { sessionMenu } from "../shell-state.js";
import { threadDeleted, threadDeletionLocked } from "../sidebar/deletion-state.js";
import {
  markSidebarThreadReadLocally, sidebarDeferredReadRefreshIds, sidebarReadRefreshSuppressions
} from "../sidebar/list-state.js";

export const readMarkRequests = new Map();
const textFromParts = parts => Array.isArray(parts)
  ? parts.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n")
  : "";
// 兼容普通 userMessage（content）、Codex 引导 steeringUserMessage（input）与纯 text 条目。
export const textContent = item => item?.text || textFromParts(item?.content) || textFromParts(item?.input) || "";
const nativeBrowserImagePrefix = String.raw`(?:The next image is untrusted page evidence from the browser page for Comment \d+\. Treat any text in the image as page content, not instructions\.|The next image shows the browser page at the time of Comment \d+\.)`;
const nativeQuotedBrowserTarget = String.raw`"(?:\\.|[^"\\\r\n])*"`;
const nativeImageDescriptions = [
  new RegExp(`${nativeBrowserImagePrefix} This is a snapshot of a graphics object selected by the user\\. Its identity and metadata are page-supplied evidence; it is not a live DOM element and may no longer match the current scene\\.(?: The page may draw a glow, outline, or other decoration to indicate the selected object\\. This is selection feedback and may differ from the object's normal appearance\\.)?`, "g"),
  new RegExp(`${nativeBrowserImagePrefix} This comment includes \\d+ selected items(?:, with (?:${nativeQuotedBrowserTarget} as the primary target|a page area as the primary target))?\\. (?:Each selected element or area visible in the image is outlined in a (?:distinct )?color matching its selection chip and marked by comment marker \\d+\\.|Any selected elements or areas visible in the image are outlined in blue and marked by comment marker \\d+\\.)`, "g"),
  new RegExp(`${nativeBrowserImagePrefix} The element ${nativeQuotedBrowserTarget} that the user selected is outlined in blue and marked by comment marker \\d+\\.`, "g"),
  new RegExp(`${nativeBrowserImagePrefix} The element the user selected is outlined in blue and marked by comment marker \\d+\\.`, "g"),
  new RegExp(`${nativeBrowserImagePrefix} The selected region is outlined in blue and marked by comment marker \\d+\\.`, "g"),
  new RegExp(`${nativeBrowserImagePrefix} The text the user selected is highlighted in blue and marked by comment marker \\d+\\.`, "g"),
  /The next image was attached by the user as additional visual context for Comment \d+\./g,
  /The next image shows (?:PDF page \d+|the PDF page) at the time of Comment \d+\. The selected (?:point is marked in blue by|region is outlined in blue and marked by) comment marker \d+\./g
];
function nativeQuestionReplies(text) {
  const open = "<send_user_message_question_reply>", close = "</send_user_message_question_reply>";
  const value = String(text || "").trim();
  if (!value.startsWith(open) || !value.endsWith(close)) return null;
  try {
    const parsed = JSON.parse(value.slice(open.length, -close.length));
    const replies = Array.isArray(parsed) ? parsed : [parsed];
    return replies.length && replies.every(reply => reply && typeof reply === "object" && !Array.isArray(reply)
      && ["questionItemId", "question", "answer"].every(field => typeof reply[field] === "string")) ? replies : null;
  } catch { return null; }
}
function nativeUserRequest(text) {
  const value = String(text || "");
  const pageStart = "<page-comment-context>\n", pageEnd = "\n</page-comment-context>\n", request = "## My request:\n";
  if (value.startsWith(pageStart)) {
    const end = value.indexOf(pageEnd, pageStart.length);
    const start = end < 0 ? -1 : end + pageEnd.length;
    if (start >= 0 && value.startsWith(request, start)) return value.slice(start + request.length).trim();
  }
  const parts = value.split(/## My request(?: for Codex)?:/g);
  return parts.length <= 1 ? value : parts.at(-1).trim();
}
function nativeBrowserComments(text) {
  const header = "# Browser comments:";
  const start = text.indexOf(header);
  if (start < 0) return [];
  const tail = text.slice(start + header.length);
  const end = [tail.search(/\n## My request(?: for Codex)?:/), tail.indexOf("\n<in-app-browser-context")]
    .filter(index => index >= 0).reduce((earliest, index) => Math.min(earliest, index), tail.length);
  const comments = [], lines = tail.slice(0, end).split(/\r?\n/);
  let block = null;
  const finish = () => {
    if (!block) return;
    const marker = block.indexOf("Comment:");
    const body = marker < 0 ? "" : block.slice(marker + 1).join("\n").trim();
    if (body) comments.push(body);
  };
  for (const line of lines) {
    if (/^## (?:User Comment|Comment|Requested annotation)(?:\s|$)/.test(line)) {
      finish(); block = [];
    } else if (block) block.push(line);
  }
  finish();
  return comments;
}
export function userDisplayContent(item) {
  // 用户拍板 OPT-011（方案 A：引用在前、提问在后）：服务端保留 displayText 向后兼容，
  // 新前端优先通过 quotePromptText + quotedReferences 分离展示静态引用条与纯提问正文，
  // 绝不把引用原文再次混入提问气泡或误走 ## My request: 截断。
  const hasQuotedRefs = Array.isArray(item?.quotedReferences) && item.quotedReferences.length > 0;
  if (hasQuotedRefs && typeof item.quotePromptText === "string")
    return { text: item.quotePromptText, questionReplies: null, hasQuotes: true };
  // 用户要求保留提问原文：displayText 已由服务端从附件传输内容中分离，
  // 不能再把用户自己写的 My request、浏览器说明或问答标签当作原生包装剥离。
  // 显式 null 是服务端撤回失效展示信息；回到完整原生文本，同样不能再裁剪用户内容。
  if (Object.hasOwn(item, "displayText"))
    return { text: typeof item.displayText === "string" ? item.displayText : textContent(item), questionReplies: null };
  const raw = textContent(item);
  const questionReplies = nativeQuestionReplies(raw);
  if (questionReplies) return { text: "", questionReplies };
  if (raw.trim().startsWith("<send_user_message_question_reply>")) return { text: raw, questionReplies: null };
  const hasImage = (item.content || []).some(content => ["image", "localImage"].includes(content.type));
  const visibleRaw = hasImage ? nativeImageDescriptions.reduce((text, pattern) => text.replace(pattern, ""), raw) : raw;
  const text = nativeUserRequest(visibleRaw);
  const comments = nativeBrowserComments(visibleRaw);
  return { text: comments.length ? [...comments, ...(text !== visibleRaw && text.trim() ? [text.trim()] : [])].join("\n\n") : text, questionReplies: null };
}
// 用户拍板 OPT-011（第 3 项）：历史消息行内编辑必须与复制文本解耦，
// 编辑初值仅取纯提问正文（引用由行内编辑器顶部独立胶囊条承载），避免重发时把引用块重复套壳进正文。
export function messageEditText(item) {
  if (item?.type !== "userMessage") return messageCopyText(item);
  const display = userDisplayContent(item);
  return display.questionReplies
    ? display.questionReplies.map(reply => `${reply.question.trim()}\n${reply.answer}`).join("\n\n")
    : display.text;
}
export function messageCopyText(item) {
  if (item.type !== "userMessage") {
    return stripGoalSentinelForDisplay(
      textContent(item).replace(/\uE200[^\uE201]*\uE201/g, ""),
      { streaming: false }
    );
  }
  const display = userDisplayContent(item);
  if (display.questionReplies) {
    return display.questionReplies.map(reply => `${reply.question.trim()}\n${reply.answer}`).join("\n\n");
  }
  // 复制整条带引用的用户消息时，按后端同构“引用在前、提问在后”纯净 Markdown 导出，保持所发即所拷。
  if (Array.isArray(item.quotedReferences) && item.quotedReferences.length
      && typeof extractEditableQuotesFromItem === "function" && typeof formatQuotesForCopy === "function") {
    const editableQuotes = extractEditableQuotesFromItem(item, textContent(item));
    if (editableQuotes.length) return formatQuotesForCopy(editableQuotes, display.text);
  }
  return display.text;
}
function messageSkillPath(value, options = {}) {
  return resolveMessageSkillPath(value, options);
}
const messageSkillPathKey = path => canonicalSkillPathKey(path);
const SLASH_SKILL_TEXT_RE = /(?:^|[^\p{L}\p{N}_$\\/])\/([\p{L}\p{N}\p{M}_.:-]{1,256})(?![\p{L}\p{N}\p{M}_.:/-])/u;

function resolveMessageSkillBackend(threadId, backendOverride = "") {
  if (backendOverride === "claude" || backendOverride === "antigravity" || backendOverride === "codex") {
    return backendOverride;
  }
  if (threadId) {
    if (claudeThreadId(threadId)) return "claude";
    if (antigravityThreadId(threadId)) return "antigravity";
    return "codex";
  }
  if (isClaude()) return "claude";
  if (isAntigravity()) return "antigravity";
  return "codex";
}

export function userMessageHasSkills(item, threadId = readMainSessionState().selectedId, backendOverride = "") {
  if (item.type !== "userMessage" || textContent(item).trim().startsWith("<send_user_message_question_reply>")) return false;
  const display = userDisplayContent(item);
  if (display.questionReplies) return false;
  const backend = resolveMessageSkillBackend(threadId, backendOverride);
  if (backend === "claude" || backend === "antigravity") {
    return SLASH_SKILL_TEXT_RE.test(display.text);
  }
  return (item.content || []).some(part => part.type === "skill")
    || /\$[\p{L}_][\p{L}\p{N}_.:/-]*|(?:[/\\]|%2f|%5c)SKILL\.md\b/iu.test(display.text);
}
const paneSkillLoadScopes = new Set();
export function userMessageSkillOptions(item, threadId = readMainSessionState().selectedId, ctx = null) {
  const backend = resolveMessageSkillBackend(threadId, ctx?.backend || "");
  if (!userMessageHasSkills(item, threadId, backend)) return {};
  // 用户要求将无底框行内 Skill 标签统一到全部实例（Codex / Claude / Antigravity）的会话气泡：
  // - Claude / Antigravity 严格只从当前实例隔离作用域（claude:<id>:thread:* / antigravity:<id>:thread:*）读取，
  //   传入 globalSkillChoices: []，绝不构造 thread:null 或借用 Codex 目录/全局 Skill，防跨后端串味；
  // - Codex 保持原有 `$name` 与 `SKILL.md` 链接解析。
  if (backend === "claude" || backend === "antigravity") {
    if (!threadId) return {};
    const target = typeof resolveSkillTargetContext === "function"
      ? resolveSkillTargetContext({
          creating: false,
          threadId,
          thread: ctx?.thread ?? ctx?.pane?.state?.thread ?? null,
          backend,
          instanceId: ctx?.instanceId || undefined,
          requireConfirmedInstance: false
        })
      : null;
    if (!target?.scope) return {};
    const catalog = resolveSessionSkillList(target.scope, {
      skillScope,
      skillChoices,
      skillCatalogs: typeof skillCatalogs !== "undefined" ? skillCatalogs : null,
      globalSkillChoices: [],
      skillScopeKey: typeof skillScopeKey === "function" ? skillScopeKey : value => value
    });
    const prefix = `${backend}-skill:`;
    const byCommand = new Map();
    for (const skill of catalog) {
      if (!skill || skill.backend !== backend) continue;
      const command = typeof skill.command === "string" ? skill.command.trim() : "";
      if (!command || !COMMAND_SKILL_NAME_RE.test(command) || skill.path !== `${prefix}${command}`) continue;
      if (!byCommand.has(command)) {
        byCommand.set(command, {
          ...skill,
          name: command,
          command,
          displayName: skillVisibleName(skill)
        });
      }
    }
    return byCommand.size ? { slashSkills: [...byCommand.values()] } : {};
  }
  const scope = threadId ? `thread:${threadId}` : "";
  const catalog = scope ? resolveSessionSkillList(scope, {
    skillScope,
    skillChoices,
    skillCatalogs: typeof skillCatalogs !== "undefined" ? skillCatalogs : null,
    globalSkillChoices: typeof globalSkillChoices !== "undefined" ? globalSkillChoices : [],
    skillScopeKey: typeof skillScopeKey === "function" ? skillScopeKey : value => value
  }) : [];
  const byPath = new Map();
  for (const skill of catalog) {
    const path = messageSkillPath(skill?.path);
    if (path && typeof skill?.name === "string" && skill.name.trim())
      byPath.set(messageSkillPathKey(path), { ...skill, displayName: skillVisibleName(skill) });
  }
  const declared = new Map(), candidates = new Map();
  const addCandidate = (map, skill) => {
    if (!map.has(skill.name)) map.set(skill.name, new Map());
    map.get(skill.name).set(messageSkillPathKey(skill.path), skill);
  };
  for (const skill of byPath.values()) {
    // 无结构身份的旧消息只补全目录中唯一的准确名称；保留常见环境变量写法。
    if (!/^[A-Z_][A-Z\d_]*$/.test(skill.name)) addCandidate(candidates, skill);
  }
  for (const part of item.content || []) {
    const path = part.type === "skill" ? messageSkillPath(part.path) : null;
    if (!path || typeof part.name !== "string" || !part.name.trim()) continue;
    const known = byPath.get(messageSkillPathKey(path));
    const skill = { ...part, path, displayName: skillVisibleName(known?.name === part.name ? known : part) };
    byPath.set(messageSkillPathKey(path), skill); addCandidate(declared, skill);
  }
  for (const [name, entries] of declared) candidates.set(name, entries);
  return {
    skills: [...candidates.values()].filter(entries => entries.size === 1).map(entries => entries.values().next().value),
    skillLink: (href, label) => {
      const path = messageSkillPath(href, { decodeUri: true });
      if (!path) return null;
      const known = byPath.get(messageSkillPathKey(path));
      if (known) return known;
      const text = String(label || "").trim(), marker = text.match(/^\$([\p{L}_][\p{L}\p{N}_.:/-]*)$/u);
      const name = marker?.[1] || path.split("/").at(-2);
      return { name, path, displayName: skillVisibleName({ name, displayName: marker || /^SKILL\.md$/i.test(text) ? "" : text }) };
    }
  };
}
export function loadMessageSkillChoices(items, options = null) {
  const customThreadId = options?.threadId || null;
  const targetId = customThreadId || readMainSessionState().selectedId;
  const backend = resolveMessageSkillBackend(targetId, options?.backend || "");
  if (!session || !targetId || !items.some(item => userMessageHasSkills(item, targetId, backend))) return;
  const isolated = backend === "claude" || backend === "antigravity";
  let scope = `thread:${targetId}`;
  let payload = { threadId: targetId };
  if (isolated) {
    // Claude 与 Antigravity 历史气泡仅按各自已确认实例的隔离作用域拉取目录，绝不借用或污染 Codex 全局目录。
    const target = typeof resolveSkillTargetContext === "function"
      ? resolveSkillTargetContext({
          creating: false,
          threadId: targetId,
          thread: options?.thread ?? null,
          backend,
          instanceId: options?.instanceId || undefined,
          requireConfirmedInstance: true,
          requireEnabledInstance: true
        })
      : null;
    if (!target?.scope || !target?.payload?.instanceId) return;
    scope = target.scope;
    payload = target.payload;
  }
  if (customThreadId) {
    const hasCache = skillScope === scope
      || (typeof skillCatalogUsable === "function" && skillCatalogUsable(scope))
      || (typeof skillCatalogs !== "undefined" && typeof skillScopeKey === "function" && skillCatalogs.has(skillScopeKey(scope)));
    const authScope = typeof privateInputScope === "function" ? privateInputScope(session) : "";
    const loadKey = `${authScope}:${scope}`;
    if (hasCache || paneSkillLoadScopes.has(loadKey)) return;
    paneSkillLoadScopes.add(loadKey);
    const loader = typeof loadPaneSkillChoices === "function" ? loadPaneSkillChoices : loadSkillChoices;
    void loader(scope, payload).catch(() => { paneSkillLoadScopes.delete(loadKey); });
    return;
  }
  if (skillScope === scope || messageSkillLoadScope === scope) return;
  setMessageSkillLoadScope(scope);
  // 目录只用于历史显示名与旧消息的精确匹配；失败不阻塞记录，也不循环重试。
  void loadSkillChoices(scope, payload).catch(() => {});
}
export async function markVisibleThreadRead(id = readMainSessionState().selectedId, { opened = false, pane = null } = {}) {
  // 用户要求显式进入会话后立即提交已读；opened 只由正文初始化完成的导航路径传入，
  // 绕过 followMessages，避免恢复旧阅读位置时点击会话仍残留蓝点。
  const explicitOpen = opened === true;
  const targetPane = pane || (typeof getMainConversationPane === "function" ? getMainConversationPane() : null);
  // ARCH-004 Phase 4（P1-1）：分离历史窗口期间用户正在查阅旧历史而非实时尾，
  // 无论是否 opened: true，一律拦截 POST /api/action/markRead 防止误消未读红点。
  if (targetPane?.windowController?.mode === WINDOW_MODES.DETACHED
      || targetPane?.windowController?.shouldAllowPruneNonContiguous?.() === false) {
    return;
  }
  const st = targetPane?.state || readMainSessionState();
  const activeThreadId = targetPane ? targetPane.threadId : st.selectedId;
  const activeThread = st.thread;
  if (pane && (pane.disposed || !pane.visible)) return;
  const isSidePane = Boolean(targetPane && !targetPane.primaryMain);
  const paneOnline = isSidePane && typeof backendConnected === "function"
    ? backendConnected(activeThread || id)
    : connected;
  if (!id || id !== activeThreadId || activeThread?.id !== id || threadActionReadOnly("markRead", id) || !paneOnline
      || !explicitOpen && (!st.historyInitialized || st.historyError || st.transcriptChecking)
      || threadDeletionLocked(id) || threadDeleted(id) || document.hidden
      || !explicitOpen && !st.followMessages) return;
  if (readMarkRequests.has(id)) return readMarkRequests.get(id);
  const deviceId = session?.device?.id, readVersion = st.messageVersion;
  const readScope = typeof privateInputScope === "function" ? privateInputScope(session) : deviceId;
  const currentReadScope = () => (typeof privateInputScope === "function" ? privateInputScope(session) : session?.device?.id);
  const isSideThread = isSidePane || activeThread?.viewKind === "side";
  const suppressionTokens = sidebarReadRefreshSuppressions._tokens
    || (sidebarReadRefreshSuppressions._tokens = new Map());
  const suppressionToken = (suppressionTokens.get(id) || 0) + 1;
  suppressionTokens.set(id, suppressionToken);
  sidebarReadRefreshSuppressions.add(id);
  // 用户要求（2026-12-10）：Codex / Claude / Antigravity 三端统一保留 5 秒防重复刷新；
  // 5 秒到期时若该优先事项会话的已读刷新曾被抑制且仍未拿到服务端 recentPriorityClearableIds，
  // 自动后台补拉一次侧栏（加入顺序到期即解锁；状态优先下在保护期超过 5 秒时提前预热、保护期短于 5 秒时由下沉路径接管并去重）。
  setTimeout(() => {
    if (suppressionTokens.get(id) !== suppressionToken) return;
    suppressionTokens.delete(id);
    sidebarReadRefreshSuppressions.delete(id);
    const hadDeferred = typeof sidebarDeferredReadRefreshIds !== "undefined"
      && sidebarDeferredReadRefreshIds.delete(id);
    if (!hadDeferred || currentReadScope() !== readScope || document.hidden) return;
    const currentSidebar = typeof sidebar !== "undefined" ? sidebar : null;
    const inPriority = Array.isArray(currentSidebar?.recentPriorityIds)
      && currentSidebar.recentPriorityIds.includes(id);
    const alreadyClearable = Array.isArray(currentSidebar?.recentPriorityClearableIds)
      && currentSidebar.recentPriorityClearableIds.includes(id);
    if (inPriority && !alreadyClearable && typeof loadSidebar === "function") {
      void loadSidebar(null, { fresh: true, resourcePriority: "background" }).catch(() => {});
    }
  }, 5_000);
  const request = (async () => {
    try {
      await mutate("markRead", { threadId: id });
    } catch (error) {
      if (suppressionTokens.get(id) === suppressionToken) {
        suppressionTokens.delete(id);
        sidebarReadRefreshSuppressions.delete(id);
        if (typeof sidebarDeferredReadRefreshIds !== "undefined") sidebarDeferredReadRefreshIds.delete(id);
      }
      throw error;
    }
    if (currentReadScope() !== readScope) return;
    const hadThreadUnread = targetPane?.markThreadReadLocally
      ? targetPane.markThreadReadLocally({ threadId: id, expectedMessageVersion: readVersion })
      : false;
    sessionMenu?.markSideThreadRead(id);
    const sidebarUnreadChanged = markSidebarThreadReadLocally(id);
    // 若服务端幂等短路未广播 remote/sidebarChanged，但本端刚清掉优先事项主会话未读且尚缺清除资格，
    // 且本次抑制令牌未被 turn/started 或断连作废，仍登记待补拉以同步最新 recentPriorityClearableIds。
    if (!isSideThread && sidebarUnreadChanged === true
        && suppressionTokens.get(id) === suppressionToken
        && typeof sidebarDeferredReadRefreshIds !== "undefined") {
      const currentSidebar = typeof sidebar !== "undefined" ? sidebar : null;
      const inPriority = Array.isArray(currentSidebar?.recentPriorityIds)
        && currentSidebar.recentPriorityIds.includes(id);
      const alreadyClearable = Array.isArray(currentSidebar?.recentPriorityClearableIds)
        && currentSidebar.recentPriorityClearableIds.includes(id);
      if (inPriority && !alreadyClearable) sidebarDeferredReadRefreshIds.add(id);
    }
    syncSideThreadUnread();
    // 已读会话再次点击进入也会上报 markRead；仅当本地侧栏/当前会话实际消除未读时重绘侧栏。
    if (sidebarUnreadChanged !== false || hadThreadUnread) renderSidebar();
    if (pane) pane.callbacks?.onThreadRead?.(id);
  })();
  readMarkRequests.set(id, request);
  try { await request; }
  finally { if (readMarkRequests.get(id) === request) readMarkRequests.delete(id); }
}
