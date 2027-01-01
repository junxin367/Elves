// E30（阶段 4 · 4-3 / OPT-031 编辑区图片附件 Worker 离线程转码）：
// 在真实无头 Chromium 流式输出进行期间，连续向会话编辑区粘贴 4 张高分辨率合法 24-bit BMP 二进制图片，
// 通过 PerformanceObserver("longtask") 监测图片转码窗口内的主线程 > 50ms 长任务阻塞次数（E30.longTasksOver50Ms），
// 并核验 4 张 BMP 均真实完成 BMP -> PNG 转码上传且编辑区 4 张附件缩略图全部成功加载。
// 三态判定：
// - unmeasured（2）：forceUnmeasured=true、编辑区选择器未命中、未处于活跃流式输出、未真实命中 4 次 BMP->PNG 转码或 4 张缩略图未全部就绪；
// - failed（1）：转码窗口内主线程 > 50ms 长任务数 longTasksOver50Ms > limits["E30.longTasksOver50Ms"]（默认 0）；
// - passed（0）：4 张高分辨率 BMP 缩略图全部就绪且转码期主线程 > 50ms 长任务数为 0。

import path from "node:path";
import { pathToFileURL } from "node:url";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { DEFAULT_FIXTURES_DIR, buildHistory, openWorkspaceApp, runSingleCheckScenarioCli, startRecordedAgyStream } from "../replay.mjs";

const THREAD_ID = "th-conv-rich";
const DEFAULT_COMPOSER_SELECTOR = "form.composer";
const BMP_COUNT = 4;
const BMP_WIDTH = 2400;
const BMP_HEIGHT = 1600;

export const E30_DEFAULT_LIMITS = Object.freeze({
  "E30.longTasksOver50Ms": 0,
});

function hasPngMagicSignature(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

/**
 * 程序化构造合法的 24-bit 无压缩高熵 BMP 二进制 Buffer（BM 魔数 + 14 字节文件头 + 40 字节 BITMAPINFOHEADER + 4 字节对齐 BGR 像素行）。
 * 使用确定性高熵纹理填充像素，确保真实还原高分辨率位图解码与 PNG DEFLATE 编码负载。
 */
function buildHighRes24BitBmpBuffer(width, height, seedIndex) {
  const rowStride = (width * 3 + 3) & ~3;
  const pixelBytes = rowStride * height;
  const headerBytes = 14 + 40;
  const totalBytes = headerBytes + pixelBytes;
  const buf = Buffer.allocUnsafe(totalBytes);

  // BITMAPFILEHEADER (14 bytes)
  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  buf.writeUInt32LE(totalBytes, 2);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt16LE(0, 8);
  buf.writeUInt32LE(headerBytes, 10);

  // BITMAPINFOHEADER (40 bytes)
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26); // biPlanes = 1
  buf.writeUInt16LE(24, 28); // biBitCount = 24
  buf.writeUInt32LE(0, 30); // BI_RGB = 0
  buf.writeUInt32LE(pixelBytes, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);
  buf.writeUInt32LE(0, 46);
  buf.writeUInt32LE(0, 50);

  let state = (0x9e3779b9 * (seedIndex + 1)) >>> 0;
  if (state === 0) state = 0x6d2b79f5;

  for (let y = 0; y < height; y += 1) {
    const rowOffset = headerBytes + y * rowStride;
    let p = rowOffset;
    for (let x = 0; x < width; x += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      const v = state >>> 0;
      buf[p] = v & 0xff;
      buf[p + 1] = (v >>> 8) & 0xff;
      buf[p + 2] = (v >>> 16) & 0xff;
      p += 3;
    }
    for (let pad = width * 3; pad < rowStride; pad += 1) {
      buf[rowOffset + pad] = 0;
    }
  }

  return buf;
}

/**
 * 在 mock.server 上挂载 /__e30-fixture/<idx>.bmp 预取端点与 /api/input-files 统一暂存上传/缩略图读取路由，
 * 同时记录每次上传附件的真实二进制魔数（核验 BMP 已在客户端完成 PNG 转码而非原样透传）。
 */
