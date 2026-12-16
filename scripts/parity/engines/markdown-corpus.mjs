/**
 * Markdown 引擎验收语料与确定性分片序列（E2 组，对应执行提示词第 6.1 节第 1、2、3、8 条）。
 *
 * 覆盖清单：
 * 1. 短回复、长篇中英混排、≥400 行单个代码块（420 行）、≥200 行 GFM 表格（220 行）、嵌套列表、中文强调（D6 正负例）；
 * 2. 引用式链接定义、Mermaid 图表、本地文件引用、Skill 芯片、行内引用；
 * 3. 跨行语法高亮语料：Python 多行字符串、TS/JS 块注释、模板字符串、HTML 内嵌 `<script>` / `<style>`；
 * 4. 文件预览模式（`fileDocument: true`）与流式修复/安全转义边界；
 * 5. 固定种子分片策略：`1`、`3`、`17` 字符以及固定种子随机 `1～19` 字符。
 */

export const MARKDOWN_CORPUS_VERSION = "2026-12-16-e2-v1";
export const RANDOM_CHUNK_SEED = 0x454c5645; // "ELVE"

export function createSeededRng(seed = RANDOM_CHUNK_SEED) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function splitFixedChunks(text, chunkSize) {
  const source = String(text ?? "");
  const step = Math.max(1, Math.trunc(chunkSize));
  const chunks = [];
  for (let i = 0; i < source.length; i += step) {
    chunks.push(source.slice(i, i + step));
  }
  return chunks;
}

export function splitRandomChunks(text, { seed = RANDOM_CHUNK_SEED, minLen = 1, maxLen = 19 } = {}) {
  const source = String(text ?? "");
  const rand = createSeededRng(seed);
  const span = maxLen - minLen + 1;
  const chunks = [];
  let cursor = 0;
  while (cursor < source.length) {
    const size = minLen + Math.floor(rand() * span);
    chunks.push(source.slice(cursor, cursor + size));
    cursor += size;
  }
  return chunks;
}

export const CHUNK_STRATEGIES = Object.freeze([
  { id: "fixed_1", label: "每次 1 字符", kind: "fixed", size: 1 },
  { id: "fixed_3", label: "每次 3 字符", kind: "fixed", size: 3 },
  { id: "fixed_17", label: "每次 17 字符", kind: "fixed", size: 17 },
  { id: "random_1_19", label: "随机 1～19 字符（固定种子）", kind: "random", minLen: 1, maxLen: 19, seed: RANDOM_CHUNK_SEED },
]);

export function sliceTextByStrategy(text, strategy, seedOffset = 0) {
  if (strategy.kind === "fixed") {
    return splitFixedChunks(text, strategy.size);
  }
  return splitRandomChunks(text, {
    seed: ((strategy.seed ?? RANDOM_CHUNK_SEED) + seedOffset) >>> 0,
    minLen: strategy.minLen ?? 1,
    maxLen: strategy.maxLen ?? 19,
  });
}

function buildCodeBlock420Doc() {
  const lines = [
    "下面是一段 420 行 TypeScript 增量流式代码块验收语料，覆盖 256 / 16 / tail 三段式分桶与跨行结构：",
    "",
    "```typescript",
    "/**",
    " * Elves 流式代码块 420 行基准样本（供逐前缀一致性与浏览器 60fps 压测共用）",
    " * 包含块注释、类型别名、模板字符串与状态机分支。",
    " */",
    "export interface StreamBucketMetrics {",
    "  readonly index: number;",
    "  readonly label: string;",
    "  readonly payload: string;",
    "}",
    "",
  ];
  // 精确填充至围栏内总计 420 行代码
  const headerCodeLines = lines.length - 3;
  const targetCodeLines = 420;
  for (let i = headerCodeLines; i < targetCodeLines; i++) {
    if (i % 64 === 0) {
      lines.push(`/* 分段检查点 #${i}: 验证 256/16 分桶边界与 Shiki 语法状态续接 */`);
    } else if (i % 19 === 0) {
      lines.push(`export const templateRow_${i} = \`line=\${${i}} status=\${"ok-" + ${i}}\`; // 中文注释 #${i}`);
    } else if (i % 11 === 0) {
      lines.push(`export function computeMetric_${i}(input: StreamBucketMetrics): number { return input.index * ${(i % 7) + 1} + ${i}; }`);
    } else {
      lines.push(`const entry_${i}: StreamBucketMetrics = { index: ${i}, label: "row-${i}", payload: "chunk_${i % 17}_值" };`);
    }
  }
  lines.push("```", "", "代码块闭合后的结论段落：请核对 **三段分桶** 与 `src/engines/markdown/incrementalEngine.ts:12` 一致性。");
  return lines.join("\n");
}

