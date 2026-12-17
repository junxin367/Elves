// Phase 1（A 组）Markdown 引擎与共享 Shiki 高亮综合验收测试：
// 覆盖 2026-12-16 架构重构收尾纠偏执行提示词 第 6.1 节 第 1、2、3、4、6、7、8 条，
// 以 temp/baseline-6072e9be6/assets/harness/{markdown-renderer.js,markdown.js} 为唯一对照基线。

import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Marked, Renderer, marked } from "marked";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const MARKDOWN_ENGINE_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/engines/markdown");
const HIGHLIGHT_ENGINE_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/engines/highlight");
const PANEL_ENGINE_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/engines/panel");
const BASELINE_HARNESS_DIR = path.join(REPO_ROOT, "temp/baseline-6072e9be6/assets/harness");

// Node 22 原生 TS 剥离执行辅助：将 engines/{markdown,highlight} 内部无扩展名相对导入解析到 .ts 源码，零构建产物依赖。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".css")) {
      return { shortCircuit: true, url: "data:text/javascript,export default '';" };
    }
    if (
      context.parentURL &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx") &&
      !specifier.endsWith(".js") &&
      !specifier.endsWith(".mjs")
    ) {
      const parentPath = fileURLToPath(context.parentURL);
      if (parentPath.startsWith(MARKDOWN_ENGINE_DIR) || parentPath.startsWith(HIGHLIGHT_ENGINE_DIR)) {
        const candidate = path.resolve(path.dirname(parentPath), `${specifier}.ts`);
        if (existsSync(candidate)) {
          return { shortCircuit: true, url: pathToFileURL(candidate).href };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

// Node 环境为基线 markdown.js 顶层事件监听提供最小无害桩（仅限测试导入旧基线文件，不污染真实逻辑）。
if (typeof globalThis.document === "undefined") {
  globalThis.document = {
    addEventListener() {},
    querySelectorAll() {
      return [];
    },
  };
}
if (typeof globalThis.window === "undefined") {
  globalThis.window = {
    addEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
}

const markdownDirUrl = pathToFileURL(MARKDOWN_ENGINE_DIR).href;
const highlightDirUrl = pathToFileURL(HIGHLIGHT_ENGINE_DIR).href;

const [markdownRendererMod, markdownMod, attachmentsMod, codeFenceMod, frameSchedulerMod, engineMod, highlightMod] = await Promise.all([
  import(`${markdownDirUrl}/markdownRenderer.ts`),
  import(`${markdownDirUrl}/markdown.ts`),
  import(`${markdownDirUrl}/attachments.ts`),
  import(`${markdownDirUrl}/codeFence.ts`),
  import(`${markdownDirUrl}/frameScheduler.ts`),
  import(`${markdownDirUrl}/incrementalEngine.ts`),
  import(`${highlightDirUrl}/index.ts`),
]);

const { createMarkdownRenderer } = markdownRendererMod;
const { stabilizeStreamingMarkdown, stripGoalSentinelForDisplay } = markdownMod;
const { attachmentsFromRemoteImages, canonicalImageMime, safeInlineImageSource, videoPreviewMarkup } = attachmentsMod;
const { appendCodeLines, bucketCodeLines, CODE_MAJOR_BUCKET_SIZE, CODE_MINOR_BUCKET_SIZE } = codeFenceMod;
const { DEFAULT_FRAME_BUDGET_MS, FrameBudgetScheduler } = frameSchedulerMod;
const { createIncrementalMarkdownEngine, mayDefineLinkReference, renderDocumentHtml, stripHighlightAndBucketSpans } = engineMod;
const {
  advanceIncrementalShikiHighlight,
  computeWcagContrastRatio,
  ELVES_CODE_SURFACE_BACKGROUNDS,
  ELVES_HIGHLIGHT_PALETTE_HEX,
  ensureShikiLanguageLoaded,
  getLoadedShikiLanguages,
  getSharedShikiHighlighterIfReady,
  normalizeShikiLanguage,
  resetSharedShikiHighlighterForTests,
  tokenizeCodeOneShot,
} = highlightMod;

const HAS_BASELINE_SNAPSHOT = existsSync(path.join(BASELINE_HARNESS_DIR, "markdown-renderer.js")) && existsSync(path.join(BASELINE_HARNESS_DIR, "markdown.js"));
assert.equal(HAS_BASELINE_SNAPSHOT, true, `必须存在基线对照目录：${BASELINE_HARNESS_DIR}`);

const baselineRendererUrl = pathToFileURL(path.join(BASELINE_HARNESS_DIR, "markdown-renderer.js")).href;
const baselineMarkdownUrl = pathToFileURL(path.join(BASELINE_HARNESS_DIR, "markdown.js")).href;
const baselineAttachmentsUrl = pathToFileURL(path.join(BASELINE_HARNESS_DIR, "attachments.js")).href;

const [baselineRendererMod, baselineMarkdownMod, baselineAttachmentsMod] = await Promise.all([
  import(baselineRendererUrl),
  import(baselineMarkdownUrl),
  import(baselineAttachmentsUrl),
]);

function createCapturingDOMPurify() {
  const hooks = new Map();
  let lastConfig = null;
  return {
    createDOMPurify: () => ({
      isSupported: true,
      addHook(name, fn) {
        hooks.set(name, fn);
      },
      sanitize(html, config) {
        lastConfig = config;
        return String(html ?? "");
      },
    }),
    getHook(name) {
      return hooks.get(name);
    },
    getLastConfig() {
      return lastConfig;
    },
  };
}

function makeBaselineRenderer() {
  const purifyHarness = createCapturingDOMPurify();
  const instance = baselineRendererMod.createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: purifyHarness.createDOMPurify,
  });
  return { instance, purifyHarness };
}

function makeNewRenderer() {
  const purifyHarness = createCapturingDOMPurify();
  const instance = createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: purifyHarness.createDOMPurify,
  });
  return { instance, purifyHarness };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function chunkStringFixed(str, step) {
  const out = [];
  for (let i = 0; i < str.length; i += step) {
    out.push(str.slice(i, i + step));
  }
  return out;
}

function chunkStringRandom(str, seed, minLen = 1, maxLen = 19) {
  const rand = mulberry32(seed);
  const out = [];
  let pos = 0;
  while (pos < str.length) {
    const size = minLen + Math.floor(rand() * (maxLen - minLen + 1));
    out.push(str.slice(pos, pos + size));
    pos += size;
  }
  return out;
}

function makeCodeDoc(lineCount, lang = "typescript") {
  const lines = ["下面是一段较长代码：", "", `\`\`\`${lang}`];
  for (let i = 0; i < lineCount; i++) {
    lines.push(`export const line_${i} = computeValue(${i}, "row-${i}"); // 注释 #${i}`);
  }
  lines.push("```", "", "代码结束后的说明段落，包含 **加粗** 与 `src/main.ts:12` 引用。");
  return lines.join("\n");
}

function makeTableDoc(rowCount) {
  const lines = ["数据对比表：", "", "| 序号 | 名称 | 说明 | 状态 |", "| --- | :--- | :---: | ---: |"];
  for (let i = 0; i < rowCount; i++) {
    lines.push(`| ${i + 1} | 项目 **${i}** | 包含 \`code_${i}\`<br>换行说明 | OK |`);
  }
  lines.push("", "表格之后的结束段落。");
  return lines.join("\n");
}

// ============================================================================
// 1. 语料库（覆盖第 6.1 节第 2 条全部场景）
// ============================================================================

const PARITY_CORPUS = [
  {
    name: "短回复-中英混排与基础格式",
    text: "你好 **世界**！请查看 [官方文档](https://example.com/docs) 与 `src/app.ts:42`。",
    options: {},
  },
  {
    name: "长中英文混排-标题-引用-嵌套列表",
    text: [
      "# 主标题 Heading",
      "",
      "第一段包含中英文混排：**「核心指标」**、*（补充说明）* 与 ~~（旧方案）~~。",
      "",
      "> 引用块第一行",
      "> 引用块第二行，带 [外链](https://elves.example.com/a?x=1&y=2)",
      "",
      "- 列表项 1",
      "  - 子列表 1.1",
      "  - 子列表 1.2",
      "- [x] 已完成任务",
      "- [ ] 待办任务",
      "",
      "1. 有序一",
      "2. 有序二",
      "",
      "---",
      "",
      "公式必须与线上一致保持纯文本：$x + y = z$ 与 $$a^2 + b^2 = c^2$$ 不做公式渲染。",
    ].join("\n"),
    options: {},
  },
  {
    name: "D6中文强调正例与防误伤负例",
    text: [
      "正例：**「加粗中文引号」**、**（括号加粗）**、*「斜体」*、~~（删除）~~。",
      "",
      "负例：2*3*4、a**2 + b**3、src/**/*.ts、fn(**kwargs)、int **ptr = NULL;、约 ~~100 次。",
    ].join("\n"),
    options: {},
  },
  {
    name: "长代码块420行(覆盖256/16/tail三段)",
    text: makeCodeDoc(420, "typescript"),
    options: {},
  },
  {
    name: "长GFM管道表220行",
    text: makeTableDoc(220),
    options: {},
  },
  {
    name: "嵌套与松散列表屏障",
    text: ["- 第一项", "", "- 第二项", "", "普通段落屏障（结束列表）", "", "- 新列表第一项"].join("\n"),
    options: {},
  },
  {
    name: "引用式链接定义文末出现(触发全量回退)",
    text: [
      "请先阅读 [设计规范][spec] 和 [实现细节][impl]。",
      "",
      "中间有代码块包含假定义：",
      "",
      "```python",
      "if seen[key]:",
      "    print('[12:00]: ok')",
      "```",
      "",
      "最后给出真实定义：",
      "",
      '[spec]: https://example.com/spec "规范"',
      "[impl]: https://example.com/impl",
    ].join("\n"),
    options: {},
  },
  {
    name: "Mermaid图表块闭合与前后正文",
    text: ["架构流向：", "", "```mermaid", "flowchart LR", "  A[输入] --> B[marked 分词]", "  B --> C[DOMPurify]", "```", "", "后续说明文字。"].join("\n"),
    options: {},
  },
  {
    name: "本地文件路径与WSL_UNC引用",
    text: [
      "请打开 src/engines/markdown/markdownRenderer.ts:120 或 `apps/elves-workspace/package.json`。",
      "",
      "显式链接：[渲染器](apps/elves-workspace/src/engines/markdown/markdownRenderer.ts#L10) 与 [绝对路径](file:///C:/work/demo.rs#L8)。",
      "",
      "网络链接不误伤：https://example.com/foo/bar.js:80 保持普通外链。",
    ].join("\n"),
    options: {},
  },
  {
    name: "Goal哨兵剥离与代码块内保护",
    text: [
      "任务进度汇报：",
      "",
      "```html",
      "<!-- GOAL_COMPLETE -->",
      "```",
      "",
      "行内代码 `<!-- GOAL_CANCELLED -->` 保持原样。",
      "",
      "全部验收完成！<!-- GOAL_COMPLETE -->",
    ].join("\n"),
    options: {},
  },
  {
    name: "XSS安全矩阵与原生HTML转义",
    text: [
      "<script>alert(1)</script>",
      "",
      "<img src=x onerror=alert(2)>",
      "",
      "[恶意链接](javascript:alert(3)) 与 [协议相对](//evil.example/x.js) 与 [数据链接](data:text/html,<script>alert(4)</script>)",
      "",
      "合法换行：第一行<br>第二行<br/>第三行。",
      "",
      "<!-- 普通跨行注释",
      "第二行 -->",
    ].join("\n"),
    options: {},
  },
  {
    name: "Setext标题开关-会话消息默认禁用",
    text: ["这不是标题", "---", "", "这也不是标题", "==="].join("\n"),
    options: { fileDocument: false },
  },
  {
    name: "Setext标题开关-文件预览模式启用",
    text: ["文件一级标题", "===", "", "文件二级标题", "---", "", "正文段落与 `README.md` 文件引用。"].join("\n"),
    options: { fileDocument: true },
  },
  {
    name: "用户消息Skill芯片与行内文件提及",
    text: "请用 $review-code 和 /commit 检查 @src/app.ts 与 @\\\\wsl.localhost\\Ubuntu\\home\\dev\\a.rs",
    options: {
      userMessage: true,
      skills: [{ name: "review-code", displayName: "Review Code", path: "/skills/review-code/SKILL.md" }],
      slashSkills: [{ name: "commit", command: "commit", displayName: "/commit", path: "/commands/commit.md" }],
    },
  },
  {
    name: "表格内br与对齐与空单元格",
    text: ["| 列A | 列B | 列C |", "| :--- | :---: | ---: |", "| a1<br>a2 | | `c1` |", "| **粗** | *斜* | ~~删~~ |"].join("\n"),
    options: {},
  },
];

// ============================================================================
// 测试 1：旧版 6072e9be6 迁移逐字节等价性 + DOMPurify 安全配置/Hook + 清理守卫（第 6.1 节第 1 条）
// ============================================================================

test("1. 迁移等价性：markdownRenderer.ts / markdown.ts / attachments.ts 与 6072e9be6 基线 100% 逐字节一致", () => {
  const base = makeBaselineRenderer();
  const next = makeNewRenderer();

  // 1a. 全部语料 + 全部渲染模式与基线逐字节一致
  for (const item of PARITY_CORPUS) {
    const baseHtml = base.instance.markdown(item.text, [], item.options);
    const nextHtml = next.instance.markdown(item.text, [], item.options);
    assert.strictEqual(nextHtml, baseHtml, `渲染器迁移输出不一致：${item.name}`);
  }

  // 1b. inlineQuotes、remoteImages、remoteVideos、inline、verifyImplicitFileRefs 逐字节一致
  const remoteImages = [{ source: "shot.png", url: "/api/images/abc12345678901234567890", name: "shot.png", mime: "image/png" }];
  const remoteVideos = [{ source: "clip.mp4", url: `/api/videos/${"a".repeat(64)}`, poster: `/api/videos/${"a".repeat(64)}/poster`, name: "clip.mp4" }];
  const mediaMd = "截图 ![示例](shot.png) 与视频 ![演示](clip.mp4)";
  assert.strictEqual(
    next.instance.markdown(mediaMd, remoteImages, { remoteVideos }),
    base.instance.markdown(mediaMd, remoteImages, { remoteVideos }),
    "远程图片与视频预览输出必须与基线逐字节一致",
  );

  const inlineQuoteText = "请修改「foo()」和正文";
  const quoteOpts = {
    userMessage: true,
    inlineQuotes: [{ placement: "inline", promptRange: [3, 10], kind: "code", role: "assistant", preview: "foo()", text: "foo()" }],
  };
  assert.strictEqual(
    next.instance.markdown(inlineQuoteText, [], quoteOpts),
    base.instance.markdown(inlineQuoteText, [], quoteOpts),
    "用户消息行内短引用渲染必须与基线逐字节一致",
  );

  const verifyOpts = {
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: p => (p.endsWith("exists.ts") ? { exists: true, kind: "file" } : p.endsWith("missing.ts") ? false : null),
  };
  const verifyMd = "存在 src/exists.ts、不存在 src/missing.ts、待探测 src/pending.ts。";
  assert.strictEqual(
    next.instance.markdown(verifyMd, [], verifyOpts),
    base.instance.markdown(verifyMd, [], verifyOpts),
    "隐式文件引用三态校验输出必须与基线逐字节一致",
  );

  // 1c. DOMPurify 配置深度一致 + uponSanitizeAttribute hook 实测
  assert.deepStrictEqual(next.purifyHarness.getLastConfig(), base.purifyHarness.getLastConfig(), "DOMPurify 白名单配置必须与 6072e9be6 完全一致");

  const hook = next.purifyHarness.getHook("uponSanitizeAttribute");
  assert.equal(typeof hook, "function", "必须注册 DOMPurify uponSanitizeAttribute 安全钩子");

  const runHook = (tagName, attrs, attrName, attrValue) => {
    const classList = new Set(
      String(attrs.class || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    const node = {
      tagName: tagName.toUpperCase(),
      classList: { contains: cls => classList.has(cls) },
      getAttribute: k => (k in attrs ? attrs[k] : null),
    };
    const data = { attrName, attrValue, keepAttr: true };
    hook(node, data);
    return data;
  };

  assert.equal(runHook("div", { class: "code-block" }, "data-code-lang", "typescript").keepAttr, true, "合法 data-code-lang 放行");
  assert.equal(runHook("div", { class: "code-block" }, "data-code-lang", "ts;onclick=1").keepAttr, false, "非法 data-code-lang 拦截");
  assert.equal(
    runHook("a", { class: "message-file-mention" }, "data-local-file-path", "\\\\wsl.localhost\\Ubuntu\\home\\a.rs").keepAttr,
    true,
    "WSL UNC 芯片路径放行",
  );
  assert.equal(runHook("a", { class: "local-file-reference" }, "data-local-file-path", "//evil.com/x.js").keepAttr, false, "协议相对公网路径必须拦截");
  assert.equal(runHook("span", { class: "message-skill-reference" }, "data-skill-name", "git:commit").keepAttr, true, "冒号命名空间技能名放行");
  assert.equal(runHook("span", { class: "other" }, "data-skill-name", "git:commit").keepAttr, false, "非技能节点禁止携带 data-skill-name");
  assert.equal(runHook("img", { class: "message-image" }, "data-remote-media", "/api/images/abc12345678901234567890").keepAttr, true, "受控远程图片放行");
  assert.equal(runHook("img", { class: "message-image" }, "data-remote-media", "https://evil.com/a.png").keepAttr, false, "公网 data-remote-media 拦截");

  // 1d. markdown.js 流式修复与 Goal 哨兵函数 100% 逐字节一致
  const repairSamples = [
    "普通文本",
    "半截链接 [文档](https://example.com/a",
    "半截图片\n![图](https://example.com/a",
    "尾方括号 [待定]",
    "数组下标 JSON[0]",
    "任务框 - [ ] 未完",
    "裸路径行号 src/app.ts:",
    "裸路径行号2 src/app.ts#L",
    "网址不截断 https://example.com/foo/bar.js:",
    "未闭合加粗 **正在输入中",
    "半个闭合星 **正在输入*",
    "加粗含URL **https://example.com/**",
    "未闭合删除 ~~准备删除",
    "不误补指针 int **ptr = NULL;",
    "不误补幂次 a**2 + (x+1)**n",
    "不误补Glob src/**/*.ts",
    "不误补近似值 约 ~~100",
    "多未闭合指针 常见 **p、**q",
    "代码块保护\n```js\nconst a = **unclosed [link](http://\n<!-- GOAL_COMPLETE",
    "行内代码保护 `**unclosed` 之后 **要补",
    "Goal半截\n已完成 <!-- GOAL_COMP",
    "Goal完整\n已完成 <!-- GOAL_COMPLETE -->\n",
  ];
  for (const sample of repairSamples) {
    assert.strictEqual(
      stabilizeStreamingMarkdown(sample),
      baselineMarkdownMod.stabilizeStreamingMarkdown(sample),
      `stabilizeStreamingMarkdown 与基线不一致：${JSON.stringify(sample)}`,
    );
    assert.strictEqual(
      stripGoalSentinelForDisplay(sample, { streaming: false }),
      baselineMarkdownMod.stripGoalSentinelForDisplay(sample, { streaming: false }),
      `stripGoalSentinelForDisplay(final) 与基线不一致：${JSON.stringify(sample)}`,
    );
    assert.strictEqual(
      stripGoalSentinelForDisplay(sample, { streaming: true }),
      baselineMarkdownMod.stripGoalSentinelForDisplay(sample, { streaming: true }),
      `stripGoalSentinelForDisplay(streaming) 与基线不一致：${JSON.stringify(sample)}`,
    );
  }

  // 1e. attachments.ts 关键函数与基线一致
  assert.strictEqual(canonicalImageMime("image/jpg; charset=utf-8"), baselineAttachmentsMod.canonicalImageMime("image/jpg; charset=utf-8"));
  assert.strictEqual(videoPreviewMarkup(remoteVideos[0], "测试视频"), baselineAttachmentsMod.videoPreviewMarkup(remoteVideos[0], "测试视频"));
  assert.deepStrictEqual(attachmentsFromRemoteImages(remoteImages), baselineAttachmentsMod.attachmentsFromRemoteImages(remoteImages));
  assert.strictEqual(safeInlineImageSource("javascript:alert(1)"), null);

  // 1f. 确认无公式渲染（与线上基线保持一致）
  const mathCheck = next.instance.markdown("行内 $x+1$ 与块级\n\n$$\na^2 + b^2 = c^2\n$$");
  assert.doesNotMatch(mathCheck, /md-math-/, "不得新增线上没有的公式渲染节点");
  assert.strictEqual(mathCheck, base.instance.markdown("行内 $x+1$ 与块级\n\n$$\na^2 + b^2 = c^2\n$$"));
});

// ============================================================================
// 测试 2：逐字符与多策略分片流式逐步去壳 HTML 100% 逐字节一致（第 6.1 节第 2、3 条）
// ============================================================================

test("2. 逐字节等价性：1/3/17/随机(1~19) 字符分片流式每一步去壳 HTML 与 6072e9be6 基线 100% 逐字节一致", () => {
  const base = makeBaselineRenderer();
  let totalStepsVerified = 0;
  let totalDocumentsVerified = 0;

  const verifyStreamingSequence = (docName, fullText, options, chunks, label) => {
    const newRenderer = makeNewRenderer().instance;
    const engine = createIncrementalMarkdownEngine({ ...options, renderer: newRenderer });
    let acc = "";
    for (let i = 0; i < chunks.length; i++) {
      acc += chunks[i];
      const snap = engine.update(acc, { streaming: true });
      const actualStripped = stripHighlightAndBucketSpans(renderDocumentHtml(snap));

      const baseEffective = options.userMessage || options.fileDocument ? acc : baselineMarkdownMod.stabilizeStreamingMarkdown(acc);
      const expectedBaseline = base.instance.markdown(baseEffective, [], options);

      assert.strictEqual(actualStripped, expectedBaseline, `流式逐步不一致 [${docName} | ${label} | step ${i + 1}/${chunks.length} | len=${acc.length}]`);
      totalStepsVerified++;
    }

    // 流式收尾（streaming: false）再对照基线最终态
    const finalSnap = engine.update(fullText, { streaming: false });
    const finalActual = stripHighlightAndBucketSpans(renderDocumentHtml(finalSnap));
    const baseFinalText =
      options.userMessage || options.fileDocument ? fullText : baselineMarkdownMod.stripGoalSentinelForDisplay(fullText, { streaming: false });
    const expectedFinal = base.instance.markdown(baseFinalText, [], options);
    assert.strictEqual(finalActual, expectedFinal, `流式最终态不一致 [${docName} | ${label}]`);
    totalStepsVerified++;
    totalDocumentsVerified++;
  };

  // A. 对全部核心非超长语料执行 1 字符逐字分片（最严苛的逐字节检验！）
  for (const item of PARITY_CORPUS) {
    if (item.text.length <= 800) {
      verifyStreamingSequence(item.name, item.text, item.options, chunkStringFixed(item.text, 1), "1-char");
    }
    // 3 字符分片（对 420 行代码/220 行表使用 17 字符 + 随机，中短文档全部覆盖 3 字符）
    if (item.text.length <= 2000) {
      verifyStreamingSequence(item.name, item.text, item.options, chunkStringFixed(item.text, 3), "3-char");
    }
    // 17 字符分片（覆盖全部 15 类语料，含 420 行代码与 220 行表格）
    verifyStreamingSequence(item.name, item.text, item.options, chunkStringFixed(item.text, 17), "17-char");
    // 固定种子伪随机 1~19 字符分片（覆盖全部 15 类语料）
    verifyStreamingSequence(item.name, item.text, item.options, chunkStringRandom(item.text, 20261216, 1, 19), "rand-1..19");
  }

  // B. 专项 1 字符逐字验证代码块开闭边界、表格开闭边界、引用定义边界
  const boundaryDocs = [
    { name: "围栏代码逐字开闭", text: "前文\n\n```ts\nconst x = 1;\nconst y = 2;\n```\n\n后文\n", options: {} },
    { name: "围栏代码Tab与闭合紧邻新块", text: "  ```js\n\tconst a = 1;\n  ```\n紧邻段落\n", options: {} },
    { name: "GFM表逐字开闭与懒惰行", text: "说明\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n懒惰行\n\n新段\n", options: {} },
    { name: "链接定义逐字到达", text: "看 [这里][k]\n\n[k]: https://example.com\n", options: {} },
  ];
  for (const doc of boundaryDocs) {
    verifyStreamingSequence(doc.name, doc.text, doc.options, chunkStringFixed(doc.text, 1), "1-char-edge");
  }

  console.log(`[A-TEST-METRIC] parity_docs_runs=${totalDocumentsVerified} parity_steps_verified=${totalStepsVerified}`);
  assert.ok(totalStepsVerified > 5000, `期望验证至少 5000 个流式分片步，实际=${totalStepsVerified}`);
});

// ============================================================================
// 测试 3：增量效率、累计分词字符数对比、引用复用 (===) 与回退边界（第 6.1 节第 4 条）
// ============================================================================

test("3. 增量效率与引用复用：累计分词字符数大幅下降，冻结块 / CodeParts(256/16) / TablePrefix 严格 === 复用", () => {
  const mixedDoc = [
    "# 性能压测文档",
    "",
    "第一段普通说明文字，包含 **加粗** 和 `src/index.ts:10`。",
    "",
    makeCodeDoc(420, "typescript"),
    "",
    makeTableDoc(220),
    "",
    "最终总结段落。",
  ].join("\n");

  const chunks = chunkStringRandom(mixedDoc, 424242, 12, 36);
  const newRenderer = makeNewRenderer().instance;
  const engine = createIncrementalMarkdownEngine({ renderer: newRenderer });

  let naiveTotalLexedChars = 0;
  let acc = "";
  let firstSettledBlockRef = null;
  let settledReuseChecks = 0;
  let firstMajorBucketRef = null;
  let majorBucketReuseChecks = 0;
  let firstMinorBucketRef = null;
  let minorBucketReuseChecks = 0;
  let firstCommittedRowRef = null;
  let tableRowReuseChecks = 0;

  for (const chunk of chunks) {
    acc += chunk;
    naiveTotalLexedChars += acc.length;
    const snap = engine.update(acc, { streaming: true });

    if (snap.settledBlocks.length > 0) {
      if (!firstSettledBlockRef) {
        firstSettledBlockRef = snap.settledBlocks[0];
      } else {
        assert.strictEqual(snap.settledBlocks[0], firstSettledBlockRef, "已冻结首块必须保持 === 引用相等");
        settledReuseChecks++;
      }
    }

    const activeCode = snap.tailBlocks.find(b => b.kind === "code");
    if (activeCode && activeCode.kind === "code") {
      if (activeCode.codeParts.majorBuckets.length > 0) {
        if (!firstMajorBucketRef) firstMajorBucketRef = activeCode.codeParts.majorBuckets[0];
        else {
          assert.strictEqual(activeCode.codeParts.majorBuckets[0], firstMajorBucketRef, "CodeParts 256 行满桶必须保持 === 引用相等");
          majorBucketReuseChecks++;
        }
      }
      if (activeCode.codeParts.minorBuckets.length > 0 && activeCode.codeParts.majorBuckets.length === 0) {
        if (!firstMinorBucketRef) firstMinorBucketRef = activeCode.codeParts.minorBuckets[0];
        else {
          assert.strictEqual(activeCode.codeParts.minorBuckets[0], firstMinorBucketRef, "CodeParts 16 行满桶必须保持 === 引用相等");
          minorBucketReuseChecks++;
        }
      }
    }

    const activeTable = snap.tailBlocks.find(b => b.kind === "table");
    if (activeTable && activeTable.kind === "table" && activeTable.committedRows.length > 0) {
      if (!firstCommittedRowRef) firstCommittedRowRef = activeTable.committedRows[0];
      else {
        assert.strictEqual(activeTable.committedRows[0], firstCommittedRowRef, "TablePrefix 已完成行必须保持 === 引用相等");
        tableRowReuseChecks++;
      }
    }
  }

  const finalSnap = engine.update(mixedDoc, { streaming: false });
  const stats = finalSnap.stats;
  const reductionPct = ((1 - stats.totalLexedChars / naiveTotalLexedChars) * 100).toFixed(2);
  const speedupRatio = (naiveTotalLexedChars / Math.max(1, stats.totalLexedChars)).toFixed(1);

  console.log(
    `[A-TEST-METRIC] mixed_doc_chars=${mixedDoc.length} chunks=${chunks.length} naive_lexed_chars=${naiveTotalLexedChars} incremental_lexed_chars=${stats.totalLexedChars} reduction=${reductionPct}% speedup=${speedupRatio}x codePrefixHits=${stats.codePrefixHits} tablePrefixHits=${stats.tablePrefixHits} prefixReuseHits=${stats.prefixReuseHits}`,
  );

  // 累计分词字符数显著下降（应下降 > 90%）
  assert.ok(
    stats.totalLexedChars < naiveTotalLexedChars * 0.1,
    `累计分词字符数应下降 90% 以上：naive=${naiveTotalLexedChars}, incremental=${stats.totalLexedChars}`,
  );
  assert.ok(stats.codePrefixHits > 50, `应高频命中 CodePrefix 快路径，实际=${stats.codePrefixHits}`);
  assert.ok(stats.tablePrefixHits > 50, `应高频命中 TablePrefix 快路径，实际=${stats.tablePrefixHits}`);
  assert.ok(settledReuseChecks > 50, `应多次验证冻结块 === 复用，实际=${settledReuseChecks}`);
  assert.ok(majorBucketReuseChecks > 50, `应多次验证 256 行大桶 === 复用，实际=${majorBucketReuseChecks}`);
  assert.ok(minorBucketReuseChecks > 20, `应多次验证 16 行小桶 === 复用，实际=${minorBucketReuseChecks}`);
  assert.ok(tableRowReuseChecks > 50, `应多次验证 TablePrefix 行 === 复用，实际=${tableRowReuseChecks}`);

  // 独立验证 CodeParts 256 / 16 / tail 分桶结构与 appendCodeLines 复用
  const lines300 = Array.from({ length: 300 }, (_, i) => `const v${i} = ${i};`);
  const parts300 = bucketCodeLines(lines300);
  assert.equal(parts300.majorBuckets.length, 1);
  assert.equal(parts300.majorBuckets[0].lines.length, CODE_MAJOR_BUCKET_SIZE);
  assert.equal(parts300.minorBuckets.length, Math.floor((300 - 256) / CODE_MINOR_BUCKET_SIZE));
  assert.equal(parts300.tailLines.length, 300 - 256 - 2 * 16);

  const parts301 = appendCodeLines(parts300, [...lines300, "const v300 = 300;"], 300);
  assert.strictEqual(parts301.majorBuckets[0], parts300.majorBuckets[0], "追加第 301 行必须复用 256 行桶");
  assert.strictEqual(parts301.minorBuckets[0], parts300.minorBuckets[0], "追加第 301 行必须复用第 1 个 16 行桶");
  assert.strictEqual(parts301.minorBuckets[1], parts300.minorBuckets[1], "追加第 301 行必须复用第 2 个 16 行桶");

  // 验证 mayDefineLinkReference 窄范围嗅探不误伤代码内冒号
  assert.equal(mayDefineLinkReference("```python\nif seen[key]:\n    pass\n```"), false, "围栏代码内 [key]: 不得触发 mayDefine");
  assert.equal(mayDefineLinkReference("正文内 `[foo]: bar` 不是定义"), false, "行内非行首 [foo]: 不得触发 mayDefine");
  assert.equal(mayDefineLinkReference("  [ref-1]: https://example.com"), true, "顶层行首 [ref-1]: 必须命中 mayDefine");
});

// ============================================================================
// 测试 4：调度器（2ms 预算 + rAF 合批）与异常恢复（第 6.1 节第 6 条）
// ============================================================================

test("4. 调度与异常恢复：FrameBudgetScheduler 2ms 预算与停止/非追加改写/重同步/reset 全量恢复一致", () => {
  // 4a. FrameBudgetScheduler 合批 + 预算让出 + prefers-reduced-motion 直出
  let now = 0;
  const scheduledRafs = [];
  const scheduler = new FrameBudgetScheduler({
    frameBudgetMs: DEFAULT_FRAME_BUDGET_MS,
    now: () => now,
    requestAnimationFrame: cb => {
      scheduledRafs.push(cb);
      return scheduledRafs.length;
    },
    cancelAnimationFrame: () => {},
    prefersReducedMotion: () => false,
  });

  const executed = [];
  scheduler.schedule(() => {
    executed.push("old-stream");
  }, "stream");
  scheduler.schedule(() => {
    now += 2.5; // 超过 2ms 帧预算
    executed.push("latest-stream");
  }, "stream");
  scheduler.schedule(() => {
    executed.push("deferred-next-frame");
  }, "other");

  assert.equal(scheduledRafs.length, 1, "同帧多次 schedule 只排队一次 rAF");
  scheduledRafs.shift()();
  assert.deepStrictEqual(executed, ["latest-stream"], "同 key 必须合批为最新回调，超 2ms 预算任务延至下一帧");
  assert.equal(scheduledRafs.length, 1, "剩余任务自动排队下一帧 rAF");
  scheduledRafs.shift()();
  assert.deepStrictEqual(executed, ["latest-stream", "deferred-next-frame"], "下一帧必须执行顺延任务");

  // prefers-reduced-motion 直出
  let directRan = false;
  const reducedScheduler = new FrameBudgetScheduler({
    prefersReducedMotion: () => true,
  });
  reducedScheduler.schedule(() => {
    directRan = true;
  }, "k");
  assert.equal(directRan, true, "prefers-reduced-motion 开启时应同步直出");

  // 4b. 异常流式序列：中途停止 -> 断线重同步改写前文 -> 后置 linkDef -> reset
  const base = makeBaselineRenderer();
  const engine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });

  const sequence = [
    { text: "第一段\n\n第二段 **未闭", streaming: true },
    { text: "第一段\n\n第二段 **未闭", streaming: false }, // 中途停止
    { text: "第一段（已改写）\n\n新第二段 [ref][a]\n\n", streaming: true }, // 非追加改写
    { text: "第一段（已改写）\n\n新第二段 [ref][a]\n\n[a]: https://example.com\n", streaming: false }, // 文末出现引用定义
  ];

  for (const step of sequence) {
    const snap = engine.update(step.text, { streaming: step.streaming });
    const actual = stripHighlightAndBucketSpans(renderDocumentHtml(snap));
    const expectedText = step.streaming
      ? baselineMarkdownMod.stabilizeStreamingMarkdown(step.text)
      : baselineMarkdownMod.stripGoalSentinelForDisplay(step.text, { streaming: false });
    const expected = base.instance.markdown(expectedText, [], {});
    assert.strictEqual(actual, expected, `异常恢复步不一致：${JSON.stringify(step)}`);
  }

  engine.reset();
  assert.equal(engine.getSnapshot().blocks.length, 0);
  const afterReset = engine.update("重置后新内容", { streaming: false });
  assert.strictEqual(renderDocumentHtml(afterReset), base.instance.markdown("重置后新内容", [], {}));
});

// ============================================================================
// 测试 5：大 Markdown 文件预览分段解析（OPT-029 fileDocument:true）与 Reader 上限守卫（第 6.1 节第 7 条）
// ============================================================================

test("5. 文件预览（OPT-029）：大 Markdown 文件分段解析与 6072e9be6 fileDocument:true 逐字节一致，4 MiB / 256 KiB 规则完好", () => {
  const sections = [];
  for (let i = 0; i < 60; i++) {
    sections.push(
      `## 章节 ${i + 1}\n\n这是第 ${i + 1} 节的正文说明，引用文件 \`src/mod_${i}.ts\` 与 **重点内容**。\n\n` +
        "```ts\n" +
        `export function section${i}(n: number) {\n  return n + ${i};\n}\n` +
        "```\n\n" +
        `| 字段 | 值 |\n| --- | --- |\n| idx | ${i} |\n| tag | sec-${i} |\n`,
    );
  }
  const bigMarkdown = sections.join("\n");
  assert.ok(bigMarkdown.length > 10_000, `大文档样本长度=${bigMarkdown.length}`);

  const base = makeBaselineRenderer();
  const expected = base.instance.markdown(bigMarkdown, [], { fileDocument: true });

  const engine = createIncrementalMarkdownEngine({
    fileDocument: true,
    renderer: makeNewRenderer().instance,
  });

  // 首片切分（每片 2 KiB，确保多步推进）
  let progress = engine.beginLongParse(bigMarkdown, 2048);
  assert.equal(progress.done, false, "大文件首帧分段后应未完成，先展示首屏块");
  assert.ok(progress.snapshot.blocks.length > 0, "首屏应立即产出可渲染块");

  let stepCount = 1;
  let fakeTime = 0;
  while (!progress.done) {
    progress = engine.stepLongParse(2, () => {
      const cur = fakeTime;
      fakeTime += 2.5;
      return cur;
    });
    stepCount++;
    assert.ok(stepCount < 200, "分段解析不得陷入死循环");
  }
  assert.ok(stepCount >= 3, `大文件应分多步完成，实际步数=${stepCount}`);
  assert.strictEqual(
    stripHighlightAndBucketSpans(renderDocumentHtml(progress.snapshot)),
    expected,
    "大 Markdown 文件分段解析最终 HTML 必须与 6072e9be6 fileDocument:true 100% 逐字节一致",
  );

  // 校验 MarkdownView 按视口挂载（OPT-029）与 Reader 4 MiB / 256 KiB textWindow 规则完好
  const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
  assert.match(mdViewSrc, /ViewportMountedBlock/, "MarkdownView 必须支持 fileDocument 按视口挂载块");
  assert.match(mdViewSrc, /beginLongParse/, "MarkdownView 必须对大 Markdown 文件启用分段解析");

  const readerModelsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/readerModels.ts"), "utf8");
  assert.match(readerModelsSrc, /computeTextWindowNavigation[\s\S]*fileData\.windowStart[\s\S]*fileData\.windowEnd/, "前端必须按后端 textWindow 窗口坐标导航");
  assert.match(mdViewSrc, /WorkerDocument/, "大文件应按视口读取 Worker 分词结果，保留无 Worker 分段路径");
  const backendWorkspaceSrc = readFileSync(path.join(REPO_ROOT, "crates/elves-harness/src/workspace.rs"), "utf8");
  assert.match(backendWorkspaceSrc, /MAX_TEXT_BYTES:\s*usize\s*=\s*4\s*\*\s*1024\s*\*\s*1024/, "后端大 Markdown 文件预览必须保留 4 MiB 上限");
  const backendPreviewModSrc = readFileSync(path.join(REPO_ROOT, "crates/elves-harness/src/workspace/preview/mod.rs"), "utf8");
  assert.match(backendPreviewModSrc, /const\s+CHUNK:\s*usize\s*=\s*256\s*\*\s*1024/, "后端 textWindow 滑动窗口必须保留 256 KiB 段大小");
  const backendPreviewTextSrc = readFileSync(path.join(REPO_ROOT, "crates/elves-harness/src/workspace/preview/text.rs"), "utf8");
  assert.match(backendPreviewTextSrc, /"kind":"textWindow"/, "后端 textWindow 滑动窗口返回格式必须保持不变");
});

// ============================================================================
// 测试 6：共享 Shiki 高亮零首屏下载、零 WASM、3 主题 >=4.5:1 对比度、跨行状态每步一致与线性行数（第 6.1 节第 8 条）
// ============================================================================

test("6. 共享 Shiki 高亮：首屏零加载、零 WASM、3 主题对比度 >=4.5:1、跨行状态每步一致且处理行数线性", async () => {
  // 6a. 无代码块会话：重置后不初始化 Shiki，不加载任何语法或主题
  resetSharedShikiHighlighterForTests();
  const plainEngine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });
  plainEngine.update("这是一段完全不含代码块的普通中文回复，带 **加粗** 与列表：\n\n- A\n- B", { streaming: false });
  assert.equal(getSharedShikiHighlighterIfReady(), null, "无代码块会话绝不得初始化 Shiki 实例");
  assert.deepStrictEqual(getLoadedShikiLanguages(), [], "无代码块会话绝不得下载任何 Shiki 语法");

  // 6b. 未写语言、plain、mermaid 与不支持语言返回 null，不触发加载
  for (const rawLang of ["", "plain", "plaintext", "text", "mermaid", "MERMAID", "not_a_real_lang_123"]) {
    assert.equal(normalizeShikiLanguage(rawLang), null, `语言 ${JSON.stringify(rawLang)} 不应走 Shiki 着色`);
    assert.equal(await ensureShikiLanguageLoaded(rawLang), null);
  }
  assert.equal(getSharedShikiHighlighterIfReady(), null, "仅查询不支持语言或 mermaid 时绝不得加载 Shiki");

  // 6c. WCAG 2.1 三主题对比度全量校验（浅色 / 深色 / 自定义背景图全部 >= 4.5:1）
  const contrastReport = [];
  for (const hex of ELVES_HIGHLIGHT_PALETTE_HEX.light) {
    for (const [surfaceName, bgHex] of Object.entries(ELVES_CODE_SURFACE_BACKGROUNDS.light)) {
      const ratio = computeWcagContrastRatio(hex, bgHex);
      contrastReport.push({ mode: "light", hex, surfaceName, bgHex, ratio });
      assert.ok(ratio >= 4.5, `浅色高亮颜色 ${hex} 在 ${surfaceName}(${bgHex}) 对比度不足 4.5:1：实际 ${ratio.toFixed(2)}:1`);
    }
  }
  for (const hex of ELVES_HIGHLIGHT_PALETTE_HEX.dark) {
    for (const [surfaceName, bgHex] of Object.entries(ELVES_CODE_SURFACE_BACKGROUNDS.dark)) {
      const ratio = computeWcagContrastRatio(hex, bgHex);
      contrastReport.push({ mode: "dark", hex, surfaceName, bgHex, ratio });
      assert.ok(ratio >= 4.5, `深色高亮颜色 ${hex} 在 ${surfaceName}(${bgHex}) 对比度不足 4.5:1：实际 ${ratio.toFixed(2)}:1`);
    }
  }
  const minLightRatio = Math.min(...contrastReport.filter(r => r.mode === "light").map(r => r.ratio));
  const minDarkRatio = Math.min(...contrastReport.filter(r => r.mode === "dark").map(r => r.ratio));

  // 6d. 四种跨行词法结构每步增量高亮 === 一次性 codeToTokens，且累计处理行数 === 总行数
  const multilineCases = [
    {
      name: "Python三引号多行字符串",
      lang: "python",
      lines: [
        "def greet(name):",
        '    doc = """',
        "    def fake_inside_string():",
        "        return 123 # not comment",
        '    """',
        "    return f'hello {name}' # real comment",
      ],
    },
    {
      name: "TypeScript块注释跨行",
      lang: "typescript",
      lines: ["export interface Config {", "  /*", "   * const notKeyword = 'inside comment';", "   * return 42;", "   */", "  readonly port: number;", "}"],
    },
    {
      name: "TypeScript跨行模板字符串与插值",
      lang: "typescript",
      lines: [
        "const user = 'Elves';",
        "const message = `Hello ${user.toUpperCase()},",
        "  line 2 with ${1 + 2} expression",
        "  still inside template string`;",
        "export const done = true;",
      ],
    },
    {
      name: "HTML内嵌script与style跨行状态切换",
      lang: "html",
      lines: [
        '<div class="card">',
        "  <style>",
        "    .card { color: red; }",
        "  </style>",
        "  <script>",
        "    /* cross-line js comment",
        "       still js comment */",
        "    const answer = 42;",
        "  </script>",
        "</div>",
      ],
    },
  ];

  for (const tc of multilineCases) {
    const loaded = await ensureShikiLanguageLoaded(tc.lang);
    assert.ok(loaded, `Shiki 应能按需加载 ${tc.lang}`);

    let hlState = null;
    for (let step = 1; step <= tc.lines.length; step++) {
      const prefixLines = tc.lines.slice(0, step);
      hlState = advanceIncrementalShikiHighlight(prefixLines, tc.lang, hlState, { budgetMs: Number.POSITIVE_INFINITY });
      assert.ok(hlState, `第 ${step} 步高亮结果不得为空`);
      assert.equal(hlState.complete, true);
      assert.equal(hlState.lines.length, step);

      const oneShot = tokenizeCodeOneShot(prefixLines.join("\n"), tc.lang);
      assert.ok(oneShot);
      assert.equal(oneShot.length, step);

      for (let lineIdx = 0; lineIdx < step; lineIdx++) {
        assert.deepStrictEqual(
          hlState.lines[lineIdx].tokens,
          oneShot[lineIdx].tokens,
          `${tc.name} 第 ${step} 步第 ${lineIdx + 1} 行增量高亮与一次性 codeToTokens 不一致`,
        );
      }
    }
    assert.equal(hlState.totalProcessedLines, tc.lines.length, `${tc.name} 累计处理行数应精确等于总行数`);
  }

  // 6e. 420 行长 TS 代码流式逐行推进 + 2ms 帧预算让出再续跑，验证累计处理行数 === 420（绝非二次方 88,410）
  const longLines = Array.from({ length: 420 }, (_, i) =>
    i % 20 === 0 ? `/* block comment start ${i}` : i % 20 === 2 ? `   block comment end ${i} */` : `export const item_${i}: number = compute(${i}, "s_${i}");`,
  );
  let longState = null;
  for (let n = 1; n <= longLines.length; n++) {
    longState = advanceIncrementalShikiHighlight(longLines.slice(0, n), "typescript", longState, {
      budgetMs: Number.POSITIVE_INFINITY,
    });
  }
  assert.ok(longState && longState.complete);
  const longOneShot = tokenizeCodeOneShot(longLines.join("\n"), "typescript");
  assert.ok(longOneShot);
  for (let i = 0; i < longLines.length; i++) {
    assert.deepStrictEqual(longState.lines[i].tokens, longOneShot[i].tokens, `420 行长代码第 ${i + 1} 行不一致`);
  }
  const naiveShikiLines = (longLines.length * (longLines.length + 1)) / 2;
  assert.equal(longState.totalProcessedLines, longLines.length, `Shiki 累计处理行数必须为 ${longLines.length}（线性）`);

  // 验证 2ms 预算分片让出 + 续跑（人工时钟模拟每行 0.6ms -> 每帧处理约 4 行后让出）
  let fakeClock = 0;
  let budgetedState = null;
  let yieldFrames = 0;
  while (!budgetedState?.complete) {
    budgetedState = advanceIncrementalShikiHighlight(longLines.slice(0, 30), "typescript", budgetedState, {
      budgetMs: 2,
      now: () => {
        const cur = fakeClock;
        fakeClock += 0.6;
        return cur;
      },
    });
    yieldFrames++;
    assert.ok(yieldFrames < 50, "预算分片推进不得死循环");
  }
  assert.ok(yieldFrames > 2, `30 行按 2ms 预算应跨多帧让出补色，实际帧数=${yieldFrames}`);
  assert.equal(budgetedState.totalProcessedLines, 30, "跨帧让出续跑也不得重复处理已着色行");
  for (let i = 0; i < 30; i++) {
    assert.deepStrictEqual(budgetedState.lines[i].tokens, longOneShot[i].tokens);
  }

  console.log(
    `[A-TEST-METRIC] shiki_420_lines_incremental=${longState.totalProcessedLines} shiki_420_lines_naive=${naiveShikiLines} min_light_contrast=${minLightRatio.toFixed(2)}:1 min_dark_contrast=${minDarkRatio.toFixed(2)}:1 loaded_langs=${getLoadedShikiLanguages().join(",")}`,
  );
});

