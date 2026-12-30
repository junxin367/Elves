// E29：围栏代码块单块「换行」按钮交互与流式非吸收收缩检查（阶段 3.6 / OPT-047）：
// 覆盖四条路径：
// 1. 会话正文顶层围栏代码块（含 text / md / mermaid，验证换行按钮紧邻复制左侧、单块隔离与原样复制）；
// 2. 会话正文列表与引用内嵌套围栏代码块（HtmlBlockView 事件委托，验证单块隔离与原样复制）；
// 3. Markdown 文件预览（普通 .md 与 >32 KB 触发 WorkerDocument 的大 .md 文件）；
// 4. 流式运行态开启再关闭折行变矮时，底部不得垫出 > 2px 的 --messages-shrink-buffer 空白。

import path from "node:path";
import { fileURLToPath } from "node:url";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { flushPendingBrowserUserDataDirs } from "../../harness-browser-launcher.mjs";
import { makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  patchThreadBackend,
  playPreparedRecording,
  prepareRecording,
  resolveFixturePath,
  switchThreadInApp,
} from "../replay.mjs";
import { finishExperienceScenarioCli, loadExperienceScenarioCliContext } from "./e21.mjs";

const THREAD_ID = "th-conv-rich";
const SMALL_MD_PATH = "docs/small-wrap.md";
const LARGE_MD_PATH = "docs/large-wrap.md";

export const E29_DEFAULT_LIMITS = Object.freeze({
  "E29.missingWrapButtons": 0,
  "E29.wrapIsolationFailures": 0,
  "E29.copyMismatches": 0,
  "E29.shrinkBlankPx": 2,
});

const LONG_CODE_TOP_1 =
  "  const topBlockOne = " + Array.from({ length: 18 }, (_, i) => `segment_${i}_long_unbroken_token`).join("_") + ";\n    return topBlockOne;";
const LONG_CODE_TOP_2 = "# Second Block Heading " + Array.from({ length: 16 }, (_, i) => `markdown_clause_${i}`).join(" ") + "\n\n  indented line stays intact";
const LONG_CODE_NESTED_1 =
  "  const nestedListCode = " + Array.from({ length: 18 }, (_, i) => `list_item_token_${i}`).join("_") + ";\n  console.log(nestedListCode);";
const LONG_CODE_NESTED_2 = "  quote nested line " + Array.from({ length: 16 }, (_, i) => `quote_segment_${i}`).join(" ") + "\n    second line";
const LONG_CODE_SMALL_MD_1 = "  small md fence one " + Array.from({ length: 18 }, (_, i) => `small_doc_part_${i}`).join("_") + "\n    preserved_indent = true";
const LONG_CODE_SMALL_MD_2 = "  small md fence two " + Array.from({ length: 16 }, (_, i) => `small_peer_${i}`).join("_");
const LONG_CODE_LARGE_MD_1 =
  "  large worker md fence one " + Array.from({ length: 18 }, (_, i) => `worker_doc_token_${i}`).join("_") + "\n    keep_newline_and_indent";
const LONG_CODE_LARGE_MD_2 = "  large worker md fence two " + Array.from({ length: 16 }, (_, i) => `worker_peer_${i}`).join("_");
const LONG_CODE_STREAM =
  "  stream live fence " + Array.from({ length: 36 }, (_, i) => `stream_wrap_shrink_token_${i}`).join("_") + "\n    tail_line_for_shrink_check";

function buildSessionConversationMarkdown() {
  return [
    "以下用于验证会话正文顶层与嵌套围栏代码块单块换行交互：",
    "",
    "```text",
    LONG_CODE_TOP_1,
    "```",
    "",
    "```md",
    LONG_CODE_TOP_2,
    "```",
    "",
    "```mermaid",
    "graph TD",
    "  A[Start] --> B[End]",
    "```",
    "",
    "- 列表内嵌套围栏代码块：",
    "",
    "  ```ts",
    ...LONG_CODE_NESTED_1.split("\n").map(line => `  ${line}`),
    "  ```",
    "",
    "> 引用内嵌套围栏代码块：",
    ">",
    "> ```text",
    ...LONG_CODE_NESTED_2.split("\n").map(line => `> ${line}`),
    "> ```",
    "",
    `另请查阅普通文档 [${SMALL_MD_PATH}](${SMALL_MD_PATH}) 与大文档 [${LARGE_MD_PATH}](${LARGE_MD_PATH})。`,
  ].join("\n");
}

function buildSmallMarkdownDoc() {
  return ["# 普通 Markdown 文档围栏换行验证", "", "```text", LONG_CODE_SMALL_MD_1, "```", "", "```md", LONG_CODE_SMALL_MD_2, "```"].join("\n");
}

function buildLargeMarkdownDoc() {
  const sections = [
    "# 超 32KB 大 Markdown 文档（WorkerDocument）围栏换行验证",
    "",
    "```text",
    LONG_CODE_LARGE_MD_1,
    "```",
    "",
    "```md",
    LONG_CODE_LARGE_MD_2,
    "```",
    "",
  ];
  let idx = 1;
  while (sections.join("\n").length < 38 * 1024) {
    sections.push(
      `## 章节 ${idx}`,
      "",
      `这是用于使文档体积超过 32KB 阈值触发 WorkerDocument 分页渲染的填充段落 #${idx}，确保大文件预览同样支持单块围栏换行交互。`,
      "",
    );
    idx += 1;
  }
  return sections.join("\n");
}

