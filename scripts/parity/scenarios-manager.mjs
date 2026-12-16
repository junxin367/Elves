/**
 * 第 14 组「独立代理管理器」视觉对拍场景定义（6072e9be6 旧版与新版共用）。
 *
 * 覆盖：
 * - 渠道管理（列表含 danger-soft 删除按钮、编辑渠道弹窗、聚合路由弹窗内下拉菜单）；
 * - 本地代理（运行状态与请求日志列表、日志筛选下拉菜单、请求详情面板含 JSON 查看器）；
 * - 上下文压缩（主配置页、独立压缩模型下拉菜单）；
 * - PC 1366×768 与手机 390×844 × 浅色/深色主题。
 */

import { VIEWPORTS, clickLocator, openDeterministicPage, settleAndCapturePng, waitForExpr, waitManagerReady } from "./page-actions.mjs";

export const MANAGER_DOMAIN = {
  group: 14,
  domain: "proxy-manager",
  title: "代理管理器三页（含弹窗与下拉菜单）",
  themes: Object.freeze(["light", "dark"]),
  viewports: Object.freeze([VIEWPORTS.pc, VIEWPORTS.mobile]),
  async capture({ browser, managerServer, viewport, theme, emitShot }) {
    const openPage = async pageId => {
      const session = await openDeterministicPage({
        browser,
        baseUrl: managerServer.baseUrl,
        viewport,
        theme,
        injectDesktopClient: false,
        injectManagerTauri: true,
        isManager: true,
        startUrl: `${managerServer.baseUrl}/index.html?page=${pageId}`,
      });
      try {
        await waitManagerReady(session.cdp);
        return session;
      } catch (err) {
        await session.close().catch(() => {});
        throw err;
      }
    };

    // 1. 渠道管理：列表、渠道编辑页、删除确认弹窗、聚合路由下拉菜单
    {
      const session = await openPage("relay");
      const { cdp } = session;
      try {
        await waitForExpr(cdp, `(document.body.innerText || "").includes("主力多协议网关")`, { label: "渠道管理列表加载完成" });
        await emitShot("relay-list", await settleAndCapturePng(cdp));

        await clickLocator(cdp, { ariaLabel: "删除渠道 主力多协议网关（东京）" });
        await waitForExpr(cdp, `Boolean(document.querySelector("dialog[open], [role='dialog'], [role='alertdialog']"))`, {
          label: "渠道删除确认弹窗打开",
        });
        await emitShot("relay-modal", await settleAndCapturePng(cdp));

        await cdp.pressEscape();
        await waitForExpr(cdp, `!document.querySelector("dialog[open], [role='dialog'], [role='alertdialog']")`, { label: "渠道删除弹窗关闭" });

        await clickLocator(cdp, { text: "新建聚合路由" });
        await waitForExpr(cdp, `(document.body.innerText || "").includes("新建聚合路由组")`, { label: "新建聚合路由表单展开" });
        await clickLocator(cdp, {
          selectors: [
            "main .select-trigger",
            "main [role='combobox']",
            "main button[aria-haspopup='listbox']",
            "[role='dialog'] button[aria-haspopup='listbox']",
          ],
        });
        await waitForExpr(cdp, `Boolean(document.querySelector(".elves-menu-popup, [role='listbox'], [role='menu']"))`, {
          label: "聚合策略下拉菜单展开",
        });
        await emitShot("relay-dropdown", await settleAndCapturePng(cdp));
      } finally {
        await session.close();
      }
    }

    // 2. 本地代理：运行状态与日志列表、日志筛选下拉菜单、请求详情
    {
      const session = await openPage("localProxy");
      const { cdp } = session;
      try {
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector(".proxy-log-row:not(.proxy-log-head)")) && !document.querySelector("button[aria-busy='true']")`,
          { label: "本地代理请求日志加载完成且刷新静止" },
        );
        await emitShot("local-proxy", await settleAndCapturePng(cdp));

        await clickLocator(cdp, {
          selectors: [".proxy-log-filters .select-trigger", ".proxy-log-filters [role='combobox']", ".proxy-log-filters button[aria-haspopup='listbox']"],
        });
        await waitForExpr(cdp, `Boolean(document.querySelector(".elves-menu-popup, [role='listbox'], [role='menu']"))`, {
          label: "本地代理筛选下拉菜单展开",
        });
        await emitShot("local-proxy-dropdown", await settleAndCapturePng(cdp));

        await cdp.pressEscape();
        await waitForExpr(cdp, `!document.querySelector(".elves-menu-popup, [role='listbox']")`, { label: "筛选下拉收起" });

        await clickLocator(cdp, { selectors: [".proxy-log-row:not(.proxy-log-head) button"] });
        await waitForExpr(cdp, `Boolean(document.querySelector(".proxy-detail-audit, [aria-label='网关路由审计'], dialog[open], [role='dialog']"))`, {
          label: "本地代理请求详情展开",
        });
        await emitShot("local-proxy-detail", await settleAndCapturePng(cdp));
      } finally {
        await session.close();
      }
    }

    // 3. 上下文压缩：主视图与模型选择下拉菜单
    {
      const session = await openPage("compaction");
      const { cdp } = session;
      try {
        await waitForExpr(cdp, `Boolean(document.querySelector("textarea[aria-label='自定义上下文压缩提示词']"))`, {
          label: "上下文压缩页加载完成",
        });
        await emitShot("compaction", await settleAndCapturePng(cdp));

        await clickLocator(cdp, {
          selectors: [
            "main .select-trigger",
            "main [role='combobox']",
            "main button[aria-haspopup='listbox']",
            "[role='dialog'] button[aria-haspopup='listbox']",
          ],
        });
        await waitForExpr(cdp, `Boolean(document.querySelector(".elves-menu-popup, [role='listbox'], [role='menu']"))`, {
          label: "上下文压缩下拉菜单展开",
        });
        await emitShot("compaction-dropdown", await settleAndCapturePng(cdp));
      } finally {
        await session.close();
      }
    }
  },
};
