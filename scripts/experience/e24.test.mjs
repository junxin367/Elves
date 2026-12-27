// E24 长期防回归单测：覆盖阶段 0.6 第 4.2 节 3 条前置条件（不成立报没测到）、6 条判定规则与 chain 录制脱敏校验。

import "../harness-test-safety.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { replaceAnswerText } from "./derive.mjs";
import { ITEM_UPDATED_EVENT, cleanRecording, findLeaks, reviewRecording } from "./replay.mjs";
import { ERROR_NOTICE_SELECTOR, judgeChainReplay } from "./scenarios/e24.mjs";

const u = (name, time = "10:00") => ({ u: 1, text: `【${name}】内容`, time });
const proc = text => ({ text });

function makeCleanData() {
  const s1 = [u("首"), proc("用时 15秒")];
  const s2 = [...s1, u("甲")];
  const s3 = [...s2, proc("用时 8秒"), u("乙")];
  const s4 = [...s3, proc("用时 12秒"), { text: "甲收到 乙收到", sum: 1 }];
  const s5 = [...s4, u("丙"), proc("用时 5秒"), proc("丙收到")];
  const s6 = [...s5, u("停"), proc("用时 4秒"), proc("已停止")];
  const views = [
    [100, s1, []],
    [200, s2, []],
    [300, s3, []],
    [400, s4, []],
    [500, s5, []],
    [600, s6, ["【丁】补充 已暂停"]],
  ];
  const live = s6;
  const queueLive = views.at(-1)[2];
  return {
    views,
    live,
    queueLive,
    reloaded: structuredClone(live),
    queueReloaded: [...queueLive],
    stopShown: false,
    clicks: [
      [0, "发送 首"],
      [150, "引导 甲"],
    ],
    recordedClicks: [
      [0, "发送 首"],
      [15200, "引导 甲"],
    ],
    reads: [
      ["甲", true],
      ["乙", true],
      ["丁", true],
    ],
    receivedSteerReceipts: 2,
    frameCount: 40,
    stoppedTurn: { id: "turn-stop", status: "interrupted", error: null },
    errorNoticesLive: [],
    errorNoticesReloaded: [],
  };
}

test("E24：符合 7 条规则与全部前置条件时返回 0 问题", () => {
  const res = judgeChainReplay(makeCleanData(), { "E24.durationDiffSec": 2 });
  assert.deepEqual(res.unmeasuredReasons, []);
  assert.deepEqual(res.problems, []);
});

test("E24 前置条件：任一前置条件缺失必报没测到，绝不静默通过", () => {
  const cases = [
    [
      "不足 4 条用户消息",
      d => {
        d.views = [[100, [u("首"), proc("步骤"), u("甲")], []]];
        d.live = d.views[0][1];
      },
    ],
    [
      "引导回执不足 2 次",
      d => {
        d.receivedSteerReceipts = 1;
      },
    ],
    [
      "第一条引导前无过程行",
      d => {
        d.views[0] = [100, [u("首")], []];
      },
    ],
    [
      "刷新后无正文行",
      d => {
        d.reloaded = [];
      },
    ],
    [
      "逐帧探针失效",
      d => {
        d.frameCount = 2;
      },
    ],
    [
      "排队区量具失效全程无条目（M2）",
      d => {
        d.views = d.views.map(([t, rows]) => [t, rows, []]);
        d.queueLive = [];
        d.queueReloaded = [];
      },
    ],
  ];
  for (const [label, mutate] of cases) {
    const data = makeCleanData();
    mutate(data);
    const res = judgeChainReplay(data, { "E24.durationDiffSec": 2 });
    assert.ok(res.unmeasuredReasons.length > 0, `${label} 必须触发 unmeasuredReasons`);
  }
});

test("E24 防漏报复验（M1/M3/C9/C10）：缺失用时必报错、1 帧 P3 归零必报错、跨过程行跳位必报错", () => {
  // M1 / C9：流式帧有“已处理 15秒”，但结束态与刷新后【首】段缺失“用时 XX秒”时必须报错，绝不静默通过
  {
    const d = makeCleanData();
    d.views[0] = [100, [u("首"), proc("已处理 15秒")], []];
    d.live[1] = proc("已完成");
    d.reloaded[1] = proc("已完成");
    const res = judgeChainReplay(d, { "E24.durationDiffSec": 2 });
    assert.ok(res.problems.some(p => p.includes("结束时 首 那一段缺少用时摘要")));
    assert.ok(res.problems.some(p => p.includes("刷新后 首 那一段缺少用时摘要")));
  }
  // M3：单帧（16ms < 34ms）过程归零闪失仍必须报出 Codex P3
  {
    const d = makeCleanData();
    d.views.splice(4, 0, [350, [u("首"), proc("用时 15秒"), u("甲"), u("乙")], []]);
    d.views.splice(5, 0, [366, d.views[3][1], []]);
    const res = judgeChainReplay(d, { "E24.durationDiffSec": 2 });
    assert.ok(res.problems.some(p => p.includes("过程消失：甲 和 乙 之间的过程不见了")));
  }
  // C10 / S1：用户消息相对顺序未变，但与稳定过程/回答行发生上下跳位时必须报错
  {
    const d = makeCleanData();
    d.views.splice(2, 0, [210, [u("首"), proc("执行步骤-Alpha"), u("甲")], []]);
    d.views.splice(3, 0, [260, [u("首"), u("甲"), proc("执行步骤-Alpha")], []]);
    const res = judgeChainReplay(d, { "E24.durationDiffSec": 2 });
    assert.ok(res.problems.some(p => p.includes("位置跳换：甲 与“执行步骤-Alpha”")));
  }
});