async function installClipboardSpy(cdp) {
  await cdp.eval(`(() => {
    window.__e29Clipboard = [];
    const recordPlain = text => {
      window.__e29Clipboard.push(String(text ?? ""));
    };
    const fakeClipboard = {
      async write(items) {
        for (const item of items || []) {
          if (item?.types?.includes("text/plain")) {
            const blob = await item.getType("text/plain");
            recordPlain(await blob.text());
          }
        }
      },
      async writeText(text) {
        recordPlain(text);
      },
    };
    try {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: fakeClipboard });
    } catch {
      Object.defineProperty(Navigator.prototype, "clipboard", { configurable: true, value: fakeClipboard });
    }
    return 1;
  })()`);
}

async function auditCodeBlockPairInScope(
  cdp,
  { scopeExpr, blockSelector, expectedFirstCode, expectedSecondCode = null, expectNoMermaidWrap = false, filterNested = null },
) {
  return cdp.eval(`(async () => {
    const scope = ${scopeExpr};
    if (!scope) return { found: 0, missingWrap: 0, isolationFailures: 0, copyMismatches: 0, mermaidWrapLeak: 0 };
    const allBlocks = [...scope.querySelectorAll(${JSON.stringify(blockSelector)})].filter(el => window.__ux.visible(el));
    const nonMermaid = [];
    let mermaidWrapLeak = 0;
    for (const block of allBlocks) {
      if (block.classList.contains("mermaid-block")) {
        if (block.querySelector(":scope > .code-header button.code-wrap-toggle")) mermaidWrapLeak += 1;
        continue;
      }
      const isNested = Boolean(block.closest("li, blockquote"));
      if (${JSON.stringify(filterNested)} === true && !isNested) continue;
      if (${JSON.stringify(filterNested)} === false && isNested) continue;
      nonMermaid.push(block);
    }
    if (nonMermaid.length < 2) {
      return { found: nonMermaid.length, missingWrap: 0, isolationFailures: 0, copyMismatches: 0, mermaidWrapLeak };
    }

    const first = nonMermaid[0];
    const second = nonMermaid[1];
    const readButtons = block => {
      const header = block.querySelector(":scope > .code-header");
      const wrapBtn = header?.querySelector("button.code-wrap-toggle") ?? null;
      const copyBtn = header?.querySelector("button.copy-code") ?? null;
      const leftOfCopy = Boolean(wrapBtn && copyBtn && wrapBtn.nextElementSibling === copyBtn);
      return { wrapBtn, copyBtn, leftOfCopy };
    };
    const b1 = readButtons(first);
    const b2 = readButtons(second);
    let missingWrap = 0;
    if (!b1.wrapBtn || !b1.leftOfCopy) missingWrap += 1;
    if (!b2.wrapBtn || !b2.leftOfCopy) missingWrap += 1;
    if (${JSON.stringify(expectNoMermaidWrap)} && mermaidWrapLeak > 0) missingWrap += mermaidWrapLeak;
    if (missingWrap > 0) {
      return { found: nonMermaid.length, missingWrap, isolationFailures: 0, copyMismatches: 0, mermaidWrapLeak };
    }

    let isolationFailures = 0;
    let copyMismatches = 0;
    const pre1 = first.querySelector("pre");
    const pre2 = second.querySelector("pre");
    if (!pre1 || !pre2) {
      return { found: 0, missingWrap, isolationFailures: 1, copyMismatches: 0, mermaidWrapLeak };
    }

    const verifySingleBlock = async (target, peer, targetBtns, peerBtns, targetPre, peerPre, expectedCode) => {
      // 1) 关闭态复制
      if (expectedCode != null) {
        window.__e29Clipboard.length = 0;
        targetBtns.copyBtn.click();
        await new Promise(r => setTimeout(r, 40));
        const copiedOff = window.__e29Clipboard.at(-1) ?? "";
        if (copiedOff !== expectedCode) copyMismatches += 1;
      }

      // 2) 开启当前块换行：仅当前块切换 aria-pressed=true 与 white-space: pre-wrap，不污染相邻块
      targetBtns.wrapBtn.click();
      await new Promise(r => setTimeout(r, 40));
      const wsOn = getComputedStyle(targetPre).whiteSpace;
      const wsPeer = getComputedStyle(peerPre).whiteSpace;
      if (
        targetBtns.wrapBtn.getAttribute("aria-pressed") !== "true" ||
        !target.classList.contains("is-wrapped") ||
        wsOn !== "pre-wrap" ||
        peerBtns.wrapBtn.getAttribute("aria-pressed") !== "false" ||
        peer.classList.contains("is-wrapped") ||
        wsPeer === "pre-wrap"
      ) {
        isolationFailures += 1;
      }

      // 3) 开启态复制：原文、缩进和原始换行完全不变
      if (expectedCode != null) {
        window.__e29Clipboard.length = 0;
        targetBtns.copyBtn.click();
        await new Promise(r => setTimeout(r, 40));
        const copiedOn = window.__e29Clipboard.at(-1) ?? "";
        if (copiedOn !== expectedCode) copyMismatches += 1;
      }

      // 4) 关闭当前块换行恢复原态
      targetBtns.wrapBtn.click();
      await new Promise(r => setTimeout(r, 40));
      if (targetBtns.wrapBtn.getAttribute("aria-pressed") !== "false" || target.classList.contains("is-wrapped")) {
        isolationFailures += 1;
      }
    };

    await verifySingleBlock(first, second, b1, b2, pre1, pre2, ${JSON.stringify(expectedFirstCode)});
    // 验收修复（C-P7）：传入第二块预期原文时（如 blockquote 引用嵌套块），同样执行点击切换与原样复制核验
    if (${JSON.stringify(expectedSecondCode)} != null) {
      await verifySingleBlock(second, first, b2, b1, pre2, pre1, ${JSON.stringify(expectedSecondCode)});
    }

    return { found: nonMermaid.length, missingWrap, isolationFailures, copyMismatches, mermaidWrapLeak };
  })()`);
}

