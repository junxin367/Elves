// 会话体验自动检查：录制读写/脱敏/校验、回放引擎与共享浏览器/模拟后端封装。
// 复用 scripts/parity/mock-harness-server.mjs、scripts/harness-browser-cdp.mjs、scripts/harness-browser-launcher.mjs。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { openIsolatedCdpPage, waitForPageCondition } from "../harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, flushPendingBrowserUserDataDirs, launchHeadlessBrowserProcess } from "../harness-browser-launcher.mjs";
import { startMockHarnessServer } from "../parity/mock-harness-server.mjs";
import { buildStorageSeedScript } from "../parity/page-determinism.mjs";
import { compressGapMs, dropThoughts, expandWithRecordedCadence, replaceAnswerText, splitAgyEnd } from "./derive.mjs";
import { PROBE_SOURCE, analyzeTurnReplay, expectedVisibleMarkdownChars, sleep } from "./probe.mjs";

export const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
export const DEFAULT_FIXTURES_DIR = path.join(import.meta.dirname, "fixtures");
export const CLAUDE_HISTORY_EVENT = "claude/history/updated";
export const ITEM_UPDATED_EVENT = "item/updated";

const UNUSED_EVENT_RE = /^(hook\/|mcpServer\/startupStatus\/|warning$|remote\/notification$)/;
const SHORT_PROMPT = "把会话滚动这块再检查一遍。";

export const LONG_ANSWER = `## 结论

右侧标签栏展开时，主会话正文会重新换行，这是 **宽度变化** 引起的正常结果；真正造成闪烁的是下面两处实现。

### 1. 列表行的位置由脚本计算

\`VirtualizedTranscript.tsx\` 在消息变高之后才更新后面各条的坐标，所以至少晚一帧。相关代码在 \`apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx:1130\`，测量入口在 \`measureElement\`。

- 展开过程一共 220ms，按 60Hz 计算是 13 帧；
- 每一帧宽度都在变化，长段落会反复换行：
  - 长回复从 12 行变成 19 行，高度增加约 160px；
  - 五列宽表格的每一行会从 2 行变成 5 行；
  - 代码块不换行，高度不变；
- 后面各条消息要等下一次渲染才会移动，于是出现 **1～2 帧重叠**。

### 2. 滚动位置有多个写入方

| 写入方 | 触发时机 | 是否同帧 | 影响 |
| --- | --- | --- | --- |
| 锚定执行器 | 尺寸变化回调 | 是 | 正常 |
| 虚拟列表内部补偿 | 测量完成之后 | 否 | 晚一帧 |
| 推栏协调器 | 动画开始和结束 | 是 | 正常 |
| 输入区收放 | 手指滑动 | 否 | 可能来回跳 |

下面是修正后的写法，只保留一个写入方：

\`\`\`ts
export function alignFollow(scrollEl: HTMLElement, controller: ScrollAnchorController): boolean {
  const target = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  if (!controller.shouldWriteScrollTop(scrollEl.scrollTop, target)) {
    return false;
  }
  controller.markProgrammaticScroll();
  scrollEl.scrollTop = target;
  controller.syncScrollTop(scrollEl.scrollTop);
  return true;
}

const observer = new ResizeObserver(entries => {
  for (const entry of entries) {
    if (!entry.target.isConnected) continue;
    measure(entry.target, entry.borderBoxSize[0].blockSize);
  }
  alignFollow(scrollEl, controller);
});
\`\`\`

### 3. 验证结果

1. 展开、收起各执行 20 次，逐帧检查相邻两条消息的间距，全部为 0px；
2. 跟随模式下离底距离始终不超过 1px；
3. 翻历史时，阅读行的漂移小于 2px。

> 注意：以上数据来自无头浏览器，真机还需要再确认一次。手机端键盘弹出时会改变安全区，需要单独检查。

改动涉及 \`scrollAnchor.ts\`、\`transcriptAnchorExecutor.ts\` 和 \`offscreenFreeze.ts\` 三个文件，没有改接口，也没有新增依赖。运行 \`npm run workspace:check\` 与 \`node --test scripts/transcript-layout-invariants.test.mjs\` 均已通过。

如果你同意这个方向，下一步我会先补一条能在旧代码上失败的测试，再动实现。这样以后有人改回去，测试会立刻报错。
`;

export const PLAIN_ANSWER = "这是一段没有标记的说明文字，用来量每个字从到达页面到画出来要多久，长度和正式回答一样。".repeat(60).slice(0, LONG_ANSWER.length);
export const SHORT_ANSWER = LONG_ANSWER.slice(0, 520);
export const LONG_LIST_TEXT =
  "全部要点如下：\n\n" +
  Array.from(
    { length: 60 },
    (_, i) =>
      `- 第 ${i + 1} 项：检查 \`scrollAnchor.ts\` 的 **第 ${i} 处** 写入，说明它在什么条件下触发\n  - 子项 A：触发时机是尺寸变化回调\n    - 子项 B：影响范围是正文滚动位置`,
  ).join("\n") +
  "\n\n完毕。\n";
export const LONG_PARA_TEXT =
  Array.from(
    { length: 60 },
    (_, i) => `第 ${i + 1} 段：检查 \`scrollAnchor.ts\` 的 **第 ${i} 处** 写入，说明它在什么条件下触发。触发时机是尺寸变化回调，影响范围是正文滚动位置。`,
  ).join("\n\n") + "\n\n完毕。\n";

