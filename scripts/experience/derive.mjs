// 会话体验自动检查：允许的录制派生变换（唯一允许变换录制事件的位置，检查项.md 第 2 节）。
// 严禁在别处手写模拟推送事件或篡改事件字段。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isThoughtItem = item => item?.type === "reasoning";
const WSL_ENV_CACHE_FILE = "wsl-environments-cache.json";

/**
 * 与 Rust `crates/elves-harness/src/instances.rs::id` 完全同构：仅读取非敏感 WSL 环境缓存中的 `distribution` 与 `user`，
 * 算出 `wsl-cc-us` 在各后端的确定性 sha256 哈希 `instanceId`，防止按哈希 ID 存储的禁区会话绕过明文子串过滤。
 */
export function collectForbiddenWslCcUsInstanceIds(stateDirs = []) {
  // 阶段 3.1 返工（R6）：始终合并默认 ~/.elves-debug 与 ~/.elves，确保外部路径 --from-db 同样持有完整 wsl-cc-us 哈希黑名单。
  const defaultDirs = [path.join(os.homedir(), ".elves-debug"), path.join(os.homedir(), ".elves")];
  const dirs = [...new Set([...defaultDirs, ...stateDirs].filter(Boolean))];
  const forbidden = new Set();
  for (const dir of dirs) {
    if (!dir) continue;
    const cacheFile = path.join(dir, WSL_ENV_CACHE_FILE);
    if (!fs.existsSync(cacheFile)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (!Array.isArray(parsed)) continue;
      for (const entry of parsed) {
        const env = entry?.env ?? entry;
        const distro = typeof env?.distribution === "string" ? env.distribution : "";
        if (!/^wsl-cc-us$/i.test(distro.trim())) continue;
        const user = typeof env?.user === "string" ? env.user : "";
        const digest = crypto
          .createHash("sha256")
          .update(JSON.stringify([distro.toLowerCase(), user]))
          .digest("hex")
          .slice(0, 24);
        for (const backend of ["claude", "antigravity", "codex"]) {
          forbidden.add(`${backend}:wsl:${digest}`);
        }
      }
    } catch {}
  }
  return forbidden;
}

