import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runDuplicateLockCheck } from "./arch-ratchets-r32.mjs";
import {
  PINNED,
  SLOPO_CONFIG_REL_PATH,
  SLOPO_LOCK_REL_PATH,
  assertLocalEmbeddingConfig,
  backendFamily,
  buildGitLogArgs,
  buildLlamaServerArgs,
  downloadVerified,
  needsEmbeddingServer,
  parseCliArgs,
  parseCouplingCsv,
  parseTasklistImageName,
  selectCochangePairs,
  sha256OfFile,
  slopoEnv,
} from "./dup-tools.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const ruleDir = join(repoRoot, "scripts/dup-tools/ast-grep");

test("固定版本表：摘要、地址与哈希锁互相一致", async () => {
  for (const tool of [PINNED.llama, PINNED.model, PINNED.maat]) {
    assert.match(tool.sha256, /^[0-9a-f]{64}$/);
    assert.ok(tool.url.startsWith("https://"));
    assert.ok(tool.size > 1_000_000);
  }
  assert.ok(PINNED.llama.url.includes(`/${PINNED.llama.version}/`));
  assert.ok(PINNED.maat.url.includes(`/v${PINNED.maat.version}/`));
  assert.match(PINNED.model.url, /\/resolve\/[0-9a-f]{40}\//, "模型地址必须固定到提交号，不能指向会移动的 main");

  const lock = await readFile(join(repoRoot, SLOPO_LOCK_REL_PATH), "utf8");
  assert.ok(lock.includes(`\nslopo==${PINNED.slopo.version} `) || lock.startsWith(`slopo==${PINNED.slopo.version} `));
  const pinnedLines = lock.split("\n").filter(line => /^[A-Za-z0-9_.-]+==/.test(line));
  assert.ok(pinnedLines.length > 50);
  assert.ok((lock.match(/--hash=sha256:/g) || []).length >= pinnedLines.length, "每个依赖都必须带哈希");
});

test("提交的 slopo 配置只把代码发给本机向量服务，且只扫描生产 Rust 与 JS", async () => {
  const text = await readFile(join(repoRoot, SLOPO_CONFIG_REL_PATH), "utf8");
  assertLocalEmbeddingConfig(text);
  assert.match(text, /^source_dir: \.$/m);
  const extensions = [...text.matchAll(/^ {2}- (\.\w+)$/gm)].map(match => match[1]);
  assert.deepEqual(extensions, [".rs", ".js"]);
  for (const excluded of [".*/", "target/", "node_modules/", "temp/", "tests/", "assets/harness/vendor/"]) {
    assert.ok(text.includes(`"${excluded}"`), `配置必须排除 ${excluded}`);
  }
  assert.match(text, /^ignore_file: scripts\/dup-tools\/slopo\.ignore\.txt$/m);
});

test("向量配置校验拒绝外部接口、缺失地址和仿冒主机名", () => {
  const base = "embedding_model: openai/jina-code\nembedding_params:\n  api_base: http://127.0.0.1:18081/v1\n";
  assertLocalEmbeddingConfig(base);
  assertLocalEmbeddingConfig(base.replace("127.0.0.1", "localhost"));
  const rejected = [
    base.replace("http://127.0.0.1:18081/v1", "https://api.jina.ai/v1"),
    base.replace("http://127.0.0.1:18081/v1", "http://127.0.0.1.example.com/v1"),
    base.replace(/ {2}api_base:.*\n/, ""),
    base.replace("openai/jina-code", "jina_ai/jina-code-embeddings-0.5b"),
    base.replace(/embedding_model:.*\n/, ""),
  ];
  for (const text of rejected) {
    assert.throws(() => assertLocalEmbeddingConfig(text), /embedding_model|api_base|回环/);
  }
});

test("向量服务只监听回环地址，slopo 环境变量禁用外部价格表与系统代理", () => {
  const args = buildLlamaServerArgs({ modelFile: "model.gguf", threads: 6 });
  assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
  assert.equal(args[args.indexOf("--port") + 1], "18081");
  assert.equal(args[args.indexOf("-t") + 1], "6");
  assert.ok(args.includes("--embeddings"));
  const env = slopoEnv({ HTTPS_PROXY: "http://proxy.example:8080" });
  assert.equal(env.LITELLM_LOCAL_MODEL_COST_MAP, "True");
  assert.equal(env.NO_PROXY, "127.0.0.1,localhost,::1");
  assert.deepEqual(
    ["embed", "agent-review", "agent-analyze"].map(name => needsEmbeddingServer([name])),
    [true, true, true],
  );
  assert.deepEqual(
    ["index", "analyze", "review", "show-config"].map(name => needsEmbeddingServer([name])),
    [false, false, false, false],
  );
});

test("命令行参数解析接受合法写法并拒绝错误写法", () => {
  assert.deepEqual(parseCliArgs(["install"]).targets, ["slopo", "server", "maat"]);
  assert.deepEqual(parseCliArgs(["server", "start", "--threads", "4"]), { command: "server", action: "start", threads: 4 });
  const slopo = parseCliArgs(["slopo", "--keep-server", "--threads", "3", "agent-review", "--base=HEAD"]);
  assert.deepEqual([slopo.keepServer, slopo.threads, slopo.slopoArgs], [true, 3, ["agent-review", "--base=HEAD"]]);
  assert.equal(slopo.config, SLOPO_CONFIG_REL_PATH);
  const cochange = parseCliArgs(["cochange", "--since", "2026-12-01", "--top", "5", "--cross-backend"]);
  assert.deepEqual([cochange.since, cochange.top, cochange.crossBackend], ["2026-12-01", 5, true]);
  const invalid = [
    ["install", "unknown"],
    ["server", "restart"],
    ["slopo"],
    ["slopo", "--threads", "0", "embed"],
    ["cochange", "--since", "12/01"],
    ["bogus"],
    [],
  ];
  for (const argv of invalid) {
    assert.throws(() => parseCliArgs(argv), undefined, JSON.stringify(argv));
  }
});

test("共同修改排行只保留 HEAD 中存在的生产源码对，并标出跨后端", () => {
  const csv = [
    "entity,coupled,degree,average-revs",
    "crates/h/src/claude_queue.rs,crates/h/src/antigravity/queue.rs,48,30",
    "crates/h/src/antigravity/queue.rs,crates/h/src/claude_queue.rs,48,30",
    "crates/h/src/claude_queue.rs,crates/h/src/claude_store.rs,70,40",
    "crates/h/src/claude_queue.rs,crates/h/src/tests/queue.rs,90,20",
    "assets/harness/a.js,assets/harness/gone.js,80,9",
    "scripts/a.test.mjs,assets/harness/a.js,99,9",
  ].join("\n");
  const tracked = [
    "crates/h/src/claude_queue.rs",
    "crates/h/src/antigravity/queue.rs",
    "crates/h/src/claude_store.rs",
    "crates/h/src/tests/queue.rs",
    "assets/harness/a.js",
  ];
  const rows = parseCouplingCsv(csv);
  assert.equal(rows.length, 6);
  const pairs = selectCochangePairs(rows, tracked);
  assert.deepEqual(
    pairs.map(pair => [pair.degree, pair.crossBackend]),
    [
      [70, false],
      [48, true],
    ],
  );
  assert.equal(selectCochangePairs(rows, tracked, { crossBackendOnly: true }).length, 1);
  assert.equal(backendFamily("crates/h/src/codex/store.rs"), "codex");
  assert.equal(backendFamily("assets/harness/format.js"), null);
});

test("git 日志参数不带作者名，可限定起始日期；tasklist 映像名可解析", () => {
  const args = buildGitLogArgs("2026-12-01");
  assert.ok(args.includes("--after=2026-12-01"));
  assert.ok(args.some(arg => arg.endsWith("--x")) && !args.some(arg => arg.includes("%aN") || arg.includes("%an")));
  assert.equal(
    buildGitLogArgs(null).some(arg => arg.startsWith("--after")),
    false,
  );
  assert.equal(parseTasklistImageName('"llama-server.exe","1234","Console","1","12,345 K"\r\n'), "llama-server.exe");
  assert.equal(parseTasklistImageName("INFO: No tasks are running which match the specified criteria."), null);
});

test("下载校验：摘要与大小一致才落盘，不一致删除临时文件并报错", async () => {
  const dir = await mkdtemp(join(tmpdir(), "elves-dup-tools-"));
  try {
    const body = Buffer.from("elves dup tools payload");
    const spec = { url: "https://example.invalid/payload.bin", dest: join(dir, "payload.bin"), sha256: "", size: body.length };
    const fetchImpl = async () => new Response(body);
    spec.sha256 = createHash("sha256").update(body).digest("hex");
    await downloadVerified(spec, { fetchImpl });
    assert.equal(await sha256OfFile(spec.dest), spec.sha256);

    const bad = { ...spec, dest: join(dir, "bad.bin"), sha256: "0".repeat(64) };
    await assert.rejects(() => downloadVerified(bad, { fetchImpl }), /校验失败/);
    assert.deepEqual((await readdir(dir)).sort(), ["payload.bin"]);

    const missing = { ...spec, dest: join(dir, "missing.bin") };
    await assert.rejects(() => downloadVerified(missing, { fetchImpl: async () => new Response("no", { status: 404 }) }), /HTTP 404/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ast-grep 锁定规则：每条规则都有对应单测，且同时含 valid 与 invalid 用例", async () => {
  const idsOf = async folder => {
    const ids = new Map();
    for (const name of (await readdir(join(ruleDir, folder))).filter(file => file.endsWith(".yml"))) {
      const text = await readFile(join(ruleDir, folder, name), "utf8");
      for (const doc of text.split(/^---$/m)) {
        const id = /^id:\s*(\S+)/m.exec(doc)?.[1];
        if (id) ids.set(id, doc);
      }
    }
    return ids;
  };
  const rules = await idsOf("rules");
  const tests = await idsOf("rule-tests");
  assert.ok(rules.size >= 20, `拆分为一文件一规则后应至少有 20 条规则，实际 ${rules.size}`);
  assert.deepEqual([...tests.keys()].sort(), [...rules.keys()].sort());
  for (const [id, doc] of tests) {
    assert.match(doc, /^valid:/m, `${id} 缺少 valid 用例`);
    assert.match(doc, /^invalid:/m, `${id} 缺少 invalid 用例`);
  }
  for (const [id, doc] of rules) {
    assert.match(doc, /^severity:\s*error$/m, `${id} 必须是 error 级，否则门禁不计数`);
    const ignoreBlock = /^ignores:\r?\n((?:[ \t]+- .+\r?\n?)+)/m.exec(doc)?.[1] || "";
    const ignores = [...ignoreBlock.matchAll(/^\s+-\s+"?([^"\r\n]+)"?\s*$/gm)].map(match => match[1]);
    // 防止回归“多文件聚合规则互相免疫”：每条规则只能豁免 1 个唯一实现文件（前端外加 vendor/management，Rust 仅 elves-core 外加 build.rs）。
    const canonicalIgnores = ignores.filter(
      item => item !== "assets/harness/vendor/**" && item !== "assets/harness/management/**" && !(id === "rust-lock-elves-core" && item === "**/build.rs"),
    );
    assert.equal(canonicalIgnores.length, 1, `${id} 只能豁免 1 个唯一实现文件，实际：${JSON.stringify(ignores)}`);
  }
});

test("ast-grep 锁定规则端到端回归：禁止跨唯一实现文件互免与重导出绕过", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-dup-lock-e2e-"));
  const writeText = async (relPath, content) => {
    const abs = join(tempRoot, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  };
  try {
    await cp(join(repoRoot, "sgconfig.yml"), join(tempRoot, "sgconfig.yml"));
    await cp(join(repoRoot, "scripts/dup-tools/ast-grep"), join(tempRoot, "scripts/dup-tools/ast-grep"), { recursive: true });

    // 正向基线：每个唯一实现文件只定义自身归属的函数，其余文件仅导入调用。
    await writeText(
      "assets/harness/format.js",
      'import { canAnimateMotion } from "./ui/motion.js";\nexport function escapeHtml(v) { return String(v ?? ""); }\nexport const animated = () => canAnimateMotion();\n',
    );
    await writeText("assets/harness/ui/motion.js", "export function canAnimateMotion() { return true; }\n");
    await writeText("crates/elves-core/src/lib.rs", "pub fn now_ms() -> u64 {\n    0\n}\n");
    await writeText("crates/elves-harness/src/instances.rs", "pub(super) fn append_known_backend_instances() {\n    let _ = elves_core::now_ms();\n}\n");

    const clean = runDuplicateLockCheck(tempRoot);
    assert.equal(clean.ok, true, clean.toolError || "clean 扫描失败");
    assert.equal(clean.ruleTests.ok, true, clean.ruleTests.summary);
    assert.deepEqual(clean.violations, []);

    // a) 跨 canonical 文件互相免疫回归：format.js 重新定义 ui/motion.js 的 canAnimateMotion。
    await writeText(
      "assets/harness/format.js",
      'export function escapeHtml(v) { return String(v ?? ""); }\nexport function canAnimateMotion() { return true; }\n',
    );
    // b) 重导出绕过回归：demo.js 通过 export { ... } / export { x as ... } 转发已锁定函数。
    await writeText(
      "assets/harness/features/demo.js",
      'export { canAnimateMotion } from "../ui/motion.js";\nconst foo = () => true;\nexport { foo as isPlainObject };\nexport { escapeHtml };\nexport { foo as formatByteSize } from "../format.js";\n',
    );
    // c) Rust 跨 canonical 文件互相免疫回归：instances.rs 重新定义 elves-core 的 now_ms。
    await writeText("crates/elves-harness/src/instances.rs", "pub(super) fn append_known_backend_instances() {}\nfn now_ms() -> u64 {\n    1\n}\n");

    const dirty = runDuplicateLockCheck(tempRoot);
    assert.equal(dirty.ok, true, dirty.toolError || "dirty 扫描失败");
    assert.deepEqual(dirty.violations.map(v => `${v.ruleId} ${v.file}:${v.line}`).sort(), [
      "js-lock-format assets/harness/features/demo.js:3",
      "js-lock-format assets/harness/features/demo.js:4",
      "js-lock-format assets/harness/features/demo.js:5",
      "js-lock-ui-motion assets/harness/features/demo.js:1",
      "js-lock-ui-motion assets/harness/format.js:2",
      "rust-lock-elves-core crates/elves-harness/src/instances.rs:2",
    ]);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