const SAMPLE_FILES = [
  "apps/elves-workspace/src/engines/virtual/scrollAnchor.ts",
  "crates/elves-harness/src/lib.rs",
  "packages/elves-ui/src/styles/workspace.css",
];

const DESKTOP_BRIDGE = `window.__ELVES_CLIENT__ = {
  open: () => Promise.resolve(),
  openPreview: () => Promise.resolve(),
  openExternal: () => Promise.resolve(),
  addProject: () => Promise.resolve(),
  recoverAuthentication: () => Promise.resolve(),
  getSystemTheme: () => "light",
  checkUpdate: () => Promise.resolve({ state: "idle", hasUpdate: false }),
};`;

export const backendOf = threadId => ({ claude: "claude", antigravity: "antigravity" })[String(threadId || "").split("-")[0]] ?? "codex";

export const isTurnDoneEvent = event =>
  event?.method === "turn/completed" ||
  (event?.method === CLAUDE_HISTORY_EVENT && event?.params?.turns?.length > 0 && event?.params?.thread?.status?.type === "idle");

export function loadRecording(file) {
  const raw = fs.readFileSync(file);
  return JSON.parse(file.endsWith(".gz") ? zlib.gunzipSync(raw) : raw);
}

export function saveRecording(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(rec);
  fs.writeFileSync(file, file.endsWith(".gz") ? zlib.gzipSync(text) : text);
}

export function resolveFixturePath(fixturesDir, name) {
  const file = name.endsWith(".json.gz") ? name : `${name}.json.gz`;
  return path.join(fixturesDir || DEFAULT_FIXTURES_DIR, file);
}

function userItemsOf(rec) {
  return [
    ...rec.events.flatMap(([, e]) => [e.params?.item, ...(e.params?.turn?.items ?? []), ...(e.params?.turns ?? []).flatMap(t => t.items ?? [])]),
    ...(rec.history?.data ?? []).flatMap(t => t.items ?? []),
  ].filter(i => i?.type === "userMessage");
}

export function cleanRecording(rec) {
  const threadId = rec.threadId || rec.id || "";
  const backend = rec.backend || backendOf(threadId);
  const fixed = {
    cwd: "C:\\work\\test",
    instanceId: `${backend}:local`,
    instanceLabel: backend,
    wslDistribution: "wsl-test",
    wslUser: "user",
    projectId: "project-test",
    server: "mcp-test",
    ServerName: "mcp-test",
  };
  const swap = v => {
    if (Array.isArray(v)) return v.map(swap);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, k === "runtimeWorkspaceRoots" ? [fixed.cwd] : typeof x === "string" && fixed[k] ? fixed[k] : swap(x)]),
      );
    }
    if (typeof v !== "string") return v;
    return v
      .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"]+/g, "C:\\Users\\user")
      .replace(/\/home\/[^/\s"]+/g, "/home/user")
      .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "user@example.com");
  };
  const parseIfJson = raw => {
    if (typeof raw !== "string") return raw;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  };
  const normalizedEvents = (rec.events || [])
    .map(([t, rawEv]) => [t, parseIfJson(rawEv)])
    .filter(([, e]) => e && typeof e === "object" && !UNUSED_EVENT_RE.test(e.method))
    .map(([t, e]) => {
      const { channelEpoch, channelSequence, ...rest } = e;
      return [t, rest];
    });
  if (rec.kind === "chain") {
    const normalizedNet = (rec.net || []).map(([from, to, action, body]) => [from, to, action, parseIfJson(body)]);
    const normalizedHistory = Array.isArray(rec.history) ? { data: rec.history } : rec.history && typeof rec.history === "object" ? rec.history : { data: [] };
    const normalizedReads = (rec.reads || []).map(entry =>
      Array.isArray(entry) ? [entry[0], Boolean(entry[1]), entry.length > 2 ? parseIfJson(entry[2]) : undefined] : entry,
    );
    const kept = {
      ...rec,
      threadId,
      backend,
      instance: undefined,
      events: normalizedEvents,
      net: normalizedNet,
      history: normalizedHistory,
      reads: normalizedReads,
    };
    return swap(kept);
  }
  const prompt = userItemsOf(rec)
    .map(i => i.text || i.content?.find(c => c.type === "text")?.text)
    .find(Boolean);
  const kept = {
    ...rec,
    threadId,
    backend,
    instance: undefined,
    events: normalizedEvents,
  };
  const text = JSON.stringify(swap(kept));
  return JSON.parse(prompt ? text.replaceAll(JSON.stringify(prompt).slice(1, -1), SHORT_PROMPT) : text);
}

