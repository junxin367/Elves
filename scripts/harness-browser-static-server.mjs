/**
 * 真实无头浏览器 E2E 测试共享的静态资源 HTTP 响应模块（ARCH-R15 方案 A）。
 *
 * 用户与架构门禁约定：
 * 1. 仅用于向本地 `http.createServer` 的真实 `http.ServerResponse` 下发 `assets/harness/` 静态资源
 *    （供无头 Chromium 通过 HTTP 加载前端模块运行）；
 * 2. 强制校验 `res instanceof http.ServerResponse && Boolean(res.socket)`，且函数不返回任何文件字节或字符串，
 *    从接口层面杜绝测试代码伪造响应对象或借此读取前端源码文本做正则/字符串断言；
 * 3. `scripts/test-source-read-probe.mjs` 仅豁免经过本模块的静态资产 HTTP 下发，其余任何直接读盘均按违规记账。
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

const DEFAULT_ASSET_ROOT = path.resolve(import.meta.dirname, "..", "assets", "harness");

export const DEFAULT_HARNESS_MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
});

function isInsideRoot(rootAbs, targetAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 在真实 `http.createServer` 回调中响应 `assets/harness/` 下的静态资源文件。
 * 不返回文件内容，防测试脚本借此读取源码文本。
 *
 * @param {http.ServerResponse} res 真实 HTTP 响应对象（必须已绑定底层 socket）
 * @param {string} urlPath 请求路径（可含前导 `/` 与查询串）
 * @param {{
 *   assetRoot?: string,
 *   mimeTypes?: Record<string, string>,
 *   defaultIndex?: boolean,
 *   notFoundBody?: string,
 * }} [options]
 * @returns {Promise<void>}
 */
export async function serveHarnessStaticAsset(res, urlPath, options = {}) {
  if (!(res instanceof http.ServerResponse) || !res.socket || res.writableEnded) {
    throw new TypeError("serveHarnessStaticAsset 仅允许向已连接真实 http.ServerResponse 响应静态资源");
  }

  const rootAbs = path.resolve(options.assetRoot || DEFAULT_ASSET_ROOT);
  const cleanUrlPath = String(urlPath || "/").split("?")[0];
  const mappedPath = options.defaultIndex && cleanUrlPath === "/" ? "/index.html" : cleanUrlPath;
  const rel = mappedPath.replace(/^\/+/, "");
  if (!rel) {
    res.writeHead(403);
    res.end();
    return;
  }

  const targetAbs = path.resolve(rootAbs, rel);
  if (!isInsideRoot(rootAbs, targetAbs)) {
    res.writeHead(403);
    res.end();
    return;
  }

  if (!existsSync(targetAbs)) {
    res.writeHead(404);
    res.end(options.notFoundBody ?? "");
    return;
  }

  try {
    const data = await readFile(targetAbs);
    const ext = path.extname(targetAbs).toLowerCase();
    const mimeTable = options.mimeTypes || DEFAULT_HARNESS_MIME_TYPES;
    const contentType = mimeTable[ext] || DEFAULT_HARNESS_MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end(options.notFoundBody ?? "");
  }
}

/**
 * 启动单页浏览器夹具静态 HTTP 服务器：按路由返回自定义 HTML，其余路径统一经 serveHarnessStaticAsset 下发。
 */
export async function startHarnessFixtureServer({ routePath, html, assetRoot = DEFAULT_ASSET_ROOT, notFoundBody = "" }) {
  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    if (reqPath === routePath) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    await serveHarnessStaticAsset(res, reqPath, { assetRoot, notFoundBody });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
