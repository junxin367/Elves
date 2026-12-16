/**
 * 第 15 组：独立组件与自定义主题色联动对拍场景（ui-components）。
 *
 * 用户要求：
 * - 支持选择浅色（light）、深色（dark）及自定义配色主题（custom-theme-light / custom-theme-dark）进行查看和对比；
 * - 切到自定义主题后验证会话输入框、普通主按钮（含页面与卡片双表面）、次按钮、强调控件与表单是否随主题色算法联动；
 * - 按钮与其他组件分别单独裁剪对比，剔除整页滚位与列表长度干扰，提升对比稳定性。
 */

import {
  VIEWPORTS,
  clickLocator,
  openDeterministicPage,
  openSettingsFromShell,
  selectThreadFromSidebar,
  settleAndCapturePng,
  waitForExpr,
  waitWorkspaceReady,
} from "./page-actions.mjs";

const COMPONENT_THEMES = Object.freeze(["light", "dark", "custom-theme-light", "custom-theme-dark"]);

async function runComponentPage({ browser, mock, viewport, theme }, fn) {
  mock.resetState({ transportMode: "desktop" });
  const session = await openDeterministicPage({
    browser,
    baseUrl: mock.baseUrl,
    viewport,
    theme,
    injectDesktopClient: true,
    startUrl: `${mock.baseUrl}/`,
  });
  try {
    await waitWorkspaceReady(session.cdp);
    return await fn(session.cdp);
  } finally {
    mock.releasePendingLoading();
    await session.close();
  }
}