export function findLeaks(rec) {
  const text = JSON.stringify(rec);
  const names = [os.userInfo().username, os.hostname()].filter(n => n && n.length > 2).map(n => new RegExp(n.replace(/[^\w]/g, "\\$&"), "gi"));
  const rules = [
    ...names,
    /wsl-elves\S{0,10}|elves-test/g,
    /[A-Za-z]:\\\\Users\\\\(?!user\b)[^\\]+/g,
    /\/home\/(?!user\b)[^/\s"]+/g,
    /[\w.+-]+@(?!example\.com)[\w-]+\.[\w.]+/g,
    /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
    /\b(?:cookie|authorization|bearer|api[_-]?key)\b/gi,
    /\bsk-[\w-]{8,}/g,
  ];
  return [...new Set(rules.flatMap(r => text.match(r) ?? []))];
}

export function prepareRecording(
  raw,
  { threadId, turn, historyIds, noThought = false, text: newText = null, splitEnd = null, loopText = null, includeEnd = true },
) {
  const backend = backendOf(raw.threadId);
  const instance = raw.events.map(([, e]) => e.params?.thread?.instanceId).find(Boolean);
  let serialized = JSON.stringify({ events: raw.events, history: raw.history?.data ?? [] }).replaceAll(raw.threadId, threadId);
  if (instance) serialized = serialized.replaceAll(instance, `${backend}:local`);
  const parsed = JSON.parse(serialized);
  const history = parsed.history;
  let events = noThought ? dropThoughts(parsed.events, history) : parsed.events;

  const keepOriginalUserText = raw?.kind === "flight";
  const shortenUser = items => {
    if (keepOriginalUserText) return;
    items?.forEach(i => {
      if (i?.type === "userMessage") {
        if (i.text) i.text = SHORT_PROMPT;
        if (Array.isArray(i.content)) i.content = [{ type: "text", text: SHORT_PROMPT }];
      }
    });
  };
  history.forEach(t => shortenUser(t.items));
  for (const [, e] of events) {
    delete e.channelEpoch;
    delete e.channelSequence;
    shortenUser(e.params?.turns?.at(-1)?.items);
    shortenUser(e.params?.turn?.items);
    if (e.params?.item) shortenUser([e.params.item]);
    if (Array.isArray(e.params?.turnIds)) e.params.turnIds = [...historyIds, ...e.params.turnIds];
  }

  const upsert = item => {
    const idx = turn.items.findIndex(x => x.id === item.id);
    if (idx < 0) turn.items.push({ ...item });
    else turn.items[idx] = { ...turn.items[idx], ...item };
  };
  const apply = e => {
    const q = e.params ?? {};
    if (e.method === CLAUDE_HISTORY_EVENT) {
      const t = q.turns?.at(-1);
      if (t) {
        for (const k of Object.keys(turn)) delete turn[k];
        Object.assign(turn, structuredClone(t));
      }
      return;
    }
    if (e.method === "turn/started") {
      Object.assign(turn, {
        ...structuredClone(q.turn),
        items: q.turn?.items?.length ? structuredClone(q.turn.items) : turn.items,
        id: q.turn?.id ?? q.turnId,
        status: "inProgress",
      });
    } else if (e.method === "turn/completed") {
      if (q.turn?.items?.length > 1) turn.items = structuredClone(q.turn.items);
      const { items, ...rest } = q.turn ?? {};
      Object.assign(turn, rest);
    } else if (q.item && e.method.startsWith("item/")) {
      upsert(q.item);
    } else if (e.method === "item/agentMessage/delta") {
      const target = turn.items.find(x => x.id === q.itemId);
      if (target) target.text = (target.text ?? "") + q.delta;
    }
  };

  const lastText = () => turn.items.filter(i => i.type === "agentMessage").at(-1);
  const scan = () => {
    turn.items = [];
    const track = events.map(([, e]) => {
      apply(e);
      const msg = lastText();
      return {
        id: msg?.id,
        text: msg?.text ?? "",
        idle: e.method === CLAUDE_HISTORY_EVENT ? turn.items.length > 0 && e.params.thread?.status?.type === "idle" : e.method === "turn/completed",
      };
    });
    const answer = track.at(-1)?.text ?? "";
    const from = track.findIndex((x, i) => x.text && answer.startsWith(x.text) && track.slice(i).every(y => answer.startsWith(y.text)));
    const itemDone = events.findIndex(([, e], i) => i > from && e.method === "item/completed" && e.params.item?.text === answer);
    const to = itemDone >= 0 ? itemDone : track.findIndex((x, i) => i > from && x.idle);
    const effectiveTo = to >= 0 ? to : events.length;
    return {
      track,
      answer,
      from,
      to: effectiveTo,
      ids: [
        ...new Set(
          track
            .slice(Math.max(0, from))
            .map(x => x.id)
            .filter(Boolean),
        ),
      ],
    };
  };

  let found = scan();
  if (loopText) {
    events = expandWithRecordedCadence(events, found, loopText, { includeEnd });
    found = scan();
  } else if (newText) {
    replaceAnswerText(events, history, found, newText);
    found = scan();
  }
  if (splitEnd !== null) {
    splitAgyEnd(events, found, threadId, splitEnd);
    found = scan();
  }
  turn.items = [];
  return { backend, events, apply, ...found, history };
}

export function reviewRecording(rec, expected = null) {
  if (rec.kind === "chain") {
    const clicks = Array.isArray(rec.clicks) ? rec.clicks : [];
    const net = Array.isArray(rec.net) ? rec.net : [];
    const events = Array.isArray(rec.events) ? rec.events : [];
    const histData = Array.isArray(rec.history) ? rec.history : (rec.history?.data ?? []);
    const steerCount = net.filter(entry => entry?.[2] === "steerQueued").length;
    const stopCount = net.filter(entry => /^stop|interrupt/.test(String(entry?.[2] || ""))).length;
    const clickNames = new Set(clicks.map(c => c?.[1]));
    const problems = [];
    for (const requiredClick of ["发送 首", "引导 甲", "引导 乙", "引导 丁", "停止"]) {
      if (!clickNames.has(requiredClick)) problems.push(`缺少点击记录「${requiredClick}」`);
    }
    if (steerCount < 2) problems.push(`引导回执只有 ${steerCount} 条`);
    if (stopCount < 1) problems.push("缺少停止回执");
    if (events.length < 10) problems.push(`推送事件只有 ${events.length} 条`);
    if (!histData.length) problems.push("没有结束后读到的历史");
    return {
      summary: `完整链路：点击 ${clicks.length} 次，回执 ${net.length} 条（引导 ${steerCount}），事件 ${events.length} 条，历史 ${histData.length} 轮`,
      problems,
    };
  }
  const turn = { id: "x", status: "inProgress", items: [] };
  const p = prepareRecording(rec, { threadId: "x", turn, historyIds: [] });
  p.events.forEach(([, e]) => p.apply(e));
  const items = rec.history?.data?.at(-1)?.items ?? turn.items;
  const tools = items.filter(i => /ToolCall$|^commandExecution$/.test(i.type)).length;
  const notes = items.filter(i => i.type === "agentMessage").length - 1;
  const ms = Math.max(1, (p.events[p.to - 1]?.[0] ?? 0) - (p.events[p.from]?.[0] ?? 0));
  const problems = [];
  if (p.from < 0 || p.to >= p.events.length) problems.push("找不到完整的一轮");
  if (rec.kind === "steps" && tools < 12) problems.push(`只有 ${tools} 个命令`);
  if (rec.kind === "steps" && notes < 2) problems.push(`只有 ${notes} 句中间说明`);
  if (expected && !p.answer.trim().endsWith(expected.trim())) problems.push("正文和要求输出的不一致");
  if (!rec.history?.data?.length) problems.push("没有结束后读到的历史");
  return {
    summary: `命令 ${tools}，中间说明 ${notes}，正文 ${p.answer.length} 字、${Math.round((p.answer.length / ms) * 1000)} 字/秒`,
    problems,
  };
}

export function syncMockTurn(mock, threadId, turn, baseHistory) {
  const s = mock.getState();
  const running = turn.status === "inProgress";
  const thread = s.threads[threadId];
  const past = baseHistory ?? (s.historyByThread[threadId] ?? []).filter(t => t.id !== turn.id);
  mock.setState({
    threads: {
      ...s.threads,
      [threadId]: {
        ...thread,
        status: running ? { type: "active", activeFlags: [] } : { type: "idle" },
        priority: { ...(thread.priority ?? {}), active: running, attentionState: running ? "active" : "idle" },
      },
    },
    historyByThread: {
      ...s.historyByThread,
      [threadId]: [...past, structuredClone(turn)],
    },
  });
}

/**
 * 播放 prepareRecording 返回的事件流，每推一条事件同步更新模拟后端状态。
 * speedScope: "all-before-end"（结束前全部按 speed 加速） | "steps-only"（仅过程步骤加速，正文原速）
 */
export async function playPreparedRecording({
  prepared,
  mock,
  cdp,
  threadId,
  turn,
  baseHistory,
  speed = 1,
  speedScope = "all-before-end",
  endWaitMs = null,
  waitAnswerSettledBeforeEnd = false,
  stopAtEnd = false,
  skipPageOffset = false,
  onMark = null,
}) {
  const arrivals = [];
  const bigGapWindows = [];
  let due = performance.now();
  let t0 = 0;
  let arrivalSpanMs = 0;
  let pageOffset = 0;

  for (let i = 0; i < prepared.events.length; i += 1) {
    const [at, event] = prepared.events[i];
    const rawGap = i ? at - prepared.events[i - 1][0] : 0;
    const isBeforeTo = i < prepared.to;
    const shouldSpeed = speedScope === "steps-only" ? i < prepared.from : isBeforeTo;
    const effectiveSpeed = shouldSpeed ? speed : 1;
    const gapStart = performance.now();
    if (i === prepared.to && endWaitMs !== null) {
      if (waitAnswerSettledBeforeEnd) {
        // E2b① 要求“正文画完 600ms 后再结束”：先等页面平滑出字把当前推送内容完全画稳，再开始计 600ms
        const deadline = performance.now() + 4000;
        let lastLen = -1;
        let stableSince = performance.now();
        while (performance.now() < deadline) {
          const curLen = await cdp.eval(`(() => { const f = window.__ux?.frames?.at(-1); return f?.turn?.answer ?? -1; })()`);
          if (curLen > 0 && curLen === lastLen) {
            if (performance.now() - stableSince >= 150) break;
          } else {
            lastLen = curLen;
            stableSince = performance.now();
          }
          await sleep(40);
        }
      }
      if (endWaitMs > 0) {
        await sleep(endWaitMs);
      } else {
        // 写完立刻结束（endWaitMs=0）：仍需先让最后一批正文在页面绘制落地，避免与结束事件合并进同一帧误报 63px
        await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      }
      due = performance.now();
    } else {
      const stepDelay = compressGapMs(rawGap, { maxGapMs: 400, speed: effectiveSpeed });
      due += stepDelay;
      const wait = due - performance.now();
      if (wait > 0) await sleep(wait);
      else if (wait < -80) due = performance.now();
    }
    const gapEnd = performance.now();
    if (i > prepared.from && i <= prepared.to && rawGap >= 400) {
      bigGapWindows.push([gapStart, gapEnd]);
    }
    if (i === prepared.from) {
      t0 = performance.now();
      if (onMark) await onMark("出字");
    }
    if (i === prepared.to) {
      arrivalSpanMs = Math.max(1, performance.now() - t0);
      if (!skipPageOffset) {
        pageOffset = (await cdp.eval("performance.now()")) - performance.now();
      }
      if (onMark) await onMark("结束");
      if (stopAtEnd) break;
    }
    prepared.apply(event);
    syncMockTurn(mock, threadId, turn, baseHistory);
    mock.pushEvent(event);
    if (i >= prepared.from && i < prepared.to) {
      arrivals.push([performance.now(), prepared.track[i].text.length]);
    }
  }
  if (!arrivalSpanMs && t0 > 0) {
    arrivalSpanMs = Math.max(1, performance.now() - t0);
    if (!skipPageOffset) {
      pageOffset = (await cdp.eval("performance.now()")) - performance.now();
    }
  }
  return { arrivals, bigGapWindows, arrivalSpanMs, pageOffset };
}

export function buildHistory(turnCount, { prefix = "h", rich = true } = {}) {
  return Array.from({ length: turnCount }, (_, i) => {
    const turnId = `${prefix}-turn-${i}`;
    const items = [
      {
        id: `${prefix}-u-${i}`,
        type: "userMessage",
        text: `第 ${i + 1} 次提问：帮我检查 ${SAMPLE_FILES[i % 3]} 里的滚动处理，看看还有没有会跳动的地方。`,
      },
    ];
    if (rich) {
      items.push({ id: `${prefix}-r-${i}`, type: "reasoning", summary: ["先看滚动写入点，再看测量时机。"], content: [], status: "completed" });
      for (let k = 0; k < 3; k += 1) {
        items.push({
          id: `${prefix}-c-${i}-${k}`,
          type: "commandExecution",
          status: "completed",
          command: `rg -n "scrollTop" ${SAMPLE_FILES[(i + k) % 3]}`,
          aggregatedOutput: Array.from({ length: 12 }, (_, n) => `${n * 17 + 3}:  scrollEl.scrollTop = target;`).join("\n"),
          exitCode: 0,
          durationMs: 320,
        });
      }
    }
    const text =
      i % 3 === 0
        ? LONG_ANSWER
        : `第 ${i + 1} 次回复。${"这里是一段说明文字，用来还原真实会话里常见的段落长度，包含 `inline code` 和 **重点**。".repeat(4)}\n\n- 要点一：只保留一个写入方\n- 要点二：在绘制之前修正\n\n\`\`\`ts\nconst value = ${i};\nconsole.log(value);\n\`\`\`\n`;
    items.push({ id: `${prefix}-a-${i}`, type: "agentMessage", status: "completed", phase: "final_answer", text });
    return {
      id: turnId,
      status: "completed",
      items,
      startedAt: 1797400000 + i * 60,
      completedAt: 1797400030 + i * 60,
      durationMs: 30000,
    };
  });
}

export async function clickElement(cdp, selectors, text = "", exact = false, button = "left") {
  const box = await cdp.eval(`(() => {
    const vis = el => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1 && st.visibility !== "hidden" && st.display !== "none";
    };
    for (const sel of ${JSON.stringify(selectors)}) {
      for (const el of document.querySelectorAll(sel)) {
        const t = (el.textContent || "").trim();
        if (!vis(el) || (${JSON.stringify(text)} && !(${exact} ? t === ${JSON.stringify(text)} : t.includes(${JSON.stringify(text)})))) continue;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
    }
    return null;
  })()`);
  if (!box) throw new Error(`找不到可点击元素 ${selectors.join(" | ")} ${text}`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  const clickedAt = await cdp.eval("performance.now()");
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button, clickCount: 1 });
  return { ...box, clickedAt };
}

