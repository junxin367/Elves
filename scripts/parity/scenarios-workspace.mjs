/**
 * 工作区第 1～13 组视觉对拍场景定义（6072e9be6 旧版与新版共用）。
 *
 * 严格覆盖执行提示词第 5.2 节要求：
 * - 每组均覆盖 PC 1366×768 与手机 390×844 两种视口 × 浅色/深色两种主题；
 * - 第 1、8、12、13 组额外加拍「自定义背景图」（custom-bg）主题；
 * - 第 3 组（流式长代码块）与第 10 组（右侧多标签 Diff）按第 5.3 节第 6 条采集遮罩外接矩形与计算样式。
 */

import {
  VIEWPORTS,
  clickLocator,
  dispatchContextMenuOn,
  openDeterministicPage,
  openSettingsFromShell,
  openSidebarOnMobileIfClosed,
  selectTextInSelector,
  selectThreadFromSidebar,
  settleAndCapturePng,
  waitForExpr,
  waitWorkspaceReady,
} from "./page-actions.mjs";

const STANDARD_THEMES = Object.freeze(["light", "dark"]);
const EXTENDED_THEMES = Object.freeze(["light", "dark", "custom-bg"]);
const BOTH_VIEWPORTS = Object.freeze([VIEWPORTS.pc, VIEWPORTS.mobile]);

async function runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient = !viewport?.mobile, startHash = "", statePatch = {} }, fn) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    mock.resetState({
      transportMode: injectDesktopClient ? "desktop" : "remote",
      ...statePatch,
    });
    const session = await openDeterministicPage({
      browser,
      baseUrl: mock.baseUrl,
      viewport,
      theme,
      injectDesktopClient,
      startUrl: startHash ? `${mock.baseUrl}/${startHash}` : `${mock.baseUrl}/`,
    });
    try {
      await waitWorkspaceReady(session.cdp, { requireCustomBg: theme === "custom-bg" });
      return await fn(session.cdp);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || "");
      if (attempt === 0 && msg.includes("工作区主骨架、侧栏与事件通道就绪")) {
        continue;
      }
      throw err;
    } finally {
      mock.releasePendingLoading();
      await session.close();
    }
  }
  throw lastErr;
}

