import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { withRemoteAccessEnvironmentLease, restoreRemoteAccessEnvironmentLease } from "./harness-e2e-environment.mjs";
import { reloadRemoteAccessPage } from "./harness-e2e.mjs";

const runId = "lease-regression";

function fixture(overrides = {}) {
  const state = { cdp: true, service: false };
  const originalState = { ...state };
  const calls = [];
  const scope = {
    kind: "dedicated-test-service",
    instanceId: `service-${runId}`,
    origin: "http://127.0.0.1:46171",
    servicePort: 46171,
    processId: 1234,
    workspace: `E:/temp/${runId}`,
  };
  const lease = { leaseKey: `${runId}:case`, runId, originalState };
  return {
    state,
    calls,
    lease,
    options: {
      leaseKey: lease.leaseKey,
      runId,
      origin: scope.origin,
      scope,
      resources: ["cdp", "service"],
      acquire: async () => {
        calls.push("acquire");
        return lease;
      },
      run: async () => {
        state.cdp = false;
        throw new Error("真实断开完成，但原始证据校验失败");
      },
      restoreResource: async ({ leaseKey, resource, restoreOnlyOwnedChanges }) => {
        assert.equal(leaseKey, lease.leaseKey);
        assert.equal(restoreOnlyOwnedChanges, true);
        calls.push(`restore:${resource}`);
        state[resource] = originalState[resource];
      },
      verifyRestored: async () => {
        calls.push("verify");
        assert.deepEqual(state, originalState);
      },
      ...overrides,
    },
  };
}

test("页面重载先监听导航并等待新文档，缺少导航等待能力前明确阻塞", async () => {
  const calls = [];
  let releaseNavigation;
  const navigated = new Promise(resolve => {
    releaseNavigation = resolve;
  });
  const tab = {
    reload: async () => {
      calls.push("reload-command-returned");
    },
    playwright: {
      expectNavigation: async (action, options) => {
        calls.push("navigation-registered");
        assert.equal(options.waitUntil, "domcontentloaded");
        await action();
        await navigated;
        calls.push("new-document-ready");
      },
    },
  };
  let complete = false;
  const operation = reloadRemoteAccessPage(tab).then(() => {
    complete = true;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["navigation-registered", "reload-command-returned"]);
  assert.equal(complete, false);
  releaseNavigation();
  await operation;
  assert.equal(complete, true);
  assert.equal(calls.at(-1), "new-document-ready");

  let reloads = 0;
  await assert.rejects(
    reloadRemoteAccessPage({
      reload: async () => {
        reloads++;
      },
      playwright: {},
    }),
    /缺少新文档导航等待能力/,
  );
  assert.equal(reloads, 0);
});

test("环境租约执行失败后逆序恢复全部资源并保留原错误，冷恢复不重放 acquire", async () => {
  const value = fixture();
  await assert.rejects(withRemoteAccessEnvironmentLease(value.options), /原始证据校验失败/);
  assert.deepEqual(value.state, value.lease.originalState);
  assert.deepEqual(value.calls, ["acquire", "restore:service", "restore:cdp", "verify"]);

  const cold = fixture();
  cold.state.cdp = false;
  const result = await restoreRemoteAccessEnvironmentLease({
    ...cold.options,
    originalState: null,
    restoreResource: async request => {
      assert.equal(request.acquisitionUnknown, true);
      return cold.options.restoreResource(request);
    },
  });
  assert.equal(result.restored, true);
  assert.deepEqual(cold.state, cold.lease.originalState);
  assert.deepEqual(cold.calls, ["restore:service", "restore:cdp", "verify"]);
});

test("非隔离实例、45222 用户服务及越界 tab 租约在调用 acquire 之前阻塞", async () => {
  for (const patch of [{ instanceId: "user-service" }, { servicePort: 45222 }, { workspace: "E:/user-workspace" }]) {
    const value = fixture();
    value.options.scope = { ...value.options.scope, ...patch };
    await assert.rejects(withRemoteAccessEnvironmentLease(value.options));
    assert.deepEqual(value.calls, []);
  }
  const tabCase = fixture();
  tabCase.options.tabId = "authorized-tab";
  tabCase.options.scope = { ...tabCase.options.scope, kind: "authorized-tab", tabId: "authorized-tab" };
  await assert.rejects(withRemoteAccessEnvironmentLease(tabCase.options), /tab 租约不能/);
  assert.deepEqual(tabCase.calls, []);
});