async function openFileLinkByPath(cdp, filePath) {
  const point = await cdp.eval(`(() => {
    const s = window.__ux.scroller();
    const links = [...(s?.querySelectorAll('a.local-file-reference[data-local-file-path], a.message-file-reference[data-local-file-path]') || [])];
    const target = links.find(a => a.getAttribute("data-local-file-path") === ${JSON.stringify(filePath)});
    if (!target) return null;
    target.scrollIntoView({ block: "center" });
    const r = target.getBoundingClientRect();
    return { x: r.left + Math.min(12, Math.max(2, r.width / 2)), y: r.top + r.height / 2 };
  })()`);
  if (!point) return false;
  await sleep(60);
  const freshPoint = await cdp.eval(`(() => {
    const s = window.__ux.scroller();
    const links = [...(s?.querySelectorAll('a.local-file-reference[data-local-file-path], a.message-file-reference[data-local-file-path]') || [])];
    const target = links.find(a => a.getAttribute("data-local-file-path") === ${JSON.stringify(filePath)});
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.left + Math.min(12, Math.max(2, r.width / 2)), y: r.top + r.height / 2 };
  })()`);
  if (!freshPoint) return false;
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", {
      type,
      x: freshPoint.x,
      y: freshPoint.y,
      button: type === "mouseMoved" ? "none" : "left",
      clickCount: type === "mouseMoved" ? 0 : 1,
    });
  }
  return true;
}