/** 递归扫描原始 JSON 值或字符串，识别任何明文 `wsl-cc-us` 或已知禁区哈希 `instanceId`（脱敏前执行）。 */
export function containsForbiddenWslCcUs(value, forbiddenIds = new Set()) {
  if (typeof value === "string") {
    if (/wsl-cc-us/i.test(value)) return true;
    for (const id of forbiddenIds) {
      if (value.includes(id)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(item => containsForbiddenWslCcUs(item, forbiddenIds));
  }
  if (value && typeof value === "object") {
    return Object.values(value).some(v => containsForbiddenWslCcUs(v, forbiddenIds));
  }
  return false;
}

/** 1. 压缩等待：超过 400ms 的相邻间隔压到 400ms；可按倍率加速。 */
export function compressGapMs(rawGapMs, { maxGapMs = 400, speed = 1 } = {}) {
  const clamped = Math.min(maxGapMs, Math.max(0, rawGapMs));
  return clamped / Math.max(0.1, speed);
}

/** 2. 去掉 AGY 录制里的思考条目（E2a 无思考变体）。 */
export function dropThoughts(events, history) {
  const strip = turn => {
    if (turn?.items) turn.items = turn.items.filter(item => !isThoughtItem(item));
  };
  history.forEach(strip);
  events.forEach(([, event]) => {
    strip(event.params?.turn);
    (event.params?.turns ?? []).forEach(strip);
  });
  return events.filter(([, event]) => !isThoughtItem(event.params?.item) && !event.method.startsWith("item/reasoning/"));
}

/** 3. 替换最终回答文字，保持每批字数比例与到达间隔不变（E2b 520 字短正文、E1③ 纯文字）。 */
export function replaceAnswerText(events, history, { from, ids, answer }, newText) {
  const cut = n => newText.slice(0, Math.round((n / Math.max(1, answer.length)) * newText.length));
  const swap = item => {
    if (item && ids.includes(item.id) && typeof item.text === "string") {
      item.text = cut(item.text.length);
    }
  };
  let sent = 0;
  for (const [, event] of events.slice(from)) {
    const q = event.params ?? {};
    if (event.method === "item/agentMessage/delta" && ids.includes(q.itemId)) {
      const next = sent + q.delta.length;
      const prevCutLen = cut(sent).length;
      q.delta = cut(next).slice(prevCutLen);
      // T16：Codex 录制 delta 携带 UTF-16 textOffset，替换正文后必须同步重算偏移量，否则回放会误触缺口补读。
      if (typeof q.textOffset === "number") {
        q.textOffset = prevCutLen;
      }
      sent = next;
      continue;
    }
    swap(q.item);
    (q.turn?.items ?? []).forEach(swap);
    (q.turns ?? []).forEach(turn => turn.items?.forEach(swap));
  }
  history.forEach(turn => turn.items?.forEach(swap));
}

/** 4. 把 AGY 的 turn/completed 拆成 item/completed 和 gapMs 后的 turn/completed（E2b③ 后台续写）。 */
export function splitAgyEnd(events, found, threadId, gapMs) {
  const [at, end] = events[found.to];
  if (end.method !== "turn/completed") {
    throw new Error("只有 AGY 的录制能拆成两次结束（splitEnd）");
  }
  const answerItem = end.params?.turn?.items?.find(item => item.id === found.ids.at(-1));
  if (!answerItem) {
    throw new Error("录制结束事件中找不到最终回答条目");
  }
  events.splice(
    found.to,
    1,
    [at, { method: "item/completed", params: { threadId, turnId: end.params.turnId, item: structuredClone(answerItem) } }],
    [at + gapMs, end],
  );
}

/**
 * 5. 长列表 / 循环流式推送（E12、E4a、E4b、E5）：
 * 严格按 AGY 录制里正文每批的字数增量和相邻间隔循环推完目标长文本，绝不压缩进原批次数。
 */
export function expandWithRecordedCadence(events, found, targetText, { includeEnd = true } = {}) {
  const prefix = events.slice(0, found.from).map(([t, e]) => [t, structuredClone(e)]);
  const answerEvents = events.slice(found.from, found.to);
  if (answerEvents.length < 2) {
    throw new Error("录制中正文推送批数不足，无法派生循环推送");
  }
  const templateEvent = structuredClone(answerEvents[0][1]);
  const templateItem = templateEvent.params?.item;
  if (templateEvent.method !== "item/updated" || !templateItem) {
    throw new Error("循环正文派生仅支持 AGY item/updated 录制");
  }
  const steps = [];
  let prevChars = 0;
  for (let i = 0; i < answerEvents.length; i += 1) {
    const [at, ev] = answerEvents[i];
    const textLen = ev.params?.item?.text?.length ?? prevChars;
    const chars = Math.max(1, textLen - prevChars);
    const gap = i === 0 ? 0 : Math.min(400, Math.max(16, at - answerEvents[i - 1][0]));
    steps.push({ chars, gap });
    prevChars = textLen;
  }
  // 循环回到 steps[0] 时补上真实相邻间隔，避免每轮循环边界出现 0ms 把两批挤进同一帧
  if (steps.length > 1 && steps[0].gap === 0) {
    steps[0].gap = steps[1].gap;
  }
  const baseAt = prefix.length ? prefix.at(-1)[0] + 120 : 0;
  const expanded = [...prefix];
  let cursorAt = baseAt;
  let sent = 0;
  let idx = 0;
  while (sent < targetText.length) {
    const step = steps[idx % steps.length];
    if (idx > 0) cursorAt += step.gap;
    sent = Math.min(targetText.length, sent + step.chars);
    const ev = structuredClone(templateEvent);
    ev.params.item.text = targetText.slice(0, sent);
    expanded.push([cursorAt, ev]);
    idx += 1;
  }
  if (includeEnd) {
    const endTemplate = structuredClone(events[found.to][1]);
    const finalItem = endTemplate.params?.turn?.items?.find(item => item.id === templateItem.id);
    if (finalItem) finalItem.text = targetText;
    expanded.push([cursorAt + 120, endTemplate]);
  }
  return expanded;
}

/**
 * 6. AGY 执行中追加一段思考（E6 / UI-037）：
 * 从 AGY 录制里提取思考条目和启动事件字段，构造：
 * - 第一阶段：turn/started + userMessage + 第一段思考开始
 * - 第二阶段（打开标签页后触发）：第一段思考完成 + 新一段思考开始
 */
export function buildThoughtFollowUpPlan(preparedEvents, threadId) {
  const startEvent = preparedEvents.find(([, e]) => e.method === "turn/started")?.[1];
  const userEvent = preparedEvents.find(([, e]) => e.method === "item/updated" && e.params?.item?.type === "userMessage")?.[1];
  const thoughtTemplate = preparedEvents.find(([, e]) => e.method === "item/updated" && e.params?.item?.type === "reasoning")?.[1];
  if (!startEvent || !userEvent || !thoughtTemplate) {
    throw new Error("AGY 录制缺少 turn/started、userMessage 或 reasoning 模板事件");
  }
  const turnId = startEvent.params.turnId ?? startEvent.params.turn?.id ?? "live-e6";
  const initialStart = structuredClone(startEvent);
  if (initialStart.params.turn) initialStart.params.turn.items = [];
  const initialUser = structuredClone(userEvent);
  const firstThought = structuredClone(thoughtTemplate);
  firstThought.params.turnId = turnId;
  firstThought.params.item = {
    ...firstThought.params.item,
    id: `${firstThought.params.item.id}-t1`,
    status: "inProgress",
    summary: [],
    content: [],
  };
  const firstThoughtDone = structuredClone(firstThought);
  firstThoughtDone.params.item.status = "completed";
  firstThoughtDone.params.item.summary = ["看完了"];
  const secondThought = structuredClone(firstThought);
  secondThought.params.item = {
    ...firstThought.params.item,
    id: `${firstThought.params.item.id}-t2`,
    status: "inProgress",
    summary: [],
    content: [],
  };
  return {
    threadId,
    turnId,
    beforeOpen: [initialStart, initialUser, firstThought],
    afterOpen: [firstThoughtDone, secondThought],
  };
}

/**
 * 7. 三端收尾临界点故障轨迹派生（阶段 3.1 / E28 与 watch.mjs 故障注入模式）：
 * 不修改 fixtures/*.json.gz 原始录制，从三份 *-steps 真实录制在收尾临界点派生真实协议竞态轨迹：
 * - claude（诱因 ①）：流式末帧后先到达 tempo=idle / turn.status="unknown"（末条回复 status="unknown" 未封口）未决快照，
 *   80ms 后恢复 tempo=active 执行一步后续命令，再进入权威 waveCompleted=true 终态；
 * - codex（诱因 ②）：首段 final_answer item/completed 折叠后、turn/completed 之前，同一 turnId 内追加新命令执行与次波短结语；
 * - antigravity（诱因 ③）：主轮收到空 items 摘要 turn/completed 折叠后，后台被动唤醒首帧 thread/status/changed(passiveActiveTurnId)
 *   先于新步骤 item/updated 到达，随后执行新步骤并以 passiveSettled=true 收敛。
 */
export function injectEndBoundaryFlappingFault(events, found, backend, threadId) {
  const out = events.map(([t, e]) => [t, structuredClone(e)]);
  if (backend === "claude") {
    const endIdx = out.findIndex(([, e], i) => i >= found.from && e.method === "claude/history/updated" && e.params?.thread?.status?.type === "idle");
    if (endIdx < 0) throw new Error("claude-steps 录制缺少空闲收尾 claude/history/updated 事件");
    const [endAt, endEv] = out[endIdx];
    const settledTurn = endEv.params?.turns?.at(-1);
    if (!settledTurn || !Array.isArray(settledTurn.items)) throw new Error("claude-steps 收尾事件缺少轮次条目");
    const turnId = settledTurn.id;

    // 拍 1：双通道未决瞬态（tempo=idle, turn.status="unknown", 末条消息 status="unknown" 且无 phase/waveCompleted）
    const unsettledEv = structuredClone(endEv);
    const uTurn = unsettledEv.params.turns.at(-1);
    uTurn.status = "unknown";
    delete uTurn.turnCompletedAtMs;
    delete uTurn.durationMs;
    const uLast = uTurn.items.at(-1);
    if (uLast) {
      uLast.status = "unknown";
      delete uLast.phase;
      delete uLast.waveCompleted;
      delete uLast.sentAtMs;
    }

    // 拍 2：120ms 后恢复 active，前段文字定性为 commentary 并执行一步校验命令（旧版拍 1 抢跑假折叠后会在此拍炸开 +710px）
    const resumeActiveEv = structuredClone(endEv);
    resumeActiveEv.params.thread.status = { type: "active" };
    const rTurn = resumeActiveEv.params.turns.at(-1);
    rTurn.status = "inProgress";
    const rLast = rTurn.items.at(-1);
    if (rLast) {
      rLast.status = "completed";
      rLast.phase = "commentary";
      delete rLast.waveCompleted;
    }
    rTurn.items.push({
      id: `${turnId}-fault-cmd-w1`,
      type: "commandExecution",
      command: "echo wave1-verify",
      status: "inProgress",
      toolCallAtMs: Math.round(endAt + 120),
    });

    // 拍 3：再过 140ms 首波权威完成封口（waveCompleted=true, phase="final_answer"），首波正式收起为 settled
    const wave1DoneEv = structuredClone(endEv);
    const w1Turn = wave1DoneEv.params.turns.at(-1);
    w1Turn.status = "unknown";
    const w1FirstText = w1Turn.items.at(-1);
    if (w1FirstText) {
      w1FirstText.status = "completed";
      w1FirstText.phase = "commentary";
      delete w1FirstText.waveCompleted;
    }
    w1Turn.items.push(
      {
        id: `${turnId}-fault-cmd-w1`,
        type: "commandExecution",
        command: "echo wave1-verify",
        status: "completed",
        aggregatedOutput: "wave1-verify\n",
        exitCode: 0,
      },
      {
        id: `${turnId}-fault-final-1`,
        type: "agentMessage",
        status: "completed",
        phase: "final_answer",
        waveCompleted: true,
        text: "首波检查已完成。",
      },
    );

    // 拍 4：再过 140ms 同轮 Stop Hook 续跑唤醒（保留已封口首波，开启独立第 2 波实时计时活动组，验证首波不弹开且 UI-020 次波活跃）
    const stopHookNotice = {
      id: `${turnId}-fault-stophook`,
      type: "claudeNotice",
      kind: "stopHook",
      prevented: true,
      text: "Stop Hook 要求追加收尾校验",
    };
    const buildTailCmd = extra => ({
      id: `${turnId}-fault-cmd-tail`,
      type: "commandExecution",
      command: "echo tail-verify",
      ...extra,
    });
    const wave2RunningEv = structuredClone(wave1DoneEv);
    wave2RunningEv.params.thread.status = { type: "active" };
    const w2Turn = wave2RunningEv.params.turns.at(-1);
    w2Turn.status = "inProgress";
    w2Turn.items.push(stopHookNotice, buildTailCmd({ status: "inProgress", toolCallAtMs: Math.round(endAt + 400) }));

    // 拍 5：再过 180ms 次波命令完成并产出次波 waveCompleted=true 结语收尾
    const finalEv = structuredClone(wave1DoneEv);
    const fTurn = finalEv.params.turns.at(-1);
    fTurn.status = "unknown";
    fTurn.items.push(structuredClone(stopHookNotice), buildTailCmd({ status: "completed", aggregatedOutput: "tail-verify\n", exitCode: 0 }), {
      id: `${turnId}-fault-final-2`,
      type: "agentMessage",
      status: "completed",
      phase: "final_answer",
      waveCompleted: true,
      text: "收尾复核完毕。",
    });

    out.splice(
      endIdx,
      1,
      [endAt, unsettledEv],
      [endAt + 120, resumeActiveEv],
      [endAt + 260, wave1DoneEv],
      [endAt + 400, wave2RunningEv],
      [endAt + 580, finalEv],
    );
    return out;
  }

  if (backend === "codex") {
    const turnDoneIdx = out.findIndex(([, e], i) => i >= found.from && e.method === "turn/completed");
    if (turnDoneIdx < 0) throw new Error("codex-steps 录制缺少 turn/completed 事件");
    const [doneAt, doneEv] = out[turnDoneIdx];
    const turnId = doneEv.params?.turnId ?? doneEv.params?.turn?.id ?? "live-1";

    // 在首段 final_answer item/started 之前扩充 30 个快速过程工具步骤，使单轮总 items > 40（触发真实 Codex 终态 40 条分页截断与 01a2bc3a 图 3 补读边界）
    const firstFinalStartIdx = out.findIndex(
      ([, e], i) => i >= Math.max(0, found.from - 2) && e.method === "item/started" && e.params?.item?.phase === "final_answer",
    );
    if (firstFinalStartIdx > 0) {
      const [baseAt] = out[firstFinalStartIdx];
      const preSteps = [];
      for (let k = 1; k <= 28; k += 1) {
        const extraId = `${turnId}-fault-pad-mcp-${k}`;
        const stepAt = baseAt - 28 + k * 0.5;
        preSteps.push(
          [
            stepAt,
            {
              method: "item/started",
              params: {
                threadId,
                turnId,
                item: { id: extraId, type: "mcpToolCall", server: "fastsh", tool: "run", status: "inProgress" },
              },
            },
          ],
          [
            stepAt + 0.2,
            {
              method: "item/completed",
              params: {
                threadId,
                turnId,
                item: { id: extraId, type: "mcpToolCall", server: "fastsh", tool: "run", status: "completed" },
              },
            },
          ],
        );
      }
      out.splice(firstFinalStartIdx, 0, ...preSteps);
    }

    const newTurnDoneIdx = out.findIndex(([, e], i) => i >= found.from && e.method === "turn/completed");
    const [finalDoneAt, finalDoneEv] = out[newTurnDoneIdx];
    const cmdId = `${turnId}-fault-cdx-cmd2`;
    const msg2Id = `${turnId}-fault-cdx-msg2`;
    const injected = [
      [
        finalDoneAt,
        {
          method: "item/started",
          params: {
            threadId,
            turnId,
            item: { id: cmdId, type: "commandExecution", command: "echo post-final-check", status: "inProgress" },
          },
        },
      ],
      [
        finalDoneAt + 180,
        {
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: { id: cmdId, type: "commandExecution", command: "echo post-final-check", status: "completed", aggregatedOutput: "ok\n", exitCode: 0 },
          },
        },
      ],
      [
        finalDoneAt + 260,
        {
          method: "item/started",
          params: { threadId, turnId, item: { id: msg2Id, type: "agentMessage", phase: "final_answer", text: "" } },
        },
      ],
      [
        finalDoneAt + 300,
        {
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: msg2Id, delta: "补充校验通过。", textOffset: 0 },
        },
      ],
      [
        finalDoneAt + 380,
        {
          method: "item/completed",
          params: { threadId, turnId, item: { id: msg2Id, type: "agentMessage", phase: "final_answer", status: "completed", text: "补充校验通过。" } },
        },
      ],
    ];
    // 对齐真实 Codex app-server：turn/completed 帧自身只携带 itemsView: "summary" 摘要（不带完整过程 items），迫使页面依赖内存保留 + /api/read/history 合流
    const shiftedDone = structuredClone(finalDoneEv);
    if (shiftedDone.params?.turn) {
      shiftedDone.params.turn.itemsView = "summary";
      shiftedDone.params.turn.items = [{ id: msg2Id, type: "agentMessage", phase: "final_answer", status: "completed", text: "补充校验通过。" }];
    }
    out.splice(newTurnDoneIdx, 1, ...injected, [finalDoneAt + 520, shiftedDone]);
    return out;
  }

  if (backend === "antigravity") {
    const turnDoneIdx = out.findIndex(([, e], i) => i >= found.from && e.method === "turn/completed");
    if (turnDoneIdx < 0) throw new Error("agy-steps 录制缺少 turn/completed 事件");
    const [doneAt, doneEv] = out[turnDoneIdx];
    const turnId = doneEv.params?.turnId ?? doneEv.params?.turn?.id ?? "live-1";
    // 模拟首轮收尾帧 items 为空摘要（或合流暂缺 waveCompleted），随后被动唤醒首帧 thread/status/changed(passiveActiveTurnId) 先于新步骤到达
    const summaryDone = structuredClone(doneEv);
    if (summaryDone.params?.turn) {
      summaryDone.params.turn.items = [];
      summaryDone.params.turn.status = "completed";
    }
    const passiveStartAt = doneAt + 160;
    const r2Id = `${turnId}-fault-agy-r2`;
    const m2Id = `${turnId}-fault-agy-m2`;
    const injected = [
      [doneAt, summaryDone],
      [
        passiveStartAt,
        {
          method: "thread/status/changed",
          params: {
            threadId,
            status: { type: "active" },
            passiveActiveTurnId: turnId,
            passiveStartedAtMs: 1797405000000,
          },
        },
      ],
      [
        passiveStartAt + 140,
        {
          method: "item/updated",
          params: {
            threadId,
            turnId,
            item: { id: r2Id, type: "reasoning", status: "inProgress", summary: ["后台任务已回报"], content: ["正在整合后台结果。"] },
          },
        },
      ],
      [
        passiveStartAt + 260,
        {
          method: "item/updated",
          params: {
            threadId,
            turnId,
            item: { id: r2Id, type: "reasoning", status: "completed", summary: ["后台任务已回报"], content: ["正在整合后台结果。"] },
          },
        },
      ],
      [
        passiveStartAt + 340,
        {
          method: "item/updated",
          params: {
            threadId,
            turnId,
            item: { id: m2Id, type: "agentMessage", status: "completed", phase: "final_answer", waveCompleted: true, text: "后台子代理结果已合并完毕。" },
          },
        },
      ],
      [
        passiveStartAt + 460,
        {
          method: "thread/status/changed",
          params: {
            threadId,
            status: { type: "idle" },
            passiveActiveTurnId: null,
            passiveStartedAtMs: null,
            passiveSettled: true,
          },
        },
      ],
    ];
    out.splice(turnDoneIdx, 1, ...injected);
    return out;
  }

  throw new Error(`不支持的故障派生后端：${backend}`);
}

