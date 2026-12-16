/**
 * UI 动效对拍场景定义与基线 6072e9be6 全量 52 关键帧盘点清单。
 *
 * 供 `capture-motion.mjs`（确定性逐帧采样）与 `build-motion-html.mjs`（中文动画对比预览页）共用。
 */

import { locateTarget, mouseClick, mouseMove, pressKey, sleep, waitForMotionExpr } from "./motion-page.mjs";

export const MOTION_DOMAIN_LABELS = Object.freeze({
  overlays: "遮罩 / 弹窗 / 菜单 / 灯箱",
  reader: "阅读器 / 标签页 / 推栏",
  shell: "壳层 / 侧栏 / 设置 / 定时",
  conversation: "会话 / 流式 / 导航 / 输入区",
});

/**
 * 6072e9be6 基线全量 52 个 @keyframes 与核心过渡盘点表。
 * 每项均对应旧版文件位置、新版位置与当前对齐状态，确保对比页完整透明展示。
 */
export const MOTION_INVENTORY = Object.freeze([
  // overlays（遮罩 / 弹窗 / 菜单 / 灯箱 / 骨架 / 扫描 / 提示）
  {
    id: "ov-backdrop-in-out",
    domain: "overlays",
    label: "模态遮罩淡入与淡出（ui-backdrop-in / ui-backdrop-out）",
    baseline: "shared-ui.css:529-530（220ms Ease-Out / 165ms Ease-In 纯透明度）",
    candidate: "packages/elves-ui/src/styles/workspace.css:208-222（.elves-dialog-backdrop Base UI 过渡）",
    status: "实现不同效果一致",
    scenarioId: "dialog-open",
    note: "新版采用 Base UI data-starting-style / data-ending-style 纯透明度过渡，时长与缓动完全一致",
  },
  {
    id: "ov-modal-in-out",
    domain: "overlays",
    label: "模态弹窗弹入与弹出（ui-modal-in / ui-modal-out）",
    baseline: "shared-ui.css:527-528（220ms Ease-Out / 165ms Ease-In，scale 0.96↔1 + opacity）",
    candidate: "packages/elves-ui/src/styles/workspace.css:224-249（.elves-dialog-popup）",
    status: "实现不同效果一致",
    scenarioId: "dialog-open",
    note: "使用 Flex 居中与独立 scale/opacity 过渡，避免覆写 transform",
  },
  {
    id: "ov-menu-fade-out",
    domain: "overlays",
    label: "高效菜单 0ms 瞬开 + 120ms 微缩放淡出（menu-fade-out）",
    baseline: "shared-ui.css:522（0ms 开，120ms Ease-In 退场，scale 0.96 + translateY ±4px）",
    candidate: "packages/elves-ui/src/styles/workspace.css:167-204（.elves-menu-popup）",
    status: "实现不同效果一致",
    scenarioId: "menu-close",
    note: "覆盖 PopoverMenu、Select 与 ContextMenu 三类弹层",
  },
  {
    id: "ov-image-preview-appear",
    domain: "overlays",
    label: "图片与视频全屏灯箱淡入（image-preview-appear）",
    baseline: "conversation.css:862-863（220ms Ease-Out opacity 0→1，含 ::backdrop）",
    candidate: "packages/elves-ui/src/styles/motion-overlays.css:37-61（#image-preview-dialog / #video-preview-dialog）",
    status: "已补齐",
    scenarioId: "lightbox-open",
    note: "本次补齐图片与视频灯箱及其原生 ::backdrop 入场淡入动画",
  },
  {
    id: "ov-spinner-orbit-halo",
    domain: "overlays",
    label: "星轨彗星加载指示器（session-active-orbit / session-active-halo）",
    baseline: "shared-ui.css:45-46（1.15s 旋转 + 1.15s 光晕呼吸）",
    candidate: "packages/elves-ui/src/styles/workspace.css:305-337（elves-spinner-orbit / elves-spinner-halo）",
    status: "一致",
    scenarioId: null,
    note: "工作区与独立代理管理器共享，含后台页暂停与相位同步",
  },
  {
    id: "ov-shimmer-scanbar",
    domain: "overlays",
    label: "骨架屏流光与后台刷新扫描条（ui-shimmer / ui-scanbar）",
    baseline: "shared-ui.css:524-525（1.4s shimmer / 1.1s scanbar）",
    candidate: "packages/elves-ui/src/styles/workspace.css:396-453（elves-shimmer / elves-scanbar）",
    status: "一致",
    scenarioId: null,
    note: "用于 Skeleton 与 RevalidatingContainer 顶部 2px 扫描线",
  },
  {
    id: "ov-ui-pulse-thread-spin",
    domain: "overlays",
    label: "开关加载脉冲与重试图标旋转（ui-pulse / thread-spin / pulse）",
    baseline: "shared-ui.css:520,523 & layout.css:88",
    candidate: "packages/elves-ui/src/primitives/Switch.tsx + Tailwind animate-pulse / animate-spin",
    status: "实现不同效果一致",
    scenarioId: null,
    note: "新版开关加载与重试按钮采用等效过渡/脉冲，reduce-motion 下禁用",
  },
  {
    id: "ov-global-control-transition",
    domain: "overlays",
    label: "全站基础控件 150ms 颜色/边框/透明度过渡 + 页面隐藏暂停",
    baseline: "tokens.css:208 & features.css:2262-2283",
    candidate: "packages/elves-ui/src/styles/motion-overlays.css:16-33, 65-75",
    status: "已补齐",
    scenarioId: null,
    note: "统一接入 --duration-control-color（切主题时自动让位 300ms 渐变）与 data-page-hidden 暂停",
  },
  {
    id: "ov-toast-tooltip-mobile-screen",
    domain: "overlays",
    label: "顶部 Toast / Tooltip / 手机独立整页（.elves-toast-item / .elves-tooltip-popup / .elves-mobile-screen）",
    baseline: "shared-ui.css / layout.css（220ms 弹入 / 165ms 弹出；Tooltip 150ms）",
    candidate: "packages/elves-ui/src/styles/workspace.css:252-271, 363-390, 456-483",
    status: "一致",
    scenarioId: null,
    note: "均在 reduce-motion 下同步即时切换",
  },

  // reader（阅读器 / 标签页 / 推栏 / 关联会话）
  {
    id: "rd-panel-push",
    domain: "reader",
    label: "桌面右侧阅读器面板展开与收起推栏",
    baseline: "layout.css:364-383（220ms Ease-Out 展开 / 165ms Ease-In 收起）",
    candidate: "apps/elves-workspace/src/workspace/reader/useReaderHooks.ts + WorkspaceReader.tsx",
    status: "已修正",
    scenarioId: "reader-panel-close",
    note: "本次将 useEffect 改为 useLayoutEffect + 双 rAF 并保留首帧 panelSnapshot.open，修复收起时首帧归零跳变",
  },
  {
    id: "rd-tab-in",
    domain: "reader",
    label: "阅读器新增标签页入场（workspace-reader-tab-in）",
    baseline: "layout.css:404（160ms Ease-Out，translate3d(-6px,0,0) scale(.96)→1）",
    candidate: "apps/elves-workspace/src/styles/motion-reader.css + ReaderTabBar.tsx",
    status: "已补齐",
    scenarioId: "reader-tab-add",
    note: "仅在同会话面板已展开时新增标签触发，通过 pulseEnteringAttribute 清理",
  },
  {
    id: "rd-view-in",
    domain: "reader",
    label: "阅读器切换标签页内容淡入（workspace-reader-view-in）",
    baseline: "layout.css:405（140ms ease-out，translate3d(4px,0,0)→0）",
    candidate: "apps/elves-workspace/src/styles/motion-reader.css + WorkspaceReader.tsx",
    status: "已补齐",
    scenarioId: "reader-tab-switch",
    note: "切会话、首次开面板及 reduce-motion 下不误播",
  },
  {
    id: "rd-related-session",
    domain: "reader",
    label: "手机端设置覆盖层 / 关联整页滑入滑出（related-session-enter / related-session-exit）",
    baseline: "layout.css:81-82（220ms Ease-Out / 165ms Ease-In，translate3d(100%,0,0) scale(.96)）",
    candidate: "apps/elves-workspace/src/styles/workspace-app.css + SettingsStage.tsx",
    status: "已补齐",
    scenarioId: "settings-mobile-enter",
    note: "关闭设置页时保留底层会话可见，等待 165ms 滑出结束后切回",
  },

  // shell（壳层 / 侧栏 / 主导航 / 设置 / 定时 / 远程）
  {
    id: "sh-mobile-drawer-backdrop",
    domain: "shell",
    label: "手机/窄窗侧栏抽屉与遮罩非对称进出",
    baseline: "layout.css:318（220ms Ease-Out 展开 / 165ms Ease-In 收起）",
    candidate: "apps/elves-workspace/src/styles/motion-shell.css + WorkspaceApp.tsx",
    status: "已修正",
    scenarioId: "mobile-sidebar-open",
    note: "本次将遮罩改为常驻纯透明度过渡，并将抽屉从 200ms 修正为 220ms / 165ms 非对称曲线",
  },
  {
    id: "sh-sidebar-search-swap",
    domain: "shell",
    label: "侧栏搜索框与新建会话原地互换（sidebar-search-in / sidebar-search-out / sidebar-new-chat-in）",
    baseline: "layout.css:199-201（220ms 展开 / 165ms 收起，36px 恒高同格叠放）",
    candidate: "apps/elves-workspace/src/styles/motion-shell.css + WorkspaceSidebar.tsx",
    status: "已补齐",
    scenarioId: "sidebar-search-open",
    note: "收起期间保持挂载等待 sidebar-search-out 结束，并同步淡入新建按钮",
  },
  {
    id: "sh-appearance-page-enter",
    domain: "shell",
    label: "设置页切换子分类右移淡入（appearance-page-enter）",
    baseline: "features.css:493,495,546（150ms ease-out translateX(6px)→0）",
    candidate: "apps/elves-workspace/src/styles/motion-shell.css + SettingsPage.tsx",
    status: "已补齐",
    scenarioId: "settings-subpage-switch",
    note: "本次在 SettingsPage 子页容器接入 .appearance-subpage 与 key={currentPage}",
  },
  {
    id: "sh-session-bg-breathe",
    domain: "shell",
    label: "会话菜单后台任务终端图标呼吸（session-background-breathe）",
    baseline: "features.css:593-596（2s ease-in-out opacity 0.58↔1）",
    candidate: "apps/elves-workspace/src/styles/motion-shell.css + Icon.tsx + WorkspaceHeaderControls.tsx",
    status: "已补齐",
    scenarioId: null,
    note: "本次同步修复默认态终端角标未隐藏导致的右上格重叠问题",
  },
  {
    id: "sh-scheduled-dot-pulse",
    domain: "shell",
    label: "定时任务运行中圆点脉冲（scheduled-dot-pulse）",
    baseline: "features.css:46-47（1.6s ease-in-out scale 1→0.82 opacity 1→0.4）",
    candidate: "apps/elves-workspace/src/styles/motion-shell.css + ScheduledTaskCard.tsx",
    status: "已补齐",
    scenarioId: null,
    note: "由 Badge data-pulse='true' 驱动，替换原 Tailwind animate-pulse 近似值",
  },
  {
    id: "sh-desktop-update",
    domain: "shell",
    label: "桌面主导航自动更新环旋转与脉冲（desktop-update-spin / desktop-update-pulse）",
    baseline: "layout.css:28-50（0.9s 旋转 / 1.1s 脉冲 / 160ms 弧线推进）",
    candidate: "apps/elves-workspace/src/styles/motion-shell.css + MainNavigation.tsx",
    status: "已补齐",
    scenarioId: null,
    note: "本次在 MainNavigation 补齐 checking 态旋转与 .upd-ring-spinner/.upd-ring-arc 规则",
  },
  {
    id: "sh-remote-download-slide",
    domain: "shell",
    label: "远程下载不确定进度条滑动（remote-download-slide）",
    baseline: "features.css:247",
    candidate: "apps/elves-workspace/src/styles/workspace-app.css（elves-download-slide）",
    status: "一致",
    scenarioId: null,
    note: "已内置于 workspace-app.css",
  },

  // conversation（会话正文 / 流式 / 工作中 / 工具微动效 / 导航 / 输入区 / 审批 / 引用）
  {
    id: "cv-working-shimmer",
    domain: "conversation",
    label: "工作中标签高光扫光（working-shimmer）",
    baseline: "conversation.css:607（@property --working-shimmer-progress 0→1）",
    candidate: "apps/elves-workspace/src/styles/motion-conversation.css + ActivityGroup.tsx + TranscriptEventLine.tsx",
    status: "已补齐",
    scenarioId: "conversation-working",
    note: "复用 tokens.css:36 注册的 @property，含浅/深色变体与合成层隔离",
  },
  {
    id: "cv-command-group-micro",
    domain: "conversation",
    label:
      "命令分组 7 类图标运行微动效与图标交叉淡换（thinking-bulb-core/spark、terminal-cursor-pulse、globe-meridian-scan、search-lens-glint、tool-mod-pulse-a/b、skill-card-glow/star、command-group-fade/icon-in/out）",
    baseline: "conversation.css:620-682",
    candidate: "apps/elves-workspace/src/styles/motion-conversation.css + Icon.tsx + ActivityGroup.tsx",
    status: "已补齐",
    scenarioId: "conversation-working",
    note: "补齐全部 13 个关键帧与 CommandGroupStateIcon 交叉淡换",
  },
  {
    id: "cv-compaction-converge",
    domain: "conversation",
    label: "上下文压缩三段收敛呼吸（compaction-converge-top / bottom / mid）",
    baseline: "conversation.css:545-552（1.35s ease-in-out infinite）",
    candidate: "apps/elves-workspace/src/styles/motion-conversation.css + TranscriptEventLine.tsx",
    status: "已补齐",
    scenarioId: null,
    note: "压缩事件图标已从 sparkles 切回 compaction 专用图标",
  },
  {
    id: "cv-scroll-working-dot",
    domain: "conversation",
    label: "回到底部按钮工作中三点波浪（scroll-working-dot）",
    baseline: "conversation.css:484-489（1.32s 三点错峰 0/0.15/0.3s）",
    candidate: "apps/elves-workspace/src/styles/motion-conversation.css",
    status: "已补齐",
    scenarioId: null,
    note: "完整对齐弹性抛物线位移与 0.84↔1.16 呼吸缩放",
  },
  {
    id: "cv-fast-flow",
    domain: "conversation",
    label: "Fast 模式渐变流光（fast-flow）",
    baseline: "conversation.css:339",
    candidate: "apps/elves-workspace/src/styles/workspace-app.css（fast-flow）",
    status: "一致",
    scenarioId: null,
    note: "已内置于 workspace-app.css",
  },
  {
    id: "cv-user-msg-nav",
    domain: "conversation",
    label: "用户消息导航刻度过渡、预览弹入与跳转闪光（user-msg-nav-preview-in / user-msg-nav-flash-pulse）",
    baseline: "features.css:2120,2128,2152-2153（160ms 刻度 / 220ms 预览 / 1400ms 闪光）",
    candidate: "apps/elves-workspace/src/styles/motion-conversation.css + UserMessageNavPreview.tsx + ConversationPane.tsx",
    status: "已补齐",
    scenarioId: null,
    note: "预览弹入使用独立 scale 属性，不覆写 Tailwind -translate-y-1/2",
  },
  {
    id: "cv-composer-approval-quote",
    domain: "conversation",
    label: "输入区 / 审批展开收起 / 自动倒计时条 / 引用定位脉冲与工具条（approval-step-auto-shrink / quote-locate-highlight）",
    baseline: "conversation.css:76,100,1442-1587,1646-1766",
    candidate: "apps/elves-workspace/src/styles/motion-conversation.css",
    status: "已补齐",
    scenarioId: null,
    note: "补齐边框阴影 200ms、编辑器高度 240ms、审批 240ms、引用 120ms 与定位 1.5s 高亮脉冲",
  },
  {
    id: "cv-stream-subagent-mcp",
    domain: "conversation",
    label: "流式 Token 淡入 / 子智能体脉冲点 / MCP 扫描（stream-token-fade-in / subagent-pulse-dot / mcp-scan）",
    baseline: "conversation.css:1421-1423 & features.css:669,2089",
    candidate: "apps/elves-workspace/src/styles/motion-conversation.css",
    status: "已补齐",
    scenarioId: null,
    note: "CSS 关键帧与降级规则已就位；流式尾块逐词包装类 .stream-token-fade 待后续流式 Markdown 渲染器接入",
  },
]);