function attachStagedImageAndFixtureRoutes(server, bmpBuffers) {
  const stagedBlobs = new Map();
  const uploads = [];
  let slotSeq = 0;

  const originalListeners = server.listeners("request");
  server.removeAllListeners("request");

  const handler = async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const { pathname } = reqUrl;

    const fixtureMatch = /^\/__e30-fixture\/(\d+)\.bmp$/u.exec(pathname);
    if (fixtureMatch && req.method === "GET") {
      const idx = Number(fixtureMatch[1]) - 1;
      const bmp = bmpBuffers[idx];
      if (!bmp) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/bmp",
        "Content-Length": String(bmp.length),
        "Cache-Control": "no-store",
      });
      res.end(bmp);
      return;
    }

    if ((pathname === "/api/input-files" || pathname === "/api/desktop/input-files") && req.method === "POST") {
      try {
        const chunks = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks);
        const contentType = String(req.headers["content-type"] || "");
        const form = await new Response(rawBody, {
          headers: contentType ? { "content-type": contentType } : {},
        }).formData();
        const manifest = JSON.parse(String(form.get("manifest") || "[]"));
        const files = form.getAll("file");
        slotSeq += 1;
        const slotId = `e3000000-0000-4000-8000-${String(slotSeq).padStart(12, "0")}`;

        const stagedInputs = [];
        for (let i = 0; i < manifest.length; i += 1) {
          const entry = manifest[i];
          const part = files[i];
          const fileBuf = part && typeof part.arrayBuffer === "function" ? Buffer.from(await part.arrayBuffer()) : Buffer.alloc(0);
          const isPng = hasPngMagicSignature(fileBuf);
          const isBmp = fileBuf.length >= 2 && fileBuf[0] === 0x42 && fileBuf[1] === 0x4d;
          stagedBlobs.set(`${slotId}:${i}`, fileBuf);
          uploads.push({
            slotId,
            index: i,
            name: String(entry?.name || ""),
            byteLength: fileBuf.length,
            isPng,
            isBmp,
          });
          stagedInputs.push({
            kind: entry.kind,
            name: entry.name,
            size: entry.size,
            staged: {
              id: slotId,
              index: i,
              entries: 1,
            },
          });
        }

        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ ok: true, inputs: stagedInputs }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, message: String(err?.message || err) }));
      }
      return;
    }

    const imageMatch = /^\/api\/(?:desktop\/)?input-files\/([0-9a-f-]{36})\/(\d+)\/image(?:\/thumbnail)?$/u.exec(pathname);
    if (imageMatch && (req.method === "HEAD" || req.method === "GET")) {
      const key = `${imageMatch[1]}:${Number(imageMatch[2])}`;
      const stored = stagedBlobs.get(key);
      if (!stored) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": String(stored.length),
        "Cache-Control": "no-store",
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(stored);
      }
      return;
    }

    for (const orig of originalListeners) {
      orig.call(server, req, res);
    }
  };

  server.on("request", handler);
  return {
    getUploads: () => [...uploads],
    restore: () => {
      server.removeListener("request", handler);
      for (const orig of originalListeners) {
        server.on("request", orig);
      }
    },
  };
}