export const COMPONENT_DOMAIN = {
  group: 15,
  domain: "ui-components",
  title: "独立组件与多主题色联动（按钮 / 输入框 / 表单控件）",
  viewports: [VIEWPORTS.pc],
  themes: COMPONENT_THEMES,
  async capture({ browser, mock, viewport, theme, emitShot }) {
    // 1. 会话输入框组件 + 新建会话选择条单独裁剪（验证 --composer-bg、工具栏与中性发送按钮 --primary-bg）
    await runComponentPage({ browser, mock, viewport, theme }, async cdp => {
      await emitShot(
        "component-composer-new-chat",
        await settleAndCapturePng(cdp, {
          clipSelectors: [".composer-area", ".composer", "form.composer"],
          clipPadding: 14,
          collectStyleProbes: [
            { label: "composer-box", selectors: ["form.composer", ".composer"] },
            { label: "send-button", selectors: [".send-button", "button[aria-label='发送']", "button[aria-label='发送消息']"] },
          ],
        }),
      );

      await selectThreadFromSidebar(cdp, viewport, "多轮会话与折叠卡全量验证");
      await waitForExpr(cdp, `Boolean(document.querySelector("#messages .markdown, [data-role='conversation-pane'] .markdown"))`, {
        label: "加载多轮会话以单独裁剪运行态输入区",
      });
      await emitShot(
        "component-composer-session",
        await settleAndCapturePng(cdp, {
          clipSelectors: ["form.composer", ".composer"],
          clipPadding: 12,
          collectStyleProbes: [
            { label: "composer-box", selectors: ["form.composer", ".composer"] },
            { label: "send-button", selectors: [".send-button", "button[aria-label='发送']", "button[aria-label='发送消息']"] },
          ],
        }),
      );
    });

    // 2. 按钮组件单独对拍：页面主按钮（定时任务页顶栏「新建任务」）与次/筛选按钮
    await runComponentPage({ browser, mock, viewport, theme }, async cdp => {
      await clickLocator(cdp, {
        selectors: [".main-navigation-button[data-page='scheduled']", "nav[aria-label='主导航'] button[aria-label='定时任务']"],
        ariaLabel: "定时任务",
      });
      await waitForExpr(cdp, `Boolean(document.querySelector(".scheduled-primary-button, [data-testid='scheduled-tasks-page'] button"))`, {
        label: "定时任务页按钮渲染就绪",
      });
      await emitShot(
        "component-button-primary-page",
        await settleAndCapturePng(cdp, {
          clipSelectors: [".scheduled-primary-button", "[data-testid='scheduled-tasks-page'] button[data-variant='primary']"],
          clipPadding: 16,
          collectStyleProbes: [
            {
              label: "primary-button-page",
              selectors: [".scheduled-primary-button", "[data-testid='scheduled-tasks-page'] button[data-variant='primary']"],
            },
          ],
        }),
      );
      await emitShot(
        "component-segmented-and-toolbar",
        await settleAndCapturePng(cdp, {
          clipSelectors: [".scheduled-toolbar", "[data-testid='scheduled-tasks-page'] [role='tablist']"],
          clipPadding: 12,
        }),
      );
    });

    // 3. 卡片内按钮与开关组件单独对拍（远程会话单卡内主/次/危险撤销按钮 + 开关，验证 --surface-button-bg: var(--button-card-bg)）
    await runComponentPage({ browser, mock, viewport, theme }, async cdp => {
      await clickLocator(cdp, {
        selectors: [".main-navigation-button[data-page='remoteAccess']", "nav[aria-label='主导航'] button[aria-label='远程会话']"],
        ariaLabel: "远程会话",
      });
      await waitForExpr(cdp, `Boolean(document.querySelector(".remote-access-panel, [data-testid='remote-access-page']"))`, {
        label: "远程会话单卡渲染就绪",
      });
      await emitShot(
        "component-buttons-in-card",
        await settleAndCapturePng(cdp, {
          clipSelectors: [
            ".remote-access-panel button.ui-button--primary",
            ".remote-access-panel button.primary",
            "[data-testid='remote-access-page'] button[data-variant='primary']",
            "[data-testid='remote-access-page'] button[data-variant='secondary']",
          ],
          clipPadding: 18,
          collectStyleProbes: [
            {
              label: "primary-button-card",
              selectors: [
                ".remote-access-panel button.ui-button--primary",
                ".remote-access-panel button.primary",
                "[data-testid='remote-access-page'] button[data-variant='primary']",
              ],
            },
            {
              label: "secondary-button-card",
              selectors: [".remote-access-panel button.ui-button--secondary", "[data-testid='remote-access-page'] button[data-variant='secondary']"],
            },
          ],
        }),
      );
      await emitShot(
        "component-switch-and-inputs",
        await settleAndCapturePng(cdp, {
          clipSelectors: [
            ".remote-access-panel input[type='checkbox']",
            ".remote-access-panel [role='switch']",
            "[data-testid='remote-access-page'] [role='switch']",
          ],
          clipPadding: 20,
          collectStyleProbes: [
            { label: "switch-control", selectors: [".remote-access-panel input[type='checkbox']", "[data-testid='remote-access-page'] [role='switch']"] },
          ],
        }),
      );
    });

    // 4. 设置页表单组件（Select / Input / 常规卡片）与外观主题色卡单独对拍
    await runComponentPage({ browser, mock, viewport, theme }, async cdp => {
      await openSettingsFromShell(cdp, viewport);
      await emitShot(
        "component-settings-form-controls",
        await settleAndCapturePng(cdp, {
          clipSelectors: [".appearance-card", "[data-testid='settings-section-general'] [data-workspace-surface='card']"],
          clipPadding: 12,
          collectStyleProbes: [
            { label: "settings-card", selectors: [".appearance-card", "[data-testid='settings-section-general'] [data-workspace-surface='card']"] },
            {
              label: "settings-select",
              selectors: [".appearance-card .select-trigger", "[data-testid='settings-section-general'] button[aria-haspopup='listbox']"],
            },
          ],
        }),
      );
      await clickLocator(cdp, { selectors: [".appearance-nav button", "[data-testid='settings-page'] aside button"], text: "外观" });
      await waitForExpr(
        cdp,
        `Boolean((document.body.innerText || "").includes("视觉风格") && document.querySelector(".appearance-card, [data-testid='settings-section-appearance']"))`,
        {
          label: "外观子页渲染就绪",
        },
      );
      await emitShot(
        "component-appearance-palette",
        await settleAndCapturePng(cdp, {
          clipSelectors: [".appearance-card", "[data-testid='settings-section-appearance'] [data-workspace-surface='card']"],
          clipPadding: 12,
        }),
      );
    });
  },
};
