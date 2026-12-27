// 会话体验自动检查：允许的录制派生变换（唯一允许变换录制事件的位置，检查项.md 第 2 节）。
// 严禁在别处手写模拟推送事件或篡改事件字段。

const isThoughtItem = item => item?.type === "reasoning";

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