function buildGfmTable220Doc() {
  const lines = [
    "以下为 220 行 GFM 管道表验收与浏览器帧率压测语料（含对齐、行内格式与单元格 `<br>`）：",
    "",
    "| 编号 | 模块名称 | 关键说明与代码引用 | 状态 |",
    "| ---: | :--- | :--- | :---: |",
  ];
  for (let i = 1; i <= 220; i++) {
    const badge = i % 5 === 0 ? "~~已替换~~" : i % 3 === 0 ? "**核心**" : "正常";
    const brPart = i % 4 === 0 ? `<br>第 ${i} 行补充说明` : "";
    lines.push(`| ${i} | 模块 \`mod_${String(i).padStart(3, "0")}\` | 处理 **任务 ${i}** 与 \`fn_${i}()\`${brPart} | ${badge} |`);
  }
  lines.push("", "220 行表格渲染结束，尾部段落用于确认表后块回落正常。");
  return lines.join("\n");
}

export const BENCH_CODE_400_DOC = buildCodeBlock420Doc();
export const BENCH_TABLE_200_DOC = buildGfmTable220Doc();

export const MULTILINE_HIGHLIGHT_DOC = [
  "跨行语法高亮状态机验收语料（覆盖多行字符串、块注释、模板字符串与 HTML 内嵌脚本）：",
  "",
  "### 1. Python 多行字符串",
  "",
  "```python",
  "def build_prompt(name: str) -> str:",
  '    banner = """',
  "    第一行：多行双引号字符串跨行保持 string token",
  "    第二行：包含关键字 def class return 不应误判为代码",
  "    第三行：包含中文标点「测试」与 12345",
  '    """',
  "    notes = '''",
  "    单引号多行字符串起始",
  "    if True: pass # 仍在字符串内部",
  "    '''",
  "    return f'{name}: {banner.strip()} / {notes.strip()}'",
  "```",
  "",
  "### 2. TypeScript 块注释与模板字符串",
  "",
  "```typescript",
  "/*",
  " * 块注释第 1 行：const fake = 123;",
  " * 块注释第 2 行：验证跨行 comment 状态不丢失",
  " * 块注释第 3 行：包含嵌套符号 // 与 `backtick`",
  " */",
  "export function renderBanner(user: string, count: number): string {",
  "  const template = `欢迎来到 Elves 工作区，",
  "当前用户：${user.toUpperCase()}，",
  "待处理任务数：${count + 1}，",
  "/* 模板字符串内文本不应被误判为块注释 */",
  "最后一行结束。`;",
  "  return template;",
  "}",
  "```",
  "",
  "### 3. HTML 内嵌脚本与样式",
  "",
  "```html",
  "<!doctype html>",
  '<html lang="zh-CN">',
  "  <head>",
  '    <meta charset="utf-8">',
  "    <style>",
  "      .bench-card {",
  "        color: #1f2328;",
  "        padding: 12px 16px;",
  "      }",
  "    </style>",
  "  </head>",
  "  <body>",
  '    <div id="stage">HTML 内嵌脚本验证</div>',
  "    <script>",
  "      /* 内嵌 JS 块注释",
  "         跨行继续保持脚本作用域 */",
  "      const items = [1, 2, 3].map(n => `item-${n}`);",
  '      const message = "ready:" + items.join(",");',
  "      console.log(message);",
  "    </script>",
  "  </body>",
  "</html>",
  "```",
].join("\n");