export async function openFileTabFromMenu(cdp) {
  await clickElement(cdp, ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"]);
  await sleep(350);
  await clickElement(cdp, ["[role='menuitem']", ".session-related-menu-item"], "文件", true);
  await sleep(1200);
}

export const READER_TOGGLE_SELECTORS = [
  ".workspace-reader-toggle",
  "button[aria-label='隐藏标签页']",
  "button[aria-label='显示标签页']",
  "button[aria-label='展开标签页']",
  "button[aria-label='打开标签页']",
];

export async function readActiveThreadId(cdp) {
  return cdp.eval(`(() => {
    const s = window.__ux?.scroller?.();
    const p = s?.closest?.(".conversation-pane");
    return p?.getAttribute("data-thread-id") || null;
  })()`);
}

export async function readReaderWidth(cdp) {
  return cdp.eval(`window.__ux?.readerWidth ? window.__ux.readerWidth() : 0`);
}

/** 连续执行若干轮“关→开”标签页点击，并逐次实测点击前后的右侧面板宽度变化。 */
export async function runToggleWidthCycles(cdp, { cycles = 1, waitMs = 600 } = {}) {
  const transitions = [];
  for (let k = 0; k < cycles; k += 1) {
    const beforeClose = await readReaderWidth(cdp);
    const closeAt = await cdp.eval("performance.now()");
    await clickElement(cdp, READER_TOGGLE_SELECTORS);
    await sleep(waitMs);
    const afterClose = await readReaderWidth(cdp);
    transitions.push({ action: "关", clickedAt: closeAt, beforeW: beforeClose, afterW: afterClose, changed: beforeClose > 50 && afterClose <= 5 });

    const beforeOpen = afterClose;
    const openAt = await cdp.eval("performance.now()");
    await clickElement(cdp, READER_TOGGLE_SELECTORS);
    await sleep(waitMs);
    const afterOpen = await readReaderWidth(cdp);
    transitions.push({ action: "开", clickedAt: openAt, beforeW: beforeOpen, afterW: afterOpen, changed: beforeOpen <= 5 && afterOpen > 50 });
  }
  return transitions;
}

/**
 * 基于 AGY 真实录制（agy-plain）启动后台持续流式推送，用于开关标签页、上翻等需要在输出中测量的场景。
 * 返回 stop() 函数与等待首次正文出现的句柄。
 */
export function startRecordedAgyStream({ fixturesDir, mock, threadId, baseHistory, repeats = 3 }) {
  const raw = loadRecording(resolveFixturePath(fixturesDir, "agy-plain"));
  const turn = { id: "live-stream", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId,
    turn,
    historyIds: baseHistory.map(t => t.id),
    loopText: LONG_ANSWER.repeat(repeats),
    includeEnd: false,
  });
  let stopped = false;
  let resolveTextStarted;
  const textStarted = new Promise(resolve => {
    resolveTextStarted = resolve;
  });
  const loopPromise = (async () => {
    let due = performance.now();
    for (let i = 0; i < prepared.events.length && !stopped; i += 1) {
      const [at, event] = prepared.events[i];
      const rawGap = i ? at - prepared.events[i - 1][0] : 0;
      const delay = compressGapMs(rawGap, { maxGapMs: 400, speed: i < prepared.from ? 4 : 1 });
      due += delay;
      const wait = due - performance.now();
      if (wait > 0) await sleep(wait);
      if (stopped) break;
      prepared.apply(event);
      syncMockTurn(mock, threadId, turn, baseHistory);
      mock.pushEvent(event);
      if (i === prepared.from) resolveTextStarted();
    }
    resolveTextStarted();
  })();
  return {
    textStarted,
    answerIds: prepared.ids,
    stop() {
      stopped = true;
    },
    done: loopPromise,
  };
}

