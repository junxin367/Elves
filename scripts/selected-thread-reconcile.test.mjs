// 侧栏刷新后复核当前主会话：占用提示同步（AGY-007）与外部变化后的静默重读（AGY-008 遗留）的判定规则。
import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
const { OWNERSHIP_RETRY_DELAY_MS, createSelectedThreadReconciler } = await importWorkspaceModule(
  "apps/elves-workspace/src/protocol/sidebar/selected-thread-reconcile.ts",
);

const ID = "antigravity-a";

function fixture() {
  let clock = 1_000_000;
  const reconciler = createSelectedThreadReconciler({ now: () => clock });
  const evaluate = (patch = {}) =>
    reconciler.evaluate({
      scope: "device-1",
      id: ID,
      row: { externalWriter: false, updatedAt: 100, ...patch.row },
      thread: { id: ID, externalWriter: false, ...patch.thread },
      active: false,
      busy: false,
      contentReconcile: true,
      ...Object.fromEntries(Object.entries(patch).filter(([key]) => !["row", "thread"].includes(key))),
    });
  return {
    evaluate,
    reconciler,
    advance: ms => {
      clock += ms;
    },
  };
}

test("刚选中会话时只记录基线，不触发重读", () => {
  const { evaluate } = fixture();
  assert.deepEqual(evaluate({ row: { externalWriter: true } }), { reload: false, reason: "" });
});

test("先打开会话、之后被占用：列表变为占用时重读一次", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.deepEqual(evaluate({ row: { externalWriter: true } }), { reload: true, reason: "ownership" });
});

test("占用释放同样触发重读", () => {
  const { evaluate } = fixture();
  evaluate({ row: { externalWriter: true }, thread: { externalWriter: true } });
  assert.deepEqual(evaluate({ row: { externalWriter: false }, thread: { externalWriter: true } }), { reload: true, reason: "ownership" });
});

test("详情重读后两边一致，不再触发", () => {
  const { evaluate } = fixture();
  evaluate();
  evaluate({ row: { externalWriter: true } });
  assert.equal(evaluate({ row: { externalWriter: true }, thread: { externalWriter: true } }).reload, false);
});

test("列表与详情持续不一致时同一列表值最多补读一次", () => {
  const { evaluate, advance } = fixture();
  evaluate();
  const mismatch = { row: { externalWriter: true } };
  assert.equal(evaluate(mismatch).reload, true);
  advance(OWNERSHIP_RETRY_DELAY_MS - 1);
  assert.equal(evaluate(mismatch).reload, false, "间隔不足不补读");
  advance(1);
  assert.equal(evaluate(mismatch).reload, true, "间隔足够后补读最后一次");
  advance(60_000);
  assert.equal(evaluate(mismatch).reload, false, "两次之后不再重试");
});

test("持续不一致后列表值翻转，重新获得补读机会", () => {
  const { evaluate, advance } = fixture();
  evaluate();
  evaluate({ row: { externalWriter: true } });
  advance(OWNERSHIP_RETRY_DELAY_MS);
  evaluate({ row: { externalWriter: true } });
  advance(60_000);
  assert.equal(evaluate({ row: { externalWriter: true } }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: false }, thread: { externalWriter: true } }).reload, true);
});

test("占用状态未知（null 或缺失）不当作已占用或已释放", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { externalWriter: null } }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: true }, thread: { externalWriter: undefined } }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: undefined }, thread: { externalWriter: true } }).reload, false);
});

test("已有读取在途时不触发，也不消耗补读机会", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { externalWriter: true }, busy: true }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: true }, busy: true }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: true } }).reload, true);
});

test("AGY 内容：列表 updatedAt 推进且本会话空闲，静默重读并吸收基线", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.deepEqual(evaluate({ row: { updatedAt: 200 } }), { reload: true, reason: "content" });
  assert.equal(evaluate({ row: { updatedAt: 200 } }).reload, false, "同一个值不重复重读");
  assert.equal(evaluate({ row: { updatedAt: 300 } }).reload, true, "再次推进再重读");
});

test("本会话自己执行期间和刚结束的第一次刷新不当作外部变化", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { updatedAt: 200 }, active: true }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 300 }, active: true }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 400 } }).reload, false, "执行刚结束的这次刷新只吸收基线");
  assert.equal(evaluate({ row: { updatedAt: 500 } }).reload, true, "之后的推进才是外部变化");
});

test("非 AGY 会话只吸收基线，不做内容重读", () => {
  const { evaluate } = fixture();
  evaluate({ contentReconcile: false });
  assert.equal(evaluate({ row: { updatedAt: 200 }, contentReconcile: false }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 200 }, contentReconcile: true }).reload, false, "基线已吸收");
});

test("读取在途时内容推进保留旧基线，空闲后再重读", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { updatedAt: 200 }, busy: true }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 200 } }).reload, true);
});

test("updatedAt 缺失或没有变化时不重读", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { updatedAt: null } }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 100 } }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 50 } }).reload, false, "时间倒退不算外部变化");
});

test("占用与内容同时变化只触发一次，原因为占用", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.deepEqual(evaluate({ row: { externalWriter: true, updatedAt: 200 } }), { reload: true, reason: "ownership" });
  assert.equal(evaluate({ row: { externalWriter: true, updatedAt: 200 }, thread: { externalWriter: true } }).reload, false, "内容基线已随同一次重读吸收");
});

test("详情尚未加载或身份不一致时不判断，换会话重新记录基线", () => {
  const { evaluate, reconciler } = fixture();
  assert.equal(evaluate({ thread: { id: "antigravity-b" } }).reload, false);
  assert.equal(reconciler.evaluate({ scope: "device-1", id: ID, row: { externalWriter: true, updatedAt: 1 }, thread: null }).reload, false);
  assert.equal(reconciler.evaluate({ scope: "device-1", id: ID, row: null, thread: { id: ID } }).reload, false);
  evaluate();
  assert.equal(
    reconciler.evaluate({
      scope: "device-1",
      id: "antigravity-b",
      row: { externalWriter: true, updatedAt: 9 },
      thread: { id: "antigravity-b", externalWriter: false },
      contentReconcile: true,
    }).reload,
    false,
    "换会话先记录基线",
  );
  assert.equal(
    reconciler.evaluate({
      scope: "device-2",
      id: "antigravity-b",
      row: { externalWriter: true, updatedAt: 9 },
      thread: { id: "antigravity-b", externalWriter: false },
      contentReconcile: true,
    }).reload,
    false,
    "换设备同样重新记录",
  );
});