export async function runE29({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {}, selectorOverride } = {}) {
  const blockSelector = selectorOverride || ".code-block";
  const smallDoc = buildSmallMarkdownDoc();
  const largeDoc = buildLargeMarkdownDoc();
  const sessionMd = buildSessionConversationMarkdown();

  const dupCodeMd = ["同 item.id 跨轮折行隔离检查：", "", "```text", LONG_CODE_TOP_1, "```"].join("\n");

  const baseHistory = [
    ...buildHistory(24),
    {
      id: "turn-e29-dup-1",
      status: "completed",
      items: [
        { id: "e29-dup-u-1", type: "userMessage", text: "跨轮同 item.id 隔离验证 1" },
        { id: "agy-msg-2", type: "agentMessage", status: "completed", phase: "final_answer", text: dupCodeMd },
      ],
    },
    {
      id: "turn-e29-dup-2",
      status: "completed",
      items: [
        { id: "e29-dup-u-2", type: "userMessage", text: "跨轮同 item.id 隔离验证 2" },
        { id: "agy-msg-2", type: "agentMessage", status: "completed", phase: "final_answer", text: dupCodeMd },
      ],
    },
    {
      id: "turn-e29-history",
      status: "completed",
      items: [
        { id: "e29-u-1", type: "userMessage", text: "检查围栏代码块单块换行与复制" },
        {
          id: "e29-a-1",
          type: "agentMessage",
          status: "completed",
          phase: "final_answer",
          text: sessionMd,
        },
      ],
    },
  ];

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory, "th-tools": buildHistory(4, { prefix: "e29tools" }) },
    startThread: THREAD_ID,
    mobile: false,
    desktop: true,
    width: 1440,
    height: 1000,
    cpu: 1,
    patchState: base => ({
      ...patchThreadBackend(THREAD_ID, "antigravity")(base),
      approvalMode: "none",
      workspaceFiles: {
        ...base.workspaceFiles,
        [SMALL_MD_PATH]: smallDoc,
        [LARGE_MD_PATH]: largeDoc,
      },
    }),
  });

  try {
    const { mock, cdp } = app;
    await installClipboardSpy(cdp);
    // 验收修复（C-P9）：首处等待改用 blockSelector 且吞掉超时，由下方 reasons 精确归入 unmeasured 而不是抛异常
    await waitForPageCondition(cdp, `Boolean(window.__ux?.scroller?.()?.querySelector('[data-row-id="e29-a-1"] ' + ${JSON.stringify(blockSelector)}))`, {
      timeoutMs: 10000,
      intervalMs: 25,
    }).catch(() => {});
    await sleep(150);

    // 1) 会话顶层代码块（text / md / mermaid）
    const topAudit = await auditCodeBlockPairInScope(cdp, {
      scopeExpr: `window.__ux.scroller().querySelector('[data-row-id="e29-a-1"]')`,
      blockSelector,
      expectedFirstCode: LONG_CODE_TOP_1,
      expectNoMermaidWrap: true,
      filterNested: false,
    });

    // 2) 会话列表/引用嵌套代码块（HtmlBlockView 委托：同时验证列表第 1 块与 blockquote 第 2 块）
    const nestedAudit = await auditCodeBlockPairInScope(cdp, {
      scopeExpr: `window.__ux.scroller().querySelector('[data-row-id="e29-a-1"]')`,
      blockSelector,
      expectedFirstCode: LONG_CODE_NESTED_1,
      expectedSecondCode: LONG_CODE_NESTED_2,
      expectNoMermaidWrap: false,
      filterNested: true,
    });

    // 2.4) B1 + Carbon #4：同会话不同 turnId 复用相同 item.id（agy-msg-2）的折行隔离检查：
    //      分离“节点定位就绪（ready）”与“点击后业务隔离断言（initialIsolationFailures）”，防止当场串台误判为 exit=2（没测到）。
    const dupTurnSetup = await cdp.eval(`(async () => {
      const s = window.__ux.scroller();
      if (!s) return { ready: false, initialIsolationFailures: 0 };
      const row2 = s.querySelector('[data-turn-id="turn-e29-dup-2"][data-row-id="agy-msg-2"]');
      const row1 = s.querySelector('[data-turn-id="turn-e29-dup-1"][data-row-id="agy-msg-2"]');
      if (!row1 || !row2) return { ready: false, initialIsolationFailures: 0 };
      const blk1 = row1.querySelector(${JSON.stringify(blockSelector)});
      const blk2 = row2.querySelector(${JSON.stringify(blockSelector)});
      const btn1 = blk1?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
      const btn2 = blk2?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
      if (!blk1 || !blk2 || !btn1 || !btn2) return { ready: false, initialIsolationFailures: 0 };
      if (blk1.classList.contains("is-wrapped")) btn1.click();
      if (!blk2.classList.contains("is-wrapped")) btn2.click();
      await new Promise(r => setTimeout(r, 120));
      let initialIsolationFailures = 0;
      if (!blk2.classList.contains("is-wrapped") || btn2.getAttribute("aria-pressed") !== "true") initialIsolationFailures += 1;
      if (blk1.classList.contains("is-wrapped") || btn1.getAttribute("aria-pressed") === "true") initialIsolationFailures += 1;
      return { ready: true, initialIsolationFailures };
    })()`);
    let dupTurnIsolationAudit = {
      ready: Boolean(dupTurnSetup?.ready),
      isolationFailures: dupTurnSetup?.initialIsolationFailures ?? 0,
    };

    // 2.5) R36-2 + B1 + Neon P1 + Carbon #4：
    //      ① 先在 e29-a-1 同时开启顶层与嵌套代码块「换行」；
    //      ② 先切到另一会话（th-tools，递增 selectionEpoch）再切回主会话，核对热切保持；
    //      ③ 再在 selectionEpoch 已递增状态下滚到顶部，强制确认 e29-a-1、turn-e29-dup-1、turn-e29-dup-2 三行全部脱离虚拟列表 DOM 后滚回底部重挂，
    //         同时验证：顶层与嵌套（HtmlBlockView）在 selectionEpoch 自增后重挂仍保持 is-wrapped 且行高差 <= 1px，且 dup-1 未与 dup-2 发生 LRU 撞键串台。
    const beforeUnmount = await cdp.eval(`(async () => {
      const s = window.__ux.scroller();
      const row = s?.querySelector('[data-row-id="e29-a-1"]');
      if (!s || !row) return { ready: false };
      const allBlocks = [...row.querySelectorAll(${JSON.stringify(blockSelector)})].filter(
        el => !el.classList.contains("mermaid-block") && window.__ux.visible(el),
      );
      const topBlock = allBlocks.find(el => !el.closest("li, blockquote")) ?? null;
      const nestedBlock = allBlocks.find(el => Boolean(el.closest("li, blockquote"))) ?? null;
      const topBtn = topBlock?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
      const nestedBtn = nestedBlock?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
      if (!topBlock || !nestedBlock || !topBtn || !nestedBtn) return { ready: false };
      if (!topBlock.classList.contains("is-wrapped")) topBtn.click();
      if (!nestedBlock.classList.contains("is-wrapped")) nestedBtn.click();
      await new Promise(r => setTimeout(r, 120));
      return {
        ready:
          topBlock.classList.contains("is-wrapped") &&
          topBtn.getAttribute("aria-pressed") === "true" &&
          nestedBlock.classList.contains("is-wrapped") &&
          nestedBtn.getAttribute("aria-pressed") === "true",
        rowHeightBefore: +row.getBoundingClientRect().height.toFixed(1),
        topHeightBefore: +topBlock.getBoundingClientRect().height.toFixed(1),
        nestedHeightBefore: +nestedBlock.getBoundingClientRect().height.toFixed(1),
      };
    })()`);

    let switchPersistAudit = {
      ready: Boolean(beforeUnmount?.ready),
      switched: false,
      persistenceFailures: 0,
      rowHeightDiffPx: 999,
      topHeightDiffPx: 999,
      nestedHeightDiffPx: 999,
    };
    if (beforeUnmount?.ready) {
      await switchThreadInApp(cdp, "th-tools", 180);
      await switchThreadInApp(cdp, THREAD_ID, 220);
      const returnedReady = await waitForPageCondition(
        cdp,
        `Boolean(window.__ux?.scroller?.()?.querySelector('[data-row-id="e29-a-1"] ' + ${JSON.stringify(blockSelector)}))`,
        { timeoutMs: 8000, intervalMs: 30 },
      )
        .then(() => true)
        .catch(() => false);
      await sleep(150);
      const afterSwitch = returnedReady
        ? await cdp.eval(`(() => {
            const s = window.__ux.scroller();
            const row = s?.querySelector('[data-row-id="e29-a-1"]');
            if (!s || !row) return null;
            const allBlocks = [...row.querySelectorAll(${JSON.stringify(blockSelector)})].filter(
              el => !el.classList.contains("mermaid-block") && window.__ux.visible(el),
            );
            const topBlock = allBlocks.find(el => !el.closest("li, blockquote")) ?? null;
            const nestedBlock = allBlocks.find(el => Boolean(el.closest("li, blockquote"))) ?? null;
            const topBtn = topBlock?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
            const nestedBtn = nestedBlock?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
            if (!topBlock || !nestedBlock || !topBtn || !nestedBtn) return null;
            return {
              topWrapped: topBlock.classList.contains("is-wrapped") && topBtn.getAttribute("aria-pressed") === "true",
              nestedWrapped: nestedBlock.classList.contains("is-wrapped") && nestedBtn.getAttribute("aria-pressed") === "true",
              rowHeightAfter: +row.getBoundingClientRect().height.toFixed(1),
              topHeightAfter: +topBlock.getBoundingClientRect().height.toFixed(1),
              nestedHeightAfter: +nestedBlock.getBoundingClientRect().height.toFixed(1),
            };
          })()`)
        : null;
      if (returnedReady && afterSwitch) {
        const rowHeightDiffPx = round1(Math.abs(afterSwitch.rowHeightAfter - beforeUnmount.rowHeightBefore));
        const topHeightDiffPx = round1(Math.abs(afterSwitch.topHeightAfter - beforeUnmount.topHeightBefore));
        const nestedHeightDiffPx = round1(Math.abs(afterSwitch.nestedHeightAfter - beforeUnmount.nestedHeightBefore));
        let persistenceFailures = 0;
        if (!afterSwitch.topWrapped) persistenceFailures += 1;
        if (!afterSwitch.nestedWrapped) persistenceFailures += 1;
        if (rowHeightDiffPx > 1 || topHeightDiffPx > 1 || nestedHeightDiffPx > 1) persistenceFailures += 1;
        switchPersistAudit = {
          ready: true,
          switched: true,
          persistenceFailures,
          rowHeightDiffPx,
          topHeightDiffPx,
          nestedHeightDiffPx,
        };
      }
    }

    let unmountPersistAudit = {
      ready: Boolean(beforeUnmount?.ready),
      unmounted: false,
      remounted: false,
      persistenceFailures: 0,
      rowHeightDiffPx: 999,
      topHeightDiffPx: 999,
      nestedHeightDiffPx: 999,
    };
    if (beforeUnmount?.ready && switchPersistAudit.switched) {
      // 先通过真实滚轮手势退出 autoFollow，再滚至顶部确认 e29-a-1、turn-e29-dup-1、turn-e29-dup-2 三行全部脱离 DOM（Neon P1 + Carbon #4）
      const scrollerBox = await cdp.eval(`(() => {
        const s = window.__ux.scroller();
        if (!s) return null;
        const r = s.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      if (scrollerBox) {
        // 先大步上滚越过 dup-1/dup-2 避免虚拟列表锚点钉住 turn-e29-dup-1，再置顶并补发顶部滚轮刷新锚点使三行全部脱离 DOM
        for (let step = 0; step < 3; step += 1) {
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: scrollerBox.x,
            y: scrollerBox.y,
            deltaX: 0,
            deltaY: -4000,
          });
          await sleep(40);
        }
        await sleep(80);
        for (let tries = 0; tries < 5; tries += 1) {
          await cdp.eval(`(() => {
            const s = window.__ux.scroller();
            if (!s) return 0;
            s.scrollTop = 0;
            s.dispatchEvent(new Event("scroll"));
            return 1;
          })()`);
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: scrollerBox.x,
            y: scrollerBox.y,
            deltaX: 0,
            deltaY: -200,
          });
          await sleep(100);
          const atTop = await cdp.eval(`(() => {
            const s = window.__ux.scroller();
            if (!s) return false;
            return (
              s.scrollTop <= 2 &&
              !s.querySelector('[data-row-id="e29-a-1"]') &&
              !s.querySelector('[data-turn-id="turn-e29-dup-1"][data-row-id="agy-msg-2"]') &&
              !s.querySelector('[data-turn-id="turn-e29-dup-2"][data-row-id="agy-msg-2"]')
            );
          })()`);
          if (atTop) break;
        }
      }
      const unmounted = await waitForPageCondition(
        cdp,
        `(() => {
          const s = window.__ux?.scroller?.();
          if (!s) return false;
          return (
            !s.querySelector('[data-row-id="e29-a-1"]') &&
            !s.querySelector('[data-turn-id="turn-e29-dup-1"][data-row-id="agy-msg-2"]') &&
            !s.querySelector('[data-turn-id="turn-e29-dup-2"][data-row-id="agy-msg-2"]')
          );
        })()`,
        { timeoutMs: 6000, intervalMs: 30 },
      )
        .then(() => true)
        .catch(() => false);
      await sleep(120);

      // 滚回底部触发虚拟列表重新挂载 e29-a-1 及 dup-1/dup-2
      await cdp.eval(`(() => {
        const btn = document.querySelector(".scroll-to-bottom");
        if (btn instanceof HTMLElement && window.__ux.visible(btn)) {
          btn.click();
          return 1;
        }
        const s = window.__ux.scroller();
        if (!s) return 0;
        s.scrollTop = s.scrollHeight;
        s.dispatchEvent(new Event("scroll"));
        return 1;
      })()`);
      const remounted = await waitForPageCondition(
        cdp,
        `(() => {
          const s = window.__ux?.scroller?.();
          if (!s) return false;
          return Boolean(
            s.querySelector('[data-row-id="e29-a-1"] ' + ${JSON.stringify(blockSelector)}) &&
            s.querySelector('[data-turn-id="turn-e29-dup-1"][data-row-id="agy-msg-2"] ' + ${JSON.stringify(blockSelector)}) &&
            s.querySelector('[data-turn-id="turn-e29-dup-2"][data-row-id="agy-msg-2"] ' + ${JSON.stringify(blockSelector)})
          );
        })()`,
        { timeoutMs: 6000, intervalMs: 30 },
      )
        .then(() => true)
        .catch(() => false);
      await sleep(180);

      const afterRemount = remounted
        ? await cdp.eval(`(async () => {
            const s = window.__ux.scroller();
            const row = s?.querySelector('[data-row-id="e29-a-1"]');
            if (!s || !row) return null;
            const allBlocks = [...row.querySelectorAll(${JSON.stringify(blockSelector)})].filter(
              el => !el.classList.contains("mermaid-block") && window.__ux.visible(el),
            );
            const topBlock = allBlocks.find(el => !el.closest("li, blockquote")) ?? null;
            const nestedBlock = allBlocks.find(el => Boolean(el.closest("li, blockquote"))) ?? null;
            const topBtn = topBlock?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
            const nestedBtn = nestedBlock?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
            if (!topBlock || !nestedBlock || !topBtn || !nestedBtn) return null;
            const topWrapped = topBlock.classList.contains("is-wrapped") && topBtn.getAttribute("aria-pressed") === "true";
            const nestedWrapped = nestedBlock.classList.contains("is-wrapped") && nestedBtn.getAttribute("aria-pressed") === "true";
            const rowHeightAfter = +row.getBoundingClientRect().height.toFixed(1);
            const topHeightAfter = +topBlock.getBoundingClientRect().height.toFixed(1);
            const nestedHeightAfter = +nestedBlock.getBoundingClientRect().height.toFixed(1);
            // B1 + Neon P1：检查三行全部卸载重挂后的同 item.id 跨轮代码块隔离（dup-2 仍折行且 dup-1 未被污染）
            const dupRow1 = s.querySelector('[data-turn-id="turn-e29-dup-1"][data-row-id="agy-msg-2"]');
            const dupRow2 = s.querySelector('[data-turn-id="turn-e29-dup-2"][data-row-id="agy-msg-2"]');
            const dupBlk1 = dupRow1?.querySelector(${JSON.stringify(blockSelector)}) ?? null;
            const dupBlk2 = dupRow2?.querySelector(${JSON.stringify(blockSelector)}) ?? null;
            const dupBtn1 = dupBlk1?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
            const dupBtn2 = dupBlk2?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
            let dupIsolationFailures = 0;
            const dupReady = Boolean(dupBlk1 && dupBlk2 && dupBtn1 && dupBtn2);
            if (dupReady) {
              if (!dupBlk2.classList.contains("is-wrapped") || dupBtn2.getAttribute("aria-pressed") !== "true") dupIsolationFailures += 1;
              if (dupBlk1.classList.contains("is-wrapped") || dupBtn1.getAttribute("aria-pressed") === "true") dupIsolationFailures += 1;
              if (dupBlk2.classList.contains("is-wrapped")) dupBtn2.click();
              if (dupBlk1.classList.contains("is-wrapped")) dupBtn1.click();
            }
            if (topBlock.classList.contains("is-wrapped")) topBtn.click();
            if (nestedBlock.classList.contains("is-wrapped")) nestedBtn.click();
            await new Promise(r => setTimeout(r, 80));
            return { topWrapped, nestedWrapped, rowHeightAfter, topHeightAfter, nestedHeightAfter, dupReady, dupIsolationFailures };
          })()`)
        : null;

      if (unmounted && remounted && afterRemount) {
        dupTurnIsolationAudit = {
          ready: Boolean(dupTurnSetup?.ready && afterRemount.dupReady),
          isolationFailures: (dupTurnSetup?.initialIsolationFailures ?? 0) + afterRemount.dupIsolationFailures,
        };
        const rowHeightDiffPx = round1(Math.abs(afterRemount.rowHeightAfter - beforeUnmount.rowHeightBefore));
        const topHeightDiffPx = round1(Math.abs(afterRemount.topHeightAfter - beforeUnmount.topHeightBefore));
        const nestedHeightDiffPx = round1(Math.abs(afterRemount.nestedHeightAfter - beforeUnmount.nestedHeightBefore));
        let persistenceFailures = 0;
        if (!afterRemount.topWrapped) persistenceFailures += 1;
        if (!afterRemount.nestedWrapped) persistenceFailures += 1;
        if (rowHeightDiffPx > 1 || topHeightDiffPx > 1 || nestedHeightDiffPx > 1) persistenceFailures += 1;
        unmountPersistAudit = {
          ready: true,
          unmounted,
          remounted,
          persistenceFailures,
          rowHeightDiffPx,
          topHeightDiffPx,
          nestedHeightDiffPx,
        };
      } else {
        unmountPersistAudit = { ...unmountPersistAudit, unmounted, remounted };
      }
    }

    // 3) 普通 Markdown 文件预览
    const visibleReaderMdExpr = `[...document.querySelectorAll(".workspace-reader .session-files-markdown")].find(el => window.__ux.visible(el))`;
    let smallMdAudit = { found: 0, missingWrap: 0, isolationFailures: 0, copyMismatches: 0 };
    if (await openFileLinkByPath(cdp, SMALL_MD_PATH)) {
      await waitForPageCondition(cdp, `Boolean((${visibleReaderMdExpr}) && ((${visibleReaderMdExpr}).textContent || "").includes("small_doc_part_0"))`, {
        timeoutMs: 8000,
        intervalMs: 30,
      }).catch(() => {});
      await sleep(250);
      smallMdAudit = await auditCodeBlockPairInScope(cdp, {
        scopeExpr: visibleReaderMdExpr,
        blockSelector,
        expectedFirstCode: LONG_CODE_SMALL_MD_1,
      });
    }

    // 4) >32 KB 大 Markdown 文件预览（WorkerDocument）
    let largeMdAudit = { found: 0, missingWrap: 0, isolationFailures: 0, copyMismatches: 0 };
    if (await openFileLinkByPath(cdp, LARGE_MD_PATH)) {
      await waitForPageCondition(cdp, `Boolean((${visibleReaderMdExpr}) && ((${visibleReaderMdExpr}).textContent || "").includes("worker_doc_token_0"))`, {
        timeoutMs: 10000,
        intervalMs: 30,
      }).catch(() => {});
      await sleep(300);
      largeMdAudit = await auditCodeBlockPairInScope(cdp, {
        scopeExpr: visibleReaderMdExpr,
        blockSelector,
        expectedFirstCode: LONG_CODE_LARGE_MD_1,
      });
    }

    // 关闭右侧面板，回到主会话测试流式运行态关闭折行不垫出收缩缓冲空白
    await cdp.eval(`(() => {
      for (let i = 0; i < 4; i += 1) {
        const closeBtn = [...document.querySelectorAll('.workspace-reader button')].find(x => /^关闭(?!查找)/.test(x.getAttribute('aria-label') ?? '') && x.checkVisibility());
        if (!closeBtn) break;
        closeBtn.click();
      }
      return 1;
    })()`);
    await sleep(350);

    // 5) 流式运行态下：通过真实录制（agy-plain）经 derive.mjs::expandWithRecordedCadence（includeEnd: false）保持真实流式运行中，
    //    禁止在 scenarios/ 手写推送事件（验收修复 C-P2 / Q-#2）；开折行变高 -> 关折行变矮，核对 --messages-shrink-buffer 与底部多出空白 <= 2px
    const liveText = ["流式代码块换行非吸收收缩检查：", "", "```text", LONG_CODE_STREAM, "```", "", "尾段用于标定当前流式消息底边。"].join("\n");
    const rawAgy = loadRecording(resolveFixturePath(fixturesDir, "agy-plain"));
    const liveTurn = { id: "live-e29-stream", status: "inProgress", items: [] };
    const preparedLive = prepareRecording(rawAgy, {
      threadId: THREAD_ID,
      turn: liveTurn,
      historyIds: baseHistory.map(t => t.id),
      noThought: true,
      loopText: liveText,
      includeEnd: false,
    });
    const liveItemId = preparedLive.ids.at(-1);
    await playPreparedRecording({
      prepared: preparedLive,
      mock,
      cdp,
      threadId: THREAD_ID,
      turn: liveTurn,
      baseHistory,
      speed: 4,
      speedScope: "all-before-end",
      skipPageOffset: true,
    });

    await waitForPageCondition(
      cdp,
      `Boolean(window.__ux?.scroller?.()?.querySelector('[data-row-id="${liveItemId}"] ' + ${JSON.stringify(blockSelector)}) && (window.__ux?.scroller?.()?.querySelector('[data-row-id="${liveItemId}"]')?.textContent || "").includes("尾段用于标定"))`,
      { timeoutMs: 8000, intervalMs: 30 },
    ).catch(() => {});
    await sleep(250);

    const streamShrinkAudit = await cdp.eval(`(async () => {
      const s = window.__ux.scroller();
      const row = s?.querySelector('[data-row-id="${liveItemId}"]');
      const block = row?.querySelector(${JSON.stringify(blockSelector)});
      if (!s || !row || !block) return { found: false, missingWrap: 0, shrinkBlankPx: 0, grewPx: 0, shrankPx: 0 };
      const wrapBtn = block.querySelector(":scope > .code-header button.code-wrap-toggle");
      if (!wrapBtn) return { found: true, missingWrap: 1, shrinkBlankPx: 0, grewPx: 0, shrankPx: 0 };

      const readShrinkBufferPx = () => {
        const list = s.querySelector('[data-role="virtual-transcript-list"]');
        const raw = list ? getComputedStyle(list).getPropertyValue("--messages-shrink-buffer").trim() : getComputedStyle(s).getPropertyValue("--messages-shrink-buffer").trim();
        const parsed = Number.parseFloat(raw);
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const readBottomGap = () => {
        const composerArea = s.closest('.conversation-pane')?.querySelector('[data-role="composer-area"]');
        const visBottom = composerArea && window.__ux.visible(composerArea) ? Math.min(s.getBoundingClientRect().bottom, composerArea.getBoundingClientRect().top) : s.getBoundingClientRect().bottom;
        const rb = row.getBoundingClientRect();
        return Math.max(0, visBottom - rb.bottom);
      };

      const hBefore = block.getBoundingClientRect().height;
      const gapBefore = readBottomGap();
      wrapBtn.click();
      await new Promise(r => setTimeout(r, 140));
      const hOn = block.getBoundingClientRect().height;
      wrapBtn.click();
      await new Promise(r => setTimeout(r, 180));
      const hOff = block.getBoundingClientRect().height;
      const gapAfter = readBottomGap();
      const bufferPx = readShrinkBufferPx();
      const extraGapPx = Math.max(0, gapAfter - gapBefore);
      return {
        found: true,
        missingWrap: 0,
        grewPx: +(hOn - hBefore).toFixed(1),
        shrankPx: +(hOn - hOff).toFixed(1),
        bufferPx: +bufferPx.toFixed(1),
        extraGapPx: +extraGapPx.toFixed(1),
        shrinkBlankPx: +Math.max(bufferPx, extraGapPx).toFixed(1),
      };
    })()`);

    const errors = await cdp.eval("window.__ux.errors");

    const reasons = [];
    if (topAudit.found < 2) reasons.push(`主会话顶层非 Mermaid 代码块仅找到 ${topAudit.found} 个（要求 ≥ 2，选择器=${blockSelector}）`);
    if (nestedAudit.found < 2) reasons.push(`主会话列表/引用嵌套代码块仅找到 ${nestedAudit.found} 个（要求 ≥ 2，选择器=${blockSelector}）`);
    if (topAudit.found >= 2 && nestedAudit.found >= 2 && topAudit.missingWrap === 0 && nestedAudit.missingWrap === 0) {
      if (!dupTurnIsolationAudit?.ready) reasons.push("未能同时定位同 item.id（agy-msg-2）的跨轮代码块用于隔离验证");
      if (!unmountPersistAudit.ready) reasons.push("虚拟列表卸载重挂前未能同时开启顶层与嵌套代码块折行");
      else if (!switchPersistAudit.switched) reasons.push("切到 th-tools 再切回主会话后未能重新定位目标行 e29-a-1");
      else if (!unmountPersistAudit.unmounted)
        reasons.push("滚至顶部后目标行 e29-a-1 / turn-e29-dup-1 / turn-e29-dup-2 未全部从虚拟列表 DOM 卸载，无法验证重挂折行保持与跨轮隔离");
      else if (!unmountPersistAudit.remounted) reasons.push("滚回底部后目标行 e29-a-1 / turn-e29-dup-1 / turn-e29-dup-2 未全部重新挂载");
    }
    if (smallMdAudit.found < 2) reasons.push(`普通 MD 文档预览代码块仅找到 ${smallMdAudit.found} 个（要求 ≥ 2，选择器=${blockSelector}）`);
    if (largeMdAudit.found < 2) reasons.push(`>32KB 大 MD 文档预览代码块仅找到 ${largeMdAudit.found} 个（要求 ≥ 2，选择器=${blockSelector}）`);
    if (!streamShrinkAudit.found) reasons.push(`流式运行态代码块未找到（选择器=${blockSelector}）`);

    const missingWrapButtons =
      topAudit.missingWrap + nestedAudit.missingWrap + smallMdAudit.missingWrap + largeMdAudit.missingWrap + streamShrinkAudit.missingWrap;
    const wrapIsolationFailures =
      topAudit.isolationFailures +
      nestedAudit.isolationFailures +
      smallMdAudit.isolationFailures +
      largeMdAudit.isolationFailures +
      (dupTurnIsolationAudit?.isolationFailures ?? 0) +
      unmountPersistAudit.persistenceFailures +
      switchPersistAudit.persistenceFailures;
    const copyMismatches = topAudit.copyMismatches + nestedAudit.copyMismatches + smallMdAudit.copyMismatches + largeMdAudit.copyMismatches;
    const shrinkBlankPx = round1(streamShrinkAudit.shrinkBlankPx ?? 0);

    // 验收修复（Q-#3）：仅当未检出缺失按钮或折行隔离/样式失效时，才将“未产生有效高度变化”判为没测到，避免折行样式彻底坏掉时误判为 exit=2 而非 exit=1
    if (
      reasons.length === 0 &&
      missingWrapButtons === 0 &&
      wrapIsolationFailures === 0 &&
      !(streamShrinkAudit.grewPx >= 12 && streamShrinkAudit.shrankPx >= 12)
    ) {
      reasons.push(`流式代码块折行切换未产生有效高度变化（增高 ${streamShrinkAudit.grewPx}px / 回缩 ${streamShrinkAudit.shrankPx}px）`);
    }

    const limMissing = limits["E29.missingWrapButtons"] ?? E29_DEFAULT_LIMITS["E29.missingWrapButtons"];
    const limIsolation = limits["E29.wrapIsolationFailures"] ?? E29_DEFAULT_LIMITS["E29.wrapIsolationFailures"];
    const limCopy = limits["E29.copyMismatches"] ?? E29_DEFAULT_LIMITS["E29.copyMismatches"];
    const limShrink = limits["E29.shrinkBlankPx"] ?? E29_DEFAULT_LIMITS["E29.shrinkBlankPx"];

    const passed = missingWrapButtons <= limMissing && wrapIsolationFailures <= limIsolation && copyMismatches <= limCopy && shrinkBlankPx <= limShrink;

    return [
      makeCheckResult({
        id: "E29",
        target: "code-wrap",
        device: "电脑",
        passed,
        errors,
        unmeasuredReasons: reasons,
        preconditions: {
          topBlocks: topAudit.found,
          nestedBlocks: nestedAudit.found,
          smallMdBlocks: smallMdAudit.found,
          largeMdBlocks: largeMdAudit.found,
          streamBlockFound: streamShrinkAudit.found,
          streamGrewPx: streamShrinkAudit.grewPx,
          streamShrankPx: streamShrinkAudit.shrankPx,
          unmountPersistUnmounted: unmountPersistAudit.unmounted,
          unmountPersistRemounted: unmountPersistAudit.remounted,
          dupTurnIsolationReady: Boolean(dupTurnIsolationAudit?.ready),
          switchPersistSwitched: switchPersistAudit.switched,
        },
        value: {
          missingWrapButtons,
          wrapIsolationFailures,
          dupTurnIsolationFailures: dupTurnIsolationAudit?.isolationFailures ?? 0,
          unmountPersistFailures: unmountPersistAudit.persistenceFailures,
          unmountRowHeightDiffPx: unmountPersistAudit.rowHeightDiffPx,
          switchPersistFailures: switchPersistAudit.persistenceFailures,
          switchRowHeightDiffPx: switchPersistAudit.rowHeightDiffPx,
          copyMismatches,
          shrinkBlankPx,
        },
        limit: {
          missingWrapButtons: limMissing,
          wrapIsolationFailures: limIsolation,
          copyMismatches: limCopy,
          shrinkBlankPx: limShrink,
        },
        summary:
          `缺换行按钮 ${missingWrapButtons}、隔离/重挂/切回失败 ${wrapIsolationFailures}（重挂差 ${unmountPersistAudit.rowHeightDiffPx}px / 切回差 ${switchPersistAudit.rowHeightDiffPx}px）、复制不符 ${copyMismatches}、流式关折行多出空白 ${shrinkBlankPx}px` +
          `（上限 ${limMissing}/${limIsolation}/${limCopy}/${limShrink}px）`,
        rerunCmd: "npm run experience:check -- --only E29",
      }),
    ];
  } finally {
    await app.close();
  }
}

async function runCli() {
  const { get, assets, limits } = loadExperienceScenarioCliContext(process.argv.slice(2));
  const selectorOverride = get("selector") || undefined;

  let results = [];
  try {
    results = await runE29({
      assetRoot: assets,
      limits,
      selectorOverride,
    });
  } finally {
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }

  finishExperienceScenarioCli(results);
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  runCli().catch(err => {
    console.error(err?.stack || err);
    process.exit(2);
  });
}
