// 会话体验自动检查统一入口（阶段 0 起）。
// 参数：
//   无参数               构建当前目录，跑全部检查项、全部实例和端
//   --staged             导出暂存区至 temp/experience-staged-<pid>/，构建并测暂存区产物；同内容指纹命中则直接放行
//   --assets <目录>      不构建，直接测指定 assets/harness
//   --only <编号,编号>   只跑这几项（如 E1,E2b,E6,E20）
//   --jobs <N>           同时最多开几个浏览器，默认 8（对齐检查项.md 第 3 节）
//   --fps [--debug]      只测帧率（单场景串行 3 轮取中位；--debug 在 Elves Debug 窗口里量）
//   --limits-base <文件> 指定和哪份 limits.json 比较，默认 HEAD 里的 limits.json
//   --fixtures <目录>    指定录制文件目录，默认 scripts/experience/fixtures

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { flushPendingBrowserUserDataDirs } from "../harness-browser-launcher.mjs";
import { spawnHidden, spawnHiddenSync } from "../hidden-process.mjs";
import { runPushContractCheck } from "./contract.mjs";
import { makeCheckResult } from "./probe.mjs";
import { REPO_ROOT } from "./replay.mjs";
import { runE10 } from "./scenarios/e10.mjs";
import { runE11DesktopBundle } from "./scenarios/e11-extra.mjs";
import { runE12 } from "./scenarios/e12.mjs";
import { runE13 } from "./scenarios/e13.mjs";
import { runE14 } from "./scenarios/e14.mjs";
import { runE15 } from "./scenarios/e15.mjs";
import { runE16Reduced } from "./scenarios/e16.mjs";
import { runE17 } from "./scenarios/e17.mjs";
import { runE18Composer } from "./scenarios/e18.mjs";
import { runReconnectCatchupScenario, runReloadStreamReadyScenario } from "./scenarios/e19.mjs";
import { runE21ComplexTable } from "./scenarios/e21.mjs";
import { runE22Desktop, runE22Mobile } from "./scenarios/e22.mjs";
import { runE24 } from "./scenarios/e24.mjs";
import { runE25 } from "./scenarios/e25.mjs";
import { runE26 } from "./scenarios/e26.mjs";
import { runE27 } from "./scenarios/e27.mjs";
import { runE28 } from "./scenarios/e28.mjs";
import { runE29 } from "./scenarios/e29.mjs";
import { runE30 } from "./scenarios/e30.mjs";
import { runE31 } from "./scenarios/e31.mjs";
import { runE32 } from "./scenarios/e32.mjs";
import { runE33 } from "./scenarios/e33.mjs";
import { runE34 } from "./scenarios/e34.mjs";
import { runE35 } from "./scenarios/e35.mjs";
import { runE37 } from "./scenarios/e37.mjs";
import { runE2bBundle } from "./scenarios/e2b.mjs";
import { runE4a, runE4b } from "./scenarios/e4.mjs";
import { runE5 } from "./scenarios/e5.mjs";
import { runE6 } from "./scenarios/e6.mjs";
import { runE7 } from "./scenarios/e7.mjs";
import { runE8 } from "./scenarios/e8.mjs";
import { runE9 } from "./scenarios/e9.mjs";
import { evaluateE1, runAgyNoThoughtE2a, runPlainBundle, runPlainLagBundle, runPlainLagE1 } from "./scenarios/turn-plain.mjs";

const DEFAULT_JOBS = 8;
const KNOWN_ONLY_IDS = new Set([
  "E1",
  "E2a",
  "E2b",
  "E2b①",
  "E2b②",
  "E2b③",
  "E3",
  "E4",
  "E4a",
  "E4b",
  "E5",
  "E6",
  "E7",
  "E8",
  "E9",
  "E10",
  "E11",
  "E12",
  "E13",
  "E14",
  "E15",
  "E16",
  "E17",
  "E18",
  "E18①",
  "E18②",
  "E18③",
  "E19",
  "E20",
  "E21",
  "E22",
  "E23",
  "E24",
  "E25",
  "E26",
  "E27",
  "E28",
  "E29",
  "E30",
  "E31",
  "E32",
  "E33",
  "E34",
  "E35",
  "E36",
  "E37",
]);

function parseArgs(argv) {
  const get = name => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : null;
  };
  const onlyRaw = get("only");
  let only = null;
  if (argv.includes("--only")) {
    const list = (onlyRaw || "")
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    const unknown = list.filter(id => !KNOWN_ONLY_IDS.has(id));
    if (list.length === 0 || unknown.length > 0) {
      const err = new Error(
        list.length === 0 ? "--only 缺少检查编号" : `--only 包含未知检查编号：${unknown.join("、")}（合法编号：${[...KNOWN_ONLY_IDS].join(", ")}）`,
      );
      err.isEnvError = true;
      throw err;
    }
    only = new Set(list);
  }
  const jobsRaw = get("jobs");
  let jobs = DEFAULT_JOBS;
  if (jobsRaw !== null) {
    const parsed = Number(jobsRaw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      const err = new Error(`--jobs 参数必须是 ≥ 1 的整数，收到：${jobsRaw}`);
      err.isEnvError = true;
      throw err;
    }
    jobs = parsed;
  }
  return {
    staged: argv.includes("--staged"),
    fromStagedExport: get("from-staged-export"),
    origRoot: get("orig-root"),
    fps: argv.includes("--fps"),
    debug: argv.includes("--debug"),
    assets: get("assets"),
    fixtures: get("fixtures"),
    limitsBase: get("limits-base"),
    jobs,
    only,
  };
}

function matchOnly(onlySet, id) {
  if (!onlySet) return true;
  if (onlySet.has(id)) return true;
  if (id.startsWith("E2b") && onlySet.has("E2b")) return true;
  if (id.startsWith("E4") && onlySet.has("E4")) return true;
  if (id.startsWith("E18") && onlySet.has("E18")) return true;
  return false;
}

/** 与 lefthook.yml experience-check 及 .agents/rules/dev-verification.md 完全一致的触发路径匹配（用于指纹计算，含 T10 ④ 两条路径）。 */
export function isExperienceTriggerPath(relPath) {
  const p = relPath.replaceAll("\\", "/");
  if (p.startsWith("apps/elves-workspace/src/pages/")) return false;
  if (p.startsWith("assets/harness/app/") || p.startsWith("assets/harness/management/") || p.startsWith("assets/harness/vendor/")) return false;
  if (p.startsWith("apps/elves-workspace/src/")) return true;
  if (p === "apps/elves-workspace/vite.config.ts") return true;
  if (p === "apps/elves-workspace/scripts/build-workspace.mjs") return true;
  if (p.startsWith("packages/elves-ui/src/")) return true;
  if (p.startsWith("assets/harness/") && /\.(js|css)$/.test(p)) return true;
  if (/^assets\/harness\/[^/]+\.html$/.test(p)) return true;
  if (p.startsWith("scripts/experience/")) return true;
  if (p === "scripts/parity/mock-harness-server.mjs") return true;
  if (p === "package-lock.json") return true;
  return false;
}

