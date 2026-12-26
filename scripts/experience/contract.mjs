// E20：后端推送语句的指纹校验。
// 推送的事件种类、字段或间隔变了，指纹就变，提醒重新录制受影响的实例。

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnHiddenSync } from "../hidden-process.mjs";
import { makeCheckResult } from "./probe.mjs";
import { DEFAULT_FIXTURES_DIR, REPO_ROOT, backendOf, loadRecording } from "./replay.mjs";

const METHOD_RE = /"method"\s*:\s*"((?:item|turn)\/[A-Za-z/]+|thread\/status\/changed|claude\/history\/updated)"/g;
const TEST_BLOCK_RE = /#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([a-z]+\))?\s+)?(?:mod\s+\w+|(?:async\s+)?fn\s+\w+[^{;]*)\s*\{/;
const CLAUDE_INTERVAL_RE = /const (PREVIEW_INTERVAL|SNAPSHOT_COALESCE)[^=]*=([^;]+);/g;

function closeAt(source, startIdx, openChar, closeChar) {
  let i = startIdx;
  for (let depth = 1; i < source.length && depth > 0; i += 1) {
    depth += (source[i] === openChar ? 1 : 0) - (source[i] === closeChar ? 1 : 0);
  }
  return i;
}

function dropTestBlocks(source) {
  let text = source;
  for (let match = TEST_BLOCK_RE.exec(text); match; match = TEST_BLOCK_RE.exec(text)) {
    text = text.slice(0, match.index) + text.slice(closeAt(text, match.index + match[0].length, "{", "}"));
  }
  return text;
}

function scanBlocksFromSource(relPath, rawSource, bucket) {
  const s = dropTestBlocks(rawSource);
  for (const m of s.matchAll(METHOD_RE)) {
    const at = s.lastIndexOf("json!(", m.index);
    if (at >= 0 && m.index - at <= 400) {
      bucket.add(`${relPath}\t${m[1]}\t${s.slice(at, closeAt(s, at + 6, "(", ")")).replace(/\s+/g, "")}`);
    }
  }
  for (const m of s.matchAll(CLAUDE_INTERVAL_RE)) {
    bucket.add(`${relPath}\t${m[1]}\t${m[2].trim()}`);
  }
}

export function computePushContract(root = REPO_ROOT) {
  const srcDir = path.join(root, "crates", "elves-harness", "src");
  const files = fs
    .readdirSync(srcDir, { recursive: true })
    .map(f => f.replaceAll("\\", "/"))
    .filter(f => /^(claude|antigravity|codex)/.test(f) && f.endsWith(".rs") && !/(^|\/)tests(\/|\.rs$)/.test(f))
    .sort();
  const found = { claude: new Set(), antigravity: new Set(), codex: new Set() };
  for (const rel of files) {
    const bucket = found[/^[a-z]+/.exec(rel)[0]];
    scanBlocksFromSource(rel, fs.readFileSync(path.join(srcDir, rel), "utf8"), bucket);
  }
  return Object.fromEntries(
    Object.entries(found).map(([backend, set]) => {
      const blocks = [...set].sort();
      return [
        backend,
        {
          count: blocks.length,
          hash: createHash("sha256").update(blocks.join("\n")).digest("hex").slice(0, 16),
          blocks,
        },
      ];
    }),
  );
}