async function openReaderTool(cdp, viewport, kindLabel) {
  const menuAlreadyOpen = await cdp.eval(`(() => {
    const menus = Array.from(document.querySelectorAll(".session-related-menu-layer:not([hidden]) .session-related-menu, [role='menu']:not([hidden])"));
    return menus.some(menu => {
      const r = menu.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      return Array.from(menu.querySelectorAll("button, [role='menuitem']")).some(btn => (btn.innerText || "").trim() === ${JSON.stringify(kindLabel)});
    });
  })()`);
  if (!menuAlreadyOpen) {
    await clickLocator(cdp, { selectors: ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"] });
    await waitForExpr(
      cdp,
      `(() => {
        const menus = Array.from(document.querySelectorAll(".session-related-menu-layer:not([hidden]) .session-related-menu, [role='menu']:not([hidden])"));
        return menus.some(menu => {
          const r = menu.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && Array.from(menu.querySelectorAll("button, [role='menuitem']")).some(btn => (btn.innerText || "").trim() === ${JSON.stringify(kindLabel)});
        });
      })()`,
      {
        label: "会话菜单弹出",
      },
    );
  }
  await clickLocator(cdp, {
    selectors: [".session-related-menu-layer:not([hidden]) .session-related-menu button", "[role='menu'] [role='menuitem']", "[role='menu'] button"],
    text: kindLabel,
    exactText: true,
  });
  if (viewport.mobile) {
    await waitForExpr(cdp, `Boolean(document.querySelector(".session-tools-screen[data-state='visible'], .session-tools-screen:not([hidden])"))`, {
      label: `手机全屏${kindLabel}页展开`,
    });
    await new Promise(resolve => setTimeout(resolve, 380));
  } else {
    await waitForExpr(cdp, `Boolean(document.querySelector(".workspace-reader:not([hidden])"))`, {
      label: `PC 右侧${kindLabel}面板展开`,
    });
    const stillOpen = await cdp.eval(`Boolean(document.querySelector(".session-related-menu-layer:not([hidden]), [role='menu']:not([hidden])"))`);
    if (stillOpen) {
      await clickLocator(cdp, { selectors: ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"] }).catch(() => {});
    }
  }
}

async function clickTopMobileBack(cdp) {
  const before = await cdp.eval(`(() => {
    const screens = Array.from(document.querySelectorAll(".session-tools-screen:not([hidden])"));
    const top = screens.at(-1);
    return {
      count: screens.length,
      title: top?.querySelector("h2, .session-tools-heading strong")?.textContent?.trim() || "",
    };
  })()`);
  if (!before.count) return;
  await cdp.eval(`(() => {
    const screens = Array.from(document.querySelectorAll(".session-tools-screen:not([hidden])"));
    const top = screens.at(-1);
    const btn =
      top?.querySelector(".session-tools-back, button[aria-label*='返回']") ||
      Array.from(top?.querySelectorAll("header button, button") || []).find(b => (b.textContent || "").trim() === "返回") ||
      null;
    if (btn) btn.click();
  })()`);
  await waitForExpr(
    cdp,
    `(() => {
      const screens = Array.from(document.querySelectorAll(".session-tools-screen:not([hidden])"));
      if (screens.length < ${before.count}) return true;
      const top = screens.at(-1);
      const nextTitle = top?.querySelector("h2, .session-tools-heading strong")?.textContent?.trim() || "";
      return Boolean(nextTitle && nextTitle !== ${JSON.stringify(before.title)});
    })()`,
    {
      label: "手机工具全屏返回上一层",
    },
  );
  await new Promise(resolve => setTimeout(resolve, 260));
}

async function waitMermaidSettled(cdp) {
  await cdp.eval(`(() => {
    for (const b of document.querySelectorAll(".mermaid-block:not(.mermaid-ready)")) {
      b.scrollIntoView({ block: "center" });
    }
  })()`);
  await waitForExpr(
    cdp,
    `(() => {
      const blocks = Array.from(document.querySelectorAll(".mermaid-block"));
      if (!blocks.length) return true;
      for (const b of blocks) {
        if (!b.classList.contains("mermaid-ready") && !b.classList.contains("mermaid-loading")) {
          b.scrollIntoView({ block: "center" });
        }
      }
      return blocks.every(b => {
        if (!b.classList.contains("mermaid-ready")) return false;
        const trigger = b.querySelector(".mermaid-diagram-trigger:not([hidden])");
        const img = trigger?.querySelector("img.mermaid-diagram");
        return Boolean(img && img.complete && img.naturalWidth > 0);
      });
    })()`,
    { label: "Mermaid 图表渲染完成", timeoutMs: 15000 },
  );
}

async function openActivityGroups(cdp) {
  await cdp.eval(`(() => {
    for (const d of document.querySelectorAll("#messages details.activity-group")) {
      if (!d.open) {
        const s = d.querySelector(":scope > summary");
        if (s) s.click();
        else d.open = true;
      }
    }
    for (const btn of document.querySelectorAll("#messages [data-activity-group-id] > button.command-group-summary[aria-expanded='false']")) {
      btn.click();
    }
  })()`);
  await waitForExpr(
    cdp,
    `document.querySelectorAll("#messages details.command-group, #messages details.tool-item, #messages [data-role='activity-group-panel']").length >= 1`,
    {
      label: "活动组展开并渲染过程汇总",
    },
  );
  await cdp.eval(`(() => {
    for (const d of document.querySelectorAll("#messages details.command-group")) {
      if (!d.open) {
        const s = d.querySelector(":scope > summary");
        if (s) s.click();
        else d.open = true;
      }
    }
  })()`);
  await waitForExpr(
    cdp,
    `document.querySelectorAll("#messages details[data-command-group-item], #messages details.tool-item, #messages [data-role='activity-group-panel'] [data-step-id]").length >= 4`,
    {
      label: "过程组展开并渲染 4 类折叠卡",
    },
  );
}

async function expandAllToolCards(cdp) {
  await openActivityGroups(cdp);
  await cdp.eval(`(() => {
    for (const d of document.querySelectorAll("#messages details[data-command-group-item], #messages details.tool-item")) {
      if (!d.open) {
        const s = d.querySelector(":scope > summary");
        if (s) s.click();
        else d.open = true;
      }
    }
  })()`);
  await waitForExpr(
    cdp,
    `document.querySelectorAll("#messages details[data-command-group-item][open], #messages details.tool-item[open], #messages [data-role='activity-group-panel'] [data-step-id]").length >= 4`,
    {
      label: "折叠卡片全部展开",
    },
  );
}

async function scrollMessagesTarget(cdp, { text = "", selectors = [], block = "start" } = {}) {
  await cdp.eval(`(async () => {
    const root = document.querySelector("#messages");
    if (!root) return;
    const waitFrames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    let target = null;
    const wantedText = ${JSON.stringify(text)};
    const sels = ${JSON.stringify(selectors)};
    for (const sel of sels) {
      const list = Array.from(root.querySelectorAll(sel));
      if (wantedText) {
        target = list.find(el => (el.textContent || "").includes(wantedText)) || null;
      } else {
        target = list[0] || null;
      }
      if (target) break;
    }
    if (target) {
      target.scrollIntoView({ block: ${JSON.stringify(block)}, inline: "nearest" });
      await waitFrames();
      target.scrollIntoView({ block: ${JSON.stringify(block)}, inline: "nearest" });
      await waitFrames();
    }
  })()`);
}

async function alignRichThreadBottom(cdp) {
  // 统一将 th-conv-rich 滚至末轮底部，消除旧版因 Mermaid/图片晚到停在中间而新版贴底导致的背景错位假差异。
  await scrollMessagesTarget(cdp, {
    selectors: [".agent-message", "[data-role='assistant-body']", ".message"],
    text: "已记录多轮验证基线",
    block: "end",
  });
}

async function waitSettingsCaseReady(cdp, item) {
  const testId = SETTINGS_SECTION_TESTID[item.subpage] || `settings-section-${item.subpage}`;
  if (item.mode === "loading") {
    await waitForExpr(cdp, `Boolean(document.querySelector(${JSON.stringify(item.wait)}))`, {
      label: `设置子页 ${item.id}（loading）就绪`,
    });
    return;
  }
  const extraText = item.mode === "normal" && item.subpage === "types" ? "v0.118.0" : item.mode === "normal" && item.subpage === "hooks" ? "PreToolUse" : "";
  await waitForExpr(
    cdp,
    `(() => {
      const page =
        document.querySelector("#appearance-${item.subpage}-page:not([hidden])") ||
        document.querySelector("[data-testid='${testId}']") ||
        document.body;
      const busySkel = page.querySelector(".elves-skeleton-shimmer, .instance-settings-skeleton, .instance-permission-skeleton, .mcp-skel-row, #instruction-skeleton:not([hidden]), .ui-skel, [aria-busy='true']");
      if (busySkel) return false;
      const txt = page.innerText || "";
      if (${JSON.stringify(item.mode)} === "error") {
        return txt.includes("模拟故障") || txt.includes("失败") || txt.includes("重新读取");
      }
      if (${JSON.stringify(extraText)}) {
        return txt.includes(${JSON.stringify(extraText)});
      }
      return Boolean(document.querySelector(${JSON.stringify(item.wait)}));
    })()`,
    { label: `设置子页 ${item.id}（${item.mode}）就绪` },
  );
}

const SETTINGS_SECTION_TESTID = Object.freeze({
  general: "settings-section-general",
  customization: "settings-section-appearance",
  shortcuts: "settings-section-shortcuts",
  types: "settings-section-instances",
  naming: "settings-section-conversation-naming",
  permissions: "settings-section-permissions",
  instructions: "settings-section-instructions",
  skills: "settings-section-skills",
  mcp: "settings-section-mcp",
  hooks: "settings-section-hooks",
});

async function selectSettingsSubpage(cdp, subpageId, subpageLabel) {
  await clickLocator(cdp, {
    selectors: [`#appearance-${subpageId}-entry`, `[aria-controls='appearance-${subpageId}-page']`, `[data-settings-page='${subpageId}']`],
    text: subpageLabel,
  });
  const testId = SETTINGS_SECTION_TESTID[subpageId] || `settings-section-${subpageId}`;
  await waitForExpr(
    cdp,
    `Boolean(document.querySelector("#appearance-${subpageId}-page:not([hidden]), [data-testid='${testId}']")) || (document.body.innerText || "").includes(${JSON.stringify(subpageLabel)})`,
    {
      label: `设置子页 ${subpageId} 可见`,
    },
  );
}

const SETTINGS_CASES = [
  { id: "general", subpage: "general", label: "常规", mode: "normal", wait: `#appearance-conversation-width` },
  { id: "customization", subpage: "customization", label: "外观", mode: "normal", wait: `#appearance-contrast` },
  {
    id: "shortcuts",
    subpage: "shortcuts",
    label: "快捷键",
    mode: "normal",
    wait: `#appearance-shortcuts-settings, [data-testid='settings-section-shortcuts']`,
  },
  {
    id: "types",
    subpage: "types",
    label: "会话实例",
    mode: "normal",
    wait: `#appearance-types-settings .appearance-card, [data-testid='settings-section-instances']`,
  },
  {
    id: "types-loading",
    subpage: "types",
    label: "会话实例",
    mode: "loading",
    wait: `#appearance-types-settings .instance-settings-skeleton, #appearance-types-settings .ui-skel, [data-testid='settings-section-instances'] .ui-skel, [data-testid='settings-section-instances'] .elves-skeleton-shimmer, [data-testid='settings-section-instances'] [aria-busy='true']`,
  },
  {
    id: "types-error",
    subpage: "types",
    label: "会话实例",
    mode: "error",
    wait: `#appearance-types-settings .ui-state-block--error, #appearance-types-settings [role='status'], [data-testid='settings-section-instances'] [role='alert'], [data-testid='settings-section-instances'] [role='status'], [data-testid='settings-section-instances'] .ui-state-block`,
  },
  {
    id: "naming",
    subpage: "naming",
    label: "会话命名",
    mode: "normal",
    wait: `#appearance-naming-settings .appearance-card, [data-testid='settings-section-conversation-naming']`,
  },
  {
    id: "permissions",
    subpage: "permissions",
    label: "权限",
    mode: "normal",
    wait: `#instance-permissions .instance-permission-field, [data-testid='settings-section-permissions']`,
  },
  {
    id: "permissions-loading",
    subpage: "permissions",
    label: "权限",
    mode: "loading",
    wait: `#instance-permissions .instance-permission-skeleton, #instance-permissions .ui-skel, [data-testid='settings-section-permissions'] .ui-skel, [data-testid='settings-section-permissions'] .elves-skeleton-shimmer, [data-testid='settings-section-permissions'] [aria-busy='true']`,
  },
  {
    id: "permissions-error",
    subpage: "permissions",
    label: "权限",
    mode: "error",
    wait: `#instance-permissions .permission-settings-status, [data-testid='settings-section-permissions'] [role='alert'], [data-testid='settings-section-permissions'] [role='status'], [data-testid='settings-section-permissions'] .ui-state-block`,
  },
  {
    id: "instructions",
    subpage: "instructions",
    label: "自定义指令",
    mode: "normal",
    wait: `#instruction-content:not(:disabled), [data-testid='settings-section-instructions'] textarea:not(:disabled)`,
  },
  {
    id: "instructions-empty",
    subpage: "instructions",
    label: "自定义指令",
    mode: "empty",
    wait: `#instruction-status, [data-testid='settings-section-instructions']`,
  },
  {
    id: "instructions-loading",
    subpage: "instructions",
    label: "自定义指令",
    mode: "loading",
    wait: `#instruction-skeleton:not([hidden]), [data-testid='settings-section-instructions'] .ui-skel, [data-testid='settings-section-instructions'] .elves-skeleton-shimmer, [data-testid='settings-section-instructions'] [aria-busy='true']`,
  },
  {
    id: "instructions-error",
    subpage: "instructions",
    label: "自定义指令",
    mode: "error",
    wait: `#instruction-status, [data-testid='settings-section-instructions'] [role='alert'], [data-testid='settings-section-instructions'] [role='status'], [data-testid='settings-section-instructions'] .ui-state-block`,
  },
  {
    id: "skills",
    subpage: "skills",
    label: "Skills",
    mode: "normal",
    wait: `#appearance-skills-settings table, #appearance-skills-settings .mcp-mobile-item, [data-testid='settings-section-skills'] table, [data-testid='settings-section-skills'] [data-role='extension-mobile-list'], table`,
  },
  {
    id: "skills-empty",
    subpage: "skills",
    label: "Skills",
    mode: "empty",
    wait: `#appearance-skills-settings .ui-state-block--empty, .ui-state-block, [data-kind='empty']`,
  },
  {
    id: "skills-loading",
    subpage: "skills",
    label: "Skills",
    mode: "loading",
    wait: `#appearance-skills-settings .mcp-skel-row, #appearance-skills-settings .ui-skel, .ui-skel, .elves-skeleton-shimmer, [aria-busy='true']`,
  },
  {
    id: "skills-error",
    subpage: "skills",
    label: "Skills",
    mode: "error",
    wait: `#appearance-skills-settings .ui-state-block--error, .ui-state-block, [data-kind='error'], [role='alert']`,
  },
  {
    id: "mcp",
    subpage: "mcp",
    label: "MCP",
    mode: "normal",
    wait: `#appearance-mcp-settings table, #appearance-mcp-settings .mcp-mobile-item, [data-testid='settings-section-mcp'] table, table`,
  },
  {
    id: "mcp-empty",
    subpage: "mcp",
    label: "MCP",
    mode: "empty",
    wait: `#appearance-mcp-settings .ui-state-block--empty, .ui-state-block, [data-kind='empty']`,
  },
  {
    id: "mcp-loading",
    subpage: "mcp",
    label: "MCP",
    mode: "loading",
    wait: `#appearance-mcp-settings .mcp-skel-row, #appearance-mcp-settings .ui-skel, .ui-skel, .elves-skeleton-shimmer, [aria-busy='true']`,
  },
  {
    id: "mcp-error",
    subpage: "mcp",
    label: "MCP",
    mode: "error",
    wait: `#appearance-mcp-settings .ui-state-block--error, .ui-state-block, [data-kind='error'], [role='alert']`,
  },
  { id: "hooks", subpage: "hooks", label: "钩子", mode: "normal", wait: `#appearance-hooks-settings .appearance-card, [data-testid='settings-section-hooks']` },
  {
    id: "hooks-empty",
    subpage: "hooks",
    label: "钩子",
    mode: "empty",
    wait: `#appearance-hooks-settings .ui-state-block--empty, [data-testid='settings-section-hooks'] .ui-state-block, [data-testid='settings-section-hooks'] [data-kind='empty'], [data-testid='settings-section-hooks']`,
  },
  {
    id: "hooks-loading",
    subpage: "hooks",
    label: "钩子",
    mode: "loading",
    wait: `#appearance-hooks-settings .instance-settings-skeleton, #appearance-hooks-settings .ui-skel, [data-testid='settings-section-hooks'] .ui-skel, [data-testid='settings-section-hooks'] .elves-skeleton-shimmer, [data-testid='settings-section-hooks'] [aria-busy='true']`,
  },
  {
    id: "hooks-error",
    subpage: "hooks",
    label: "钩子",
    mode: "error",
    wait: `#appearance-hooks-settings .ui-state-block--error, #appearance-hooks-settings [role='status'], [data-testid='settings-section-hooks'] [data-kind='error'], [data-testid='settings-section-hooks'] [role='alert'], [data-testid='settings-section-hooks'] [role='status'], [data-testid='settings-section-hooks'] .ui-state-block, [data-testid='settings-section-hooks'] button`,
  },
];

export const WORKSPACE_DOMAINS = [
  // 第 1 组：欢迎页（4 线和 6 线状态块）
  {
    group: 1,
    domain: "welcome",
    title: "欢迎页（4/6 线状态块）",
    themes: EXTENDED_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile }, async cdp => {
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector("#messages .welcome, .welcome, #messages [data-role='ui-state-stage'], #messages .ui-state-block"))`,
          { label: "欢迎页状态块" },
        );
        await emitShot("welcome-default", await settleAndCapturePng(cdp));

        await selectThreadFromSidebar(cdp, viewport, "空白缺省态验证会话");
        await waitForExpr(
          cdp,
          `(() => {
            const titleText = (document.querySelector("#thread-title")?.textContent || "").trim();
            const sidebar = document.querySelector("#session-sidebar, aside[data-workspace-sidebar='true']");
            const drawerStillCovering = ${viewport.mobile ? "true" : "false"} && Boolean(sidebar && sidebar.getAttribute("data-sidebar-visible") === "true" && sidebar.getBoundingClientRect().right > 20);
            if (drawerStillCovering) return false;
            return titleText.includes("空白缺省态验证会话") && Boolean(document.querySelector("#messages.ui-state-stage, .welcome, .empty-conversation, .ui-state-block, #messages [data-role='ui-state-stage']"));
          })()`,
          {
            label: "空会话 4/6 线缺省态",
          },
        );
        await emitShot("state-block-empty", await settleAndCapturePng(cdp));

        await selectThreadFromSidebar(cdp, viewport, "历史加载失败缺省态验证");
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector("#messages .ui-state-block--error, #messages [role='alert']")) || (document.querySelector("#messages")?.innerText || "").includes("加载失败")`,
          {
            label: "历史失败 4/6 线错误状态块",
          },
        );
        await emitShot("state-block-error", await settleAndCapturePng(cdp));
      });
    },
  },

  // 第 2 组：多轮会话与折叠卡（用户要求仅截取 #messages 会话正文区域，并覆盖多轮/活动抽屉/工具展开/Markdown+Mermaid/底部汇总/混合与失败工具）
  {
    group: 2,
    domain: "conversation",
    title: "多轮会话与折叠卡（仅会话区域）",
    themes: STANDARD_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      const captureMessagesArea = cdp =>
        settleAndCapturePng(cdp, {
          collectMaskKind: "markdown-code",
          clipSelectors: ["#messages"],
          clipPadding: 0,
        });

      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-conv-rich" }, async cdp => {
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector(".user-attachments img")?.complete && document.querySelector(".user-attachments img")?.naturalWidth > 0) &&
           Boolean(document.querySelector(".user-file-attachments")) &&
           Boolean(document.querySelector(".message-quotes-bar")) &&
           document.querySelectorAll("#messages details.activity-group, #messages [data-activity-group-id]").length >= 1`,
          { label: "多轮会话 4 层消息与活动折叠卡就绪" },
        );
        await waitMermaidSettled(cdp);

        // 1. 第 1 轮顶部（活动组收起态 + 用户 4 层消息：图片/文件/静态引用/正文气泡 + 助手正文开头）
        await scrollMessagesTarget(cdp, { selectors: [".user-attachments", ".user-message"], text: "" });
        await emitShot("multi-turn-collapsed", await captureMessagesArea(cdp));

        // 2. 第 1 轮活动组展开（子折叠项摘要行收起态）
        await openActivityGroups(cdp);
        await scrollMessagesTarget(cdp, { selectors: ["details.activity-group", "[data-activity-group-id]"] });
        await emitShot("multi-turn-activity-summary", await captureMessagesArea(cdp));

        // 3. 第 1 轮思考 / Shell 命令 / 修改文件 diff 全部展开态
        await expandAllToolCards(cdp);
        await scrollMessagesTarget(cdp, { selectors: ["details[data-command-group-item]", "details.tool-item"], text: "已完成思考" });
        await emitShot("multi-turn-expanded", await captureMessagesArea(cdp));

        // 4. 第 1 轮助手正文（列表、文件链接、Mermaid 流程图与 TS 代码块）
        await scrollMessagesTarget(cdp, {
          selectors: [".agent-message .markdown", "[data-role='assistant-body']", ".agent-message"],
          text: "启动链路与严格安全策略",
        });
        await emitShot("multi-turn-markdown-mermaid", await captureMessagesArea(cdp));

        // 5. 会话尾部（助手图片、操作栏、已编辑文件汇总卡与第 2 轮多轮对话）
        await scrollMessagesTarget(cdp, {
          selectors: [".agent-message", "[data-role='assistant-body']", ".message"],
          text: "已记录多轮验证基线",
          block: "end",
        });
        await emitShot("multi-turn-tail-and-edited", await captureMessagesArea(cdp));
      });

      // 6. 混合工具调用会话（成功命令 / MCP / 失败报错工具 / 文件修改 / 网页搜索 + 助手总结）
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-tools" }, async cdp => {
        await waitForExpr(
          cdp,
          `(document.querySelector("#messages")?.innerText || "").includes("workspace_lint_check") || document.querySelectorAll("#messages details.activity-group, #messages [data-activity-group-id]").length >= 1`,
          { label: "混合工具调用会话加载就绪" },
        );
        await expandAllToolCards(cdp);
        await scrollMessagesTarget(cdp, { selectors: ["details[data-command-group-item]", "details.tool-item", ".user-message"] });
        await emitShot("multi-turn-tools-mixed", await captureMessagesArea(cdp));
      });
    },
  },

  // 第 3 组：流式长代码块（开始、进行中、结束三个时刻）
  {
    group: 3,
    domain: "streaming-markdown",
    title: "流式长代码块",
    themes: STANDARD_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      const phases = [
        { phase: "start", id: "stream-start", expectText: "ParityStreamChunk" },
        { phase: "mid", id: "stream-mid", expectText: "snapshotLines" },
        { phase: "end", id: "stream-end", expectText: "已完成全部" },
      ];
      for (const spec of phases) {
        await runWithWorkspacePage(
          {
            browser,
            mock,
            viewport,
            theme,
            injectDesktopClient: !viewport.mobile,
            startHash: "#thread=th-stream-code",
            statePatch: { streamPhase: spec.phase },
          },
          async cdp => {
            await waitForExpr(cdp, `(document.querySelector("#messages")?.innerText || "").includes(${JSON.stringify(spec.expectText)})`, {
              label: `流式代码块 ${spec.phase} 阶段内容就绪`,
            });
            await scrollMessagesTarget(cdp, {
              selectors: [".agent-message", "[data-role='assistant-body']", ".message"],
              text: spec.expectText,
              block: "end",
            });
            await emitShot(spec.id, await settleAndCapturePng(cdp, { collectMaskKind: "markdown-code" }));
          },
        );
      }
    },
  },

  // 第 4 组：工具调用的折叠和展开
  {
    group: 4,
    domain: "tool-calls",
    title: "工具调用折叠与展开",
    themes: STANDARD_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-tools" }, async cdp => {
        await waitForExpr(cdp, `document.querySelectorAll("#messages details.activity-group, #messages [data-activity-group-id]").length >= 1`, {
          label: "工具调用活动组就绪",
        });
        await waitMermaidSettled(cdp);
        await openActivityGroups(cdp);
        await cdp.eval(`(() => {
          const el = document.querySelector("#messages details.activity-group, #messages [data-activity-group-id]");
          el?.scrollIntoView({ block: "start" });
        })()`);
        await emitShot("tools-collapsed", await settleAndCapturePng(cdp));

        await expandAllToolCards(cdp);
        await cdp.eval(`(() => {
          const el = document.querySelector("#messages details[data-command-group-item], #messages details.tool-item, #messages [data-role='activity-group-panel'] [data-step-id]");
          el?.scrollIntoView({ block: "start" });
        })()`);
        await emitShot("tools-expanded", await settleAndCapturePng(cdp));
      });
    },
  },

  // 第 5 组：划词后浮动引用条；引用加入输入框后的状态
  {
    group: 5,
    domain: "quotes",
    title: "划词引用条与入框状态",
    themes: STANDARD_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-conv-rich" }, async cdp => {
        await waitForExpr(cdp, `(document.querySelector("#messages")?.innerText || "").includes("划词选区浮动引用条")`, {
          label: "待划词正文就绪",
        });
        await waitMermaidSettled(cdp);
        await cdp.eval(`(() => {
          const ps = Array.from(document.querySelectorAll(".agent-message .markdown p, [data-role='assistant-body'] .markdown p, #messages .markdown p"));
          const target = ps.find(p => (p.textContent || "").includes("划词选区浮动引用条")) || ps.at(-1);
          if (target) target.dataset.parityQuoteTarget = "1";
        })()`);
        await selectTextInSelector(cdp, "[data-parity-quote-target='1']", { startOffset: 2, endOffset: 22 });
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector(".quote-selection-toolbar:not([hidden]), .quote-mobile-bar:not([hidden]), [data-role='quote-selection-toolbar']"))`,
          {
            label: "划词浮动引用条出现",
          },
        );
        await emitShot("selection-toolbar", await settleAndCapturePng(cdp));

        await clickLocator(cdp, {
          selectors: [
            ".quote-selection-toolbar .quote-toolbar-btn.is-primary",
            ".quote-mobile-bar .quote-mobile-bar-btn",
            "[data-role='quote-selection-quote-btn']",
          ],
          text: "引用",
        });
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector(".composer-quotes-bar:not([hidden]), .composer-quote-chip, .inline-quote, [data-quote-id], [data-role='composer-quote-chip'], [data-role='composer-quotes-strip']"))`,
          {
            label: "引用已加入输入框",
          },
        );
        await emitShot("composer-quoted", await settleAndCapturePng(cdp));
      });
    },
  },

  // 第 6 组：右键菜单（正文选区、输入框、图片、Mermaid、本地文件链接、侧栏会话、标签页、队列）
  {
    group: 6,
    domain: "context-menus",
    title: "右键菜单（8 类场景）",
    themes: STANDARD_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      const waitMenuOpen = cdp =>
        waitForExpr(cdp, `Boolean(document.querySelector(".elves-menu-popup:not([hidden]), .thread-row-popup:not([hidden]), [role='menu']:not([hidden])"))`, {
          label: "右键菜单弹出",
        });

      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-conv-rich" }, async cdp => {
        await waitForExpr(cdp, `(document.querySelector("#messages")?.innerText || "").includes("划词选区浮动引用条")`, {
          label: "右键菜单基线会话加载完成",
        });
        await waitMermaidSettled(cdp);
        await alignRichThreadBottom(cdp);

        // 1. 正文选区右键菜单 & 2. 输入框右键菜单
        // 按产品规范与 6072e9be6 text-context-menu.js：纯触屏移动端刻意不劫持文本右键以保留系统原生选字粘贴气泡，仅在 PC 端拍摄。
        if (!viewport.mobile) {
          await cdp.eval(`(() => {
            const ps = Array.from(document.querySelectorAll(".agent-message .markdown p, [data-role='assistant-body'] .markdown p, #messages .markdown p"));
            const target = ps.find(p => (p.textContent || "").includes("划词选区浮动引用条")) || ps.at(-1);
            if (target) target.dataset.parityCtxBody = "1";
          })()`);
          await selectTextInSelector(cdp, "[data-parity-ctx-body='1']", { startOffset: 2, endOffset: 16 });
          await dispatchContextMenuOn(cdp, "[data-parity-ctx-body='1']", { useDomEvent: true });
          await waitMenuOpen(cdp);
          await emitShot("menu-body-selection", await settleAndCapturePng(cdp));
          await cdp.pressEscape();

          const promptSelector =
            "#prompt, [data-role='prosemirror-host'] .ProseMirror, [data-role='prompt-textarea'], [aria-label='消息输入框'], [aria-label='消息输入']";
          await cdp.eval(`(() => {
            const prompt = document.querySelector(${JSON.stringify(promptSelector)});
            if (!prompt) return;
            prompt.focus();
            if (prompt instanceof HTMLTextAreaElement || prompt instanceof HTMLInputElement) {
              const proto = prompt instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
              if (setter) setter.call(prompt, "右键菜单测试文本");
              else prompt.value = "右键菜单测试文本";
              prompt.selectionStart = 0;
              prompt.selectionEnd = 8;
            } else if ("value" in prompt && typeof prompt.setRangeText === "function") {
              prompt.value = "右键菜单测试文本";
              prompt.selectionStart = 0;
              prompt.selectionEnd = 8;
            } else {
              prompt.textContent = "右键菜单测试文本";
              const range = document.createRange();
              range.selectNodeContents(prompt);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
            }
            prompt.dispatchEvent(new Event("input", { bubbles: true }));
          })()`);
          await dispatchContextMenuOn(cdp, promptSelector, { useDomEvent: true });
          await waitMenuOpen(cdp);
          await emitShot("menu-composer-input", await settleAndCapturePng(cdp));
          await cdp.pressEscape();
          await cdp.eval(`(() => {
            const prompt = document.querySelector(${JSON.stringify(promptSelector)});
            if (prompt) {
              if ("value" in prompt) prompt.value = "";
              else prompt.textContent = "";
              prompt.dispatchEvent(new Event("input", { bubbles: true }));
            }
            window.getSelection()?.removeAllRanges?.();
          })()`);
        }

        // 3. 图片右键菜单
        await waitForExpr(cdp, `Boolean(document.querySelector(".agent-message img, [data-role='assistant-body'] img, .user-attachments img"))`, {
          label: "消息图片就绪",
        });
        await dispatchContextMenuOn(cdp, ".agent-message img, [data-role='assistant-body'] img, .user-attachments img", { useDomEvent: true });
        await waitMenuOpen(cdp);
        await emitShot("menu-image", await settleAndCapturePng(cdp));
        await cdp.pressEscape();

        // 4. Mermaid 右键菜单
        await waitMermaidSettled(cdp);
        await dispatchContextMenuOn(cdp, ".mermaid-block.mermaid-ready .mermaid-diagram-trigger", { useDomEvent: true });
        await waitMenuOpen(cdp);
        await emitShot("menu-mermaid", await settleAndCapturePng(cdp));
        await cdp.pressEscape();

        // 5. 本地文件链接右键菜单
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector("[data-local-file-path], .agent-message a.local-file-link, [data-role='assistant-body'] a.local-file-link, #messages a[href*='src/app.ts']"))`,
          {
            label: "本地文件链接就绪",
          },
        );
        await cdp.eval(`window.getSelection()?.removeAllRanges?.()`);
        await dispatchContextMenuOn(
          cdp,
          ".agent-message [data-local-file-path], [data-role='assistant-body'] [data-local-file-path], [data-local-file-path], .agent-message a.local-file-link, #messages a.local-file-link",
          {
            useDomEvent: true,
          },
        );
        await waitMenuOpen(cdp);
        await emitShot("menu-local-file", await settleAndCapturePng(cdp));
        await cdp.pressEscape();

        // 6. 侧栏会话右键菜单
        await openSidebarOnMobileIfClosed(cdp, viewport);
        await waitForExpr(cdp, `Boolean(document.querySelector("#sidebar-content .thread-row, #sidebar-content [data-thread-id]"))`, {
          label: "侧栏会话行就绪",
        });
        await dispatchContextMenuOn(cdp, "#sidebar-content .thread-row, #sidebar-content [data-thread-id]", { useDomEvent: false });
        await waitMenuOpen(cdp);
        await emitShot("menu-sidebar-thread", await settleAndCapturePng(cdp));
        await cdp.pressEscape();
        if (viewport.mobile) {
          await clickLocator(cdp, { selectors: [".sidebar-backdrop", "[data-slot='mobile-sidebar-backdrop']"] }).catch(() => {});
        }

        // 7. 标签页右键菜单（PC 右侧多标签页；手机 390px 下无右侧标签栏，拍会话菜单弹层）
        if (!viewport.mobile) {
          await openReaderTool(cdp, viewport, "文件");
          await openReaderTool(cdp, viewport, "变更");
          await waitForExpr(cdp, `document.querySelectorAll(".workspace-reader-tab").length >= 2`, { label: "右侧双标签页就绪" });
          await dispatchContextMenuOn(cdp, ".workspace-reader-tab", { useDomEvent: true });
          await waitMenuOpen(cdp);
          await emitShot("menu-reader-tab", await settleAndCapturePng(cdp));
          await cdp.pressEscape();
        } else {
          await clickLocator(cdp, { selectors: ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"] });
          await waitForExpr(cdp, `Boolean(document.querySelector(".session-related-menu:not([hidden]), [role='menu']:not([hidden])"))`, {
            label: "手机端会话工具菜单弹出",
          });
          await emitShot("menu-reader-tab", await settleAndCapturePng(cdp));
          await cdp.pressEscape();
        }
      });

      // 8. 队列右键菜单（独立进入排队会话）
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-queued" }, async cdp => {
        await waitForExpr(cdp, `Boolean(document.querySelector(".queued-message, [data-role='queued-message-row']"))`, { label: "排队消息列表就绪" });
        await dispatchContextMenuOn(cdp, ".queued-message, [data-role='queued-message-row']", { useDomEvent: true });
        await waitMenuOpen(cdp);
        await emitShot("menu-queue-item", await settleAndCapturePng(cdp));
      });
    },
  },

  // 第 7 组：模型弹层（<9 项、≥9 项出现搜索框、过滤后）
  {
    group: 7,
    domain: "model-popover",
    title: "模型弹层（短列表/搜索框/过滤后）",
    themes: STANDARD_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      await runWithWorkspacePage(
        { browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-conv-rich", statePatch: { modelCatalogMode: "short" } },
        async cdp => {
          await waitMermaidSettled(cdp);
          await alignRichThreadBottom(cdp);
          await waitForExpr(
            cdp,
            `Boolean(document.querySelector("#model-button, [data-role='composer-model-effort-trigger'], button[aria-label*='选择模型']"))`,
            { label: "模型按钮就绪" },
          );
          await clickLocator(cdp, { selectors: ["#model-button", "[data-role='composer-model-effort-trigger']", "button[aria-label*='选择模型']"] });
          await waitForExpr(
            cdp,
            `Boolean(document.querySelector("#model-settings:not([hidden]), [data-role='composer-model-effort-menu'], [aria-label='模型与思考深度']:not([hidden])"))`,
            {
              label: "短列表模型弹层展开",
            },
          );
          await emitShot("models-short", await settleAndCapturePng(cdp));
        },
      );

      await runWithWorkspacePage(
        { browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-conv-rich", statePatch: { modelCatalogMode: "long" } },
        async cdp => {
          await waitMermaidSettled(cdp);
          await alignRichThreadBottom(cdp);
          await waitForExpr(
            cdp,
            `Boolean(document.querySelector("#model-button, [data-role='composer-model-effort-trigger'], button[aria-label*='选择模型']"))`,
            { label: "模型按钮就绪" },
          );
          await clickLocator(cdp, { selectors: ["#model-button", "[data-role='composer-model-effort-trigger']", "button[aria-label*='选择模型']"] });
          await waitForExpr(
            cdp,
            `Boolean(document.querySelector("#model-settings:not([hidden]) input[type='search'], #model-settings:not([hidden]) .menu-search-input, [data-role='composer-model-effort-menu'] input, [aria-label='搜索模型'], [aria-label='模型与思考深度'] input"))`,
            { label: "长列表模型弹层与搜索框展开" },
          );
          await emitShot("models-long", await settleAndCapturePng(cdp));

          await cdp.eval(`(() => {
            const input = document.querySelector("#model-settings input[type='search'], #model-settings .menu-search-input, [data-role='composer-model-effort-menu'] input, [aria-label='搜索模型'], [aria-label='模型与思考深度'] input");
            if (!input) return;
            input.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
            if (setter) setter.call(input, "5.4");
            else input.value = "5.4";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          })()`);
          await waitForExpr(
            cdp,
            `(() => {
              const menu = document.querySelector("#model-settings, [data-role='composer-model-effort-menu'], [aria-label='模型与思考深度']");
              return Boolean(menu && (menu.innerText || "").includes("GPT-5.4") && !(menu.innerText || "").includes("GPT-4o"));
            })()`,
            { label: "模型搜索过滤结果生效" },
          );
          await emitShot("models-filtered", await settleAndCapturePng(cdp));
        },
      );
    },
  },

  // 第 8 组：设置页（每个分组的每个子页，含空、加载中、出错三种状态）
  {
    group: 8,
    domain: "settings",
    title: "设置页全量分组子页与三态",
    themes: EXTENDED_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      // 1) 正常态所有 10 个子页在单个页面会话内连续切换采集（高效且零残留）
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile }, async cdp => {
        await openSettingsFromShell(cdp, viewport);
        for (const item of SETTINGS_CASES.filter(c => c.mode === "normal")) {
          await selectSettingsSubpage(cdp, item.subpage, item.label);
          await waitSettingsCaseReady(cdp, item);
          await emitShot(item.id, await settleAndCapturePng(cdp));
        }
      });

      // 2) 空、加载中、出错三态分别使用独立干净页面避免热缓存命中，确保真实呈现对应状态
      for (const item of SETTINGS_CASES.filter(c => c.mode !== "normal")) {
        const modePatch = { settingsModes: { [item.subpage]: item.mode } };
        await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, statePatch: modePatch }, async cdp => {
          await openSettingsFromShell(cdp, viewport);
          await selectSettingsSubpage(cdp, item.subpage, item.label);
          await waitSettingsCaseReady(cdp, item);
          await emitShot(item.id, await settleAndCapturePng(cdp));
        });
      }
    },
  },

  // 第 9 组：问答三段式卡片（OPT-023）和审批卡
  {
    group: 9,
    domain: "approvals",
    title: "问答三段式卡片与审批卡",
    themes: STANDARD_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      const specs = [
        { id: "qa-card", mode: "qa", expr: `Boolean(document.querySelector(".question-card"))` },
        { id: "approval-card", mode: "command", expr: `Boolean(document.querySelector(".approval-card:not(.question-card)"))` },
        {
          id: "multi-request-deck",
          mode: "multi",
          expr: `Boolean(document.querySelector(".approval-card, .question-card")) && ((document.body.innerText || "").includes("1/2") || (document.body.innerText || "").includes("待审批"))`,
        },
      ];
      for (const spec of specs) {
        await runWithWorkspacePage(
          { browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-approvals", statePatch: { approvalMode: spec.mode } },
          async cdp => {
            await waitForExpr(cdp, spec.expr, {
              label: `审批/问答卡 ${spec.id} 就绪`,
            });
            await emitShot(spec.id, await settleAndCapturePng(cdp));
          },
        );
      }
    },
  },

  // 第 10 组：右侧多标签（文件、变更普通和自动换行两种模式、HTML 预览）
  {
    group: 10,
    domain: "reader",
    title: "右侧多标签（文件/变更/换行/HTML预览）",
    themes: STANDARD_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      // 文件与变更（普通 + 自动换行）
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile, startHash: "#thread=th-conv-rich" }, async cdp => {
        await waitMermaidSettled(cdp);
        await alignRichThreadBottom(cdp);
        await openReaderTool(cdp, viewport, "文件");
        await waitForExpr(
          cdp,
          `Array.from(document.querySelectorAll(".workspace-reader:not([hidden]), .session-tools-screen:not([hidden])")).some(el => (el.innerText || "").includes("README.md"))`,
          { label: "工作区文件列表就绪" },
        );
        await clickLocator(cdp, {
          selectors: viewport.mobile
            ? [".session-tools-screen:not([hidden]) [role='treeitem'] button", ".session-tools-screen:not([hidden]) button", ".session-files-item"]
            : [".workspace-reader:not([hidden]) [role='treeitem'] button", ".workspace-reader:not([hidden]) button", ".session-files-item"],
          text: "README.md",
        });
        await waitForExpr(cdp, `(document.body.innerText || "").includes("Elves Alpha 工作区")`, { label: "README.md 预览就绪" });
        await emitShot("reader-file", await settleAndCapturePng(cdp, { collectMaskKind: "markdown-code" }));

        if (viewport.mobile) {
          await clickTopMobileBack(cdp);
          await clickTopMobileBack(cdp);
        }
        await openReaderTool(cdp, viewport, "变更");
        await waitForExpr(
          cdp,
          `Array.from(document.querySelectorAll(".session-tools-file-list button, .workspace-reader:not([hidden]) button, .session-tools-screen:not([hidden]) button")).some(el => el.getBoundingClientRect().width > 0 && (el.innerText || "").includes("app.ts"))`,
          { label: "工作区变更列表就绪" },
        );
        await clickLocator(cdp, {
          selectors: viewport.mobile
            ? [".session-tools-screen:not([hidden]) button", ".session-tools-file-list button"]
            : [".session-tools-file-list button", ".workspace-reader:not([hidden]) button"],
          text: "app.ts",
        });
        await waitForExpr(
          cdp,
          `(() => {
            const hosts = Array.from(document.querySelectorAll(".session-tools-diff, [data-quote-diff-section], .diffs-host")).filter(el => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            if (hosts.length === 0) return false;
            const h = hosts[0];
            if (h.classList.contains("session-tools-diff")) return true;
            const roots = [h, ...Array.from(h.querySelectorAll("*"))].map(n => n.shadowRoot).filter(Boolean);
            if (roots.length === 0) return true;
            return roots.some(sr => sr.querySelectorAll("[data-line], .diff-line, tr").length > 0 && (sr.querySelectorAll("span[style*='--shiki']").length > 0 || sr.querySelectorAll("span[style*='color']").length > 0));
          })()`,
          {
            label: "变更差异视图与 Shiki 语法高亮就绪",
            timeoutMs: 12000,
          },
        );
        await emitShot("reader-changes-normal", await settleAndCapturePng(cdp, { collectMaskKind: "diff-region" }));

        await clickLocator(cdp, {
          selectors: viewport.mobile
            ? [".session-tools-screen:not([hidden]) button[aria-pressed]", ".session-tools-screen:not([hidden]) button"]
            : [".workspace-reader:not([hidden]) button[aria-pressed]", ".workspace-reader:not([hidden]) button"],
          text: "换行",
        });
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector(".session-tools-diff-wrap, button[aria-pressed='true']")) || Array.from(document.querySelectorAll(".workspace-reader:not([hidden]), .session-tools-screen:not([hidden])")).some(el => (el.innerText || "").includes("取消换行"))`,
          {
            label: "变更自动换行模式启用",
          },
        );
        await emitShot("reader-changes-wrap", await settleAndCapturePng(cdp, { collectMaskKind: "diff-region" }));
      });

      // HTML 隔离源沙箱预览
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: true, startHash: "#thread=th-conv-rich" }, async cdp => {
        await waitMermaidSettled(cdp);
        await alignRichThreadBottom(cdp);
        await openReaderTool(cdp, viewport, "文件");
        await waitForExpr(
          cdp,
          `Array.from(document.querySelectorAll(".workspace-reader:not([hidden]), .session-tools-screen:not([hidden])")).some(el => (el.innerText || "").includes("demo.html"))`,
          { label: "文件列表包含 demo.html" },
        );
        await clickLocator(cdp, {
          selectors: viewport.mobile
            ? [".session-tools-screen:not([hidden]) [role='treeitem'] button", ".session-tools-screen:not([hidden]) button", ".session-files-item"]
            : [".workspace-reader:not([hidden]) [role='treeitem'] button", ".workspace-reader:not([hidden]) button", ".session-files-item"],
          text: "demo.html",
        });
        await waitForExpr(cdp, `Boolean(document.querySelector("iframe[src*='/preview/'], .html-preview-frame, .session-files-code"))`, {
          label: "demo.html HTML 预览加载完成",
        });
        await new Promise(resolve => setTimeout(resolve, 250));
        await emitShot("reader-html-preview", await settleAndCapturePng(cdp));
      });
    },
  },

  // 第 11 组：手机整页导航（会话列表 → 会话 → 文件 → 返回；设置 → 子页 → 返回）
  {
    group: 11,
    domain: "mobile-nav",
    title: "手机整页导航流",
    themes: STANDARD_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: !viewport.mobile }, async cdp => {
        // 1. 会话列表
        await openSidebarOnMobileIfClosed(cdp, viewport);
        await waitForExpr(cdp, `Boolean(document.querySelector("#sidebar-content .thread-row, #sidebar-content [data-thread-id]"))`, { label: "会话列表可见" });
        await emitShot("nav-sidebar-list", await settleAndCapturePng(cdp));

        // 2. 会话
        await clickLocator(cdp, { text: "多轮会话与折叠卡全量验证" });
        await waitForExpr(cdp, `(document.querySelector("#messages")?.innerText || "").includes("初始化顺序稳定")`, { label: "目标会话正文加载" });
        await waitMermaidSettled(cdp);
        await alignRichThreadBottom(cdp);
        await emitShot("nav-thread", await settleAndCapturePng(cdp));

        // 3. 文件
        await openReaderTool(cdp, viewport, "文件");
        await waitForExpr(
          cdp,
          `Array.from(document.querySelectorAll(".workspace-reader:not([hidden]), .session-tools-screen:not([hidden])")).some(el => (el.innerText || "").includes("README.md"))`,
          { label: "文件页列表加载" },
        );
        await clickLocator(cdp, {
          selectors: viewport.mobile
            ? [".session-tools-screen:not([hidden]) [role='treeitem'] button", ".session-tools-screen:not([hidden]) button", ".session-files-item"]
            : [".workspace-reader:not([hidden]) [role='treeitem'] button", ".workspace-reader:not([hidden]) button", ".session-files-item"],
          text: "README.md",
        });
        await waitForExpr(cdp, `(document.body.innerText || "").includes("Elves Alpha 工作区")`, { label: "文件详情加载" });
        await emitShot("nav-file", await settleAndCapturePng(cdp));

        // 4. 返回会话
        if (viewport.mobile) {
          await clickTopMobileBack(cdp);
          await waitForExpr(
            cdp,
            `Array.from(document.querySelectorAll(".session-tools-screen:not([hidden])")).some(el => (el.innerText || "").includes("demo.html"))`,
            { label: "返回文件列表" },
          );
          await clickTopMobileBack(cdp);
          await waitForExpr(cdp, `!document.querySelector(".session-tools-screen:not([hidden])")`, { label: "返回主会话" });
        } else {
          await clickLocator(cdp, { selectors: [".workspace-reader-toggle", "[data-action='toggle-reader']", "button[aria-label*='工作区面板']"] });
        }
        await emitShot("nav-file-back", await settleAndCapturePng(cdp));

        // 5. 设置
        await openSettingsFromShell(cdp, viewport);
        await emitShot("nav-settings-root", await settleAndCapturePng(cdp));

        // 6. 设置子页
        await selectSettingsSubpage(cdp, "customization", "外观");
        await waitForExpr(cdp, `Boolean(document.querySelector("#appearance-contrast"))`, { label: "外观子页加载" });
        await emitShot("nav-settings-subpage", await settleAndCapturePng(cdp));

        // 7. 设置返回
        if (viewport.mobile) {
          const clickedClose = await clickLocator(cdp, {
            selectors: [".appearance-close", "button[aria-label='关闭设置']", "button[aria-label='返回']", "button[aria-label='关闭']"],
          })
            .then(() => true)
            .catch(() => false);
          if (!clickedClose) {
            await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
            await new Promise(resolve => setTimeout(resolve, 350));
          }
          await waitForExpr(cdp, `Boolean(document.querySelector(".workspace:not([hidden])"))`, { label: "返回工作区会话", timeoutMs: 2500 }).catch(() => {});
        } else {
          await clickLocator(cdp, {
            selectors: [
              ".main-navigation-button[data-page='conversation']",
              "nav[aria-label='主导航'] button[aria-label='会话']",
              "button[data-nav-route='sessions']",
            ],
          });
          await waitForExpr(cdp, `Boolean(document.querySelector(".workspace:not([hidden])"))`, { label: "返回工作区会话" });
        }
        await emitShot("nav-settings-back", await settleAndCapturePng(cdp));
      });
    },
  },

  // 第 12 组：远程会话页（关闭、开启、只读、各主通道、已授权设备列表、错误提示）
  {
    group: 12,
    domain: "remote-access",
    title: "远程会话页全态",
    themes: EXTENDED_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      const presets = [
        { id: "remote-disabled", preset: "disabled", expect: "已停用", altExpect: "已停止" },
        { id: "remote-enabled-frp", preset: "enabled-frp", expect: "当前主链路：FRP" },
        { id: "remote-enabled-zrok", preset: "enabled-zrok", expect: "当前主链路：zrok" },
        { id: "remote-readonly", preset: "readonly", expect: "Pixel 9 Pro" },
        { id: "remote-error", preset: "error", expect: "45222 已被其他本地进程占用" },
      ];
      for (const spec of presets) {
        await runWithWorkspacePage(
          { browser, mock, viewport, theme, injectDesktopClient: true, statePatch: { remoteAccessPreset: spec.preset } },
          async cdp => {
            await clickLocator(cdp, { selectors: [".main-navigation-button[data-page='remoteAccess']"], ariaLabel: "远程会话" });
            await waitForExpr(
              cdp,
              `(() => {
                const ws = document.querySelector("#remote-access-workspace:not([hidden]), .remote-access-workspace, [data-testid='remote-access-page']");
                if (!ws) return false;
                const txt = ws.innerText || "";
                return txt.includes(${JSON.stringify(spec.expect)}) || (${JSON.stringify(spec.altExpect || "")} && txt.includes(${JSON.stringify(spec.altExpect || "")})) || ws.querySelector("input[value*='zrok']") !== null;
              })()`,
              { label: `远程会话页 ${spec.id} 渲染就绪` },
            );
            if (spec.preset === "readonly") {
              await cdp.eval(`(() => {
                const ws = document.querySelector("#remote-access-workspace, .remote-access-workspace, [data-testid='remote-access-page']");
                if (ws) ws.scrollTop = ws.scrollHeight;
              })()`);
            }
            await emitShot(spec.id, await settleAndCapturePng(cdp));
          },
        );
      }
    },
  },

  // 第 13 组：定时任务页（列表 5 种筛选状态、编辑页 6 种计划模式、执行记录）
  {
    group: 13,
    domain: "scheduled-tasks",
    title: "定时任务页（5 筛选/6 模式/执行记录）",
    themes: EXTENDED_THEMES,
    viewports: BOTH_VIEWPORTS,
    async capture({ browser, mock, viewport, theme, emitShot }) {
      await runWithWorkspacePage({ browser, mock, viewport, theme, injectDesktopClient: true }, async cdp => {
        await clickLocator(cdp, { selectors: [".main-navigation-button[data-page='scheduled']"], ariaLabel: "定时任务" });
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector("#scheduled-workspace:not([hidden]), .scheduled-workspace, [data-testid='scheduled-tasks-page']")) &&
           (document.body.innerText || "").includes("每日代码质量巡检")`,
          { label: "定时任务列表加载完成" },
        );

        // 5 种筛选状态
        const filters = [
          { id: "filter-all", label: "全部" },
          { id: "filter-enabled", label: "已启用" },
          { id: "filter-error", label: "异常" },
          { id: "filter-paused", label: "已暂停" },
          { id: "filter-completed", label: "已完成" },
        ];
        for (const f of filters) {
          await clickLocator(cdp, {
            selectors: [
              "#scheduled-workspace .ui-segmented-item",
              ".scheduled-workspace [role='tab']",
              "[data-testid='scheduled-tasks-page'] [role='tab']",
              ".scheduled-workspace .ui-segmented button",
            ],
            text: f.label,
          });
          await emitShot(f.id, await settleAndCapturePng(cdp));
        }

        // 切回「全部」，点击第一条任务的「编辑任务」拍执行记录（含 5 条最近运行记录）
        await clickLocator(cdp, {
          selectors: [
            "#scheduled-workspace .ui-segmented-item",
            "[data-testid='scheduled-tasks-page'] [role='tab']",
            ".scheduled-workspace .ui-segmented button",
          ],
          text: "全部",
        });
        await clickLocator(cdp, {
          selectors: [
            "#scheduled-workspace button[aria-label='编辑任务']",
            "[data-testid='scheduled-tasks-page'] button[aria-label='编辑任务']",
            "[data-testid='scheduled-tasks-page'] button[aria-label*='编辑']",
          ],
          ariaLabel: "编辑任务",
        });
        await waitForExpr(cdp, `(document.body.innerText || "").includes("最近运行") || (document.body.innerText || "").includes("上游响应超时")`, {
          label: "定时任务编辑页与执行记录加载完成",
        });
        await cdp.eval(`(async () => {
          const host = document.querySelector("#scheduled-workspace, .scheduled-workspace, [data-testid='scheduled-tasks-page']") || document.body;
          const scrollers = [host, ...Array.from(host.querySelectorAll("div, main, section"))].filter(el => {
            const st = getComputedStyle(el);
            return (st.overflowY === "auto" || st.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 2;
          });
          for (const s of scrollers) s.scrollTop = s.scrollHeight;
          const runs =
            document.querySelector(".scheduled-runs-list, .scheduled-history-card, .scheduled-editor-side, [data-testid='scheduled-runs-section']") ||
            Array.from(host.querySelectorAll("section, div")).find(el => (el.textContent || "").includes("最近运行") && el.getBoundingClientRect().height < 800);
          runs?.scrollIntoView?.({ block: "end" });
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          for (const s of scrollers) s.scrollTop = s.scrollHeight;
        })()`);
        await emitShot("editor-run-records", await settleAndCapturePng(cdp));

        // 编辑页 6 种计划模式
        const modes = [
          { id: "editor-once", label: "一次性" },
          { id: "editor-interval", label: "按间隔" },
          { id: "editor-daily", label: "每天" },
          { id: "editor-weekday", label: "工作日" },
          { id: "editor-weekly", label: "每周" },
          { id: "editor-cron", label: "Cron" },
        ];
        await cdp.eval(`(() => {
          const host = document.querySelector("#scheduled-workspace, .scheduled-workspace, [data-testid='scheduled-tasks-page']") || document.body;
          for (const el of [host, ...Array.from(host.querySelectorAll("div, main, section"))]) {
            if (el.scrollTop > 0) el.scrollTop = 0;
          }
        })()`);
        for (const m of modes) {
          await clickLocator(cdp, {
            selectors: [
              "#scheduled-workspace .scheduled-editor .ui-segmented-item",
              "#scheduled-workspace .scheduled-mode-segmented button",
              "[data-testid='scheduled-tasks-page'] [role='tab']",
              "#scheduled-workspace .ui-segmented-item",
            ],
            text: m.label,
            exactText: true,
          });
          await emitShot(m.id, await settleAndCapturePng(cdp));
        }
      });
    },
  },
];
