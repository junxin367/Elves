import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildTightenedRuntimeBaseline,
  evaluateRuntimeSourceReads,
  measureRuntimeTestSourceReads,
  parseCiNodeTestFiles,
  runCli,
} from "./check-test-source-reads.mjs";

async function writeText(root, relPath, content) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

test("ARCH-R14 运行时源码读取门禁：变量拼路径、目录遍历、数组解构遍历、辅助模块读取与多种 fs API 均被计入，排除白名单加载器", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r14-runtime-reads-"));
  try {
    await writeText(tempRoot, "assets/harness/core/a.js", "export const a = 1;\n");
    await writeText(tempRoot, "assets/harness/core/b.js", "export const b = 2;\n");
    await writeText(tempRoot, "assets/harness/features/c.js", "export const c = 3;\n");
    await writeText(tempRoot, "assets/harness/features/d.js", "export const d = 4;\n");
    await writeText(tempRoot, "assets/harness/ui/e.js", "export const e = 5;\n");
    await writeText(tempRoot, "assets/harness/ui/f.js", "export const f = 6;\n");
    await writeText(tempRoot, "assets/harness/ui/top-level.js", "export const top = 7;\n");
    await writeText(tempRoot, "assets/harness/vendor/ignored.js", "export const v = 0;\n");

    // 辅助模块（非白名单，应归属到调用它的测试文件）
    await writeText(
      tempRoot,
      "scripts/test-read-helper.mjs",
      [
        'import { readFile } from "node:fs/promises";',
        'import { join } from "node:path";',
        "export async function readViaHelper(root, rel) {",
        '  return readFile(join(root, rel), "utf8");',
        "}",
      ].join("\n") + "\n",
    );

    // 模拟白名单脚本 harness-esm-loader.mjs（调用栈含该文件名时不应计入）
    await writeText(
      tempRoot,
      "scripts/harness-esm-loader.mjs",
      [
        'import { readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "export function loadIgnored(root) {",
        '  return readFileSync(join(root, "assets/harness/ui/f.js"), "utf8");',
        "}",
      ].join("\n") + "\n",
    );

    // 测试文件 1：集中覆盖 4 种静态绕过写法 + 4 种 fs API
    await writeText(
      tempRoot,
      "scripts/bypass-patterns.test.mjs",
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import fs, { createReadStream, readdirSync, readFile, readFileSync } from "node:fs";',
        'import { join, resolve } from "node:path";',
        'import { readViaHelper } from "./test-read-helper.mjs";',
        'import { loadIgnored } from "./harness-esm-loader.mjs";',
        "",
        "const root = resolve(import.meta.dirname, '..');",
        "// 0) 模块顶层 readFileSync（栈底含 module_job，不得被 ESM 加载器排除规则误放行）",
        "const _topSrc = readFileSync(join(root, 'assets/harness/ui/top-level.js'), 'utf8');",
        "assert.ok(_topSrc.includes('top'));",
        "",
        "test('覆盖变量拼路径、目录遍历、数组解构遍历与辅助模块', async () => {",
        "  // 1) 变量拼路径（readFileSync）",
        "  const dirName = 'core';",
        "  const fileName = 'a' + '.js';",
        "  assert.ok(readFileSync(join(root, 'assets', 'harness', dirName, fileName), 'utf8').includes('a'));",
        "",
        "  // 2) 目录遍历（callback readFile）",
        "  const coreDir = join(root, 'assets/harness/core');",
        "  for (const name of readdirSync(coreDir)) {",
        "    if (name === 'b.js') {",
        "      await new Promise((ok, fail) => readFile(join(coreDir, name), 'utf8', (err, data) => err ? fail(err) : ok(data)));",
        "    }",
        "  }",
        "",
        "  // 3) 数组解构遍历（createReadStream + fs.promises.readFile）",
        "  const pairs = [['features', 'c.js'], ['features', 'd.js']];",
        "  for (const [sub, file] of pairs) {",
        "    const full = join(root, 'assets/harness', sub, file);",
        "    if (file === 'c.js') {",
        "      const stream = createReadStream(full, { encoding: 'utf8' });",
        "      for await (const _chunk of stream) { /* consume */ }",
        "    } else {",
        "      await fs.promises.readFile(full, 'utf8');",
        "    }",
        "  }",
        "",
        "  // 4) 经辅助模块（node:fs/promises 命名导入）",
        "  await readViaHelper(root, 'assets/harness/ui/e.js');",
        "",
        "  // vendor 与 harness-esm-loader.mjs 不应计入",
        "  readFileSync(join(root, 'assets/harness/vendor/ignored.js'), 'utf8');",
        "  assert.ok(loadIgnored(root).includes('f'));",
        "});",
      ].join("\n") + "\n",
    );

    // 测试文件 2：纯净行为测试，零读取
    await writeText(
      tempRoot,
      "scripts/clean.test.mjs",
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { a } from "../assets/harness/core/a.js";',
        "test('原生 ESM 导入不计为源码文本读取', () => {",
        "  assert.equal(a, 1);",
        "});",
      ].join("\n") + "\n",
    );

    const measured = measureRuntimeTestSourceReads(tempRoot, {
      testFiles: ["scripts/bypass-patterns.test.mjs", "scripts/clean.test.mjs"],
      concurrency: 2,
    });
    assert.equal(measured.testRunOk, true, `stderr=${measured.stderr}\nstdout=${measured.stdout}`);
    assert.equal(measured.totalFiles, 6);
    assert.deepEqual(measured.byFile, {
      "scripts/bypass-patterns.test.mjs": 6,
    });
    assert.deepEqual(measured.targetsByFile["scripts/bypass-patterns.test.mjs"], [
      "assets/harness/core/a.js",
      "assets/harness/core/b.js",
      "assets/harness/features/c.js",
      "assets/harness/features/d.js",
      "assets/harness/ui/e.js",
      "assets/harness/ui/top-level.js",
    ]);

    // 校验门禁通过、新测试文件拦截、--update 拒绝调高与单调收紧
    const baselinePath = join(tempRoot, "scripts/arch-ratchets.json");
    const baselineDoc = {
      schemaVersion: 1,
      baselineCommit: "0000000000000000000000000000000000000000",
      metrics: {
        testRuntimeHarnessJsSourceReads: {
          maxTotalFiles: 6,
          maxByFile: {
            "scripts/bypass-patterns.test.mjs": 6,
          },
          target: 0,
        },
      },
    };
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(baselineDoc, null, 2)}\n`);

    const passEval = evaluateRuntimeSourceReads(measured, baselineDoc);
    assert.equal(passEval.ok, true);

    // 模拟新测试文件违规读取 -> 非零码退出且 --update 拒绝写入
    const regressed = {
      ...measured,
      totalFiles: 7,
      byFile: {
        ...measured.byFile,
        "scripts/clean.test.mjs": 1,
      },
    };
    const failCode = runCli(["--root", tempRoot, "--baseline", baselinePath], { measured: regressed });
    assert.equal(failCode, 1);

    const beforeRaw = await readFile(baselinePath, "utf8");
    const rejectUpdateCode = runCli(["--root", tempRoot, "--baseline", baselinePath, "--update"], {
      measured: regressed,
    });
    assert.equal(rejectUpdateCode, 1);
    assert.equal(await readFile(baselinePath, "utf8"), beforeRaw);

    // 模拟读取下降 -> --update 单调收紧并移除清零文件
    const tightened = buildTightenedRuntimeBaseline(
      {
        ...measured,
        totalFiles: 0,
        byFile: {},
      },
      baselineDoc,
      { commit: "1111111111111111111111111111111111111111", updatedAt: "2026-12-12" },
    );
    assert.equal(tightened.ok, true);
    assert.equal(tightened.changed, true);
    assert.equal(tightened.nextBaseline.metrics.testRuntimeHarnessJsSourceReads.maxTotalFiles, 0);
    assert.deepEqual(tightened.nextBaseline.metrics.testRuntimeHarnessJsSourceReads.maxByFile, {});
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("parseCiNodeTestFiles 解析 main-tests.yml 中全部 node --test 文件并展开 glob", () => {
  const repoRoot = join(import.meta.dirname, "..");
  const files = parseCiNodeTestFiles(repoRoot);
  assert.ok(files.length >= 50, `应展开全部 CI 测试文件，实际仅 ${files.length}`);
  assert.ok(files.includes("scripts/check-arch-ratchets.test.mjs"));
  assert.ok(files.includes("scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs"));
  assert.ok(files.includes("scripts/conversation-pane.test.mjs"));
});

test("ARCH-R15 方案 A：真实 HTTP 静态资源服务豁免且拒绝伪造响应对象窃取源码", async () => {
  const { serveHarnessStaticAsset } = await import("./harness-browser-static-server.mjs");

  // 1) 伪造响应对象或未绑定 socket 的 ServerResponse 必须被拒绝
  let leaked = null;
  await assert.rejects(
    () =>
      serveHarnessStaticAsset(
        {
          socket: {},
          writableEnded: false,
          writeHead() {},
          end(buf) {
            leaked = buf;
          },
        },
        "/core/state.js",
      ),
    TypeError,
  );
  assert.equal(leaked, null);

  // 2) 在隔离副本中实测：经真实 http.ServerResponse 下发 JS 资产探针记 0，直接 readFile 仍记 1
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r15-static-server-"));
  try {
    const serverHelperSrc = await readFile(join(import.meta.dirname, "harness-browser-static-server.mjs"), "utf8");
    await writeText(tempRoot, "scripts/harness-browser-static-server.mjs", serverHelperSrc);
    await writeText(tempRoot, "assets/harness/core/demo.js", "export const demo = 42;\n");
    await writeText(tempRoot, "assets/harness/core/direct.js", "export const direct = 99;\n");

    await writeText(
      tempRoot,
      "scripts/browser-static-ok.test.mjs",
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import http from "node:http";',
        'import { resolve } from "node:path";',
        'import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";',
        "test('真实 HTTP 静态资源下发不计为源码读取', async () => {",
        "  const assetRoot = resolve(import.meta.dirname, '../assets/harness');",
        "  const server = http.createServer(async (req, res) => {",
        "    await serveHarnessStaticAsset(res, req.url || '/', { assetRoot });",
        "  });",
        "  await new Promise(ok => server.listen(0, '127.0.0.1', ok));",
        "  try {",
        "    const { port } = server.address();",
        "    const status = await new Promise((ok, fail) => {",
        "      http.get(`http://127.0.0.1:${port}/core/demo.js`, resp => {",
        "        resp.resume();",
        "        resp.on('end', () => ok(resp.statusCode));",
        "      }).on('error', fail);",
        "    });",
        "    assert.equal(status, 200);",
        "  } finally {",
        "    await new Promise(ok => server.close(ok));",
        "  }",
        "});",
      ].join("\n") + "\n",
    );

    await writeText(
      tempRoot,
      "scripts/direct-still-caught.test.mjs",
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { readFile } from "node:fs/promises";',
        'import { resolve } from "node:path";',
        "test('直接 readFile 依然被运行时探针拦截', async () => {",
        "  const src = await readFile(resolve(import.meta.dirname, '../assets/harness/core/direct.js'), 'utf8');",
        "  assert.ok(src.includes('direct'));",
        "});",
      ].join("\n") + "\n",
    );

    const measured = measureRuntimeTestSourceReads(tempRoot, {
      testFiles: ["scripts/browser-static-ok.test.mjs", "scripts/direct-still-caught.test.mjs"],
      concurrency: 2,
    });
    assert.equal(measured.testRunOk, true, `stderr=${measured.stderr}\nstdout=${measured.stdout}`);
    assert.equal(measured.totalFiles, 1);
    assert.deepEqual(measured.byFile, { "scripts/direct-still-caught.test.mjs": 1 });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