// ============================================================================
// 测试 7：CSP、安全边界、清理状态与源码守卫（第 6.1 节第 1、8 条）
// ============================================================================

test("7. 源码与清理守卫：零 WASM、零行内 style=、已删自写模块、无静态 mermaid 导入、复用唯一真源", () => {
  // 7a. 已删除全部自写解析/高亮/公式与误标守卫文件
  const deletedFiles = [
    path.join(MARKDOWN_ENGINE_DIR, "inlineParser.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "codeHighlighter.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "mathFormat.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "pathRules.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "streamingRepair.ts"),
    path.join(PANEL_ENGINE_DIR, "mermaidLazyGuard.ts"),
  ];
  for (const filePath of deletedFiles) {
    assert.equal(existsSync(filePath), false, `必须删除废弃自写文件：${filePath}`);
  }

  // 7b. engines/markdown 与 engines/highlight 全目录零 style= 属性（满足 CSP style-src 'self'）
  const checkedFiles = [
    path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"),
    path.join(MARKDOWN_ENGINE_DIR, "markdownRenderer.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "markdown.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "attachments.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "codeFence.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "tablePrefix.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "incrementalEngine.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "mediaActions.ts"),
    path.join(HIGHLIGHT_ENGINE_DIR, "sharedHighlighter.ts"),
    path.join(HIGHLIGHT_ENGINE_DIR, "themePalette.ts"),
  ];
  for (const filePath of checkedFiles) {
    const content = readFileSync(filePath, "utf8");
    assert.doesNotMatch(content, /style=/, `CSP 约束：${path.basename(filePath)} 严禁出现 style= 属性`);
  }

  // 7c. sharedHighlighter.ts 使用 JS 正则引擎、绝不引入 WASM 或根 shiki 包
  const shikiSrc = readFileSync(path.join(HIGHLIGHT_ENGINE_DIR, "sharedHighlighter.ts"), "utf8");
  assert.match(shikiSrc, /createJavaScriptRegexEngine/, "共享高亮必须使用 createJavaScriptRegexEngine");
  assert.doesNotMatch(shikiSrc, /oniguruma|wasm|from\s+["']shiki["']/, "共享高亮严禁加载 WASM 或静态导入根 shiki 包");

  // 7d. MarkdownView.tsx 源码守卫：仅 DOMPurify 输出用 dangerouslySetInnerHTML；代码块用纯 DOM createElement + textContent；无静态 mermaid；单一惰性初始化
  const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
  assert.match(mdViewSrc, /computeMarkdownEngineConfigSignature/, "MarkdownView 必须基于语义配置签名防误重建");
  assert.match(mdViewSrc, /engineSignatureRef/, "MarkdownView 必须复用首挂载引擎消除双实例化");
  assert.match(mdViewSrc, /document\.createElement\("span"\)/, "代码块高亮必须使用纯 DOM API 创建 span");
  assert.match(mdViewSrc, /span\.textContent\s*=/, "代码块高亮必须仅用 textContent 写入文本");
  assert.doesNotMatch(mdViewSrc, /^\s*import\s+.*mermaid/im, "MarkdownView 严禁静态导入 mermaid");
  assert.doesNotMatch(mdViewSrc, /text-\[var\(/, "MarkdownView 不得出现未加 length: 前缀的 text-[var(");

  // 7e. MessageItemViews.tsx 已消除重复 formatByteSize，复用 assets/harness/format.js 真源
  const msgViewsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MessageItemViews.tsx"), "utf8");
  assert.doesNotMatch(msgViewsSrc, /function\s+formatByteSize\b/, "MessageItemViews.tsx 不得再保留重复的 formatByteSize 副本");
  assert.match(msgViewsSrc, /assets\/harness\/format\.js/, "MessageItemViews.tsx 必须直接导入 assets/harness/format.js 真源");

  // 7f. 入口需求注释（第 3.1 节第 3 条）存在
  const mdIndexSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "index.ts"), "utf8");
  assert.match(mdIndexSrc, /高亮只用 shiki.*Diff 只用 @pierre\/diffs.*不加公式/, "engines/markdown/index.ts 必须保留用户需求注释");
});