const STORED_FIXED_FIELDS = {
  cwd: "C:\\work\\test",
  wslDistribution: "wsl-test",
  wslUser: "user",
  projectId: "project-test",
  server: "mcp-test",
  ServerName: "mcp-test",
};
const STORED_SHORT_PROMPT = "把会话滚动这块再检查一遍。";

function sanitizeStoredTurnValue(v) {
  if (Array.isArray(v)) return v.map(sanitizeStoredTurnValue);
  if (v && typeof v === "object") {
    if (v.type === "userMessage") {
      const copy = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sanitizeStoredTurnValue(x)]));
      if (typeof copy.text === "string") copy.text = STORED_SHORT_PROMPT;
      if (Array.isArray(copy.content)) copy.content = [{ type: "text", text: STORED_SHORT_PROMPT }];
      return copy;
    }
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [
        k,
        k === "runtimeWorkspaceRoots"
          ? [STORED_FIXED_FIELDS.cwd]
          : typeof x === "string" && STORED_FIXED_FIELDS[k]
            ? STORED_FIXED_FIELDS[k]
            : sanitizeStoredTurnValue(x),
      ]),
    );
  }
  if (typeof v !== "string") return v;
  return v
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/g, "C:\\Users\\user")
    .replace(/\/home\/[^/\s"']+/g, "/home/user")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "user@example.com");
}

const STORED_PIPE_TABLE_RE = /\|[^\n]*\|.*\n[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*(?:\n|$)/;
const STORED_ITEM_TS_KEYS = ["sentAtMs", "createdAtMs", "startedAtMs", "toolCallAtMs", "toolResultAtMs", "completedAtMs"];
const STORED_META_TS_KEYS = ["sentAtMs", "createdAtMs", "startedAtMs", "toolCallAtMs", "toolResultAtMs", "completedAtMs"];
const STORED_ISO_OR_MS_KEYS = ["startedAt", "completedAt", "createdAt"];

function parseStoredEpochMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return null;
}

function shiftStoredField(obj, key, deltaMs, { preserveIsoString = false } = {}) {
  if (!obj || typeof obj !== "object" || !(key in obj)) return;
  const raw = obj[key];
  const ms = parseStoredEpochMs(raw);
  if (ms === null) return;
  const shifted = ms + deltaMs;
  obj[key] = preserveIsoString && typeof raw === "string" && !/^\d+(?:\.\d+)?$/.test(raw.trim()) ? new Date(shifted).toISOString() : shifted;
}

function extractStoredTurnBounds(turn, items) {
  // B3：顶层优先仅取明确执行起点，不把排队入库时的 turn.createdAtMs/createdAt 排在首个非 userMessage 执行条目之前。
  let origStartMs = parseStoredEpochMs(turn?.turnStartedAtMs) ?? parseStoredEpochMs(turn?.startedAtMs) ?? parseStoredEpochMs(turn?.startedAt);
  let origEndMs = parseStoredEpochMs(turn?.turnCompletedAtMs) ?? parseStoredEpochMs(turn?.completedAtMs) ?? parseStoredEpochMs(turn?.completedAt);

  // S36-1 / B3：若 turn 顶层缺明确执行起点，优先取首个非 userMessage 执行条目时间作 origStartMs，
  // 防止排队提前发出的 turn.createdAtMs / userMessage.sentAtMs 拉低起点、把后续波次工具平移到未来导致秒表卡 0 秒。
  let firstNonUserStartMs = null;
  let firstAnyStartMs = null;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const isUser = item.type === "userMessage";
    const candidates = [];
    for (const k of STORED_ITEM_TS_KEYS) candidates.push(parseStoredEpochMs(item[k]));
    for (const k of STORED_ISO_OR_MS_KEYS) candidates.push(parseStoredEpochMs(item[k]));
    if (item.messageMetadata && typeof item.messageMetadata === "object") {
      for (const k of STORED_META_TS_KEYS) candidates.push(parseStoredEpochMs(item.messageMetadata[k]));
    }
    for (const ts of candidates) {
      if (ts === null) continue;
      if (firstAnyStartMs === null || ts < firstAnyStartMs) firstAnyStartMs = ts;
      if (!isUser && (firstNonUserStartMs === null || ts < firstNonUserStartMs)) firstNonUserStartMs = ts;
      if (origEndMs === null || ts > origEndMs) origEndMs = ts;
    }
  }
  if (origStartMs === null) {
    origStartMs = firstNonUserStartMs ?? parseStoredEpochMs(turn?.createdAtMs) ?? parseStoredEpochMs(turn?.createdAt) ?? firstAnyStartMs;
  }
  return { origStartMs, origEndMs };
}