export function patchThreadBackend(threadId, backend) {
  return base => ({
    threads: {
      ...base.threads,
      [threadId]: { ...base.threads[threadId], backend, instanceId: `${backend}:local` },
    },
  });
}

export async function switchThreadInApp(cdp, threadId, waitMs = 250) {
  await cdp.eval(`location.hash = "#thread=${threadId}"; 1`);
  await waitForPageCondition(
    cdp,
    `(() => { const s = window.__ux?.scroller?.(); const p = s?.closest?.(".conversation-pane"); return !!s && p?.getAttribute("data-thread-id") === ${JSON.stringify(threadId)} && s.querySelectorAll('[data-index], .message[data-item-id]').length > 2; })()`,
    { timeoutMs: 15000 },
  );
  if (waitMs > 0) await sleep(waitMs);
}

export async function runRecordedTurnInApp({
  app,
  raw,
  threadId = "th-conv-rich",
  baseHistory,
  turnId = "live-1",
  beforePlay = null,
  afterStop = null,
  prepareOpts = {},
  playOpts = {},
  trackCodeColor = false,
  rawSymbolsSamplerSource = null,
  fadeSamplerSource = null,
  postEndWaitMs = 1600,
  stallGapFrames = 6,
  plainMode = false,
}) {
  const turn = { id: turnId, status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId,
    turn,
    historyIds: baseHistory.map(t => t.id),
    ...prepareOpts,
  });
  const { mock, cdp } = app;
  const marks = [];
  const mark = async label => marks.push([label, await cdp.eval("performance.now()")]);
  if (rawSymbolsSamplerSource) {
    await cdp.eval(`window.__ux.rawSymbolsSampler = ${rawSymbolsSamplerSource}; 1`);
  } else {
    await cdp.eval(`window.__ux.rawSymbolsSampler = null; 1`);
  }
  if (fadeSamplerSource) {
    await cdp.eval(`window.__ux.fadeSampler = ${fadeSamplerSource}; 1`);
  } else {
    await cdp.eval(`window.__ux.fadeSampler = null; 1`);
  }
  await cdp.eval(`window.__ux.start(${JSON.stringify({ light: false, answerIds: prepared.ids, trackCodeColor })}); 1`);
  if (typeof beforePlay === "function") {
    await beforePlay({ app, prepared, baseHistory, threadId });
  }
  await sleep(200);
  await mark("过程");
  const play = await playPreparedRecording({
    prepared,
    mock,
    cdp,
    threadId,
    turn,
    baseHistory,
    onMark: mark,
    ...playOpts,
  });
  await sleep(postEndWaitMs);
  const finalVisibleAnswerChars = await cdp.eval(`window.__ux.finalVisibleAnswerChars(${JSON.stringify(prepared.ids)})`);
  const data = await cdp.eval("window.__ux.stop()");
  const metrics = analyzeTurnReplay({
    frames: data.frames,
    commits: data.commits,
    marks,
    arrivals: play.arrivals,
    pageOffset: play.pageOffset,
    answerLength: prepared.answer.length,
    arrivalSpanMs: play.arrivalSpanMs,
    bigGapWindows: play.bigGapWindows,
    stallGapFrames,
    plainMode,
  });
  const expectedVisibleAnswerChars = plainMode ? prepared.answer.length : expectedVisibleMarkdownChars(prepared.answer);
  const afterStopResult = typeof afterStop === "function" ? await afterStop({ app, prepared, baseHistory, threadId }) : null;
  return {
    metrics: { ...metrics, finalVisibleAnswerChars, expectedVisibleAnswerChars, commitHookWorked: Boolean(data.commitHookWorked) },
    frames: data.frames,
    marks,
    answerIds: prepared.ids,
    errors: data.errors,
    backend: prepared.backend,
    afterStopResult,
  };
}

