import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import "./harness-test-safety.mjs";
import { runFrontendFormatCheck } from "./check-arch-ratchets.mjs";
import { spawnHiddenSync } from "./hidden-process.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const TEMP_ROOT = join(REPO_ROOT, "temp");
const ROOT_BIOME_JSON = join(REPO_ROOT, "biome.json");

function resolveBiomeCommand() {
  const bases = ["node_modules", "apps/elves-management/node_modules"];
  if (process.platform === "win32") {
    for (const base of bases) {
      const nativeExe = join(REPO_ROOT, base, "@biomejs/cli-win32-x64/biome.exe");
      if (existsSync(nativeExe)) return { command: nativeExe, prefixArgs: [] };
    }
    for (const base of bases) {
      const cmdBin = join(REPO_ROOT, base, ".bin/biome.cmd");
      if (existsSync(cmdBin)) return { command: cmdBin, prefixArgs: [] };
    }
    return {
      command: join(REPO_ROOT, "node_modules/.bin/biome.cmd"),
      prefixArgs: [],
    };
  }
  for (const base of bases) {
    const bin = join(REPO_ROOT, base, ".bin/biome");
    if (existsSync(bin)) return { command: bin, prefixArgs: [] };
  }
  return {
    command: join(REPO_ROOT, "node_modules/.bin/biome"),
    prefixArgs: [],
  };
}