test("E24 规则 1～7：分别精准报出次序/重复/消失/回答位置/位置跳换/刷新不一致/用时偏差/停止态与错误文字问题", () => {
  // 规则 1 + 4：甲画在首上面（Claude P1）
  {
    const d = makeCleanData();
    d.views.splice(1, 0, [160, [u("甲"), u("首"), proc("用时 15秒")], []]);
    const res = judgeChainReplay(d);
    assert.ok(res.problems.some(p => p.includes("次序：甲 画在 首 上面")));
    assert.ok(res.problems.some(p => p.includes("位置跳换")));
  }
  // 规则 2：同时出现在正文和排队区（AGY P12）
  {
    const d = makeCleanData();
    d.views.splice(2, 0, [220, [u("首"), proc("用时 15秒"), u("甲")], ["【甲】补充 引导"]]);
    const res = judgeChainReplay(d);
    assert.ok(res.problems.some(p => p.includes("重复：甲 同时在正文和排队区")));
  }
  // 规则 3：总结画在乙上面 & 丙过程消失（Codex P3）
  {
    const d = makeCleanData();
    d.views.splice(4, 0, [420, [u("首"), proc("用时 15秒"), u("甲"), { text: "甲收到 乙收到", sum: 1 }, u("乙")], []]);
    d.views.splice(6, 0, [
      540,
      [u("首"), proc("用时 15秒"), u("甲"), proc("用时 8秒"), u("乙"), { text: "甲收到 乙收到", sum: 1 }, u("丙"), proc("丙收到")],
      [],
    ]);
    const res = judgeChainReplay(d);
    assert.ok(res.problems.some(p => p.includes("回答位置：总结画在 乙 上面")));
    assert.ok(res.problems.some(p => p.includes("过程消失：丙 的过程不见了")));
  }
  // 规则 5：用时偏差 > 2s（P8）与刷新丢丁（Codex P5）
  {
    const d = makeCleanData();
    d.recordedClicks = [
      [0, "发送 首"],
      [24300, "引导 甲"],
    ];
    d.views[0][1][1] = proc("用时 1秒");
    d.live[1] = proc("用时 1秒");
    d.reloaded[1] = proc("用时 1秒");
    d.queueReloaded = [];
    const res = judgeChainReplay(d, { "E24.durationDiffSec": 2 });
    assert.ok(res.problems.some(p => p.includes("用时：首 那一段显示 1 秒")));
    assert.ok(res.problems.some(p => p.includes("丢失：刷新后 丁 不在正文，也不在排队区")));
  }
  // 规则 6：停止后仍显停止按钮、丁在排队区没标已暂停、停止后继续执行丁（Claude P6）
  {
    const d = makeCleanData();
    d.stopShown = true;
    d.live = [...d.live, u("丁"), proc("丁收到，继续执行完成")];
    d.reloaded = structuredClone(d.live);
    d.queueLive = [];
    d.queueReloaded = [];
    const res = judgeChainReplay(d);
    assert.ok(res.problems.some(p => p.includes("停止后仍显示停止按钮")));
    assert.ok(res.problems.some(p => p.includes("停止后又接着执行了 丁")));
  }
  // 规则 7（阶段 0.6 返工）：停止轮标成失败、缺失“已停止”或页面出现错误文字时必须报错
  {
    const d = makeCleanData();
    d.stoppedTurn = { id: "turn-stop", status: "failed", error: { message: "[ede_diagnostic] result_type=user" } };
    d.live = d.live.filter(x => x.text !== "已停止");
    d.reloaded = structuredClone(d.live);
    d.errorNoticesLive = ["[ede_diagnostic] result_type=user"];
    d.errorNoticesReloaded = ["[ede_diagnostic] result_type=user"];
    const res = judgeChainReplay(d);
    assert.ok(res.problems.some(p => p.includes("停止态：停 这一轮标成了失败")));
    assert.ok(res.problems.some(p => p.includes("停止态：停止后 停 这一轮没有显示“已停止”")));
    assert.ok(res.problems.some(p => p.includes("停止态：停止后 页面上出现错误文字")));
    assert.ok(res.problems.some(p => p.includes("停止态：刷新后 页面上出现错误文字")));
  }
  {
    const d = makeCleanData();
    d.live = d.live.filter(x => !(x.u && x.text.includes("【停】")));
    const res = judgeChainReplay(d);
    assert.ok(res.problems.some(p => p.includes("停止态：停止后 页面中未找到 停 这一轮")));
  }
  // R9 复验：stoppedTurn 为空时必须触发 unmeasuredReasons 报没测到，不得静默通过
  {
    const d = makeCleanData();
    d.stoppedTurn = null;
    const res = judgeChainReplay(d);
    assert.ok(res.unmeasuredReasons.length > 0, "stoppedTurn 缺失时必须报没测到，不得静默跳过规则 7");
  }
  // R9 复验：“停”本轮未显示“已停止”，但下一条用户消息“丁”后面出现“已停止”字样，不能串轮放过
  {
    const d = makeCleanData();
    d.live = [...d.live.filter(x => x.text !== "已停止"), u("丁"), proc("已停止")];
    d.reloaded = structuredClone(d.live);
    const res = judgeChainReplay(d);
    assert.ok(res.problems.some(p => p.includes("停止态：停止后 停 这一轮没有显示“已停止”")));
  }
});