export async function runRecordedTurnMetrics({
  fixtureName,
  device,
  assetRoot,
  fixturesDir,
  threadId = "th-conv-rich",
  extraHistory = null,
  beforePlay = null,
  afterStop = null,
  prepareOpts = {},
  playOpts = {},
  trackCodeColor = false,
  rawSymbolsSamplerSource = null,
  fadeSamplerSource = null,
  postEndWaitMs = 1600,
  stallGapFrames = 6,
  plainMode = false,
}) {
  const mobile = device === "手机";
  const raw = loadRecording(resolveFixturePath(fixturesDir, fixtureName));
  const baseHistory = buildHistory(12);
  const backend = backendOf(raw.threadId);

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [threadId]: baseHistory, ...(extraHistory || {}) },
    startThread: threadId,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 1000,
    cpu: 1,
    patchState: patchThreadBackend(threadId, backend),
  });

  try {
    return await runRecordedTurnInApp({
      app,
      raw,
      threadId,
      baseHistory,
      beforePlay,
      afterStop,
      prepareOpts,
      playOpts,
      trackCodeColor,
      rawSymbolsSamplerSource,
      fadeSamplerSource,
      postEndWaitMs,
      stallGapFrames,
      plainMode,
    });
  } finally {
    await app.close();
  }
}