function clampStreamingItemTimestamps(item, maxTsMs) {
  if (!item || typeof item !== "object") return item;
  const copy = { ...item };
  for (const k of STORED_ITEM_TS_KEYS) {
    const ms = parseStoredEpochMs(copy[k]);
    if (ms !== null && ms > maxTsMs) copy[k] = maxTsMs;
  }
  for (const k of STORED_ISO_OR_MS_KEYS) {
    const raw = copy[k];
    const ms = parseStoredEpochMs(raw);
    if (ms !== null && ms > maxTsMs) {
      copy[k] = typeof raw === "string" && !/^\d+(?:\.\d+)?$/.test(raw.trim()) ? new Date(maxTsMs).toISOString() : maxTsMs;
    }
  }
  // S36-1：修改 messageMetadata 前必须先浅拷，严禁就地改写终态 items 引用。
  if (copy.messageMetadata && typeof copy.messageMetadata === "object") {
    const metaCopy = { ...copy.messageMetadata };
    for (const k of STORED_META_TS_KEYS) {
      const ms = parseStoredEpochMs(metaCopy[k]);
      if (ms !== null && ms > maxTsMs) metaCopy[k] = maxTsMs;
    }
    copy.messageMetadata = metaCopy;
  }
  return copy;
}

function stripRunningCompletionTimestamps(item) {
  if (!item || typeof item !== "object") return item;
  delete item.completedAtMs;
  delete item.completedAt;
  delete item.toolResultAtMs;
  if (item.messageMetadata && typeof item.messageMetadata === "object") {
    const metaCopy = { ...item.messageMetadata };
    delete metaCopy.completedAtMs;
    delete metaCopy.completedAt;
    delete metaCopy.toolResultAtMs;
    item.messageMetadata = metaCopy;
  }
  return item;
}