test("E24 规则 7 选择器覆盖（R8）：错误采样必须覆盖 .activity-error-details 折叠详情组件", () => {
  assert.ok(ERROR_NOTICE_SELECTOR.includes(".activity-error-details"), "E24 错误采样选择器必须包含 .activity-error-details");
  assert.ok(ERROR_NOTICE_SELECTOR.includes(".turn-error-notice"));
  assert.ok(ERROR_NOTICE_SELECTOR.includes(".activity-error-row"));
});

test("chain 录制脱敏与校验：保留【首/甲/乙/丙/停/丁】标记且彻底清除本机信息", () => {
  const raw = {
    name: "claude-chain",
    kind: "chain",
    threadId: "claude-1234",
    clicks: [
      [0, "发送 首"],
      [1000, "引导 甲"],
      [2000, "引导 乙"],
      [3000, "引导 丁"],
      [4000, "停止"],
    ],
    net: [
      [900, 950, "steerQueued", JSON.stringify({ result: { ok: true, cwd: "C:\\Users\\alice\\proj", cmd: "cat C:/Users/alice/.agents/SKILL.md" } })],
      [1900, 1950, "steerQueued", JSON.stringify({ result: { ok: true, wslDistribution: "wsl-elves-us", wslUser: "elves-test" } })],
      [3900, 3950, "stop", JSON.stringify({ result: { ok: true } })],
    ],
    reads: [["甲", true, [{ id: "t1", items: [{ type: "userMessage", text: "【甲】内容" }] }]]],
    events: Array.from({ length: 12 }, (_, i) => [
      i * 100,
      JSON.stringify({
        method: ITEM_UPDATED_EVENT,
        channelEpoch: "ep",
        params: { cwd: "/home/alice/test", item: { type: "userMessage", text: "【首】内容" } },
      }),
    ]),
    history: [{ id: "t1", items: [{ type: "userMessage", text: "【首】内容" }] }],
  };
  const cleaned = cleanRecording(raw);
  assert.deepEqual(findLeaks(cleaned), []);
  assert.equal(cleaned.events[0][1].params.item.text, "【首】内容");
  assert.equal(cleaned.events[0][1].channelEpoch, undefined);
  const review = reviewRecording(cleaned);
  assert.deepEqual(review.problems, []);
});

test("derive.replaceAnswerText：替换正文时同步重算 Codex delta 的 UTF-16 textOffset", () => {
  const events = [
    [10, { method: "item/agentMessage/delta", params: { itemId: "a1", delta: "一二三四五六", textOffset: 0 } }],
    [20, { method: "item/agentMessage/delta", params: { itemId: "a1", delta: "七八九十甲乙", textOffset: 6 } }],
  ];
  const history = [{ id: "t1", items: [{ id: "a1", type: "agentMessage", text: "一二三四五六七八九十甲乙" }] }];
  replaceAnswerText(events, history, { from: 0, ids: ["a1"], answer: "一二三四五六七八九十甲乙" }, "短文甲乙");
  assert.equal(events[0][1].params.textOffset, 0);
  assert.equal(events[1][1].params.textOffset, events[0][1].params.delta.length);
  assert.equal(events[0][1].params.delta + events[1][1].params.delta, "短文甲乙");
});