export async function runE30({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {}, forceUnmeasured = false, selectorOverride } = {}) {
  const rerunCmd = "npm run experience:check -- --only E30";
  const composerSelector = selectorOverride || DEFAULT_COMPOSER_SELECTOR;
  const limLongTasks = limits["E30.longTasksOver50Ms"] ?? E30_DEFAULT_LIMITS["E30.longTasksOver50Ms"];

  if (forceUnmeasured) {
    return [
      makeCheckResult({
        id: "E30",
        target: "image-worker-transcode",
        device: "电脑",
        unmeasuredReasons: ["forceUnmeasured=true 破坏性自检注入"],
        preconditions: { forceUnmeasured: true },
        rerunCmd,
      }),
    ];
  }

  const bmpBuffers = Array.from({ length: BMP_COUNT }, (_, idx) => buildHighRes24BitBmpBuffer(BMP_WIDTH, BMP_HEIGHT, idx));
  const baseHistory = buildHistory(8);

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    mobile: false,
    desktop: true,
    width: 1440,
    height: 900,
    cpu: 1,
    patchState: base => ({
      threads: {
        ...base.threads,
        [THREAD_ID]: {
          ...base.threads[THREAD_ID],
          backend: "antigravity",
          instanceId: "antigravity:local",
        },
      },
    }),
  });

  const routeCtl = attachStagedImageAndFixtureRoutes(app.mock.server, bmpBuffers);

  try {
    const { cdp, mock } = app;

    await waitForPageCondition(
      cdp,
      `(() => {
        const s = window.__ux?.scroller?.();
        return Boolean(s && s.querySelectorAll('[data-index], .message[data-item-id]').length >= 2);
      })()`,
      { timeoutMs: 15000 },
    );
    await sleep(300);

    const selectorMatched = await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(composerSelector)}))`);
    if (!selectorMatched) {
      const pageErrors = await cdp.eval("window.__ux?.errors ?? []");
      return [
        makeCheckResult({
          id: "E30",
          target: "image-worker-transcode",
          device: "电脑",
          errors: pageErrors,
          unmeasuredReasons: [`编辑区选择器未命中：${composerSelector}`],
          preconditions: { composerSelector, selectorMatched: false },
          rerunCmd,
        }),
      ];
    }

    // 预先在浏览器内存中拉取 4 张高分辨率 BMP File 对象（不计入流式期间转码监测窗口，排除测试夹具构造开销）
    const prefetchedCount = await cdp.eval(`(async () => {
      const files = [];
      for (let i = 1; i <= ${BMP_COUNT}; i += 1) {
        const res = await fetch("/__e30-fixture/" + i + ".bmp", { cache: "no-store" });
        if (!res.ok) throw new Error("BMP 夹具加载失败: " + res.status);
        const blob = await res.blob();
        files.push(new File([blob], "e30-highres-" + i + ".bmp", { type: "image/bmp" }));
      }
      window.__e30PrefetchedBmpFiles = files;
      return files.length;
    })()`);

    // 启动真实录制节律的长流式回复，确保整个 4 张 BMP 贴图期间持续处于活跃流式输出态
    const stream = startRecordedAgyStream({
      fixturesDir,
      mock,
      threadId: THREAD_ID,
      baseHistory,
      repeats: 5,
    });
    await stream.textStarted;

    // 等待流式回复真实开始上屏后再进入贴图转码测量
    await waitForPageCondition(
      cdp,
      `(() => {
        const s = window.__ux?.scroller?.();
        if (!s) return false;
        const ids = ${JSON.stringify(stream.answerIds)};
        let chars = 0;
        for (const id of ids) {
          const row = s.querySelector('[data-row-id="' + id + '"]');
          if (row) chars += (row.textContent || "").trim().length;
        }
        return chars >= 30;
      })()`,
      { timeoutMs: 10000, intervalMs: 25 },
    ).catch(() => {});

    // 启动 PerformanceObserver("longtask") 监测，并逐张触发 4 次真实 ClipboardEvent("paste")
    let probeReport;
    try {
      probeReport = await cdp.eval(`(async () => {
      const composer = document.querySelector(${JSON.stringify(composerSelector)});
      const pasteTarget =
        composer?.querySelector('[data-role="prosemirror-host"] .ProseMirror') ||
        composer?.querySelector('[data-role="prosemirror-host"]') ||
        composer;
      const files = window.__e30PrefetchedBmpFiles || [];
      if (!composer || !pasteTarget || files.length !== ${BMP_COUNT}) {
        return {
          supportedLongTaskObserver: false,
          pasteWindows: [],
          longTasksInWindows: [],
          loadedThumbnails: 0,
          inlineFallbackCount: 0,
          streamCharsBefore: 0,
          streamCharsAfter: 0,
        };
      }

      const readStreamChars = () => {
        const s = window.__ux?.scroller?.();
        if (!s) return 0;
        const ids = ${JSON.stringify(stream.answerIds)};
        let chars = 0;
        for (const id of ids) {
          const row = s.querySelector('[data-row-id="' + id + '"]');
          if (row) chars += (row.textContent || "").trim().length;
        }
        return chars;
      };

      const observedLongTasks = [];
      let observer = null;
      let mainThreadCanvasTranscodes = 0;
      const origToBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (...args) {
        mainThreadCanvasTranscodes += 1;
        return origToBlob.apply(this, args);
      };
      const supportedLongTaskObserver =
        typeof PerformanceObserver === "function" &&
        Array.isArray(PerformanceObserver.supportedEntryTypes) &&
        PerformanceObserver.supportedEntryTypes.includes("longtask");

      if (supportedLongTaskObserver) {
        observer = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            if (entry.duration > 50) {
              observedLongTasks.push({
                startTime: entry.startTime,
                duration: entry.duration,
                endTime: entry.startTime + entry.duration,
              });
            }
          }
        });
        observer.observe({ type: "longtask", buffered: false });
      }

      const streamCharsBefore = readStreamChars();
      const pasteWindows = [];

      try {
      for (let i = 0; i < files.length; i += 1) {
        const dt = new DataTransfer();
        dt.items.add(files[i]);
        const expectedCount = i + 1;
        const startMs = performance.now();
        const pasteEv = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        pasteTarget.dispatchEvent(pasteEv);

        const deadline = performance.now() + 25000;
        let readyCount = 0;
        while (performance.now() < deadline) {
          const imgs = Array.from(composer.querySelectorAll("img.composer-attachment-image"));
          readyCount = imgs.filter(img => img.complete && img.naturalWidth > 0).length;
          if (readyCount >= expectedCount) break;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const endMs = performance.now();
        pasteWindows.push({
          index: i + 1,
          startMs,
          endMs,
          elapsedMs: endMs - startMs,
          readyCount,
        });
      }

      // 额外等待一轮宏任务以收集末尾 PerformanceObserver 回调批次
      await new Promise(resolve => setTimeout(resolve, 80));
      } finally {
        HTMLCanvasElement.prototype.toBlob = origToBlob;
        if (observer) observer.disconnect();
      }

      const streamCharsAfter = readStreamChars();
      const finalImgs = Array.from(composer.querySelectorAll("img.composer-attachment-image"));
      const loadedImgs = finalImgs.filter(img => img.complete && img.naturalWidth > 0);
      const inlineFallbackCount = loadedImgs.filter(img => String(img.getAttribute("src") || "").startsWith("data:image/png;base64,")).length;

      const longTasksInWindows = observedLongTasks.filter(task =>
        pasteWindows.some(win => task.endTime >= win.startMs && task.startTime <= win.endMs),
      );

      return {
        supportedLongTaskObserver,
        pasteWindows,
        longTasksInWindows,
        mainThreadCanvasTranscodes,
        loadedThumbnails: loadedImgs.length,
        naturalDimensions: loadedImgs.map(img => [img.naturalWidth, img.naturalHeight]),
        inlineFallbackCount,
        streamCharsBefore,
        streamCharsAfter,
      };
    })()`);
    } finally {
      stream.stop();
      await stream.done.catch(() => {});
    }

    const uploads = routeCtl.getUploads();
    const validPngUploads = uploads.filter(u => u.isPng && !u.isBmp && u.byteLength > 0);
    const transcodedCount = validPngUploads.length + (probeReport.inlineFallbackCount ?? 0);
    const pageErrors = await cdp.eval("window.__ux?.errors ?? []");

    const reasons = [];
    if (prefetchedCount !== BMP_COUNT) {
      reasons.push(`预取高分辨率 BMP 夹具数量不足（prefetched=${prefetchedCount}/${BMP_COUNT}）`);
    }
    if (!probeReport.supportedLongTaskObserver) {
      reasons.push("当前浏览器环境不支持 PerformanceObserver('longtask')");
    }
    if ((probeReport.streamCharsBefore ?? 0) < 20) {
      reasons.push(`贴图转码开始时流式回复尚未进入活跃输出态（streamCharsBefore=${probeReport.streamCharsBefore ?? 0}）`);
    }
    if ((probeReport.streamCharsAfter ?? 0) <= (probeReport.streamCharsBefore ?? 0)) {
      reasons.push(`贴图转码期间流式输出停滞未推进（before=${probeReport.streamCharsBefore ?? 0}, after=${probeReport.streamCharsAfter ?? 0}）`);
    }
    if ((probeReport.loadedThumbnails ?? 0) < BMP_COUNT) {
      reasons.push(`编辑区已就绪缩略图不足 ${BMP_COUNT} 张（loadedThumbnails=${probeReport.loadedThumbnails ?? 0}）`);
    }
    if (transcodedCount < BMP_COUNT) {
      reasons.push(`未真实捕获到 ${BMP_COUNT} 次 BMP -> PNG 转码产物（validPngUploads=${validPngUploads.length}，uploads=${uploads.length}）`);
    }
    if (uploads.some(u => u.isBmp)) {
      reasons.push("检测到原始 BMP 未经 PNG 转码直接上传");
    }

    const longTasksOver50Ms = Array.isArray(probeReport.longTasksInWindows) ? probeReport.longTasksInWindows.length : 0;
    const maxLongTaskMs = longTasksOver50Ms > 0 ? round1(Math.max(...probeReport.longTasksInWindows.map(item => item.duration))) : 0;
    const mainThreadCanvasTranscodes = Number(probeReport.mainThreadCanvasTranscodes ?? 0);
    const passed = reasons.length === 0 && longTasksOver50Ms <= limLongTasks && mainThreadCanvasTranscodes === 0;

    return [
      makeCheckResult({
        id: "E30",
        target: "image-worker-transcode",
        device: "电脑",
        passed,
        errors: pageErrors,
        unmeasuredReasons: reasons,
        preconditions: {
          composerSelector,
          bmpResolution: `${BMP_WIDTH}x${BMP_HEIGHT}`,
          bmpCount: BMP_COUNT,
          streamCharsBefore: probeReport.streamCharsBefore ?? 0,
          streamCharsAfter: probeReport.streamCharsAfter ?? 0,
          loadedThumbnails: probeReport.loadedThumbnails ?? 0,
          validPngUploads: validPngUploads.length,
          pasteWindows: (probeReport.pasteWindows ?? []).map(w => ({
            index: w.index,
            elapsedMs: round1(w.elapsedMs),
            readyCount: w.readyCount,
          })),
        },
        value: {
          longTasksOver50Ms,
          maxLongTaskMs,
          mainThreadCanvasTranscodes,
          loadedThumbnails: probeReport.loadedThumbnails ?? 0,
          validPngUploads: validPngUploads.length,
        },
        limit: {
          longTasksOver50Ms: limLongTasks,
          mainThreadCanvasTranscodes: 0,
        },
        summary: `流式期间连续粘贴 ${BMP_COUNT} 张 ${BMP_WIDTH}×${BMP_HEIGHT} 24-bit BMP：缩略图就绪 ${probeReport.loadedThumbnails ?? 0}/${BMP_COUNT}，PNG 转码回执 ${validPngUploads.length}/${BMP_COUNT}，主线程画布转码 ${mainThreadCanvasTranscodes} 次（上限 0），>50ms 长任务 ${longTasksOver50Ms} 次（最慢 ${maxLongTaskMs}ms，上限 ≤${limLongTasks} 次）`,
        rerunCmd,
      }),
    ];
  } finally {
    routeCtl.restore();
    await app.close();
  }
}

if (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSingleCheckScenarioCli(args => runE30({ assetRoot: args.assets, fixturesDir: args.fixtures }));
}