/**
 * 完整 Markdown 验收语料列表（14 篇，全部覆盖第 6.1 节第 1、2、3、8 条）。
 * 注意：`options` 中可序列化的字段将一并写入基准夹具 JSON；`skillLink` 与 `resolveImplicitFileRef` 通过命名策略标识复现。
 */
export const MARKDOWN_CORPUS = Object.freeze([
  {
    id: "short-reply",
    name: "短回复",
    categories: ["short-reply"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: "你好 **世界**！本次改动已完成，请查阅 [发布说明](https://example.com/release) 与行内代码 `npm run check`。",
  },
  {
    id: "long-cjk-en-mixed",
    name: "长篇中英混排（多段落/标题/引用/纯文本公式）",
    categories: ["long-cjk-en-mixed"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: [
      "# Elves 渲染管线架构说明 Architecture Overview",
      "",
      "在本次 Phase 1 收尾阶段，我们需要在 **PC `1366×768`** 与 **Mobile `390×844`** 两种视口下同时保证 60fps 流式输出与零视觉回退（Zero Visual Regression）。",
      "",
      "## 核心设计原则 Design Principles",
      "",
      "1. 线上效果由提交 `6072e9be6` 唯一定义，任何流式增量优化不得改变任意前缀的语义 HTML 输出。",
      "2. 数学公式按线上现状保持纯文本展示，例如 $E = mc^2$ 与 $$\\sum_{i=1}^{n} x_i = S$$ 均不启用 LaTeX 渲染。",
      "",
      "> 引用段落：当用户正在阅读上方历史消息时，新到达的流式内容必须保持已有选区与横向滚动位置稳定。",
      '> 第二行引用包含外链 [MDN Documentation](https://developer.mozilla.org/zh-CN/docs/Web/API/Selection "MDN 选区文档") 与斜体 *incremental parsing*。',
      "",
      "### 性能目标与实测口径",
      "",
      "我们在真实无头 Chromium 中测量三项指标：平均帧间隔（`< 17 ms`）、慢帧数（`> 25 ms` 记为慢帧，目标 `0`）以及单次尾部更新耗时 P95（`< 1.5 ms`）。",
      "",
      "---",
      "",
      "附注：特殊字符转义 `a < b && c > d`、反斜杠转义 \\*非斜体\\*、以及自动链接 <https://example.com/status?ok=1&v=2> 均须与旧版逐字节一致。",
    ].join("\n"),
  },
  {
    id: "code-block-420",
    name: "≥400 行单个代码块（420 行 TypeScript）",
    categories: ["code-block-400+"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: BENCH_CODE_400_DOC,
  },
  {
    id: "gfm-table-220",
    name: "≥200 行 GFM 表格（220 行）",
    categories: ["gfm-table-200+"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: BENCH_TABLE_200_DOC,
  },
  {
    id: "nested-lists",
    name: "嵌套列表与任务列表",
    categories: ["nested-lists"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: [
      "- 一级无序项 A",
      "  - 二级无序项 A.1，含 **加粗** 与 `code`",
      "    1. 三级有序项 A.1.1",
      "    2. 三级有序项 A.1.2",
      "  - 二级无序项 A.2",
      "- [x] 已完成任务：冻结基线副本",
      "- [ ] 待完成任务：采集新版浏览器帧率",
      "",
      "普通段落屏障（结束前一个松散列表）。",
      "",
      "1. 顶层有序项一",
      "   > 列表内嵌套引用块",
      "2. 顶层有序项二",
      "   ```js",
      "   const nested = true;",
      "   ```",
    ].join("\n"),
  },
  {
    id: "cjk-emphasis",
    name: "中文强调（D6 正例与防误伤负例）",
    categories: ["cjk-emphasis"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: [
      "正例一：这是**「全角直角引号加粗」**的句子，以及**（中文括号加粗）**效果。",
      "",
      "正例二：测试***「三重加粗斜体」***与~~（中文括号删除线）~~以及中文紧贴**《书名号》**后缀。",
      "",
      "负例保护：数学幂 2**(n) 和 2**(m)、导数 x**(a+b)**的导数、通配符 src/**/*.ts、参数解包 fn(**kwargs)、二级指针 int **ptr = NULL;、近似值 约 ~~100 次。",
    ].join("\n"),
  },
  {
    id: "reference-links",
    name: "引用式链接定义（含代码块内假定义）",
    categories: ["reference-links"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: [
      "请先对照 [架构方案][plan] 与 [验收规范][spec]，并参考 [旧版基线][baseline]。",
      "",
      "以下 Python 代码块内包含形似定义的文本，不应被误判为真实链接定义：",
      "",
      "```python",
      "if cache[key]:",
      "    print('[spec]: https://fake.invalid/ignored')",
      "```",
      "",
      "文末补充真实引用式链接定义：",
      "",
      '[plan]: https://example.com/elves/plan "Elves 重构方案"',
      "[spec]: https://example.com/elves/spec",
      "[baseline]: https://example.com/elves/6072e9be6",
    ].join("\n"),
  },
  {
    id: "mermaid-diagram",
    name: "Mermaid 图表块（流式未闭合至闭合）",
    categories: ["mermaid"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: [
      "增量渲染数据流如下：",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[流式文本追加] --> B[IncrementalPrefix 切分]",
      "  B --> C[marked 词法分析]",
      "  C --> D[DOMPurify 安全净化]",
      "  D --> E[Shiki 增量高亮]",
      "```",
      "",
      "图表闭合后的说明：渲染器须延迟至围栏闭合后才打上 `.mermaid-block` 标记。",
    ].join("\n"),
  },
  {
    id: "local-file-refs",
    name: "本地文件引用（隐式/行内代码/显式链接/URL 防误伤）",
    categories: ["local-file-refs"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: [
      "请检查裸路径 assets/harness/markdown-renderer.js:708 与 crates/elves-harness/src/lib.rs#L42。",
      "",
      "行内代码路径：`apps/elves-workspace/src/engines/markdown/MarkdownView.tsx` 与 `scripts/parity/engines/markdown-corpus.mjs`。",
      "",
      "显式 Markdown 本地链接：[查看渲染器](assets/harness/markdown-renderer.js#L10) 以及 [Windows 绝对路径](file:///E:/code/demo.rs#L18)。",
      "",
      "网络链接不得误判为本地文件：https://example.com/assets/app.js:8080 保持普通外链。",
    ].join("\n"),
  },
  {
    id: "skill-chips",
    name: "Skill 芯片与用户消息行内文件提及",
    categories: ["skill-chips"],
    streaming: true,
    remoteImages: [],
    options: {
      userMessage: true,
      skills: [
        { name: "root-cause-analysis", displayName: "Root Cause Analysis", path: "/skills/root-cause-analysis/SKILL.md" },
        { name: "git:commit", displayName: "Git Commit", path: "/skills/git-commit/SKILL.md" },
      ],
      slashSkills: [
        { name: "plan", command: "plan", displayName: "/plan", path: "/commands/plan.md" },
        { name: "review", command: "review", displayName: "/review", path: "/commands/review.md" },
      ],
      skillLinkKind: "demo-skill-link",
    },
    text: [
      "请使用 $root-cause-analysis 与 $git:commit，再配合 /plan 和 /review 排查问题。",
      '同时参考 @src/engines/markdown/markdownRenderer.ts、@"docs/design spec.md" 与 @\\\\wsl.localhost\\Ubuntu\\home\\dev\\main.rs。',
      "显式技能链接：[执行审查](skills/review/SKILL.md) 不得误伤普通路径 /usr/local/bin/node。",
    ].join("\n"),
  },
  {
    id: "inline-quotes",
    name: "行内引用（message / code 短引用与边界联动）",
    categories: ["inline-quotes"],
    streaming: true,
    remoteImages: [],
    options: {
      userMessage: true,
      inlineQuotes: [
        { placement: "inline", promptRange: [3, 12], kind: "message", role: "assistant", preview: "安全前沿边界切分", text: "安全前沿边界切分" },
        { placement: "inline", promptRange: [15, 32], kind: "code", role: "assistant", preview: "codeToTokens()", text: "codeToTokens()" },
      ],
    },
    // 索引按 Unicode 码点严格对应：
    // 0..3: "请核对"
    // 3..12: "「安全前沿边界切分」" (len 10 -> wait, let's compute accurately below)
    text: "请核对「安全前沿边界切分」与 `codeToTokens()` 的配合，再查看 @src/app.ts。",
  },
  {
    id: "highlight-multiline",
    name: "跨行高亮专项（多行字符串/块注释/模板字符串/HTML 内嵌脚本）",
    categories: ["highlight-multiline"],
    streaming: true,
    remoteImages: [],
    options: {},
    text: MULTILINE_HIGHLIGHT_DOC,
  },
  {
    id: "file-document-mode",
    name: "文件预览模式（fileDocument: true 与 Setext 标题）",
    categories: ["file-document"],
    streaming: true,
    remoteImages: [],
    options: { fileDocument: true },
    text: [
      "文件预览一级标题",
      "================",
      "",
      "文件预览二级标题",
      "----------------",
      "",
      "正文包含相对文件链接 [变更记录](docs/changelog.md) 与代码路径 `README.md`。",
    ].join("\n"),
  },
  {
    id: "streaming-edge-guards",
    name: "流式修复与 XSS 转义护栏（Goal 哨兵/未闭合定界符/原始 HTML）",
    categories: ["streaming-guards"],
    streaming: true,
    remoteImages: [{ source: "preview.png", url: "/api/images/abcdef0123456789abcdef01", name: "preview.png", mime: "image/png" }],
    options: {},
    text: [
      "验证 XSS 与原始 HTML 转义：<script>alert(1)</script> 以及 <img src=x onerror=alert(2)>。",
      "",
      "合法远程图片：![截图示例](preview.png)，表格与正文纯换行：第一行<br>第二行<br/>第三行。",
      "",
      "代码块内哨兵须保留：",
      "",
      "```html",
      "<!-- GOAL_COMPLETE -->",
      "```",
      "",
      "正文尾部哨兵须在流式与定态剥离。<!-- GOAL_COMPLETE -->",
    ].join("\n"),
  },
]);

// 精确修正 inline-quotes 语料的 Unicode 码点区间，避免手算下标偏差。
function resolveInlineQuoteOptions(item) {
  if (item.id !== "inline-quotes") return item.options;
  const chars = [...item.text];
  const findRange = needle => {
    const idx = item.text.indexOf(needle);
    if (idx < 0) throw new Error(`inline-quotes 语料未找到标记：${needle}`);
    const start = [...item.text.slice(0, idx)].length;
    const end = start + [...needle].length;
    if (chars.slice(start, end).join("") !== needle) {
      throw new Error(`inline-quotes 码点区间校验失败：${needle}`);
    }
    return [start, end];
  };
  return {
    ...item.options,
    inlineQuotes: [
      {
        placement: "inline",
        promptRange: findRange("「安全前沿边界切分」"),
        kind: "message",
        role: "assistant",
        preview: "安全前沿边界切分",
        text: "安全前沿边界切分",
      },
      {
        placement: "inline",
        promptRange: findRange("`codeToTokens()`"),
        kind: "code",
        role: "assistant",
        preview: "codeToTokens()",
        text: "codeToTokens()",
      },
    ],
  };
}

export function buildRendererOptionsForCorpusItem(item) {
  const base = resolveInlineQuoteOptions(item);
  const opts = { ...base };
  if (opts.skillLinkKind === "demo-skill-link") {
    delete opts.skillLinkKind;
    opts.skillLink = (href, label) => {
      if (String(href || "").endsWith("SKILL.md")) {
        return { name: "review", displayName: label || "Review", path: String(href) };
      }
      return null;
    };
  }
  return opts;
}

export function serializeCorpusItemOptions(item) {
  const resolved = resolveInlineQuoteOptions(item);
  return JSON.parse(JSON.stringify(resolved));
}