function runBiome(args, cwd) {
  const { command, prefixArgs } = resolveBiomeCommand();
  return spawnHiddenSync(command, [...prefixArgs, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

function createTempBiomeWorkspace() {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TEMP_ROOT, "r18-format-config-"));
  mkdirSync(join(dir, "assets", "harness"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  // 复制仓库根目录同一份 biome.json（关闭 VCS ignore 读取以便在无 .git 的隔离临时目录中复现相同规则与范围）。
  const config = JSON.parse(readFileSync(ROOT_BIOME_JSON, "utf8"));
  config.$schema = undefined;
  config.vcs = { enabled: false };
  writeFileSync(join(dir, "biome.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return dir;
}

function writeRel(root, relPath, content) {
  const target = join(root, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
  return target;
}

test("ARCH-R18: biome.json 正确拦截一行多语句与多变量声明，并在格式化后通过", () => {
  assert.ok(existsSync(ROOT_BIOME_JSON), "仓库根目录必须存在 biome.json");
  const rootConfig = JSON.parse(readFileSync(ROOT_BIOME_JSON, "utf8"));
  assert.equal(rootConfig.linter?.enabled, false, "biome.json 必须关闭 lint，只做格式化");
  assert.equal(rootConfig.assist?.enabled, false, "biome.json 必须关闭 assist，只做格式化");
  assert.equal(rootConfig.formatter?.lineEnding, "lf", "biome.json 必须固定 LF 换行");
  assert.equal(rootConfig.vcs?.enabled, true, "biome.json 必须启用 Git VCS 集成");

  const workDir = createTempBiomeWorkspace();
  try {
    // 1) 一行多语句必须被判为未格式化
    writeRel(workDir, "assets/harness/features/sample-multi-stmt.js", "const a = 1; const b = 2;\nexport { a, b };\n");
    const multiStmtCheck = runBiome(["ci", "assets/harness", "scripts"], workDir);
    assert.notEqual(multiStmtCheck.status, 0, "一行多语句必须导致 biome ci 非零退出");

    // 2) 格式化后再检查通过，且拆分为多行
    const fmtRes1 = runBiome(["format", "--write", "assets/harness", "scripts"], workDir);
    assert.equal(fmtRes1.status, 0, `格式化应成功：${fmtRes1.stderr}`);
    const formatted1 = readFileSync(join(workDir, "assets/harness/features/sample-multi-stmt.js"), "utf8");
    assert.equal(formatted1, "const a = 1;\nconst b = 2;\nexport { a, b };\n");

    // 3) let a = 1, b = 2; 必须被判为未格式化，并被拆成多行
    writeRel(workDir, "scripts/sample-multi-var.mjs", "let a = 1, b = 2;\nexport { a, b };\n");
    const multiVarCheck = runBiome(["ci", "assets/harness", "scripts"], workDir);
    assert.notEqual(multiVarCheck.status, 0, "let a = 1, b = 2; 必须导致 biome ci 非零退出");

    const fmtRes2 = runBiome(["format", "--write", "assets/harness", "scripts"], workDir);
    assert.equal(fmtRes2.status, 0, `格式化应成功：${fmtRes2.stderr}`);
    const formatted2 = readFileSync(join(workDir, "scripts/sample-multi-var.mjs"), "utf8");
    assert.ok(formatted2.includes("let a = 1,\n  b = 2;"), `let a = 1, b = 2; 应被拆为多行，实得：\n${formatted2}`);

    const cleanCheck = runBiome(["ci", "assets/harness", "scripts"], workDir);
    assert.equal(cleanCheck.status, 0, `格式化后检查应通过：${cleanCheck.stdout}\n${cleanCheck.stderr}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("ARCH-R18: biome.json 范围外文件（vendor/management/CSS/JSON/管理端 TS）不被检查", () => {
  const workDir = createTempBiomeWorkspace();
  try {
    writeRel(workDir, "assets/harness/app.js", "export const ok = 1;\n");
    // 以下均在格式化范围外，即使故意写为一行多语句或非标准格式也不得被报错
    writeRel(workDir, "assets/harness/vendor/third-party.js", "var x=1;var y=2;let a=1,b=2;\n");
    writeRel(workDir, "assets/harness/management/generated.js", "var m=1;var n=2;\n");
    writeRel(workDir, "assets/harness/style.css", "body{color:red;margin:0}\n");
    writeRel(workDir, "apps/elves-management/src/demo.ts", "const t1:number=1;const t2:number=2;\n");
    writeRel(workDir, "scripts/data.json", '{"a":1,"b":2}\n');

    const checkRes = runBiome(["ci", "assets/harness", "scripts"], workDir);
    assert.equal(checkRes.status, 0, `范围外文件不应触发检查失败：stdout=${checkRes.stdout}\nstderr=${checkRes.stderr}`);
    // 确认 vendor 文件在 format --write 后依然原样保留
    const writeRes = runBiome(["format", "--write", "assets/harness", "scripts"], workDir);
    assert.equal(writeRes.status, 0);
    assert.equal(readFileSync(join(workDir, "assets/harness/vendor/third-party.js"), "utf8"), "var x=1;var y=2;let a=1,b=2;\n", "vendor 目录文件不得被改写");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("ARCH-R18: 仓库根目录 biome.json 可在真实 Git 副本中直接解析（含 vcs.useIgnoreFile）", () => {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TEMP_ROOT, "r18-format-vcs-"));
  try {
    copyFileSync(ROOT_BIOME_JSON, join(dir, "biome.json"));
    writeRel(dir, ".gitignore", "temp/\n");
    writeRel(dir, "scripts/clean.mjs", "export const ready = true;\n");
    const res = runBiome(["ci", "scripts"], dir);
    assert.equal(res.status, 0, `带 vcs 配置的 biome.json 应通过：${res.stdout}\n${res.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ARCH-R18: packages/ 与 apps/elves-workspace/src/ 已纳入 Biome 配置、脚本与棘轮门禁范围", () => {
  const mgmtPkg = JSON.parse(readFileSync(join(REPO_ROOT, "apps/elves-management/package.json"), "utf8"));
  for (const scriptKey of ["format", "format:check", "format:staged"]) {
    const cmd = mgmtPkg.scripts?.[scriptKey] || "";
    assert.ok(cmd.includes("packages"), `apps/elves-management/package.json scripts.${scriptKey} 必须包含 packages`);
    assert.ok(cmd.includes("apps/elves-workspace/src"), `apps/elves-management/package.json scripts.${scriptKey} 必须包含 apps/elves-workspace/src`);
  }

  const workDir = createTempBiomeWorkspace();
  try {
    writeRel(workDir, "packages/elves-ui/src/sample-multi-stmt.ts", "const a: number = 1; const b: number = 2;\nexport { a, b };\n");
    writeRel(workDir, "apps/elves-workspace/src/sample-multi-stmt.tsx", "export const Demo = () => { const a = 1; const b = 2; return a + b; };\n");

    const checkRes = runBiome(["ci", "assets/harness", "scripts", "packages", "apps/elves-workspace/src"], workDir);
    assert.notEqual(checkRes.status, 0, "packages/ 与 apps/elves-workspace/src/ 下的一行多语句必须被 biome ci 拦截");

    const ratchetRes = runFrontendFormatCheck(workDir);
    assert.equal(ratchetRes.ok, false, "runFrontendFormatCheck 必须拦截 packages/ 与 apps/elves-workspace/src/ 的未格式化文件");
    assert.ok(
      ratchetRes.unformattedFiles.includes("packages/elves-ui/src/sample-multi-stmt.ts"),
      `应报告 packages 下的未格式化文件，实得：${ratchetRes.unformattedFiles.join(", ")}`,
    );
    assert.ok(
      ratchetRes.unformattedFiles.includes("apps/elves-workspace/src/sample-multi-stmt.tsx"),
      `应报告 apps/elves-workspace/src 下的未格式化文件，实得：${ratchetRes.unformattedFiles.join(", ")}`,
    );

    const writeRes = runBiome(["format", "--write", "assets/harness", "scripts", "packages", "apps/elves-workspace/src"], workDir);
    assert.equal(writeRes.status, 0, `格式化应成功：${writeRes.stderr}`);

    const cleanRatchetRes = runFrontendFormatCheck(workDir);
    assert.equal(
      cleanRatchetRes.ok,
      true,
      `格式化后 runFrontendFormatCheck 应通过：${cleanRatchetRes.toolError || cleanRatchetRes.unformattedFiles.join(", ")}`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
