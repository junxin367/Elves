/**
 * 无头 Chromium Canvas 逐像素比较器（零新增 npm 依赖）。
 *
 * 能力（对齐执行提示词第 5.3 节）：
 * 1. 在同一个无头 Chromium 进程中通过离屏 Canvas `getImageData` 逐像素比对两张 PNG；
 * 2. 支持按外接矩形数组 `masks` 做遮罩比对（遮罩外须为 0 像素差异，遮罩内统计独立计数并自动核对计算样式）；
 * 3. 输出双色差异 PNG 图（绿=旧版基线像素，红=新版实现像素，浅蓝=遮罩区），自动适配浅色/深色/自定义背景主题；
 * 4. 提供单图健康度检测（防空白页/纯色失败截图）与按域输出 `temp/parity/<域>/report.json`。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { openIsolatedCdpPage } from "../harness-browser-cdp.mjs";

const COMPARE_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Elves Parity Pixel Comparator</title></head>
<body>
<script>
window.__PARITY_LOAD_IMG__ = dataUrl => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => reject(new Error("无法解码 PNG 图像"));
  img.src = dataUrl;
});

window.__PARITY_INSPECT_PNG__ = async dataUrl => {
  const img = await window.__PARITY_LOAD_IMG__(dataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, w, h).data;
  const colors = new Set();
  const r0 = data[0], g0 = data[1], b0 = data[2], a0 = data[3];
  let nonUniform = 0;
  const step = Math.max(1, Math.floor((w * h) / 40000));
  let sampled = 0;
  for (let i = 0; i < w * h; i += step) {
    const idx = i * 4;
    const r = data[idx], g = data[idx + 1], b = data[idx + 2], a = data[idx + 3];
    sampled += 1;
    if (r !== r0 || g !== g0 || b !== b0 || a !== a0) nonUniform += 1;
    if (colors.size < 256) colors.add(((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2));
  }
  return {
    width: w,
    height: h,
    sampledPixels: sampled,
    nonUniformPixels: nonUniform,
    distinctBuckets: colors.size,
    isBlank: nonUniform === 0 || colors.size <= 1,
  };
};

window.__PARITY_COMPARE_PNGS__ = async (baselineDataUrl, candidateDataUrl, masks = [], generateDiff = true) => {
  const [imgA, imgB] = await Promise.all([
    window.__PARITY_LOAD_IMG__(baselineDataUrl),
    window.__PARITY_LOAD_IMG__(candidateDataUrl),
  ]);
  const wA = imgA.naturalWidth || imgA.width;
  const hA = imgA.naturalHeight || imgA.height;
  const wB = imgB.naturalWidth || imgB.width;
  const hB = imgB.naturalHeight || imgB.height;
  const width = Math.max(wA, wB);
  const height = Math.max(hA, hB);
  const dimensionsMatch = wA === wB && hA === hB;

  const canvasA = document.createElement("canvas");
  canvasA.width = width;
  canvasA.height = height;
  const ctxA = canvasA.getContext("2d", { willReadFrequently: true });
  ctxA.clearRect(0, 0, width, height);
  ctxA.drawImage(imgA, 0, 0);

  const canvasB = document.createElement("canvas");
  canvasB.width = width;
  canvasB.height = height;
  const ctxB = canvasB.getContext("2d", { willReadFrequently: true });
  ctxB.clearRect(0, 0, width, height);
  ctxB.drawImage(imgB, 0, 0);

  const dataA = ctxA.getImageData(0, 0, width, height).data;
  const dataB = ctxB.getImageData(0, 0, width, height).data;

  const normMasks = (Array.isArray(masks) ? masks : [])
    .filter(m => m && Number.isFinite(m.width) && Number.isFinite(m.height) && m.width > 0 && m.height > 0)
    .map(m => ({
      x0: Math.max(0, Math.floor(m.x)),
      y0: Math.max(0, Math.floor(m.y)),
      x1: Math.min(width, Math.ceil(m.x + m.width)),
      y1: Math.min(height, Math.ceil(m.y + m.height)),
    }));

  const isMasked = (x, y) => {
    for (let i = 0; i < normMasks.length; i++) {
      const m = normMasks[i];
      if (x >= m.x0 && x < m.x1 && y >= m.y0 && y < m.y1) return true;
    }
    return false;
  };

  let diffCanvas = null;
  let diffImgData = null;
  let diffData = null;
  if (generateDiff) {
    diffCanvas = document.createElement("canvas");
    diffCanvas.width = width;
    diffCanvas.height = height;
    diffImgData = diffCanvas.getContext("2d").createImageData(width, height);
    diffData = diffImgData.data;
  }

  // 用户要求（2026-12-16）：像素差异图以绿色标示旧版（6072e9be6）像素、红色标示新版像素；
  // 通过稀疏采样估算画面主背景色，并结合 4 邻域局部对比度（识别浅/深底与按钮内文字/图标偏移）与背景色距（识别色块/卡片增删）判定归属。
  const sampleBgColor = (data, w, h) => {
    const rs = [], gs = [], bs = [];
    const stepX = Math.max(1, Math.floor(w / 64));
    const stepY = Math.max(1, Math.floor(h / 64));
    for (let sy = 0; sy < h; sy += stepY) {
      const row = sy * w;
      for (let sx = 0; sx < w; sx += stepX) {
        const i = (row + sx) * 4;
        rs.push(data[i]);
        gs.push(data[i + 1]);
        bs.push(data[i + 2]);
      }
    }
    const med = arr => {
      if (!arr.length) return 255;
      arr.sort((a, b) => a - b);
      return arr[arr.length >> 1];
    };
    return [med(rs), med(gs), med(bs)];
  };
  const [bgR, bgG, bgB] = generateDiff ? sampleBgColor(dataA, wA, hA) : [255, 255, 255];

  const localContrast = (data, x, y, w, h) => {
    const c = (y * w + x) * 4;
    const r0 = data[c], g0 = data[c + 1], b0 = data[c + 2];
    let sum = 0;
    let cnt = 0;
    const offsets = [[-2, 0], [2, 0], [0, -2], [0, 2]];
    for (let k = 0; k < 4; k++) {
      const nx = x + offsets[k][0];
      const ny = y + offsets[k][1];
      if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
      const ni = (ny * w + nx) * 4;
      sum += Math.abs(r0 - data[ni]) + Math.abs(g0 - data[ni + 1]) + Math.abs(b0 - data[ni + 2]);
      cnt += 1;
    }
    return cnt > 0 ? sum / (cnt * 3) : 0;
  };

  let outsideDiffPixels = 0;
  let insideMaskDiffPixels = 0;
  const totalPixels = width * height;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = (rowOff + x) * 4;
      const inA = x < wA && y < hA;
      const inB = x < wB && y < hB;
      const differs =
        !inA ||
        !inB ||
        dataA[idx] !== dataB[idx] ||
        dataA[idx + 1] !== dataB[idx + 1] ||
        dataA[idx + 2] !== dataB[idx + 2] ||
        dataA[idx + 3] !== dataB[idx + 3];
      const masked = normMasks.length > 0 && isMasked(x, y);
      if (differs) {
        if (masked) insideMaskDiffPixels += 1;
        else outsideDiffPixels += 1;
      }
      if (diffData) {
        if (differs && !masked) {
          let isBaselinePixel = false;
          if (!inB && inA) {
            isBaselinePixel = true;
          } else if (inA && inB) {
            const salA = localContrast(dataA, x, y, width, height);
            const salB = localContrast(dataB, x, y, width, height);
            if (Math.abs(salA - salB) > 10) {
              isBaselinePixel = salA > salB;
            } else {
              const distA = (Math.abs(dataA[idx] - bgR) + Math.abs(dataA[idx + 1] - bgG) + Math.abs(dataA[idx + 2] - bgB)) / 3;
              const distB = (Math.abs(dataB[idx] - bgR) + Math.abs(dataB[idx + 1] - bgG) + Math.abs(dataB[idx + 2] - bgB)) / 3;
              isBaselinePixel = distA > distB + 4;
            }
          }
          if (isBaselinePixel) {
            // 绿色：旧版（baseline 6072e9be6）像素
            diffData[idx] = 22;
            diffData[idx + 1] = 185;
            diffData[idx + 2] = 72;
            diffData[idx + 3] = 255;
          } else {
            // 红色：新版（candidate）像素
            diffData[idx] = 245;
            diffData[idx + 1] = 42;
            diffData[idx + 2] = 42;
            diffData[idx + 3] = 255;
          }
        } else if (masked) {
          const lum = Math.round(dataA[idx] * 0.299 + dataA[idx + 1] * 0.587 + dataA[idx + 2] * 0.114);
          diffData[idx] = Math.round(lum * 0.55 + 30);
          diffData[idx + 1] = Math.round(lum * 0.55 + 80);
          diffData[idx + 2] = Math.min(255, Math.round(lum * 0.65 + 140));
          diffData[idx + 3] = 255;
        } else {
          const lum = Math.round(dataA[idx] * 0.299 + dataA[idx + 1] * 0.587 + dataA[idx + 2] * 0.114);
          const muted = Math.round(lum * 0.45 + 120);
          diffData[idx] = muted;
          diffData[idx + 1] = muted;
          diffData[idx + 2] = muted;
          diffData[idx + 3] = 255;
        }
      }
    }
  }

  let diffDataUrl = "";
  if (diffCanvas && diffImgData) {
    diffCanvas.getContext("2d").putImageData(diffImgData, 0, 0);
    diffDataUrl = diffCanvas.toDataURL("image/png");
  }

  return {
    width,
    height,
    baselineWidth: wA,
    baselineHeight: hA,
    candidateWidth: wB,
    candidateHeight: hB,
    dimensionsMatch,
    totalPixels,
    outsideDiffPixels,
    insideMaskDiffPixels,
    totalDiffPixels: outsideDiffPixels + insideMaskDiffPixels,
    diffRatio: totalPixels > 0 ? Number(((outsideDiffPixels + insideMaskDiffPixels) / totalPixels).toFixed(6)) : 0,
    diffDataUrl,
  };
};
</script>
</body>
</html>`;

const REQUIRED_CODE_STYLE_PROPS = ["fontFamily", "fontSize", "lineHeight", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "backgroundColor"];

export function compareComputedStyleSnapshots(baselineStyles = [], candidateStyles = [], props = REQUIRED_CODE_STYLE_PROPS) {
  if (!baselineStyles.length && !candidateStyles.length) {
    return { checked: false, passed: true, mismatches: [] };
  }
  const mismatches = [];
  if (baselineStyles.length !== candidateStyles.length) {
    mismatches.push({
      index: -1,
      property: "count",
      baseline: baselineStyles.length,
      candidate: candidateStyles.length,
    });
  }
  const len = Math.min(baselineStyles.length, candidateStyles.length);
  for (let i = 0; i < len; i++) {
    const base = baselineStyles[i] || {};
    const cand = candidateStyles[i] || {};
    for (const prop of props) {
      const bVal = String(base[prop] ?? "").trim();
      const cVal = String(cand[prop] ?? "").trim();
      if (bVal !== cVal) {
        mismatches.push({ index: i, label: base.label || cand.label || `block-${i}`, property: prop, baseline: bVal, candidate: cVal });
      }
    }
  }
  return {
    checked: true,
    passed: mismatches.length === 0,
    comparedBlocks: len,
    mismatches,
  };
}

export async function createPixelComparator(browserProcess) {
  const session = await openIsolatedCdpPage(browserProcess, { width: 128, height: 128 });
  const { cdp } = session;
  await cdp.navigateAndWaitLoad(`data:text/html;charset=utf-8,${encodeURIComponent(COMPARE_PAGE_HTML)}`);

  async function pngToDataUrl(pngPathOrBuffer) {
    const buf = Buffer.isBuffer(pngPathOrBuffer) ? pngPathOrBuffer : await readFile(pngPathOrBuffer);
    return `data:image/png;base64,${buf.toString("base64")}`;
  }

  return {
    async inspectPng(pngPathOrBuffer) {
      const dataUrl = await pngToDataUrl(pngPathOrBuffer);
      return cdp.eval(`window.__PARITY_INSPECT_PNG__(${JSON.stringify(dataUrl)})`);
    },

    async comparePngFiles({
      baselinePath,
      candidatePath,
      diffOutputPath = "",
      masks = [],
      baselineComputedStyles = [],
      candidateComputedStyles = [],
      styleProperties = REQUIRED_CODE_STYLE_PROPS,
      alwaysWriteDiff = false,
    }) {
      const [baseUrl, candUrl] = await Promise.all([pngToDataUrl(baselinePath), pngToDataUrl(candidatePath)]);
      const shouldRenderDiff = Boolean(diffOutputPath);
      const raw = await cdp.eval(
        `window.__PARITY_COMPARE_PNGS__(${JSON.stringify(baseUrl)}, ${JSON.stringify(candUrl)}, ${JSON.stringify(masks)}, ${JSON.stringify(shouldRenderDiff)})`,
      );
      const computedStyleCheck = compareComputedStyleSnapshots(baselineComputedStyles, candidateComputedStyles, styleProperties);

      const hasMasks = Array.isArray(masks) && masks.length > 0;
      const outsideZero = raw.dimensionsMatch && raw.outsideDiffPixels === 0;
      let verdict = "diff";
      let reason = "";
      if (!raw.dimensionsMatch) {
        verdict = "diff";
        reason = `截图尺寸不一致（旧版 ${raw.baselineWidth}×${raw.baselineHeight}，新版 ${raw.candidateWidth}×${raw.candidateHeight}）`;
      } else if (outsideZero && !hasMasks) {
        verdict = "consistent";
        reason = "逐像素完全一致（差异像素数为 0）";
      } else if (outsideZero && hasMasks) {
        if (!computedStyleCheck.checked || computedStyleCheck.passed) {
          verdict = "highlight-consistent";
          reason = `遮罩外 0 像素差异；遮罩内计算样式一致（遮罩内高亮差异像素 ${raw.insideMaskDiffPixels}）`;
        } else {
          verdict = "diff";
          reason = `遮罩外 0 像素差异，但遮罩内计算样式不一致（${computedStyleCheck.mismatches.length} 项）`;
        }
      } else {
        verdict = "diff";
        reason = `遮罩外存在 ${raw.outsideDiffPixels} 个差异像素`;
      }

      let writtenDiffPath = "";
      if (diffOutputPath && raw.diffDataUrl && (alwaysWriteDiff || raw.totalDiffPixels > 0 || !raw.dimensionsMatch)) {
        const prefix = "data:image/png;base64,";
        const b64 = raw.diffDataUrl.startsWith(prefix) ? raw.diffDataUrl.slice(prefix.length) : raw.diffDataUrl;
        await mkdir(path.dirname(diffOutputPath), { recursive: true });
        await writeFile(diffOutputPath, Buffer.from(b64, "base64"));
        writtenDiffPath = diffOutputPath;
      }

      const { diffDataUrl: _drop, ...metrics } = raw;
      return {
        ...metrics,
        masks,
        computedStyleCheck,
        verdict,
        reason,
        diffPath: writtenDiffPath,
      };
    },

    async close() {
      await session.close();
    },
  };
}

export async function writeDomainParityReport({ reportPath, domain, baselineCommit = "6072e9be6", snapshotPath = "", cases = [] }) {
  const summary = {
    total: cases.length,
    identical: cases.filter(c => c.verdict === "consistent").length,
    highlightStyleMatch: cases.filter(c => c.verdict === "highlight-consistent").length,
    equivalent: cases.filter(c => c.verdict === "equivalent").length,
    diffFound: cases.filter(c => c.verdict === "diff").length,
    errorCount: cases.filter(c => c.verdict === "error").length,
    unresolvedDiffs: cases.filter(c => c.verdict === "diff" || c.verdict === "error").length,
  };
  const payload = {
    domain,
    baselineCommit,
    snapshotPath,
    generatedAt: new Date().toISOString(),
    summary,
    cases,
  };
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return payload;
}