function rebaseStoredItem(item, deltaMs) {
  if (!item || typeof item !== "object") return item;
  const copy = structuredClone(item);
  for (const k of STORED_ITEM_TS_KEYS) shiftStoredField(copy, k, deltaMs);
  for (const k of STORED_ISO_OR_MS_KEYS) shiftStoredField(copy, k, deltaMs, { preserveIsoString: true });
  if (copy.messageMetadata && typeof copy.messageMetadata === "object") {
    for (const k of STORED_META_TS_KEYS) shiftStoredField(copy.messageMetadata, k, deltaMs);
  }
  return copy;
}

/**
 * 8. 从已落盘的 session-store.db 历史轮次合成标准流式回放事件序列（补齐 OPT-043 Debug 回放已执行真实会话的能力）：
 * 将静态 items 字段级安全脱敏后拆解为按时间推进的启动、工具运行/完成、正文分批流式更新及终态收尾事件（不做全局 JSON 字符串替换，防短用户消息破坏 JSON）。
 * 阶段 3.6（3.6-8⑤ / UI-043 & 3.6-9① / OPT-049 P-3）：含管道表时按 18～24 字/块（上限 360 块，间隔 24ms）细切片，
 * 并将轮次及条目/messageMetadata 历史时间戳归一化为毫秒后统一重定基至当前时刻，避免回放出现跨天伪耗时跳变。
 */