function computeStagedFingerprint(root) {
  const res = spawnHiddenSync("git", ["-c", "core.quotepath=false", "--no-pager", "ls-files", "-s"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) return null;
  const entries = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const rel = line.slice(tab + 1);
    if (!isExperienceTriggerPath(rel)) continue;
    const blobHash = line.slice(0, tab).split(/\s+/)[1];
    entries.push(`${blobHash} ${rel}`);
  }
  entries.sort();
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

function computeWorktreeFingerprint(root) {
  const res = spawnHiddenSync("git", ["-c", "core.quotepath=false", "--no-pager", "ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) return null;
  const files = [...new Set(res.stdout.split(/\r?\n/).filter(Boolean))]
    .filter(rel => isExperienceTriggerPath(rel) && fs.existsSync(path.join(root, rel)))
    .sort();
  if (!files.length) return createHash("sha256").update("").digest("hex");
  const hashRes = spawnHiddenSync("git", ["-c", "core.quotepath=false", "--no-pager", "hash-object", "--stdin-paths"], {
    cwd: root,
    input: `${files.join("\n")}\n`,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (hashRes.status !== 0) return null;
  const hashes = hashRes.stdout.split(/\r?\n/).filter(Boolean);
  if (hashes.length !== files.length) return null;
  const entries = files.map((rel, i) => `${hashes[i]} ${rel}`).sort();
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

function readPassFingerprints(root) {
  const file = path.join(root, "temp", "experience", "pass-fingerprints.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed?.hashes) ? parsed.hashes : [];
  } catch {
    return [];
  }
}

function recordPassFingerprint(root, hash) {
  if (!hash) return;
  const dir = path.join(root, "temp", "experience");
  fs.mkdirSync(dir, { recursive: true });
  const prev = readPassFingerprints(root).filter(h => h !== hash);
  prev.unshift(hash);
  fs.writeFileSync(path.join(dir, "pass-fingerprints.json"), JSON.stringify({ updatedAt: new Date().toISOString(), hashes: prev.slice(0, 16) }, null, 2));
}

// 下限型阈值键（数值越大越严格，减小时为放宽需拦下，增大时为收紧应放行）
const LOWER_BOUND_LIMIT_KEYS = new Set(["fastScroll.minFps"]);

function checkLimitsRatchet({ currentLimits, limitsBasePath, root }) {
  let baseObj = null;
  if (limitsBasePath) {
    baseObj = JSON.parse(fs.readFileSync(path.resolve(limitsBasePath), "utf8"));
  } else {
    const res = spawnHiddenSync("git", ["--no-pager", "show", "HEAD:scripts/experience/limits.json"], {
      cwd: root,
      encoding: "utf8",
    });
    if (res.status === 0 && res.stdout.trim()) {
      baseObj = JSON.parse(res.stdout);
    }
  }
  if (!baseObj) return [];
  const errors = [];
  for (const [k, baseVal] of Object.entries(baseObj.limits || {})) {
    const curVal = currentLimits.limits?.[k];
    const isLowerBound = LOWER_BOUND_LIMIT_KEYS.has(k);
    if (curVal === undefined) {
      errors.push(`limits.json 删掉了上限项 ${k}（放宽上限要用户同意）`);
    } else if (
      typeof baseVal === "number" &&
      (typeof curVal !== "number" || !Number.isFinite(curVal) || (isLowerBound ? curVal < baseVal : curVal > baseVal))
    ) {
      errors.push(`limits.json 放宽或破坏了 ${k}：${baseVal} → ${curVal}（放宽上限要用户同意）`);
    }
  }
  const baseAllowed = baseObj.allowedFailures || {};
  for (const k of Object.keys(currentLimits.allowedFailures || {})) {
    if (!Object.prototype.hasOwnProperty.call(baseAllowed, k)) {
      errors.push(`limits.json 新增了允许暂时不通过项 ${k}（放宽上限要用户同意）`);
    }
  }
  return errors;
}

function buildWorkspaceAsync(targetRoot) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(targetRoot, "apps", "elves-workspace", "scripts", "build-workspace.mjs");
    const child = spawnHidden(process.execPath, [scriptPath], {
      cwd: path.join(targetRoot, "apps", "elves-workspace"),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", c => {
      output += c.toString("utf8");
    });
    child.stderr.on("data", c => {
      output += c.toString("utf8");
    });
    child.on("error", err => reject(err));
    child.on("close", code => {
      if (code === 0) resolve(output);
      else reject(new Error(`工作区构建失败（exit=${code}）：\n${output.slice(-800)}`));
    });
  });
}

/** 将单个任务抛出的异常转换为对应的“没测到”结果，绝不中断其余检查项。 */
function exceptionToUnmeasured(expectedItems, err) {
  const msg = String(err?.message || err || "未知异常")
    .split(/\r?\n/)[0]
    .slice(0, 240);
  return expectedItems.map(item =>
    makeCheckResult({
      id: item.id,
      target: item.target,
      device: item.device,
      unmeasuredReasons: [`执行异常：${msg}`],
      rerunCmd: item.rerunCmd,
    }),
  );
}

/** T5 用户要求：每个任务返回后核对 expectedItems，登记了却没有返回的记“没测到：没有返回结果”。 */
function reconcileExpectedResults(out, expectedItems) {
  const safeOut = Array.isArray(out) ? out.filter(Boolean) : [];
  const returnedKeys = new Set(safeOut.map(r => `${r.id}|${r.target}|${r.device}`));
  const missing = [];
  for (const item of expectedItems || []) {
    const key = `${item.id}|${item.target}|${item.device}`;
    if (!returnedKeys.has(key)) {
      missing.push(
        makeCheckResult({
          id: item.id,
          target: item.target,
          device: item.device,
          unmeasuredReasons: ["没有返回结果"],
          rerunCmd: item.rerunCmd,
        }),
      );
    }
  }
  return [...safeOut, ...missing];
}

async function runPool(tasks, concurrency) {
  const results = [];
  const queue = [...tasks];
  const worker = async () => {
    while (queue.length > 0) {
      const task = queue.shift();
      try {
        const out = await task.run();
        results.push(...reconcileExpectedResults(out, task.expectedItems));
      } catch (err) {
        results.push(...exceptionToUnmeasured(task.expectedItems, err));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, tasks.length)) }, worker));
  return results;
}

function buildBrowserTasks({ assetRoot, fixturesDir, limits, only, staged }) {
  const tasks = [];
  const devices = ["电脑", "手机"];
  const plainFixtures = ["agy-plain", "claude-plain", "codex-plain"];
  const stepsFixtures = ["agy-steps", "claude-steps", "codex-steps"];

  const want = id => matchOnly(only, id);

  const bundledE13Keys = new Set();
  let bundledE22A4 = false;
  if (["E1", "E2a", "E3", "E11", "E16", "E18①", "E21", "E23"].some(want)) {
    for (const fixtureName of plainFixtures) {
      for (const device of devices) {
        const wantIds = new Set();
        const expectedItems = [];
        if (want("E1") && !(staged && device === "手机" && fixtureName !== "agy-plain")) {
          wantIds.add("E1");
          expectedItems.push({ id: "E1_PACE", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E1" });
        }
        if (want("E2a") && !(staged && device === "手机")) {
          wantIds.add("E2a");
          expectedItems.push({ id: "E2a", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E2a" });
        }
        if (want("E3") && !(staged && device === "手机")) {
          wantIds.add("E3");
          expectedItems.push({ id: "E3", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E3" });
        }
        if (want("E11") && device === "电脑") {
          wantIds.add("E11");
          expectedItems.push({ id: "E11", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E11" });
        }
        // 阶段 1 / E16：正常模式复用电脑端 *-plain 同一次回放，不另开浏览器
        if (want("E16") && device === "电脑") {
          wantIds.add("E16");
          expectedItems.push({ id: "E16", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E16" });
        }
        // 阶段 3 / E18①：复用电脑端 *-plain 同一次回放，不另开浏览器
        if (want("E18①") && device === "电脑") {
          wantIds.add("E18①");
          expectedItems.push({ id: "E18①", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E18" });
        }
        // 阶段 1 / E21：复用 *-plain 同一次回放，不另开浏览器；提交时手机只测 AGY
        if (want("E21") && !(staged && device === "手机" && fixtureName !== "agy-plain")) {
          wantIds.add("E21");
          expectedItems.push({ id: "E21", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E21" });
        }
        // T2 / E23：复用 *-plain 回放，不另开浏览器；提交时手机只测 AGY
        if (want("E23") && !(staged && device === "手机" && fixtureName !== "agy-plain")) {
          wantIds.add("E23");
          expectedItems.push({ id: "E23", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E23" });
        }
        if (wantIds.size === 0) continue;
        // R35-2：同一次 agy-plain 手机 390×844 回放复用测 E22 A4-stream-agy（--only E22 独立运行时仍由 runE22Mobile 执行）
        if (want("E22") && device === "手机" && fixtureName === "agy-plain") {
          wantIds.add("E22_A4");
          expectedItems.push({ id: "E22", target: "A4-stream-agy", device: "手机", rerunCmd: "npm run experience:check -- --only E22" });
          bundledE22A4 = true;
        }
        // 验收修复（Neon P2）：同一次 *-plain 回放结束后顺手测 E13（切走切回与重载），省掉 6 个重复播放浏览器，不减任何检查项
        if (want("E13") && !(staged && device === "手机")) {
          wantIds.add("E13");
          expectedItems.push({ id: "E13", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E13" });
          bundledE13Keys.add(`${fixtureName}|${device}`);
        }
        tasks.push({
          // LPT 第 4 梯队（MUST-6）：含 E18①/E1 的电脑 *-plain（约 22s）错开第 1 梯队重 GPU 场景 E33（109）
          // 及第 2 梯队 4 路 E1_LAG（80）/ 手机流式（78/76）重并发波次，与尾部轻载检查同跑，避免 E18① 合跳 >40px 与 E1 并发重跑拖超 180s。
          weight: wantIds.has("E18①") ? 45 : wantIds.has("E22_A4") ? 78 : 76,
          expectedItems,
          run: () => runPlainBundle({ fixtureName, device, assetRoot, fixturesDir, limits, wantIds }),
        });
      }
    }
    if (want("E16")) {
      tasks.push({
        weight: 40,
        expectedItems: [{ id: "E16", target: "agy-plain-reduced", device: "电脑", rerunCmd: "npm run experience:check -- --only E16" }],
        run: () => runE16Reduced({ fixtureName: "agy-plain", device: "电脑", assetRoot, fixturesDir, limits }),
      });
    }
    if (want("E1")) {
      for (const device of devices) {
        tasks.push({
          // agy-steps E1（~16s）置于后段低载波次（电脑 35 / 手机 34），避开中段流式重任务争抢减少偶发重跑，同时仍早于尾部轻载收尾（<= 180s）。
          weight: device === "手机" ? 34 : 35,
          expectedItems: [{ id: "E1_PACE", target: "agy-steps", device, rerunCmd: "npm run experience:check -- --only E1" }],
          run: () => runPlainBundle({ fixtureName: "agy-steps", device, assetRoot, fixturesDir, limits, wantIds: new Set(["E1"]) }),
        });
        const lagPairs =
          staged && device === "手机"
            ? [["agy-plain", "agy-steps"]]
            : [
                ["agy-plain", "agy-steps"],
                ["claude-plain", "codex-plain"],
              ];
        for (const fixtures of lagPairs) {
          tasks.push({
            // LPT 第 3 梯队（~26~34s）：合并后的 E1_LAG 在重任务之后且早于轻任务，既不抢 CPU 也不拖出长尾
            weight: 80,
            expectedItems: fixtures.map(fixtureName => ({
              id: "E1_LAG",
              target: fixtureName,
              device,
              rerunCmd: "npm run experience:check -- --only E1",
            })),
            run: () => runPlainLagBundle({ fixtures, device, assetRoot, fixturesDir, limits }),
          });
        }
      }
    }
    if (want("E2a")) {
      for (const device of staged ? ["电脑"] : devices) {
        tasks.push({
          weight: 48,
          expectedItems: [{ id: "E2a", target: "agy-plain-no-thought", device, rerunCmd: "npm run experience:check -- --only E2a" }],
          run: () => runAgyNoThoughtE2a({ device, assetRoot, fixturesDir, limits }),
        });
      }
    }
  }

  for (const fixtureName of stepsFixtures) {
    for (const device of devices) {
      if (staged && device === "手机" && fixtureName !== "agy-steps") continue;
      const entries = [];
      const expectedItems = [];
      for (const variant of ["E2b①", "E2b②", "E2b③"]) {
        if (variant === "E2b③" && fixtureName !== "agy-steps") continue;
        const wantVariant = want(variant);
        const wantE23Steps = variant === "E2b②" && want("E23");
        const wantE18Collapse = variant === "E2b②" && want("E18②") && fixtureName === "codex-steps" && device === "电脑";
        if (!wantVariant && !wantE23Steps && !wantE18Collapse) continue;
        const wantIds = new Set();
        if (wantVariant) {
          wantIds.add(variant);
          expectedItems.push({ id: variant, target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E2b" });
        }
        // T2 / E23：复用 E2b② 回放产出 *-steps 不闪检查，不另开浏览器；提交时手机只测 AGY
        if (wantE23Steps) {
          wantIds.add("E23");
          expectedItems.push({ id: "E23", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E23" });
        }
        // 阶段 3 / E18②：复用电脑端 codex-steps 的 E2b② 回放（正文原速），不另开浏览器
        if (wantE18Collapse) {
          wantIds.add("E18②");
          expectedItems.push({ id: "E18②", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E18" });
        }
        entries.push({ variant, wantIds });
      }
      if (entries.length === 0) continue;
      tasks.push({
        weight: fixtureName === "agy-steps" ? 104 : 92,
        expectedItems,
        run: () => runE2bBundle({ fixtureName, device, entries, assetRoot, fixturesDir, limits }),
      });
    }
  }

  if (want("E4a")) {
    tasks.push({
      weight: 38,
      expectedItems: [{ id: "E4a", target: "antigravity", device: "电脑", rerunCmd: "npm run experience:check -- --only E4a" }],
      run: () => runE4a({ assetRoot, fixturesDir, limits }),
    });
  }
  if (want("E4b")) {
    tasks.push({
      weight: 52,
      expectedItems: [{ id: "E4b", target: "antigravity", device: "电脑", rerunCmd: "npm run experience:check -- --only E4b" }],
      run: () => runE4b({ assetRoot, fixturesDir, limits }),
    });
  }
  if (want("E5")) {
    for (const device of devices) {
      tasks.push({
        // LPT 第 1 梯队：E5 电脑（35s）与 E5 手机（30s）最先启动
        weight: device === "电脑" ? 112 : 108,
        expectedItems: [{ id: "E5", target: "antigravity", device, rerunCmd: "npm run experience:check -- --only E5" }],
        run: () => runE5({ device, assetRoot, fixturesDir, limits }),
      });
    }
  }
  if (want("E6")) {
    tasks.push({
      weight: 34,
      expectedItems: [{ id: "E6", target: "antigravity", device: "电脑", rerunCmd: "npm run experience:check -- --only E6" }],
      run: () => runE6({ assetRoot, fixturesDir, limits }),
    });
  }
  const wantStaticBundle = want("E17") || want("E11") || want("E7") || want("E18③") || want("E14");
  if (wantStaticBundle) {
    const staticWantIds = new Set();
    const expectedItems = [];
    if (want("E17")) {
      staticWantIds.add("E17");
      expectedItems.push({ id: "E17", target: "idle-1s", device: "电脑", rerunCmd: "npm run experience:check -- --only E17" });
    }
    if (want("E11")) {
      staticWantIds.add("E11");
      expectedItems.push({ id: "E11", target: "cold-open", device: "电脑", rerunCmd: "npm run experience:check -- --only E11" });
      expectedItems.push({ id: "E11", target: "typing-20", device: "电脑", rerunCmd: "npm run experience:check -- --only E11" });
    }
    if (want("E7")) {
      staticWantIds.add("E7");
      expectedItems.push({ id: "E7", target: "desktop", device: "电脑", rerunCmd: "npm run experience:check -- --only E7" });
    }
    if (want("E18③")) {
      staticWantIds.add("E18③");
      expectedItems.push({ id: "E18③", target: "composer-8lines", device: "电脑", rerunCmd: "npm run experience:check -- --only E18" });
    }
    if (want("E14")) {
      staticWantIds.add("E14");
      expectedItems.push({ id: "E14", target: "dividers", device: "电脑", rerunCmd: "npm run experience:check -- --only E14" });
    }
    tasks.push({
      weight: staticWantIds.size > 1 ? 86 : staticWantIds.has("E14") ? 10 : 26,
      expectedItems,
      run: () =>
        staticWantIds.size === 1 && staticWantIds.has("E7")
          ? runE7({ assetRoot, limits })
          : staticWantIds.size === 1 && staticWantIds.has("E17")
            ? runE17({ assetRoot, limits })
            : staticWantIds.size === 1 && staticWantIds.has("E14")
              ? runE14({ device: "电脑", assetRoot, limits })
              : staticWantIds.size === 1 && staticWantIds.has("E18③")
                ? runE18Composer({ device: "电脑", assetRoot, limits })
                : runE11DesktopBundle({ assetRoot, limits, wantIds: staticWantIds }),
    });
  }
  const bundledE27InE8 = (want("E8") || want("E23")) && want("E27");
  if (want("E8") || want("E23")) {
    const wantIds = new Set();
    const expectedItems = [];
    if (want("E8")) {
      wantIds.add("E8");
      expectedItems.push({ id: "E8", target: "desktop", device: "电脑", rerunCmd: "npm run experience:check -- --only E8" });
    }
    if (want("E23")) {
      wantIds.add("E23");
      expectedItems.push({ id: "E23", target: "switch", device: "电脑", rerunCmd: "npm run experience:check -- --only E23" });
      expectedItems.push({ id: "E23", target: "new-delete", device: "电脑", rerunCmd: "npm run experience:check -- --only E23" });
    }
    if (bundledE27InE8) {
      wantIds.add("E27");
      expectedItems.push({ id: "E27", target: "switch-and-bg", device: "电脑", rerunCmd: "npm run experience:check -- --only E27" });
    }
    tasks.push({
      // 合并 E8+E23+E27（约 40s，复用同一遍 15s agy-plain 写完切回），排第 1 梯队最先启动
      weight: bundledE27InE8 ? 116 : 104,
      expectedItems,
      run: () => runE8({ assetRoot, fixturesDir, limits, wantIds }),
    });
  }
  if (want("E9")) {
    tasks.push({
      weight: 24,
      expectedItems: [{ id: "E9", target: "desktop", device: "电脑", rerunCmd: "npm run experience:check -- --only E9" }],
      run: () => runE9({ assetRoot, limits }),
    });
  }
  if (want("E10")) {
    tasks.push({
      // LPT 池尾收官（11s）：排在倒数第 3，后接 2 个 3s 极轻静态任务 E14；待 E10 第 8s 测 F10（<=500ms）时其余槽位均已空，单浏览器低载稳过且不拖长尾
      weight: 16,
      expectedItems: [{ id: "E10", target: "open-file-2000", device: "电脑", rerunCmd: "npm run experience:check -- --only E10" }],
      run: () => runE10({ assetRoot, limits }),
    });
  }
  if (want("E12")) {
    tasks.push({
      weight: 106,
      expectedItems: [{ id: "E12", target: "agy-list-60", device: "电脑", rerunCmd: "npm run experience:check -- --only E12" }],
      run: () => runE12({ assetRoot, fixturesDir, limits }),
    });
  }
  if (want("E13")) {
    for (const fixtureName of plainFixtures) {
      for (const device of staged ? ["电脑"] : devices) {
        if (bundledE13Keys.has(`${fixtureName}|${device}`)) continue;
        tasks.push({
          weight: 70,
          expectedItems: [{ id: "E13", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E13" }],
          run: () => runE13({ fixtureName, device, assetRoot, fixturesDir, limits }),
        });
      }
    }
  }
  if (want("E21")) {
    // 阶段 3.6（UI-043）：基于 agy-plain 派生复杂多列折行验收表流式防闪检查（不改 fixtures/*.json.gz）
    tasks.push({
      weight: 56,
      expectedItems: [{ id: "E21", target: "agy-complex-table", device: "电脑", rerunCmd: "npm run experience:check -- --only E21" }],
      run: () => runE21ComplexTable({ assetRoot, fixturesDir, limits }),
    });
  }
  const wantMobileStaticBundle = want("E22") || want("E18③") || (!staged && want("E14"));
  if (wantMobileStaticBundle) {
    // R35-2：手机静态包合入 E22（A4 已复用 agy-plain 手机时 includeA4=false）、E18③ 手机与非 staged 的末步 E14 手机
    const mobileWantIds = new Set();
    const expectedItems = [];
    if (want("E22")) {
      mobileWantIds.add("E22");
      expectedItems.push({ id: "E22", target: "A11-cutline", device: "手机", rerunCmd: "npm run experience:check -- --only E22" });
      if (!bundledE22A4) {
        expectedItems.push({ id: "E22", target: "A4-stream-agy", device: "手机", rerunCmd: "npm run experience:check -- --only E22" });
      }
      expectedItems.push({ id: "E22", target: "A2-collapse", device: "手机", rerunCmd: "npm run experience:check -- --only E22" });
      expectedItems.push({ id: "E22", target: "A8-mobile-side", device: "手机", rerunCmd: "npm run experience:check -- --only E22" });
    }
    if (want("E18③")) {
      mobileWantIds.add("E18③");
      expectedItems.push({ id: "E18③", target: "composer-8lines", device: "手机", rerunCmd: "npm run experience:check -- --only E18" });
    }
    if (!staged && want("E14")) {
      mobileWantIds.add("E14");
      expectedItems.push({ id: "E14", target: "dividers", device: "手机", rerunCmd: "npm run experience:check -- --only E14" });
    }
    tasks.push({
      weight: mobileWantIds.has("E22") ? (bundledE22A4 ? 84 : 90) : mobileWantIds.has("E18③") ? 22 : 10,
      expectedItems,
      run: () => runE22Mobile({ assetRoot, fixturesDir, limits, includeA4: !bundledE22A4, wantIds: mobileWantIds }),
    });
  }
  if (want("E22")) {
    tasks.push({
      weight: 36,
      expectedItems: [
        { id: "E22", target: "A11-cutline", device: "电脑", rerunCmd: "npm run experience:check -- --only E22" },
        { id: "E22", target: "A8-locked", device: "电脑", rerunCmd: "npm run experience:check -- --only E22" },
      ],
      run: () => runE22Desktop({ assetRoot, limits }),
    });
  }
  if (want("E24")) {
    // 阶段 0.6 第 4 节：E24 完整跑电脑与手机共 6 项，提交钩子（--staged）只跑电脑三项。
    for (const fixtureName of ["agy-chain", "claude-chain", "codex-chain"]) {
      for (const device of staged ? ["电脑"] : devices) {
        tasks.push({
          weight: 96,
          expectedItems: [{ id: "E24", target: fixtureName, device, rerunCmd: "npm run experience:check -- --only E24" }],
          run: () => runE24({ fixtureName, device, assetRoot, fixturesDir, limits }),
        });
      }
    }
  }
  if (want("E25")) {
    tasks.push({
      // LPT 第 4 梯队（21s）：重任务均已结束、仅伴随轻量静态任务，既稳过首见/间隔上限又不拖出 21s 队尾长尾
      weight: 60,
      expectedItems: [{ id: "E25", target: "codex-plain", device: "电脑", rerunCmd: "npm run experience:check -- --only E25" }],
      run: () => runE25({ assetRoot, fixturesDir, limits }),
    });
  }
  if (want("E27") && !bundledE27InE8) {
    tasks.push({
      weight: 110,
      expectedItems: [{ id: "E27", target: "switch-and-bg", device: "电脑", rerunCmd: "npm run experience:check -- --only E27" }],
      run: () => runE27({ assetRoot, fixturesDir, limits }),
    });
  }
  if (want("E28")) {
    tasks.push({
      // LPT 第 1 梯队：单任务内串行执行三端故障回放与冷重载（约 40s），提前启动消除池尾长尾
      weight: 102,
      expectedItems: ["agy-steps-fault", "claude-steps-fault", "codex-steps-fault"].map(target => ({
        id: "E28",
        target,
        device: "电脑",
        rerunCmd: "npm run experience:check -- --only E28",
      })),
      run: () => runE28({ assetRoot, fixturesDir, limits }),
    });
  }
  if (want("E19")) {
    // 阶段 4（4-2 & OPT-045）：将 E19 两项独立浏览器场景拆槽调度：
    // - reconnect-catchup（~22s）排中段 weight: 62，消除原 34s 串行任务在池尾拖尾；
    // - reload-stream-ready（~11s）留后段低载 weight: 32，稳测 <=500ms 刷新握手且不拉长总耗时。
    tasks.push({
      weight: 62,
      expectedItems: [{ id: "E19", target: "reconnect-catchup", device: "电脑", rerunCmd: "npm run experience:check -- --only E19" }],
      run: async () => [await runReconnectCatchupScenario({ assetRoot, fixturesDir, limits })],
    });
    tasks.push({
      weight: 32,
      expectedItems: [{ id: "E19", target: "reload-stream-ready", device: "电脑", rerunCmd: "npm run experience:check -- --only E19" }],
      run: async () => [await runReloadStreamReadyScenario({ assetRoot, limits })],
    });
  }
  if (want("E29")) {
    // 阶段 3.6（OPT-047）：围栏代码块单块「换行」按钮交互与流式非吸收收缩检查
    tasks.push({
      weight: 42,
      expectedItems: [{ id: "E29", target: "code-wrap", device: "电脑", rerunCmd: "npm run experience:check -- --only E29" }],
      run: () => runE29({ assetRoot, fixturesDir, limits }),
    });
  }
  if (want("E33")) {
    // 阶段 4（4-8 / UI-044 & 4-9 / OPT-049）：有/无背景图 OverflowScrolling 合成层、多波次说明收编零下跳与后台唤醒回底圆钮防假闪检查
    // LPT 第 1 梯队（weight: 109，紧随 E8(116)/E5 电脑(112)）：第 ~40s 即完全结束，与桌面 E18①（68）彻底错波，既防双帧合跳 >40px 又零拖尾。
    tasks.push({
      weight: 109,
      expectedItems: [{ id: "E33", target: "scroll-compositing", device: "电脑", rerunCmd: "npm run experience:check -- --only E33" }],
      run: () => runE33({ assetRoot, fixturesDir, limits }),
    });
  }
  if (want("E34")) {
    // 阶段 3.8（UI-045）：粗指针无悬停主机下桌面客户端/宽屏 PC 网页隔离与 390×844 手机回退检查
    tasks.push({
      weight: 48,
      expectedItems: [{ id: "E34", target: "coarse-surface-isolation", device: "电脑", rerunCmd: "npm run experience:check -- --only E34" }],
      run: () => runE34({ assetRoot, limits }),
    });
  }
  if (want("E35")) {
    // 阶段 3.8（UI-046）：中间引导完结后跨轮滑出、单轮 >40 步截断重读、驱逐切回与跳转回尾零沉底检查
    tasks.push({
      weight: 46,
      expectedItems: [{ id: "E35", target: "codex-steer-pagination", device: "电脑", rerunCmd: "npm run experience:check -- --only E35" }],
      run: () => runE35({ assetRoot, limits }),
    });
  }
  if (want("E36")) {
    // 阶段 3.9（OPT-052）：按需动态加载 e36.mjs，防止 --staged --only E20 未导出 assets/harness 时顶层导入 check-harness-assets.mjs 崩溃
    tasks.push({
      weight: 44,
      expectedItems: [{ id: "E36", target: "cache-dedupe-lazy-entry", device: "电脑", rerunCmd: "npm run experience:check -- --only E36" }],
      run: async () => {
        const { runE36 } = await import("./scenarios/e36.mjs");
        return runE36({ assetRoot, limits });
      },
    });
  }
  if (want("E37")) {
    // 阶段 4.1（UI-050）：隐式文件引用首屏延迟水合升级、折叠重挂零横跳、第 1 层历史活动组手动展开防吸底与点击文件芯片首次推栏目标垂直锚定检查
    tasks.push({
      weight: 48,
      expectedItems: [{ id: "E37", target: "implicit-file-anchor", device: "电脑", rerunCmd: "npm run experience:check -- --only E37" }],
      run: () => runE37({ assetRoot, limits }),
    });
  }

  tasks.sort((a, b) => b.weight - a.weight);
  return tasks;
}

function mergeE1Pair(pace, lag, limits) {
  const target = pace?.target ?? lag?.target ?? "unknown";
  const device = pace?.device ?? lag?.device ?? "电脑";
  const errors = [...(Array.isArray(pace?.errors) ? pace.errors : []), ...(Array.isArray(lag?.errors) ? lag.errors : [])];
  const reasons = [];
  if (!pace) reasons.push("缺少 E1①② 出字节奏回放结果");
  else if (pace.status === "unmeasured") reasons.push(...(pace.unmeasuredReasons || [pace.summary]));
  if (!lag) reasons.push("缺少 E1③ 延迟回放结果");
  else if (lag.status === "unmeasured") reasons.push(...(lag.unmeasuredReasons || [lag.summary]));

  if (reasons.length > 0) {
    return makeCheckResult({
      id: "E1",
      target,
      device,
      errors,
      unmeasuredReasons: reasons,
      rerunCmd: "npm run experience:check -- --only E1",
    });
  }

  const ev = evaluateE1(pace.metrics, lag.metrics, limits);
  return makeCheckResult({
    id: "E1",
    target,
    device,
    passed: ev.passed,
    errors,
    retryable: ev.unmeasuredReasons.length === 0 && errors.length === 0,
    unmeasuredReasons: ev.unmeasuredReasons,
    preconditions: ev.preconditions,
    value: ev.value,
    limit: ev.limit,
    summary: ev.summary,
    rerunCmd: "npm run experience:check -- --only E1",
  });
}

/** 暂存区导出模式：将暂存区文件导出至独立目录，在其中执行构建与体验检查，结束后无论成功/失败/异常均先删除导出目录再退出。 */
function runStagedOuter(args) {
  const root = REPO_ROOT;
  const onlyE20 = args.only && args.only.size === 1 && args.only.has("E20");
  const stagedHash = onlyE20 ? null : computeStagedFingerprint(root);

  // 先核对暂存区里的 limits.json 是否放宽（即便指纹命中也不允许放宽上限）
  const showLimits = spawnHiddenSync("git", ["--no-pager", "show", ":scripts/experience/limits.json"], {
    cwd: root,
    encoding: "utf8",
  });
  if (showLimits.status === 0 && showLimits.stdout.trim()) {
    const stagedLimits = JSON.parse(showLimits.stdout);
    const ratchetErrors = checkLimitsRatchet({ currentLimits: stagedLimits, limitsBasePath: args.limitsBase, root });
    if (ratchetErrors.length > 0) {
      for (const err of ratchetErrors) console.error(`[上限校验失败] ${err}`);
      process.exit(1);
    }
  }

  if (!onlyE20 && !args.only && !args.limitsBase && !args.fixtures && stagedHash && readPassFingerprints(root).includes(stagedHash)) {
    console.log(`[放行] 暂存区内容与上次通过的会话体验检查一致（指纹 ${stagedHash.slice(0, 12)}），跳过重复运行。`);
    process.exit(0);
  }

  const exportDir = path.join(root, "temp", `experience-staged-${process.pid}`);
  fs.rmSync(exportDir, { recursive: true, force: true });
  fs.mkdirSync(exportDir, { recursive: true });
  const prefix = `temp/experience-staged-${process.pid}/`;

  // R3 用户要求：不在 try 中直接 process.exit，先记下退出码，在 finally 删除导出目录后再退出。
  let exitCode = 1;
  try {
    if (onlyE20) {
      // T1 用户要求：--staged --only E20 必须导出整个 scripts（含 ../hidden-process.mjs 等共享依赖）及 check-harness-assets.mjs 静态导入的最小资源依赖，不再回退主目录脚本。
      const listed = spawnHiddenSync(
        "git",
        [
          "-c",
          "core.quotepath=false",
          "--no-pager",
          "ls-files",
          "--",
          "crates/elves-harness/src",
          "scripts",
          "assets/harness/features/appearance/theme-files.js",
          "assets/harness/format.js",
        ],
        {
          cwd: root,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      if (listed.status !== 0) throw new Error(`列出暂存文件失败：${listed.stderr}`);
      const checkout = spawnHiddenSync("git", ["--no-pager", "checkout-index", "-f", `--prefix=${prefix}`, "--stdin"], {
        cwd: root,
        input: listed.stdout,
        encoding: "utf8",
      });
      if (checkout.status !== 0) throw new Error(`导出暂存区失败：${checkout.stderr}`);
    } else {
      const checkout = spawnHiddenSync("git", ["--no-pager", "checkout-index", "-a", "-f", `--prefix=${prefix}`], {
        cwd: root,
        encoding: "utf8",
      });
      if (checkout.status !== 0) throw new Error(`导出暂存区失败：${checkout.stderr}`);
    }

    const exportedEntry = path.join(exportDir, "scripts", "experience", "check.mjs");
    if (!fs.existsSync(exportedEntry)) {
      const err = new Error(`暂存区导出目录缺少检查入口：${exportedEntry}`);
      err.isEnvError = true;
      throw err;
    }
    const childArgs = [exportedEntry, "--from-staged-export", exportDir, "--orig-root", root, "--jobs", String(args.jobs)];
    if (args.only) childArgs.push("--only", [...args.only].join(","));
    if (args.limitsBase) childArgs.push("--limits-base", path.resolve(args.limitsBase));
    if (args.fixtures) childArgs.push("--fixtures", path.resolve(args.fixtures));

    const stagedHashAfterExport = onlyE20 ? null : computeStagedFingerprint(root);
    const runRes = spawnHiddenSync(process.execPath, childArgs, { cwd: root, stdio: "inherit" });
    exitCode = runRes.status ?? 1;
    // G1/G2 用户要求：带 --fixtures 不记为已通过；且导出前后暂存区指纹一致才记录，防止并发修改混入通过指纹。
    if (exitCode === 0 && stagedHash && stagedHashAfterExport === stagedHash && !args.only && !args.limitsBase && !args.fixtures) {
      recordPassFingerprint(root, stagedHash);
    }
  } catch (err) {
    console.error(err?.stack || err);
    exitCode = err?.isEnvError ? 2 : 1;
  } finally {
    fs.rmSync(exportDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  process.exit(exitCode);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.staged && !args.fromStagedExport) {
    runStagedOuter(args);
    return;
  }

  const startedAt = Date.now();
  const isStagedChild = Boolean(args.fromStagedExport);
  const workRoot = isStagedChild ? path.resolve(args.fromStagedExport) : REPO_ROOT;
  const gitRoot = args.origRoot ? path.resolve(args.origRoot) : REPO_ROOT;
  const workFixturesDir = path.join(workRoot, "scripts", "experience", "fixtures");
  const fixturesDir = args.fixtures ? path.resolve(args.fixtures) : workFixturesDir;
  const limitsPath = path.join(workRoot, "scripts", "experience", "limits.json");
  const limitsConfig = JSON.parse(fs.readFileSync(limitsPath, "utf8"));
  // G1/G2 用户要求：非 --fixtures 的完整运行在开跑前算一次工作目录指纹，跑完后再算一次，两次相同才记录。
  const shouldTrackWorktreeFingerprint = !isStagedChild && !args.fps && !args.only && !args.assets && !args.limitsBase && !args.fixtures;
  const worktreeHashBefore = shouldTrackWorktreeFingerprint ? computeWorktreeFingerprint(gitRoot) : null;

  if (args.fps) {
    const assetRoot = args.assets ? path.resolve(args.assets) : path.join(workRoot, "assets", "harness");
    if (!fs.existsSync(path.join(assetRoot, "app", "workspace-islands.js"))) {
      console.error(`[环境错误] 找不到工作区构建产物：${path.join(assetRoot, "app", "workspace-islands.js")}`);
      process.exit(2);
    }
    const { runFpsSuite } = await import("./scenarios/fps.mjs");
    try {
      await runFpsSuite({ assetRoot, fixturesDir, limits: limitsConfig.limits || {}, debug: args.debug, outRoot: gitRoot });
    } finally {
      await flushPendingBrowserUserDataDirs({ waitRetry: true });
    }
    return;
  }

  const ratchetErrors = checkLimitsRatchet({ currentLimits: limitsConfig, limitsBasePath: args.limitsBase, root: gitRoot });
  if (ratchetErrors.length > 0) {
    for (const err of ratchetErrors) console.error(`[上限校验失败] ${err}`);
    process.exit(1);
  }

  const assetRoot = args.assets ? path.resolve(args.assets) : path.join(workRoot, "assets", "harness");
  const browserTasks = buildBrowserTasks({
    assetRoot,
    fixturesDir,
    limits: limitsConfig.limits,
    only: args.only,
    staged: isStagedChild,
  });

  const needE15 = matchOnly(args.only, "E15");
  const needE20 = matchOnly(args.only, "E20");
  const needE26 = matchOnly(args.only, "E26");
  const needE30 = matchOnly(args.only, "E30");
  const needE31 = matchOnly(args.only, "E31");
  const needE32 = matchOnly(args.only, "E32");
  const needBuild = !args.assets && (browserTasks.length > 0 || needE26 || needE30 || needE31 || needE32);

  const allResults = [];

  // 关键优化（阶段 0 第 4 节）：构建与 E15 并行执行，压缩总耗时至 120 秒以内
  const buildPromise = needBuild ? buildWorkspaceAsync(workRoot) : Promise.resolve();
  const e15Promise = needE15
    ? (async () => {
        const e15Expected = ["compiler-bailouts", "scroll-time-windows", "transcript-scroll-writes", "whole-session-subscribes"].map(t => ({
          id: "E15",
          target: t,
          device: "静态",
          rerunCmd: "npm run experience:check -- --only E15",
        }));
        try {
          return reconcileExpectedResults(await runE15({ root: workRoot, gitRoot, limits: limitsConfig.limits }), e15Expected);
        } catch (err) {
          return exceptionToUnmeasured(e15Expected, err);
        }
      })()
    : Promise.resolve([]);
  if (needE20) {
    const e20Expected = ["claude", "antigravity", "codex"].map(t => ({
      id: "E20",
      target: t,
      device: "静态",
      rerunCmd: "npm run experience:check -- --only E20",
    }));
    try {
      allResults.push(...reconcileExpectedResults(runPushContractCheck({ root: workRoot, gitRoot, fixturesDir }), e20Expected));
    } catch (err) {
      allResults.push(...exceptionToUnmeasured(e20Expected, err));
    }
  }
  const [, e15Results] = await Promise.all([buildPromise, e15Promise]);
  allResults.push(...e15Results);

  const allowed = limitsConfig.allowedFailures || {};
  if (browserTasks.length > 0 || needE26 || needE30 || needE31 || needE32) {
    if (!fs.existsSync(path.join(assetRoot, "app", "workspace-islands.js"))) {
      console.error(`[环境错误] 找不到构建产物：${path.join(assetRoot, "app", "workspace-islands.js")}`);
      process.exit(2);
    }
    const rawResults = browserTasks.length > 0 ? await runPool(browserTasks, args.jobs) : [];
    const paceMap = new Map();
    const lagMap = new Map();
    const mergedResults = [];
    for (const r of rawResults) {
      if (r.id === "E1_PACE") paceMap.set(`${r.target}|${r.device}`, r);
      else if (r.id === "E1_LAG") lagMap.set(`${r.target}|${r.device}`, r);
      else mergedResults.push(r);
    }
    const e1Keys = new Set([...paceMap.keys(), ...lagMap.keys()]);
    for (const k of e1Keys) {
      mergedResults.push(mergeE1Pair(paceMap.get(k) ?? null, lagMap.get(k) ?? null, limitsConfig.limits));
    }

    const retryTasks = [];
    for (const r of mergedResults) {
      const key = `${r.id}/${r.target}/${r.device}`;
      // 仅对无页面报错、正常测到但未通过的可重跑项（E1 / E3 上色延迟）允许首轮失败后重跑一次；“没测到”或有页面报错不重跑
      if (r.status === "failed" && !r.hasPageErrors && r.retryable && !allowed[key] && (r.id === "E1" || r.id === "E3")) {
        if (r.id === "E1") {
          const origKey = `${r.target}|${r.device}`;
          const origPace = paceMap.get(origKey) ?? null;
          const origLag = lagMap.get(origKey) ?? null;
          const paceOk = Boolean(origPace?.passed);
          const lagOk = Boolean(
            origLag?.metrics &&
              origLag.metrics.lagMedianMs <= limitsConfig.limits["E1.lagMedianMs"] &&
              origLag.metrics.lagP95Ms <= limitsConfig.limits["E1.lagP95Ms"],
          );
          const rerunPace = !paceOk || (paceOk && lagOk);
          const rerunLag = !lagOk || (paceOk && lagOk);
          retryTasks.push({
            expectedItems: [{ id: "E1", target: r.target, device: r.device, rerunCmd: r.rerunCmd }],
            run: async () => {
              const [pOut, lOut] = await Promise.all([
                rerunPace
                  ? runPlainBundle({ fixtureName: r.target, device: r.device, assetRoot, fixturesDir, limits: limitsConfig.limits, wantIds: new Set(["E1"]) })
                  : Promise.resolve([origPace]),
                rerunLag
                  ? runPlainLagE1({ fixtureName: r.target, device: r.device, assetRoot, fixturesDir, limits: limitsConfig.limits })
                  : Promise.resolve([origLag]),
              ]);
              const retried = mergeE1Pair(pOut[0] ?? null, lOut[0] ?? null, limitsConfig.limits);
              retried.retried = true;
              return [retried];
            },
          });
          continue;
        }
        retryTasks.push({
          expectedItems: [{ id: "E3", target: r.target, device: r.device, rerunCmd: r.rerunCmd }],
          run: async () => {
            const retryOut = await runPlainBundle({
              fixtureName: r.target,
              device: r.device,
              assetRoot,
              fixturesDir,
              limits: limitsConfig.limits,
              wantIds: new Set(["E3"]),
            });
            const reconciled = reconcileExpectedResults(retryOut, [{ id: "E3", target: r.target, device: r.device, rerunCmd: r.rerunCmd }]);
            const retryItem = reconciled.find(x => x.id === "E3");
            if (retryItem) {
              retryItem.retried = true;
              return [retryItem];
            }
            return [];
          },
        });
        continue;
      }
      allResults.push(r);
    }

    // 重帧/转码敏感项（E32 重阅读器帧间隔 <=50ms、E30 连续 4 张 BMP 离线程转码 <=0 长任务）保持绝对独跑零争抢。
    if (needE32) {
      const e32Expected = [{ id: "E32", target: "heavy-reader-stream", device: "电脑", rerunCmd: "npm run experience:check -- --only E32" }];
      try {
        allResults.push(...reconcileExpectedResults(await runE32({ assetRoot, fixturesDir, limits: limitsConfig.limits }), e32Expected));
      } catch (err) {
        allResults.push(...exceptionToUnmeasured(e32Expected, err));
      }
    }
    if (needE30) {
      const e30Expected = [{ id: "E30", target: "image-worker-transcode", device: "电脑", rerunCmd: "npm run experience:check -- --only E30" }];
      try {
        allResults.push(...reconcileExpectedResults(await runE30({ assetRoot, fixturesDir, limits: limitsConfig.limits }), e30Expected));
      } catch (err) {
        allResults.push(...exceptionToUnmeasured(e30Expected, err));
      }
    }

    // 轻载后置项（E31 切会话零阻塞 + 空闲落盘、E26 1MB 文本流）与 E1/E3 重跑同处 <=2 路极低并发池（遵循 --jobs 1），
    // 兼顾脱离 8 路并发池的零抖动与偶发单次重跑下总耗时稳定 <=180s。
    const tailLowLoadTasks = [...retryTasks];
    if (needE31) {
      tailLowLoadTasks.push({
        expectedItems: [{ id: "E31", target: "recovery-persist-block", device: "电脑", rerunCmd: "npm run experience:check -- --only E31" }],
        run: () => runE31({ assetRoot, fixturesDir, limits: limitsConfig.limits }),
      });
    }
    if (needE26) {
      tailLowLoadTasks.push({
        expectedItems: [{ id: "E26", target: "codex-output-1mb", device: "电脑", rerunCmd: "npm run experience:check -- --only E26" }],
        run: () => runE26({ assetRoot, limits: limitsConfig.limits }),
      });
    }
    if (tailLowLoadTasks.length > 0) {
      allResults.push(...(await runPool(tailLowLoadTasks, Math.min(2, args.jobs))));
    }
  }

  if (allResults.length === 0) {
    console.error("[参数错误] 未命中任何检查项（共检查 0 项），请核对 --only 参数。");
    process.exit(2);
  }

  let hardFails = 0;
  let staleAllowed = 0;
  let unmeasuredCount = 0;
  allResults.sort((a, b) => `${a.id}|${a.target}|${a.device}`.localeCompare(`${b.id}|${b.target}|${b.device}`));

  for (const r of allResults) {
    const key = `${r.id}/${r.target}/${r.device}`;
    const allowStage = allowed[key];
    const hasPageErrors = Boolean(r.hasPageErrors);
    const isUnmeasured = r.status === "unmeasured";
    let statusText = r.passed ? "通过" : "不通过";
    if (hasPageErrors) {
      // T4 用户要求：有页面报错就是“不通过”，不受“允许暂时不通过”名单影响
      statusText = "不通过";
      hardFails += 1;
    } else if (isUnmeasured) {
      // R1 用户要求：“没测到”不受“允许暂时不通过”名单影响
      statusText = "没测到";
      unmeasuredCount += 1;
    } else if (r.passed && allowStage) {
      statusText = "已通过(需移出名单)";
      staleAllowed += 1;
    } else if (!r.passed && allowStage) {
      statusText = `不通过（允许暂时不通过：${allowStage}）`;
    } else if (!r.passed) {
      hardFails += 1;
    }
    const retryNote = r.retried ? " [重跑 1 次]" : "";
    console.log(`${r.id.padEnd(6)} ${r.target.padEnd(24)} ${r.device.padEnd(4)} ${statusText}  ${r.summary}${retryNote}`);
    if (isUnmeasured || !r.passed) {
      if (r.details?.length) {
        for (const d of r.details.slice(0, 12)) console.log(`      变化：${d}`);
      }
      console.log(`      重跑：${r.rerunCmd}`);
    }
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const outDir = path.join(gitRoot, "temp", "experience");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "last.json"),
    JSON.stringify({ generatedAt: new Date().toISOString(), elapsedSec: Number(elapsedSec), results: allResults }, null, 2),
  );

  // R1 退出码约定：有硬失败或过期允许项返回 1；仅存在“没测到”返回 2；全部合格返回 0
  const exitCode = hardFails > 0 || staleAllowed > 0 ? 1 : unmeasuredCount > 0 ? 2 : 0;
  // G1/G2 用户要求：只有完整运行（无 --only / --assets / --fps / --limits-base / --fixtures）全部合格，
  // 且跑完后指纹与开跑前完全一致时才记录工作目录指纹。
  if (exitCode === 0 && shouldTrackWorktreeFingerprint && worktreeHashBefore) {
    const worktreeHashAfter = computeWorktreeFingerprint(gitRoot);
    if (worktreeHashAfter && worktreeHashAfter === worktreeHashBefore) {
      recordPassFingerprint(gitRoot, worktreeHashAfter);
    }
  }

  await flushPendingBrowserUserDataDirs({ waitRetry: true });
  console.log(`\n共检查 ${allResults.length} 项：硬失败 ${hardFails}，没测到 ${unmeasuredCount}，过期允许项 ${staleAllowed}，用时 ${elapsedSec} 秒。`);
  process.exit(exitCode);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(async err => {
    console.error(err?.stack || err);
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
    process.exit(err?.isEnvError ? 2 : 1);
  });
}
