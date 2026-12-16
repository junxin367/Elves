// 原样恢复自 6072e9be6:scripts/session-active-sync.test.mjs（纯浏览器启动器 prefers-reduced-motion 验收用例）。
// 注：原基线用例 1–3 依赖已删除的旧 Vanilla DOM 视图（ui/icons.js、features/shell-state.js、features/session/page-lifecycle.js、旧 style.css），
// 已逐项记录于 temp/protocol-migration-report.md。

import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { CdpClient } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";

// 用户要求（2026-12-13）：处理 GitHub Actions 上 OPT-002 菜单淡出、Suite-13 子智能体列表过渡、星轨彗星光晕 3 个真实浏览器用例必败，让 CI 与本机一致。
// 这些用例按“正常动画”编写，而 CI 浏览器按推断处于“减少动态”：用 --force-prefers-reduced-motion 模拟这种系统状态，
// 启动器（harness-browser-launcher.mjs 的 NO_REDUCED_MOTION_BLINK_ARG）必须仍把页面固定为 no-preference；
// 同时用例用 CDP Emulation.setEmulatedMedia 显式模拟 reduce 必须照常生效（OPT-002 与上方彗星用例依赖）。
// 控制组用后出现的 --blink-settings 覆盖启动器设置，确认强制手段在当前浏览器里确实使页面变为 reduce，避免主断言空转。
test("真实无头 Chromium 验收：启动器固定 prefers-reduced-motion 为 no-preference，系统强制减少动态时仍生效且不影响显式 reduce 模拟", async t => {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到 Chromium/Edge，跳过真实浏览器验证");
    return;
  }

  // ARCH-R35 单文件单浏览器规则例外（1277b28d2 引入）：本用例必须对照不同 Chromium 进程启动参数（覆盖/不覆盖 --blink-settings），
  // 无法复用前一个默认参数的浏览器进程，故在此保留两次按需进程启动。
  const probeMotionPreference = async (extraArgs, { emulateReduce = false } = {}) => {
    const browser = await launchHeadlessBrowserProcess({ executablePath: executable, prefix: "elves-motion-default-", extraArgs });
    const cdp = new CdpClient(browser.pageWsUrl);
    try {
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      const readMotion = () =>
        cdp.eval(
          `({ reduce: matchMedia("(prefers-reduced-motion: reduce)").matches, noPreference: matchMedia("(prefers-reduced-motion: no-preference)").matches })`,
        );
      const initial = await readMotion();
      if (!emulateReduce) return { initial };
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      return { initial, emulated: await readMotion() };
    } finally {
      await cdp.close();
      await browser.close();
    }
  };

  const forceReduce = "--force-prefers-reduced-motion";
  const control = await probeMotionPreference([forceReduce, "--blink-settings=prefersReducedMotion=true"]);
  assert.deepEqual(
    control.initial,
    { reduce: true, noPreference: false },
    "控制组：强制减少动态且覆盖启动器设置后页面必须报告 reduce，否则本用例无法证明启动器生效",
  );

  const pinned = await probeMotionPreference([forceReduce], { emulateReduce: true });
  assert.deepEqual(pinned.initial, { reduce: false, noPreference: true }, "系统被强制减少动态时，经启动器的页面必须仍报告 no-preference");
  assert.deepEqual(pinned.emulated, { reduce: true, noPreference: false }, "固定 no-preference 后，用例显式 CDP 模拟 reduce 必须照常生效");
});