export async function waitStreamAnswerVisible(cdp, answerIds) {
  await waitForPageCondition(
    cdp,
    `(() => { const s = window.__ux?.scroller?.(); const ids = ${JSON.stringify(answerIds)}; if (!s) return false; return ids.some(id => (s.querySelector('[data-row-id="' + id + '"]')?.textContent?.length || 0) > 80); })()`,
    { timeoutMs: 15000 },
  );
}

export async function openFourThreadToggleSetup({
  threadIds,
  width,
  streaming = false,
  assetRoot,
  fixturesDir,
  historyPrefix = "p",
  switchWaitMs = 700,
  streamWaitMs = 600,
  externalCdp = null,
  sharedMock = null,
}) {
  const tid = threadIds[0];
  const historyMap = Object.fromEntries(threadIds.map((id, i) => [id, buildHistory(30, { prefix: `${historyPrefix}${i}` })]));
  const app = await openWorkspaceApp({
    assetRoot,
    history: historyMap,
    startThread: tid,
    width,
    height: 1000,
    externalCdp,
    sharedMock,
    patchState: patchThreadBackend(tid, "antigravity"),
  });
  let stream = null;
  try {
    const { cdp, mock } = app;
    for (const id of [...threadIds.slice(1), tid]) {
      await switchThreadInApp(cdp, id, Math.min(250, switchWaitMs));
    }
    if (streaming) {
      stream = startRecordedAgyStream({ fixturesDir, mock, threadId: tid, baseHistory: historyMap[tid], repeats: 4 });
      await stream.textStarted;
      // 确保本次流式回答条目已实际渲染进当前滚动区后再打开标签页，避免高并发下切会话未落定导致漏测
      await waitStreamAnswerVisible(cdp, stream.answerIds);
      await sleep(streamWaitMs);
    }
    await openFileTabFromMenu(cdp);
    return {
      app,
      cdp,
      stream,
      async close() {
        stream?.stop();
        await app.close();
      },
    };
  } catch (err) {
    stream?.stop();
    await app.close();
    throw err;
  }
}