export function synthesizeStreamFromStoredTurn(turnRecord, { backend = "antigravity", threadId = "" } = {}) {
  const sanitizedTurn = sanitizeStoredTurnValue(structuredClone(turnRecord ?? {}));
  const turnId = String(sanitizedTurn?.id || "stored-turn-1");
  const safeSuffix = turnId.replace(/[^a-zA-Z0-9_-]/g, "") || "1";
  const effectiveThreadId = threadId || `${backend}-stored-${safeSuffix}`;
  const rawItems = Array.isArray(sanitizedTurn?.items) ? structuredClone(sanitizedTurn.items) : [];
  const baseStartMs = Date.now();
  const { origStartMs, origEndMs } = extractStoredTurnBounds(sanitizedTurn, rawItems);
  const deltaMs = origStartMs !== null ? baseStartMs - origStartMs : 0;
  const items = origStartMs !== null ? rawItems.map(item => rebaseStoredItem(item, deltaMs)) : rawItems;

  const events = [];
  let cursorMs = 100;
  events.push([
    cursorMs,
    {
      method: "turn/started",
      params: {
        threadId: effectiveThreadId,
        turnId,
        startedAtMs: baseStartMs,
        turn: { id: turnId, status: "inProgress", turnStartedAtMs: baseStartMs, items: [] },
      },
    },
  ]);

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    cursorMs += 80;
    if (item.type === "userMessage") {
      events.push([cursorMs, { method: "item/updated", params: { threadId: effectiveThreadId, turnId, item } }]);
      continue;
    }
    if (item.type === "agentMessage" || item.type === "assistantMessage") {
      const fullText = typeof item.text === "string" ? item.text : "";
      const hasPipeTable = STORED_PIPE_TABLE_RE.test(fullText);
      const chunks = hasPipeTable ? Math.max(1, Math.min(360, Math.ceil(fullText.length / 20))) : Math.max(1, Math.min(16, Math.ceil(fullText.length / 80)));
      const stepMs = hasPipeTable ? 24 : 45;
      for (let c = 1; c <= chunks; c += 1) {
        cursorMs += stepMs;
        const sliceLen = c === chunks ? fullText.length : Math.max(1, Math.round((fullText.length * c) / chunks));
        // B3：流式循环内全部非 userMessage 帧（含 c === chunks 波次完成帧）统一对发出副本夹紧未来时间戳，严禁改动原 items 数组。
        const streamingItem = clampStreamingItemTimestamps(
          {
            ...item,
            type: "agentMessage",
            status: c < chunks ? "inProgress" : item.status || "completed",
            text: fullText.slice(0, sliceLen),
          },
          baseStartMs + cursorMs,
        );
        if (c < chunks) {
          stripRunningCompletionTimestamps(streamingItem);
          delete streamingItem.sentAtMs;
          if (backend !== "codex") {
            delete streamingItem.phase;
            delete streamingItem.waveCompleted;
          }
        }
        events.push([cursorMs, { method: "item/updated", params: { threadId: effectiveThreadId, turnId, item: streamingItem } }]);
      }
      if (item.waveCompleted === true) {
        // 多波次轮次模拟波次间短暂间隙
        cursorMs += 160;
      }
      continue;
    }
    const runningCopy = stripRunningCompletionTimestamps(clampStreamingItemTimestamps({ ...item, status: "inProgress" }, baseStartMs + cursorMs));
    events.push([cursorMs, { method: "item/updated", params: { threadId: effectiveThreadId, turnId, item: runningCopy } }]);
    cursorMs += 90;
    const completedCopy = clampStreamingItemTimestamps({ ...item, status: item.status || "completed" }, baseStartMs + cursorMs);
    events.push([cursorMs, { method: "item/updated", params: { threadId: effectiveThreadId, turnId, item: completedCopy } }]);
  }

  cursorMs += 160;
  const rawDurationMs =
    typeof sanitizedTurn?.durationMs === "number" && Number.isFinite(sanitizedTurn.durationMs) && sanitizedTurn.durationMs >= 0
      ? Math.round(sanitizedTurn.durationMs)
      : null;
  const actualDurationMs =
    rawDurationMs !== null ? rawDurationMs : origStartMs !== null && origEndMs !== null && origEndMs > origStartMs ? origEndMs - origStartMs : cursorMs;
  const rebasedCompletedAtMs = baseStartMs + actualDurationMs;

  const rebasedTurn = structuredClone(sanitizedTurn);
  rebasedTurn.id = turnId;
  rebasedTurn.status = sanitizedTurn?.status && sanitizedTurn.status !== "inProgress" ? sanitizedTurn.status : "completed";
  rebasedTurn.turnStartedAtMs = baseStartMs;
  rebasedTurn.turnCompletedAtMs = rebasedCompletedAtMs;
  rebasedTurn.durationMs = actualDurationMs;
  if ("startedAtMs" in rebasedTurn) rebasedTurn.startedAtMs = baseStartMs;
  if ("completedAtMs" in rebasedTurn) rebasedTurn.completedAtMs = rebasedCompletedAtMs;
  if ("startedAt" in rebasedTurn) {
    rebasedTurn.startedAt =
      typeof sanitizedTurn.startedAt === "string" && !/^\d+(?:\.\d+)?$/.test(sanitizedTurn.startedAt.trim())
        ? new Date(baseStartMs).toISOString()
        : baseStartMs;
  }
  if ("completedAt" in rebasedTurn) {
    rebasedTurn.completedAt =
      typeof sanitizedTurn.completedAt === "string" && !/^\d+(?:\.\d+)?$/.test(sanitizedTurn.completedAt.trim())
        ? new Date(rebasedCompletedAtMs).toISOString()
        : rebasedCompletedAtMs;
  }
  if (origStartMs !== null) {
    shiftStoredField(rebasedTurn, "createdAtMs", deltaMs);
    shiftStoredField(rebasedTurn, "createdAt", deltaMs, { preserveIsoString: true });
  }
  rebasedTurn.items = items;

  events.push([
    cursorMs,
    {
      method: "turn/completed",
      params: {
        threadId: effectiveThreadId,
        turnId,
        startedAtMs: baseStartMs,
        completedAtMs: rebasedCompletedAtMs,
        turn: structuredClone(rebasedTurn),
      },
    },
  ]);

  return {
    name: `stored-${backend}-${safeSuffix}`,
    backend,
    threadId: effectiveThreadId,
    kind: "stored",
    events,
    history: { data: [structuredClone(rebasedTurn)] },
  };
}

/**
 * 9. 模拟真实 Codex Rust 后端（crates/elves-harness/src/codex/reads.rs）在轮次终态且 items > 40 时的 /api/read/history 分页响应：
 * 倒序取最后 40 条 + prepend_visible_context + itemsComplete:false + itemsNextCursor，消除旧 Mock 永远返回无分页全量导致的验收盲区。
 */
export function buildCodexPaginatedHistoryTurnSnapshot(turnRecord, { pageLimit = 40, includeCommentaryInContext = false } = {}) {
  const cloned = structuredClone(turnRecord ?? {});
  const items = Array.isArray(cloned.items) ? cloned.items : [];
  if (cloned.status === "inProgress" || items.length <= pageLimit) {
    return cloned;
  }
  const tail = items.slice(-pageLimit);
  const loadedIds = new Set(tail.map(it => it?.id).filter(Boolean));
  const firstAsc = items.slice(0, pageLimit);
  const firstUserIdx = firstAsc.findIndex(it => it?.type === "userMessage");
  const context = firstAsc
    .filter((it, idx) => {
      if (!it?.id || loadedIds.has(it.id)) return false;
      if (firstUserIdx >= 0 && idx <= firstUserIdx) return true;
      if (it.type === "userMessage") return true;
      if (it.type === "agentMessage") {
        return includeCommentaryInContext ? true : it.phase !== "commentary";
      }
      return false;
    })
    .map(it => ({
      ...it,
      remoteHistoryContext: true,
      ...(it.type === "userMessage" ? { messageMetadata: { ...(it.messageMetadata ?? {}), turnId: cloned.id, editable: true } } : {}),
    }));
  return {
    ...cloned,
    itemsView: "summary",
    itemsPageComplete: true,
    itemsComplete: false,
    itemsNextCursor: "codex-older-cursor-40",
    newestSnapshotItemId: tail.at(-1)?.id ?? null,
    items: [...context, ...tail],
  };
}

/**
 * 10. 从本地 Codex 原生 ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl 只读解析并合成为标准流式回放事件（支持直接回放 codex 01a2bc3a 等已执行长轮次会话）。
 */