async function clickFirst(cdp, targetSpec, label) {
  const box = await locateTarget(cdp, targetSpec);
  if (!box) throw new Error(`未找到可点击目标：${label} (${JSON.stringify(targetSpec)})`);
  await mouseMove(cdp, box);
  await sleep(25);
  await mouseClick(cdp, box);
  return box;
}

async function openMobileSidebar(cdp) {
  await clickFirst(cdp, { selectors: ["#open-sidebar", "[data-action='toggle-sidebar']", "button[aria-label='打开侧边栏']"] }, "打开侧栏按钮");
  await waitForMotionExpr(cdp, `Boolean(document.querySelector(".workspace.sidebar-open, [data-sidebar-open='true']"))`, { label: "手机侧栏已展开" });
  await cdp.eval(`window.__MOTION__.settle()`);
}

async function openThreadContextMenu(cdp) {
  const box = await locateTarget(cdp, {
    selectors: ["#sidebar-content .thread-row .thread-link", "#sidebar-content [data-thread-id]", "[data-thread-id]"],
  });
  if (!box) throw new Error("未找到侧栏会话行");
  await mouseMove(cdp, box);
  await sleep(20);
  await mouseClick(cdp, box, { button: "right" });
  await waitForMotionExpr(
    cdp,
    `Boolean(document.querySelector(".elves-menu-popup:not([hidden]), .thread-row-popup:not([hidden]), [role='menu']:not([hidden])"))`,
    { label: "侧栏会话右键菜单打开" },
  );
}