/** 对比当前源码与 HEAD 中同后端的推送段落，返回新增与删除的段落摘要，供 E20 失败时诊断。 */
function diffBlocksAgainstHead(root, backend, currentBlocks) {
  const listRes = spawnHiddenSync("git", ["--no-pager", "ls-tree", "-r", "--name-only", "HEAD", "crates/elves-harness/src"], {
    cwd: root,
    encoding: "utf8",
  });
  if (listRes.status !== 0) return [];
  const headSet = new Set();
  for (const fullRel of listRes.stdout.split(/\r?\n/).filter(Boolean)) {
    const rel = fullRel.replace(/^crates\/elves-harness\/src\//, "");
    if (!rel.startsWith(backend) || !rel.endsWith(".rs") || /(^|\/)tests(\/|\.rs$)/.test(rel)) continue;
    const showRes = spawnHiddenSync("git", ["--no-pager", "show", `HEAD:${fullRel}`], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    if (showRes.status === 0) scanBlocksFromSource(rel, showRes.stdout, headSet);
  }
  const curSet = new Set(currentBlocks);
  const changes = [];
  for (const b of currentBlocks) {
    if (!headSet.has(b)) {
      const [file, method] = b.split("\t");
      changes.push(`+ ${file} [${method}] ${b.split("\t")[2].slice(0, 90)}`);
    }
  }
  for (const b of headSet) {
    if (!curSet.has(b)) {
      const [file, method] = b.split("\t");
      changes.push(`- ${file} [${method}] ${b.split("\t")[2].slice(0, 90)}`);
    }
  }
  return changes;
}

export function runPushContractCheck({ root = REPO_ROOT, gitRoot = root, fixturesDir = DEFAULT_FIXTURES_DIR } = {}) {
  const srcDir = path.join(root, "crates", "elves-harness", "src");
  if (!fs.existsSync(srcDir)) {
    return ["claude", "antigravity", "codex"].map(backend =>
      makeCheckResult({
        id: "E20",
        target: backend,
        device: "静态",
        unmeasuredReasons: [`后端源码目录不存在：crates/elves-harness/src`],
        limit: 0,
        rerunCmd: "npm run experience:check -- --only E20",
      }),
    );
  }
  const current = computePushContract(root);
  const files = fs.existsSync(fixturesDir)
    ? fs
        .readdirSync(fixturesDir)
        .filter(name => name.endsWith(".json.gz"))
        .sort()
    : [];
  const byBackend = { claude: [], antigravity: [], codex: [] };
  for (const name of files) {
    const rec = loadRecording(path.join(fixturesDir, name));
    const backend = rec.backend || backendOf(rec.threadId);
    if (byBackend[backend]) {
      byBackend[backend].push({ name: name.replace(/\.json\.gz$/, ""), hash: rec.pushContract || "" });
    }
  }
  const results = [];
  for (const backend of ["claude", "antigravity", "codex"]) {
    const expected = current[backend];
    const entries = byBackend[backend];
    const mismatches = entries.filter(e => e.hash !== expected.hash);
    const missing = entries.length === 0;
    const passed = !missing && mismatches.length === 0;
    const changes = passed ? [] : diffBlocksAgainstHead(gitRoot, backend, expected.blocks);
    results.push(
      makeCheckResult({
        id: "E20",
        target: backend,
        device: "静态",
        passed,
        unmeasuredReasons: missing ? [`缺少 ${backend} 录制文件`] : [],
        value: passed ? 0 : missing ? 1 : mismatches.length,
        limit: 0,
        summary: passed
          ? `${expected.count} 段，指纹 ${expected.hash} 一致`
          : `指纹变化：源码 ${expected.hash}（${expected.count} 段）≠ 录制 ${mismatches.map(m => `${m.name}:${m.hash}`).join("、")}`,
        details: changes,
        rerunCmd: "npm run experience:check -- --only E20",
      }),
    );
  }
  return results;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const rootIdx = process.argv.indexOf("--root");
  const root = rootIdx < 0 ? REPO_ROOT : path.resolve(process.argv[rootIdx + 1]);
  for (const [name, c] of Object.entries(computePushContract(root))) {
    console.log(`${name.padEnd(12)}${String(c.count).padStart(3)} 段  指纹 ${c.hash}`);
    if (process.argv.includes("--list")) {
      for (const b of c.blocks) {
        const [f, m, body] = b.split("\t");
        console.log(`    ${f.padEnd(34)}${m.padEnd(38)}${body.length} 字`);
      }
    }
  }
}