export function synthesizeStreamFromCodexRolloutJsonl(jsonlText, { turnSeq = null, threadId = "" } = {}) {
  const rawText = String(jsonlText || "");
  // 阶段 3.1 返工（R6）：必须在脱敏前检查原始 rollout 文本与解析条目，严禁加载或回放 wsl-cc-us 会话。
  const forbiddenIds = collectForbiddenWslCcUsInstanceIds();
  if (containsForbiddenWslCcUs(rawText, forbiddenIds)) {
    throw new Error("禁止加载或回放 wsl-cc-us 实例的会话记录");
  }
  const lines = rawText.trim().split(/\r?\n/).filter(Boolean);
  let sessionId = "01a2bc3a";
  const turns = [];
  let currentTurn = null;
  const pendingCallsById = new Map();
  let itemSeq = 0;

  const ensureTurn = idHint => {
    if (!currentTurn) {
      currentTurn = { id: idHint || `codex-turn-${turns.length + 1}`, status: "completed", items: [] };
      turns.push(currentTurn);
    }
    return currentTurn;
  };

  for (const line of lines) {
    let entry = null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (containsForbiddenWslCcUs(entry, forbiddenIds)) {
      throw new Error("禁止加载或回放 wsl-cc-us 实例的会话记录");
    }
    const p = entry?.payload ?? {};
    if (entry.type === "session_meta" && p.id) {
      sessionId = String(p.id);
      continue;
    }
    if (entry.type === "event_msg" && p.type === "task_started") {
      currentTurn = { id: String(p.turn_id || p.id || `codex-turn-${turns.length + 1}`), status: "completed", items: [] };
      turns.push(currentTurn);
      continue;
    }
    if (entry.type !== "response_item") continue;
    if (p.type === "message" && p.role === "developer") continue;
    if (p.type === "message" && p.role === "user") {
      const txt = Array.isArray(p.content) ? p.content.map(c => c?.text || "").join("") : String(p.text || "");
      // 跳过 Codex 系统注入的 AGENTS.md / environment_context 前导块
      if (txt.startsWith("# AGENTS.md instructions") || txt.startsWith("<environment_context>") || txt.startsWith("<permissions instructions>")) {
        continue;
      }
      const t = ensureTurn();
      itemSeq += 1;
      t.items.push({
        id: String(p.id || `u-${itemSeq}`),
        type: "userMessage",
        text: STORED_SHORT_PROMPT,
        content: [{ type: "text", text: STORED_SHORT_PROMPT }],
      });
      continue;
    }
    if (p.type === "reasoning") {
      const t = ensureTurn();
      itemSeq += 1;
      const summaryArr = Array.isArray(p.summary) ? p.summary.map(s => sanitizeStoredTurnValue(String(s?.text ?? s ?? "思考"))) : ["思考"];
      t.items.push({
        id: String(p.id || `rs-${itemSeq}`),
        type: "reasoning",
        status: "completed",
        summary: summaryArr.length ? summaryArr : ["思考"],
        content: ["已核对当前目录结构与约束条件。"],
      });
      continue;
    }
    if (p.type === "web_search_call") {
      const t = ensureTurn();
      itemSeq += 1;
      t.items.push({
        id: String(p.id || p.call_id || `ws-${itemSeq}`),
        type: "webSearch",
        status: "completed",
        query: "skill repository check",
      });
      continue;
    }
    if (p.type === "function_call" || p.type === "custom_tool_call") {
      const t = ensureTurn();
      itemSeq += 1;
      const callId = String(p.call_id || p.id || `call-${itemSeq}`);
      const toolName = String(p.name || "run");
      const toolItem =
        toolName === "shell_command" || toolName === "exec_command"
          ? {
              id: callId,
              type: "commandExecution",
              command: "echo step-check",
              status: "completed",
              aggregatedOutput: "ok\n",
              exitCode: 0,
            }
          : {
              id: callId,
              type: "mcpToolCall",
              server: "fastsh",
              tool: toolName,
              status: "completed",
            };
      pendingCallsById.set(callId, toolItem);
      t.items.push(toolItem);
      continue;
    }
    if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const callId = String(p.call_id || "");
      const matched = pendingCallsById.get(callId);
      if (matched) matched.status = "completed";
      continue;
    }
    if (p.type === "message" && p.role === "assistant") {
      const t = ensureTurn();
      itemSeq += 1;
      const rawTxt = Array.isArray(p.content) ? p.content.map(c => c?.text || "").join("") : String(p.text || "");
      t.items.push({
        id: String(p.id || `msg-${itemSeq}`),
        type: "agentMessage",
        status: "completed",
        ...(typeof p.phase === "string" && p.phase ? { phase: p.phase } : {}),
        text: sanitizeStoredTurnValue(rawTxt),
      });
    }
  }

  const validTurns = turns.filter(t => t.items.length > 0);
  if (validTurns.length === 0) {
    throw new Error("Codex rollout JSONL 中未解析到有效对话轮次");
  }
  const chosenIdx =
    Number.isFinite(turnSeq) && turnSeq >= 1 && turnSeq <= validTurns.length
      ? turnSeq - 1
      : validTurns.reduce((best, cur, idx, arr) => (cur.items.length >= arr[best].items.length ? idx : best), 0);
  const chosen = validTurns[chosenIdx];
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "codex1";
  const effectiveThreadId = threadId || `codex-stored-${safeId}`;
  const turnId = chosen.id;
  const baseStartMs = Date.now();
  const events = [
    [
      100,
      {
        method: "turn/started",
        params: {
          threadId: effectiveThreadId,
          turnId,
          startedAtMs: baseStartMs,
          turn: { id: turnId, status: "inProgress", turnStartedAtMs: baseStartMs, items: [] },
        },
      },
    ],
  ];
  let cursorMs = 100;
  for (const item of chosen.items) {
    cursorMs += 40;
    if (item.type === "userMessage") {
      events.push([cursorMs, { method: "item/started", params: { threadId: effectiveThreadId, turnId, item } }]);
      events.push([cursorMs + 10, { method: "item/completed", params: { threadId: effectiveThreadId, turnId, item } }]);
      continue;
    }
    if (item.type === "agentMessage") {
      const fullText = String(item.text || "");
      events.push([
        cursorMs,
        {
          method: "item/started",
          params: {
            threadId: effectiveThreadId,
            turnId,
            item: { ...item, status: "inProgress", text: "" },
          },
        },
      ]);
      const chunks = Math.max(1, Math.min(12, Math.ceil(fullText.length / 60)));
      let prevEnd = 0;
      for (let c = 1; c <= chunks; c += 1) {
        cursorMs += 25;
        const nextEnd = c === chunks ? fullText.length : Math.max(prevEnd + 1, Math.round((fullText.length * c) / chunks));
        const delta = fullText.slice(prevEnd, nextEnd);
        if (delta) {
          events.push([
            cursorMs,
            {
              method: "item/agentMessage/delta",
              params: { threadId: effectiveThreadId, turnId, itemId: item.id, delta, textOffset: prevEnd },
            },
          ]);
        }
        prevEnd = nextEnd;
      }
      cursorMs += 30;
      events.push([cursorMs, { method: "item/completed", params: { threadId: effectiveThreadId, turnId, item } }]);
      continue;
    }
    events.push([cursorMs, { method: "item/started", params: { threadId: effectiveThreadId, turnId, item: { ...item, status: "inProgress" } } }]);
    cursorMs += 35;
    events.push([cursorMs, { method: "item/completed", params: { threadId: effectiveThreadId, turnId, item } }]);
  }

  cursorMs += 220;
  const lastReply = [...chosen.items].reverse().find(it => it.type === "agentMessage");
  const completedAtMs = baseStartMs + cursorMs;
  const rebasedChosen = {
    ...structuredClone(chosen),
    turnStartedAtMs: baseStartMs,
    turnCompletedAtMs: completedAtMs,
    durationMs: cursorMs,
  };
  events.push([
    cursorMs,
    {
      method: "turn/completed",
      params: {
        threadId: effectiveThreadId,
        turnId,
        startedAtMs: baseStartMs,
        completedAtMs,
        turn: {
          id: turnId,
          status: "completed",
          turnStartedAtMs: baseStartMs,
          turnCompletedAtMs: completedAtMs,
          durationMs: cursorMs,
          itemsView: "summary",
          items: lastReply ? [lastReply] : [],
        },
      },
    },
  ]);

  return {
    name: `codex-rollout-${safeId}`,
    backend: "codex",
    threadId: effectiveThreadId,
    origThreadId: sessionId,
    kind: "stored",
    turnSeq: chosenIdx + 1,
    totalItems: chosen.items.length,
    events,
    history: { data: [rebasedChosen] },
  };
}