export async function openWorkspaceApp({
  assetRoot,
  threads,
  history,
  width = 1440,
  height = 1000,
  mobile = false,
  cpu = 1,
  desktop = true,
  startThread,
  allowEmptyHistory = false,
  seedTheme = "light",
  patchState = null,
  externalCdp = null,
  sharedMock = null,
}) {
  const ownsMock = !sharedMock;
  const mock = sharedMock || (await startMockHarnessServer({ assetRoot }));
  if (sharedMock) mock.resetState();
  const base = mock.getState();
  const nextThreads = { ...base.threads, ...(threads ?? {}) };
  mock.setState({
    threads: nextThreads,
    historyByThread: { ...base.historyByThread, ...(history ?? {}) },
    ...(patchState ? patchState(base) : {}),
  });

  let browser = null;
  let session = null;
  let cdp = externalCdp;
  let scriptRes = null;

  const closeResources = async () => {
    if (externalCdp && scriptRes?.identifier) {
      try {
        await externalCdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptRes.identifier });
      } catch {}
    }
    if (session) {
      try {
        await session.close();
      } catch {}
      session = null;
    }
    if (browser) {
      try {
        await browser.close();
      } catch {}
      browser = null;
    }
    if (ownsMock) {
      try {
        await mock.close();
      } catch {}
    }
  };

  // T9 ① 用户要求：打开浏览器后任意加载步骤失败时，必须先关浏览器（清理临时目录）和模拟后端，再抛出异常。
  try {
    if (!cdp) {
      const exe = await findHeadlessBrowserExecutable();
      if (!exe) {
        const err = new Error("未检测到可用无头浏览器");
        err.isEnvError = true;
        throw err;
      }
      browser = await launchHeadlessBrowserProcess({
        executablePath: exe,
        prefix: "elves-ux-",
        windowSize: `${width},${height}`,
      });
      session = await openIsolatedCdpPage(browser, { width, height, deviceScaleFactor: 1, mobile });
      cdp = session.cdp;
    }

    if (mobile && !externalCdp) {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    }
    // 验收修复（Neon P2）：全新隔离无头浏览器（!externalCdp）在首文档执行前一次性写入 localStorage 种子（sessionStorage 守卫防止 Page.reload 覆写），
    // 省去每次启动多跑一遍 /parity-seed.html 整页导航与空 IndexedDB 往返；复用持久配置的 externalCdp（Elves Debug）仍走原清理路径。
    const inlineSeedScript = externalCdp
      ? ""
      : `(() => { try { if (sessionStorage.getItem("__ux_seeded")) return; ${buildStorageSeedScript({ theme: seedTheme, skipIndexedDb: true })}; sessionStorage.setItem("__ux_seeded", "1"); } catch {} })();\n`;
    scriptRes = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `${inlineSeedScript}${desktop && !externalCdp ? DESKTOP_BRIDGE : ""}${PROBE_SOURCE}`,
    });
    await cdp.send("Performance.enable");
    if (externalCdp) {
      await cdp.navigateAndWaitLoad(`${mock.baseUrl}/parity-seed.html`);
      await cdp.eval(buildStorageSeedScript({ theme: seedTheme }));
    }
    await cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${startThread}`);
    await waitForPageCondition(
      cdp,
      allowEmptyHistory
        ? `(() => { const p = document.querySelector('.conversation-pane[data-thread-id=${JSON.stringify(startThread)}]'); return Boolean(p && document.querySelector('.ProseMirror')); })()`
        : `(() => { const s = window.__ux?.scroller?.(); return !!s && s.querySelectorAll('[data-index], .message[data-item-id]').length > 2; })()`,
      { timeoutMs: 20000 },
    );
    await sleep(500);
    if (cpu > 1 && !externalCdp) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
    }
  } catch (err) {
    await closeResources();
    throw err;
  }

  return {
    mock,
    cdp,
    close: closeResources,
  };
}

/** 打开 Codex 远程传输模式测试工作区（E25、E26 共用）。 */
export async function openCodexRemoteApp({ assetRoot, threadId = "th-conv-rich", baseHistory }) {
  return openWorkspaceApp({
    assetRoot,
    history: { [threadId]: baseHistory },
    startThread: threadId,
    mobile: false,
    desktop: false,
    width: 1440,
    height: 900,
    cpu: 1,
    patchState: base => ({
      transportMode: "remote",
      threads: { ...base.threads, [threadId]: { ...base.threads[threadId], backend: "codex", instanceId: "codex:local" } },
    }),
  });
}

/** 解析单检查脚本通用 CLI 参数并执行输出/退出（E16、E19、E25～E27、E30、E31、E33、fast-scroll-fps 共用）。 */
export function runSingleCheckScenarioCli(runFn, argv = process.argv.slice(2)) {
  const get = name => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : null;
  };
  const has = name => argv.includes(`--${name}`);
  const parsed = {
    get,
    has,
    assets: get("assets") ? path.resolve(get("assets")) : path.join(REPO_ROOT, "assets", "harness"),
    fixtures: get("fixtures") ? path.resolve(get("fixtures")) : DEFAULT_FIXTURES_DIR,
  };
  runFn(parsed)
    .then(async results => {
      const list = Array.isArray(results) ? results : [results];
      for (const r of list) {
        const statusText = r.status === "passed" ? "通过" : r.status === "unmeasured" ? "没测到" : "不通过";
        console.log(`${r.id.padEnd(6)} ${r.target.padEnd(24)} ${r.device.padEnd(4)} ${statusText}  ${r.summary}`);
      }
      await flushPendingBrowserUserDataDirs({ waitRetry: true });
      const hasFailed = list.some(r => r.status === "failed");
      const hasUnmeasured = list.some(r => r.status === "unmeasured");
      process.exit(hasFailed ? 1 : hasUnmeasured ? 2 : 0);
    })
    .catch(async err => {
      console.error(err?.stack || err);
      await flushPendingBrowserUserDataDirs({ waitRetry: true });
      process.exit(2);
    });
}
