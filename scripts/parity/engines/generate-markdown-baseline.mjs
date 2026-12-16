#!/usr/bin/env node
/**
 * Markdown 旧版基线输出生成器（E2 组，对应执行提示词第 6.1 节第 1、2、3、8 条）。
 *
 * 直接调用 `temp/baseline-6072e9be6/assets/harness/` 下的：
 * - `markdown-renderer.js`
 * - `markdown.js`
 * - `vendor/marked.esm.js`
 * - `vendor/dompurify.esm.js`
 *
 * 为全部语料 × 4 种固定分片策略（1、3、17、固定种子随机 1～19 字符）记录每个前缀的旧版渲染输出 SHA-256、
 * 字节长度、旧版累计分词字符数以及对照夹具，写入 `temp/engine-baselines/markdown/`。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CHUNK_STRATEGIES,
  MARKDOWN_CORPUS,
  MARKDOWN_CORPUS_VERSION,
  RANDOM_CHUNK_SEED,
  buildRendererOptionsForCorpusItem,
  serializeCorpusItemOptions,
  sliceTextByStrategy,
} from "./markdown-corpus.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const BASELINE_HARNESS_DIR = path.join(REPO_ROOT, "temp", "baseline-6072e9be6", "assets", "harness");
const OUTPUT_ROOT = path.join(REPO_ROOT, "temp", "engine-baselines", "markdown");
const FIXTURES_DIR = path.join(OUTPUT_ROOT, "fixtures");
const SHORT_DOC_FULL_HTML_THRESHOLD = 2000;

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function installMinimalBrowserGlobalsForBaseline() {
  if (typeof globalThis.document === "undefined") {
    globalThis.document = {
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll() {
        return [];
      },
      documentElement: { dataset: {} },
    };
  }
  if (typeof globalThis.window === "undefined") {
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
    };
  }
}

function pickCheckpointIndices(totalSteps) {
  if (totalSteps <= 0) return [];
  if (totalSteps <= 24) {
    return Array.from({ length: totalSteps }, (_, idx) => idx);
  }
  const picked = new Set([0, 1, 2, 3, 4, totalSteps - 3, totalSteps - 2, totalSteps - 1]);
  const sampleCount = 20;
  for (let i = 1; i < sampleCount; i++) {
    picked.add(Math.floor((i * (totalSteps - 1)) / sampleCount));
  }
  return [...picked].sort((a, b) => a - b);
}

async function loadBaselineMarkdownRuntime() {
  const requiredFiles = ["markdown-renderer.js", "markdown.js", "vendor/marked.esm.js", "vendor/dompurify.esm.js"];
  for (const rel of requiredFiles) {
    const abs = path.join(BASELINE_HARNESS_DIR, rel);
    if (!existsSync(abs)) {
      throw new Error(`缺少 6072e9be6 基线文件：${abs}`);
    }
  }

  installMinimalBrowserGlobalsForBaseline();

  const [rendererMod, markdownMod, markedMod, purifyMod] = await Promise.all([
    import(pathToFileURL(path.join(BASELINE_HARNESS_DIR, "markdown-renderer.js")).href),
    import(pathToFileURL(path.join(BASELINE_HARNESS_DIR, "markdown.js")).href),
    import(pathToFileURL(path.join(BASELINE_HARNESS_DIR, "vendor/marked.esm.js")).href),
    import(pathToFileURL(path.join(BASELINE_HARNESS_DIR, "vendor/dompurify.esm.js")).href),
  ]);

  const lexCounter = { calls: 0, totalInputChars: 0 };
  const BaseMarked = markedMod.Marked;

  class CountingMarked extends BaseMarked {
    constructor(...args) {
      super(...args);
      this.use({
        hooks: {
          preprocess(src) {
            lexCounter.calls += 1;
            lexCounter.totalInputChars += String(src ?? "").length;
            return src;
          },
        },
      });
    }

    lexer(src, opt) {
      lexCounter.calls += 1;
      lexCounter.totalInputChars += String(src ?? "").length;
      return super.lexer(src, opt);
    }
  }

  let dompurifySupported = false;
  let dompurifyVersion = "";
  const vendorCreateDOMPurify = purifyMod.default;
  const hooks = new Map();
  const createDOMPurifyAdapter = win => {
    const raw = typeof vendorCreateDOMPurify === "function" ? vendorCreateDOMPurify(win) : vendorCreateDOMPurify;
    dompurifySupported = Boolean(raw?.isSupported);
    dompurifyVersion = String(raw?.version || "");
    return {
      version: dompurifyVersion,
      isSupported: dompurifySupported,
      addHook(entryPoint, fn) {
        hooks.set(entryPoint, fn);
        if (typeof raw?.addHook === "function") return raw.addHook(entryPoint, fn);
      },
      sanitize(dirty, cfg) {
        if (raw?.isSupported && typeof raw?.sanitize === "function") {
          return raw.sanitize(dirty, cfg);
        }
        // Node 无真实 DOM 时 vendor/dompurify.esm.js 返回 isSupported=false，
        // 与 scripts/phase1-incremental-markdown.test.mjs 保持同一 Node 无 DOM 对照口径。
        return String(dirty ?? "");
      },
    };
  };

  const baselineRenderer = rendererMod.createMarkdownRenderer({
    marked: markedMod.marked,
    Marked: CountingMarked,
    Renderer: markedMod.Renderer,
    createDOMPurify: createDOMPurifyAdapter,
  });

  return {
    baselineRenderer,
    stabilizeStreamingMarkdown: markdownMod.stabilizeStreamingMarkdown,
    stripGoalSentinelForDisplay: markdownMod.stripGoalSentinelForDisplay,
    dompurifySupported,
    dompurifyVersion,
    hookNames: [...hooks.keys()],
    resetLexCounter() {
      lexCounter.calls = 0;
      lexCounter.totalInputChars = 0;
    },
    readLexCounter() {
      return { calls: lexCounter.calls, totalInputChars: lexCounter.totalInputChars };
    },
  };
}

async function main() {
  const startedAt = Date.now();
  await mkdir(FIXTURES_DIR, { recursive: true });

  const runtime = await loadBaselineMarkdownRuntime();
  const corpusSummaries = [];
  let grandTotalSteps = 0;
  let grandTotalTokenizedChars = 0;

  for (let corpusIndex = 0; corpusIndex < MARKDOWN_CORPUS.length; corpusIndex++) {
    const item = MARKDOWN_CORPUS[corpusIndex];
    const renderOptions = buildRendererOptionsForCorpusItem(item);
    const serializedOptions = serializeCorpusItemOptions(item);
    const remoteImages = item.remoteImages || [];
    const isShortDoc = item.text.length <= SHORT_DOC_FULL_HTML_THRESHOLD;

    // 最终定态渲染（与旧版 conversation-pane 非流式定态口径一致：剥离非流式 Goal 哨兵）
    runtime.resetLexCounter();
    const finalInput = item.options?.userMessage ? item.text : runtime.stripGoalSentinelForDisplay(item.text, { streaming: false });
    const finalHtml = runtime.baselineRenderer.markdown(finalInput, remoteImages, renderOptions);
    const finalLex = runtime.readLexCounter();
    const finalSha256 = sha256Hex(finalHtml);
    const finalByteLength = Buffer.byteLength(finalHtml, "utf8");

    const strategySummaries = {};
    const strategyFixtures = {};

    for (let stratIndex = 0; stratIndex < CHUNK_STRATEGIES.length; stratIndex++) {
      const strategy = CHUNK_STRATEGIES[stratIndex];
      const seedOffset = corpusIndex * 997 + stratIndex * 31;
      const chunks = sliceTextByStrategy(item.text, strategy, seedOffset);
      const chunkLengths = chunks.map(c => c.length);
      const checkpointSet = new Set(pickCheckpointIndices(chunks.length));
      const storeAllHtml = isShortDoc && (strategy.id === "fixed_17" || strategy.id === "random_1_19");

      runtime.resetLexCounter();
      let prefix = "";
      let stabilizedTotalChars = 0;
      const prefixSha256s = [];
      const prefixByteLengths = [];
      const checkpoints = [];
      const fullPrefixHtmls = storeAllHtml ? [] : null;

      for (let step = 0; step < chunks.length; step++) {
        prefix += chunks[step];
        const stabilized = item.options?.userMessage ? prefix : runtime.stabilizeStreamingMarkdown(prefix);
        stabilizedTotalChars += stabilized.length;
        const html = runtime.baselineRenderer.markdown(stabilized, remoteImages, renderOptions);
        const hash = sha256Hex(html);
        const bytes = Buffer.byteLength(html, "utf8");
        prefixSha256s.push(hash);
        prefixByteLengths.push(bytes);

        if (fullPrefixHtmls) {
          fullPrefixHtmls.push(html);
        } else if (checkpointSet.has(step)) {
          checkpoints.push({
            stepIndex: step,
            prefixLength: prefix.length,
            stabilizedLength: stabilized.length,
            sha256: hash,
            byteLength: bytes,
            html,
          });
        }
      }

      const lexResult = runtime.readLexCounter();
      const aggregateSha256 = sha256Hex(prefixSha256s.join("\n"));
      grandTotalSteps += chunks.length;
      grandTotalTokenizedChars += lexResult.totalInputChars;

      strategySummaries[strategy.id] = {
        strategy: strategy.id,
        label: strategy.label,
        seedOffset: strategy.kind === "random" ? seedOffset : null,
        stepCount: chunks.length,
        oldLexCalls: lexResult.calls,
        oldTotalTokenizedChars: lexResult.totalInputChars,
        stabilizedTotalChars,
        tokenizationRatioVsDocLen: Number((lexResult.totalInputChars / Math.max(1, item.text.length)).toFixed(2)),
        lastStepSha256: prefixSha256s.at(-1) || "",
        lastStepMatchesFinal: prefixSha256s.at(-1) === finalSha256,
        aggregatePrefixSha256: aggregateSha256,
      };

      strategyFixtures[strategy.id] = {
        strategy: strategy.id,
        seedOffset: strategy.kind === "random" ? seedOffset : null,
        stepCount: chunks.length,
        chunkLengths,
        oldLexCalls: lexResult.calls,
        oldTotalTokenizedChars: lexResult.totalInputChars,
        aggregatePrefixSha256: aggregateSha256,
        prefixSha256s,
        prefixByteLengths,
        ...(fullPrefixHtmls ? { prefixHtmls: fullPrefixHtmls } : { checkpoints }),
      };
    }

    const fixtureRelPath = `temp/engine-baselines/markdown/fixtures/${item.id}.json`;
    const fixturePayload = {
      schemaVersion: 1,
      corpusVersion: MARKDOWN_CORPUS_VERSION,
      baselineCommit: "6072e9be6",
      id: item.id,
      name: item.name,
      categories: item.categories,
      textLength: item.text.length,
      lineCount: item.text.split("\n").length,
      text: item.text,
      remoteImages,
      options: serializedOptions,
      finalOutput: {
        sha256: finalSha256,
        byteLength: finalByteLength,
        lexInputChars: finalLex.totalInputChars,
        html: finalHtml,
      },
      strategies: strategyFixtures,
    };
    await writeFile(path.join(FIXTURES_DIR, `${item.id}.json`), JSON.stringify(fixturePayload), "utf8");

    corpusSummaries.push({
      id: item.id,
      name: item.name,
      categories: item.categories,
      textLength: item.text.length,
      lineCount: item.text.split("\n").length,
      finalSha256,
      finalByteLength,
      fixturePath: fixtureRelPath,
      strategies: strategySummaries,
    });

    process.stdout.write(
      `[markdown-baseline] ${item.id} (${item.text.length} chars, ${item.text.split("\n").length} lines): ` +
        `fixed_1=${strategySummaries.fixed_1.oldTotalTokenizedChars} tokChars, ` +
        `fixed_17=${strategySummaries.fixed_17.oldTotalTokenizedChars} tokChars, ` +
        `random=${strategySummaries.random_1_19.oldTotalTokenizedChars} tokChars\n`,
    );
  }

  const summary = {
    schemaVersion: 1,
    corpusVersion: MARKDOWN_CORPUS_VERSION,
    baselineCommit: "6072e9be6",
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    randomSeed: RANDOM_CHUNK_SEED,
    baselineSources: [
      "temp/baseline-6072e9be6/assets/harness/markdown-renderer.js",
      "temp/baseline-6072e9be6/assets/harness/markdown.js",
      "temp/baseline-6072e9be6/assets/harness/vendor/marked.esm.js",
      "temp/baseline-6072e9be6/assets/harness/vendor/dompurify.esm.js",
    ],
    dompurifyMode: runtime.dompurifySupported ? "real-dom" : "node-vendor-dompurify-passthrough",
    dompurifyVersion: runtime.dompurifyVersion,
    dompurifyHooksRegistered: runtime.hookNames,
    corpusCount: corpusSummaries.length,
    strategyCount: CHUNK_STRATEGIES.length,
    totalPrefixEvaluations: grandTotalSteps,
    grandTotalOldTokenizedChars: grandTotalTokenizedChars,
    strategies: CHUNK_STRATEGIES,
    corpora: corpusSummaries,
  };

  const summaryPath = path.join(OUTPUT_ROOT, "baseline-summary.json");
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  process.stdout.write(
    `[markdown-baseline] 完成：${corpusSummaries.length} 篇语料，共 ${grandTotalSteps} 个前缀，旧版累计分词 ${grandTotalTokenizedChars} 字符，耗时 ${summary.durationMs}ms\n`,
  );
}

main().catch(err => {
  console.error("[markdown-baseline] 失败：", err);
  process.exit(1);
});