/**
 * 11. 加载 Elves Debug 双出口飞行记录器（~/.elves-debug/flight-records/<stem>.jsonl）录制的原样线流：
 * 保留三端（Codex / Claude / Antigravity）真实的 SSE 事件序列与真实的 /api/read/* 请求-响应载荷及耗时 durMs，
 * 供 watch.mjs 原样重放读写交错并在未预见的协议瞬态或分页载荷下触发通用渲染不变量报警。
 */
export function loadFlightRecordSession(jsonlText, { threadId = "", stateDirs = [] } = {}) {
  const lines = String(jsonlText || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const rawRecords = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    try {
      const parsed = JSON.parse(lines[lineIdx]);
      if (parsed && typeof parsed === "object" && (parsed.kind === "event" || parsed.kind === "read")) {
        rawRecords.push({ ...parsed, _lineIdx: lineIdx });
      }
    } catch {}
  }
  if (!rawRecords.length) {
    throw new Error("飞行记录 JSONL 中未找到有效的 event / read 记录");
  }
  // 跨 Elves Debug 进程重启（如 restart-steer）时内存 seq 会从 1 重新计数；必须以物理时间戳为主序、原追加行序为次序，禁止仅按 seq 排序颠倒重启前后时间线。
  rawRecords.sort((a, b) => Number(a.reqAtMs ?? a.atMs ?? 0) - Number(b.reqAtMs ?? b.atMs ?? 0) || a._lineIdx - b._lineIdx);
  const forbiddenIds = collectForbiddenWslCcUsInstanceIds(stateDirs);
  // 必须在 sanitizeStoredTurnValue 脱敏之前全量检查，防止 wslDistribution:"wsl-cc-us" 或真实 sha256 哈希 instanceId 被洗白放行
  if (containsForbiddenWslCcUs(rawRecords, forbiddenIds)) {
    throw new Error("禁止加载或回放 wsl-cc-us 实例的飞行记录");
  }
  const origThreadId = String(rawRecords.find(r => r.threadId)?.threadId || "codex:flight-1");
  const lowered = origThreadId.toLowerCase();
  const backend = lowered.includes("claude") ? "claude" : lowered.includes("antigravity") || lowered.startsWith("agy") ? "antigravity" : "codex";
  const safeSuffix = origThreadId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "1";
  const effectiveThreadId = threadId || `${backend}-flight-${safeSuffix}`;
  const t0 = Number(rawRecords[0].reqAtMs ?? rawRecords[0].atMs ?? 0);

  const replaceTid = v => {
    if (typeof v === "string") return v === origThreadId ? effectiveThreadId : v;
    if (Array.isArray(v)) return v.map(replaceTid);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, replaceTid(x)]));
    }
    return v;
  };

  const events = [];
  const readExchanges = [];
  let latestHistoryData = [];
  const LIFECYCLE_TEARDOWN_METHODS = new Set(["thread/deleted", "thread/archived", "thread/closed"]);

  for (const rec of rawRecords) {
    const relAtMs = Math.max(0, Number(rec.atMs ?? t0) - t0);
    if (rec.kind === "event" && rec.payload && typeof rec.payload === "object") {
      // 阶段 3.1 返工（R1）：过滤录制末尾清理会话的生命周期销毁事件，不计入 events 以保证后续 afterEventCount 严格对齐。
      if (LIFECYCLE_TEARDOWN_METHODS.has(String(rec.payload.method || ""))) {
        continue;
      }
      const sanitizedEv = replaceTid(sanitizeStoredTurnValue(structuredClone(rec.payload)));
      delete sanitizedEv.channelEpoch;
      delete sanitizedEv.channelSequence;
      events.push([relAtMs, sanitizedEv]);
    } else if (rec.kind === "read" && typeof rec.action === "string") {
      const sanitizedReq = replaceTid(sanitizeStoredTurnValue(structuredClone(rec.req ?? {})));
      const sanitizedRes = replaceTid(sanitizeStoredTurnValue(structuredClone(rec.res ?? {})));
      // 阶段 3.1 返工（R5①）：仅主屏最新页（非 scope:"items"、无 cursor/itemCursor）才更新 latestHistoryData，
      // 防止单轮分页或小 limit 截断请求（如测试脚本 limit:4）覆盖完整首屏 Turn[]。
      const reqLimit = typeof sanitizedReq?.limit === "number" ? sanitizedReq.limit : null;
      if (
        rec.action === "history" &&
        sanitizedRes?.ok !== false &&
        sanitizedRes?.scope !== "items" &&
        !sanitizedReq?.cursor &&
        !sanitizedReq?.itemCursor &&
        !sanitizedReq?.turnId &&
        Array.isArray(sanitizedRes?.data) &&
        !(reqLimit !== null && reqLimit < 10 && sanitizedRes.data.length < latestHistoryData.length)
      ) {
        latestHistoryData = [...sanitizedRes.data].reverse();
      }
      readExchanges.push({
        seq: Number(rec.seq || 0),
        afterEventCount: events.length,
        relAtMs,
        durMs: Math.min(2000, Math.max(0, Number(rec.durMs || 0))),
        action: rec.action,
        req: sanitizedReq,
        res: sanitizedRes,
      });
    }
  }

  if (!events.length && !readExchanges.length) {
    throw new Error("飞行记录为空");
  }

  return {
    name: `flight-${backend}-${safeSuffix}`,
    backend,
    threadId: effectiveThreadId,
    origThreadId,
    kind: "flight",
    events,
    readExchanges,
    history: { data: latestHistoryData },
  };
}