async function openSessionToolsMenu(cdp) {
  await clickFirst(cdp, { selectors: ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"] }, "会话菜单按钮");
  await waitForMotionExpr(
    cdp,
    `(() => {
      const nodes = document.querySelectorAll(".elves-menu-popup:not([hidden]) [role='menuitem'], .session-related-menu:not([hidden]) .session-related-menu-item, [role='menu']:not([hidden]) [role='menuitem']");
      return Array.from(nodes).some(el => {
        const st = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
      });
    })()`,
    { label: "会话菜单与可见菜单项就绪" },
  );
}

/**
 * 14 组端到端动效对拍场景：在旧版（6072e9be6）与新版上执行同一交互，
 * 通过 `document.getAnimations()` 暂停并按统一时间轴逐帧采样。
 */
export const MOTION_SCENARIOS = [
  {
    id: "dialog-open",
    domain: "overlays",
    label: "模态确认弹窗与遮罩弹入（删除会话确认）",
    trigger: "右键侧栏会话 → 点击「删除会话」弹出确认弹窗与遮罩（220ms Ease-Out）",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: true,
    scope: [".elves-dialog-backdrop", ".elves-dialog-popup", ".ui-modal-backdrop", ".ui-modal-dialog", ".ui-dialog", "dialog"],
    async setup(cdp) {
      await openThreadContextMenu(cdp);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(
        cdp,
        { selectors: [".elves-menu-popup [role='menuitem']", ".thread-row-popup .popup-option", "[role='menuitem']", ".popup-option"], text: "删除会话" },
        "删除会话菜单项",
      );
    },
  },
  {
    id: "dialog-close",
    domain: "overlays",
    label: "模态确认弹窗与遮罩弹出（点击取消关闭）",
    trigger: "删除确认弹窗展开态点击「取消」关闭（165ms Ease-In）",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: true,
    scope: [".elves-dialog-backdrop", ".elves-dialog-popup", ".ui-modal-backdrop", ".ui-modal-dialog", ".ui-dialog", "dialog"],
    async setup(cdp) {
      await openThreadContextMenu(cdp);
      await clickFirst(
        cdp,
        { selectors: [".elves-menu-popup [role='menuitem']", ".thread-row-popup .popup-option", "[role='menuitem']", ".popup-option"], text: "删除会话" },
        "删除会话菜单项",
      );
      await waitForMotionExpr(
        cdp,
        `Boolean(document.querySelector(".elves-dialog-popup, .ui-modal-dialog, dialog[open], [role='dialog'], [role='alertdialog']"))`,
        { label: "删除确认弹窗就绪" },
      );
      await sleep(280);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(
        cdp,
        {
          selectors: [".elves-dialog-popup button", "dialog[open] button", "[role='dialog'] button", "[role='alertdialog'] button"],
          text: "取消",
          exactText: true,
        },
        "取消按钮",
      );
    },
  },
  {
    id: "menu-close",
    domain: "overlays",
    label: "高效菜单 120ms 微缩放淡出（侧栏右键菜单 Esc 关闭）",
    trigger: "右键打开侧栏会话操作菜单后按 Esc 触发 120ms Ease-In 退场",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: false,
    pad: 24,
    scope: [".elves-menu-popup", ".thread-row-popup", ".ui-popup", "[role='menu']"],
    async setup(cdp) {
      await openThreadContextMenu(cdp);
      await sleep(60);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      await pressKey(cdp, "Escape");
      return null;
    },
  },
  {
    id: "lightbox-open",
    domain: "overlays",
    label: "图片全屏灯箱与遮罩淡入（image-preview-appear）",
    trigger: "点击会话正文图片缩略图弹出透明全屏灯箱（220ms Ease-Out）",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: true,
    scope: ["#image-preview-dialog", ".image-preview-dialog"],
    async setup(cdp) {
      await waitForMotionExpr(cdp, `Boolean(document.querySelector(".message-image, [data-role='message-image-thumb']"))`, { label: "会话图片缩略图就绪" });
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(cdp, { selectors: [".message-image", "[data-role='message-image-thumb']"] }, "会话图片缩略图");
    },
  },
  {
    id: "reader-panel-open",
    domain: "reader",
    label: "右侧阅读器面板展开推栏（PC）",
    trigger: "会话菜单点击「文件」展开右侧阅读面板（220ms Ease-Out）",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: true,
    scope: [".workspace-reader", "[data-workspace-reader='desktop']"],
    async setup(cdp) {
      await openSessionToolsMenu(cdp);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(cdp, { selectors: ["[role='menuitem']", ".session-related-menu-item"], text: "文件", exactText: true }, "会话菜单「文件」项");
    },
  },
  {
    id: "reader-panel-close",
    domain: "reader",
    label: "右侧阅读器面板收起推栏（PC）",
    trigger: "右侧阅读器展开态点击收起按钮（165ms Ease-In，验证无首帧归零跳变）",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: true,
    scope: [".workspace-reader", "[data-workspace-reader='desktop']"],
    async setup(cdp) {
      await openSessionToolsMenu(cdp);
      await clickFirst(cdp, { selectors: ["[role='menuitem']", ".session-related-menu-item"], text: "文件", exactText: true }, "会话菜单「文件」项");
      await waitForMotionExpr(cdp, `Boolean(document.querySelector(".workspace-reader:not([hidden])"))`, { label: "阅读器已展开" });
      await sleep(320);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(
        cdp,
        { selectors: [".workspace-reader .workspace-reader-toggle", ".workspace-reader button[aria-label*='隐藏']", ".workspace-reader-toggle"] },
        "收起阅读器按钮",
      );
    },
  },
  {
    id: "reader-tab-add",
    domain: "reader",
    label: "阅读器新增标签页入场（workspace-reader-tab-in + workspace-reader-view-in）",
    trigger: "面板已展开时通过会话菜单新增「变更」标签（160ms tab-in + 140ms view-in）",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: false,
    pad: 20,
    scope: [".workspace-reader-tab", ".workspace-reader-view", ".workspace-reader"],
    async setup(cdp) {
      await openSessionToolsMenu(cdp);
      await clickFirst(cdp, { selectors: ["[role='menuitem']", ".session-related-menu-item"], text: "文件", exactText: true }, "会话菜单「文件」项");
      await waitForMotionExpr(cdp, `Boolean(document.querySelector(".workspace-reader:not([hidden])"))`, { label: "阅读器展开" });
      await sleep(320);
      await cdp.eval(`window.__MOTION__.settle()`);
      await openSessionToolsMenu(cdp);
      await sleep(40);
    },
    async triggerAction(cdp) {
      return await clickFirst(
        cdp,
        { selectors: [".elves-menu-popup [role='menuitem']", ".session-related-menu .session-related-menu-item", "[role='menuitem']"], text: "变更" },
        "会话菜单「变更」项",
      );
    },
  },
  {
    id: "reader-tab-switch",
    domain: "reader",
    label: "阅读器切换标签内容淡入（workspace-reader-view-in）",
    trigger: "存在「文件」「变更」双标签时点击第 1 个标签切回（140ms ease-out）",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: false,
    pad: 16,
    scope: [".workspace-reader-view", ".workspace-reader"],
    async setup(cdp) {
      await openSessionToolsMenu(cdp);
      await clickFirst(cdp, { selectors: ["[role='menuitem']", ".session-related-menu-item"], text: "文件", exactText: true }, "会话菜单「文件」项");
      await waitForMotionExpr(cdp, `Boolean(document.querySelector(".workspace-reader:not([hidden])"))`, { label: "阅读器展开" });
      await sleep(300);
      await openSessionToolsMenu(cdp);
      await sleep(40);
      await clickFirst(
        cdp,
        { selectors: [".elves-menu-popup [role='menuitem']", ".session-related-menu .session-related-menu-item", "[role='menuitem']"], text: "变更" },
        "会话菜单「变更」项",
      );
      await waitForMotionExpr(cdp, `document.querySelectorAll(".workspace-reader-tab, [role='tab']").length >= 2`, { label: "双标签就绪" });
      await sleep(280);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(cdp, { selectors: [".workspace-reader-tab", "[role='tab']"] }, "切回首个标签");
    },
  },
  {
    id: "sidebar-search-open",
    domain: "shell",
    label: "侧栏搜索框原地展开（sidebar-search-in）",
    trigger: "点击侧栏顶部搜索图标，原位淡入微缩展开（220ms Ease-Out）",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: false,
    pad: 20,
    scope: ["[data-sidebar-search-control='true']", ".sidebar-search-wrap", ".sidebar-search", ".sidebar-action"],
    async setup(cdp) {
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(cdp, { selectors: ["#sidebar-search-toggle", "[data-sidebar-search-toggle='true']"] }, "侧栏搜索按钮");
    },
  },
  {
    id: "sidebar-search-close",
    domain: "shell",
    label: "侧栏搜索框收起与新建按钮淡入（sidebar-search-out + sidebar-new-chat-in）",
    trigger: "再次点击侧栏搜索图标关闭搜索框（165ms 退场 + 220ms 新建按钮入场）",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: false,
    pad: 20,
    scope: ["[data-sidebar-search-control='true']", "[data-sidebar-new-session='true']", ".sidebar-search-wrap", ".new-chat", ".sidebar-action"],
    async setup(cdp) {
      await clickFirst(cdp, { selectors: ["#sidebar-search-toggle", "[data-sidebar-search-toggle='true']"] }, "打开侧栏搜索");
      await sleep(280);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(cdp, { selectors: ["#sidebar-search-toggle", "[data-sidebar-search-toggle='true']"] }, "关闭侧栏搜索");
    },
  },
  {
    id: "mobile-sidebar-open",
    domain: "shell",
    label: "手机端侧栏抽屉与遮罩展开（390×844）",
    trigger: "手机端点击左上角汉堡按钮，抽屉右滑与遮罩淡入同步（220ms Ease-Out）",
    viewport: "mobile",
    startHash: "#thread=th-conv-rich",
    fullViewport: true,
    scope: [".sidebar", ".sidebar-backdrop", ".mobile-sidebar-drawer", ".mobile-sidebar-backdrop"],
    async setup(cdp) {
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(cdp, { selectors: ["#open-sidebar", "[data-action='toggle-sidebar']", "button[aria-label='打开侧边栏']"] }, "打开侧栏按钮");
    },
  },
  {
    id: "mobile-sidebar-close",
    domain: "shell",
    label: "手机端侧栏抽屉与遮罩收起（390×844）",
    trigger: "手机端点击遮罩右侧空白区域收起侧栏抽屉（165ms Ease-In）",
    viewport: "mobile",
    startHash: "#thread=th-conv-rich",
    fullViewport: true,
    scope: [".sidebar", ".sidebar-backdrop", ".mobile-sidebar-drawer", ".mobile-sidebar-backdrop"],
    async setup(cdp) {
      await openMobileSidebar(cdp);
      await sleep(280);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      const box = { x: 360, y: 420 };
      await mouseMove(cdp, box);
      await sleep(20);
      await mouseClick(cdp, box);
      return box;
    },
  },
  {
    id: "settings-mobile-enter",
    domain: "shell",
    label: "手机端设置页右侧滑入（related-session-enter）",
    trigger: "手机侧栏底栏点击「设置」，全屏设置页 220ms Ease-Out 滑入",
    viewport: "mobile",
    startHash: "#thread=th-conv-rich",
    fullViewport: true,
    scope: ["#settings-workspace", ".appearance-screen", "[data-settings-overlay]", "[data-slot='workspace-feature-stage']"],
    async setup(cdp) {
      await openMobileSidebar(cdp);
      await sleep(260);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(
        cdp,
        { selectors: [".mobile-sidebar-footer button", "[data-slot='mobile-bottom-nav'] button", "button[aria-label='设置']"], text: "设置" },
        "手机侧栏底栏「设置」按钮",
      );
    },
  },
  {
    id: "settings-mobile-exit",
    domain: "shell",
    label: "手机端设置页关闭滑出（related-session-exit）",
    trigger: "手机设置页点击右上角关闭「×」，165ms Ease-In 滑出并透出底层会话",
    viewport: "mobile",
    startHash: "#thread=th-conv-rich",
    fullViewport: true,
    scope: ["#settings-workspace", ".appearance-screen", "[data-settings-overlay]", "[data-slot='workspace-feature-stage']"],
    async setup(cdp) {
      await openMobileSidebar(cdp);
      await clickFirst(
        cdp,
        { selectors: [".mobile-sidebar-footer button", "[data-slot='mobile-bottom-nav'] button", "button[aria-label='设置']"], text: "设置" },
        "手机侧栏底栏「设置」按钮",
      );
      await waitForMotionExpr(
        cdp,
        `Boolean(document.querySelector("[data-testid='settings-close-button'], .appearance-close, .appearance-mobile-close, button[aria-label='关闭设置']"))`,
        { label: "手机设置页关闭按钮就绪" },
      );
      await sleep(300);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(
        cdp,
        { selectors: ["[data-testid='settings-close-button']", ".appearance-close", ".appearance-mobile-close", "button[aria-label='关闭设置']"] },
        "设置页关闭按钮",
      );
    },
  },
  {
    id: "settings-subpage-switch",
    domain: "shell",
    label: "设置页切换导航分类过渡（背景色 150ms）",
    trigger: "PC 设置页点击左侧「外观」导航项，校验与旧版一致的即时切页与导航项 150ms 过渡",
    viewport: "pc",
    startHash: "#thread=th-conv-rich",
    fullViewport: false,
    pad: 16,
    scope: [".appearance-nav-item", "[data-settings-nav]", "[data-testid='settings-nav']"],
    async setup(cdp) {
      await clickFirst(cdp, { selectors: ["[data-nav-route='settings']", "#main-nav-settings", "button[aria-label='设置']"] }, "主导航设置按钮");
      await waitForMotionExpr(cdp, `Boolean(document.querySelector("[data-testid='settings-page'], .appearance-screen"))`, { label: "设置页就绪" });
      await sleep(260);
      await cdp.eval(`window.__MOTION__.settle()`);
    },
    async triggerAction(cdp) {
      return await clickFirst(cdp, { selectors: ["[data-settings-nav='appearance']", ".appearance-nav-item", "button"], text: "外观" }, "设置导航「外观」");
    },
  },
  {
    id: "conversation-working",
    domain: "conversation",
    label: "会话运行中流光与思考灯泡微动效（working-shimmer + thinking-bulb）",
    trigger: "打开进行中会话 th-queued，采样一个完整流光/呼吸周期",
    viewport: "pc",
    startHash: "#thread=th-queued",
    includeExisting: true,
    infiniteSampleMs: 1800,
    fullViewport: false,
    pad: 24,
    scope: [".working-label", ".command-group", ".thinking-bulb-core", ".thinking-bulb-spark"],
    async setup(cdp) {
      await waitForMotionExpr(cdp, `Boolean(document.querySelector(".working-label, .command-group[data-running='true']"))`, {
        label: "进行中会话流光标签就绪",
      });
      await sleep(120);
    },
    async triggerAction() {
      return null;
    },
  },
];
