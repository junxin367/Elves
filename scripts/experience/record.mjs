// 真实推送录制与校验工具（npm run experience:record）。
// 从 Elves Debug 页面在 test 项目新建会话并录制事件流、脱敏、质量校验；支持 --list / --models / --delete / check。
// 严禁读取 Cookie，严禁操作 wsl-cc-us 实例。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { computePushContract } from "./contract.mjs";
import { sleep } from "./probe.mjs";
import { CLAUDE_HISTORY_EVENT, LONG_ANSWER, backendOf, cleanRecording, findLeaks, loadRecording, reviewRecording, saveRecording } from "./replay.mjs";
import { CHAIN_PROMPTS } from "./scenarios/e24.mjs";

/** R4 用户要求：--delete 仅允许删除 test 项目下的录制会话，防止编号传错误删真实会话。 */
export const ALLOWED_TEST_PROJECT_DIR = "E:\\code\\junes\\test";

/** 归一化项目路径（剥离 Windows 扩展前缀、统一斜杠与盘符大小写，并把 /mnt/<盘符>/... 映射到 Windows 盘符路径）。 */
export function normalizeProjectDir(raw) {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text) return null;
  text = text.replace(/^\\\\\?\\/, "");
  text = text.replaceAll("\\", "/");
  const wslMnt = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(text);
  if (wslMnt) {
    text = `${wslMnt[1].toLowerCase()}:/${wslMnt[2] ?? ""}`;
  }
  while (text.length > 1 && text.endsWith("/") && !/^[a-zA-Z]:\/$/.test(text)) {
    text = text.slice(0, -1);
  }
  if (/^[a-zA-Z]:\//.test(text)) {
    text = text.toLowerCase();
  }
  return text;
}

const NORMALIZED_ALLOWED_DIR = normalizeProjectDir(ALLOWED_TEST_PROJECT_DIR);

export function isAllowedTestProjectDir(raw) {
  const normalized = normalizeProjectDir(raw);
  return Boolean(normalized && normalized === NORMALIZED_ALLOWED_DIR);
}

/**
 * 删除前强制读取会话所属项目目录；不是 E:\code\junes\test 或读不到项目目录一律拒绝，不发起删除请求。
 */
export async function deleteThreadSafely({ threadId, post }) {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  if (!id || id.startsWith("--")) {
    return { ok: false, deleted: false, reason: "缺少有效的会话编号，已拒绝删除" };
  }
  let readRes;
  try {
    readRes = await post("/api/read/thread", { threadId: id });
  } catch (err) {
    return { ok: false, deleted: false, reason: `读取会话项目目录失败：${err?.message || String(err)}，已拒绝删除` };
  }
  if (!readRes || readRes.status < 200 || readRes.status >= 300 || readRes.body?.ok === false) {
    return { ok: false, deleted: false, reason: `读不到会话项目目录（status=${readRes?.status ?? "unknown"}），已拒绝删除` };
  }
  const thread = readRes.body?.thread;
  const projectDir = typeof thread?.cwd === "string" ? thread.cwd.trim() : "";
  if (!projectDir) {
    return { ok: false, deleted: false, reason: "会话缺少项目目录（cwd 为空），已拒绝删除" };
  }
  if (!isAllowedTestProjectDir(projectDir)) {
    return {
      ok: false,
      deleted: false,
      projectDir,
      reason: `会话属于项目「${projectDir}」，不是 ${ALLOWED_TEST_PROJECT_DIR}，已拒绝删除`,
    };
  }
  const r = await post("/api/action/deleteThread", backendOf(id) === "codex" ? { threadId: id } : { threadId: id, permanent: true });
  const failed = !r || r.status >= 300 || r.body?.ok === false || r.body?.result?.ok === false;
  if (failed) {
    return {
      ok: false,
      deleted: false,
      projectDir,
      reason: String(r?.body?.result?.message ?? r?.body?.message ?? r?.status ?? "删除请求失败"),
    };
  }
  return { ok: true, deleted: true, projectDir, reason: "" };
}

/**
 * T9 ② 用户要求：录制完成后必须先做脱敏与质量检查，全部合格后才写入目标文件，绝不用不合格的录制覆盖原有合格文件。
 */
export function validateAndSaveRecording({ out, record, expectedAnswer = LONG_ANSWER }) {
  const left = findLeaks(record);
  const { summary, problems } = reviewRecording(record, expectedAnswer);
  const allProblems = [...problems];
  if (left.length) allProblems.push(`还有本机信息：${left.join("、")}`);
  if (allProblems.length > 0) {
    return { ok: false, saved: false, summary, problems: allProblems };
  }
  saveRecording(out, record);
  return { ok: true, saved: true, summary, problems: [] };
}

async function runCli() {
  const argv = process.argv.slice(2);
  const val = (name, fallback) => {
    const idx = argv.indexOf(`--${name}`);
    return idx < 0 ? fallback : argv[idx + 1];
  };
  const has = name => argv.includes(`--${name}`);

  if (argv[0] === "check") {
    const targets = argv.slice(1);
    let bad = 0;
    const files = targets.flatMap(f =>
      fs.statSync(f).isDirectory()
        ? fs
            .readdirSync(f)
            .filter(n => n.endsWith(".json.gz"))
            .sort()
            .map(n => path.join(f, n))
        : [f],
    );
    if (!files.length) {
      console.log("没有找到录制文件");
      process.exit(1);
    }
    for (const file of files) {
      const rec = loadRecording(file);
      const leaked = findLeaks(rec);
      const { summary, problems } = reviewRecording(rec);
      bad += leaked.length + problems.length;
      console.log(
        `${leaked.length ? `有本机信息：${leaked.join("、")}` : "没有本机信息"} | ${summary}${problems.length ? ` | 不合格：${problems.join("、")}` : ""} | ${file}`,
      );
    }
    process.exit(bad ? 1 : 0);
  }

  if (/wsl-cc-us/.test(val("instance", ""))) {
    throw new Error("用户规定不读写 wsl-cc-us，不能用它录制");
  }
  if (has("kind")) {
    for (const req of val("instance") === "Codex" ? ["out", "commit"] : ["out", "commit", "cli"]) {
      if (!val(req)) throw new Error(`缺少 --${req}`);
    }
  }

  const ORIGIN = "http://127.0.0.1:46223";
  const endpointFile = path.join(os.homedir(), ".elves-debug", "devtools-endpoint.json");
  const { port } = JSON.parse(fs.readFileSync(endpointFile, "utf8"));
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = pages.find(t => t.type === "page" && t.url.startsWith(`${ORIGIN}/`));
  if (!page) {
    throw new Error("没有找到 Elves Debug 的页面，请先打开 Elves Debug 并开启 AI 远程调试");
  }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = () => no(new Error("调试连接失败"));
  });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error) w.no(new Error(JSON.stringify(m.error)));
    else w.ok(m.result);
  };
  const send = (method, params = {}) =>
    new Promise((ok, no) => {
      seq += 1;
      waiting.set(seq, { ok, no });
      ws.send(JSON.stringify({ id: seq, method, params }));
    });
  const ev = async expression => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (expression, ms, what) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await ev(expression).catch(() => null);
      if (v) return v;
      if (Date.now() > end) throw new Error(`等待超时：${what}`);
      await sleep(150);
    }
  };
  const done = async code => {
    try {
      ws.close();
    } catch {}
    await sleep(50);
    process.exit(code);
  };
  const post = (url, body) =>
    ev(
      `fetch(${JSON.stringify(url)}, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: ${JSON.stringify(JSON.stringify(body))} }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))`,
    );

  try {
    if (has("delete")) {
      const threadId = val("delete");
      const outcome = await deleteThreadSafely({ threadId, post });
      console.log(outcome.ok ? "已删除" : "没有删除", threadId ?? "", outcome.reason);
      await done(outcome.ok ? 0 : 1);
    }

    const choose = async (button, pick) => {
      await until(`(() => { const b = document.querySelector(${JSON.stringify(button)}); return b && !b.disabled; })()`, 15000, button);
      if (pick && (await ev(`document.querySelector(${JSON.stringify(button)}).textContent.trim()`)) === pick) return [pick];
      await ev(`document.querySelector(${JSON.stringify(button)}).click()`);
      const options = await until(
        `(() => { const o = [...document.querySelectorAll('[data-base-ui-portal] [role="option"]')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.textContent.trim().replace(/[✓✔]\\s*$/u, "").trim()); return o.length ? o : null; })()`,
        5000,
        `${button} 的选项`,
      );
      if (!pick) {
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" });
        return options;
      }
      const hit = await ev(
        `(() => { const e = [...document.querySelectorAll('[data-base-ui-portal] [role="option"]')].find(x => x.getBoundingClientRect().width > 0 && x.textContent.trim().replace(/[✓✔]\\s*$/u, "").trim() === ${JSON.stringify(pick)}); if (!e) return false; e.click(); return true; })()`,
      );
      if (!hit) throw new Error(`没有选项「${pick}」，可选：${options.join(" / ")}`);
      await sleep(300);
      return options;
    };

    await until(`Boolean(document.querySelector('.ProseMirror'))`, 20000, "页面就绪");
    await ev(`document.querySelector('[data-sidebar-new-session="true"]').click()`);
    await choose("#project-select", "test");
    if (has("list")) {
      console.log((await choose("#new-chat-backend")).join("\n"));
      await done(0);
    }
    await choose("#new-chat-backend", val("instance"));
    console.log(
      "实例",
      await ev(`document.querySelector("#new-chat-backend").textContent.trim()`),
      "| 模型按钮",
      await until(`document.querySelector('[data-role="composer-model-effort-trigger"]')?.textContent.trim() || null`, 15000, "模型列表"),
    );
    if (has("models")) {
      await ev(`document.querySelector('[data-role="composer-model-effort-trigger"]').click()`);
      await sleep(500);
      console.log(
        await ev(
          `document.querySelector('[data-role="composer-model-effort-menu"]')?.innerText || [...document.querySelectorAll('[data-base-ui-portal]')].map(e => e.innerText).join("\\n---\\n")`,
        ),
      );
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
      await done(0);
    }

    const pickInMenu = async text => {
      const trigger = `document.querySelector('[data-role="composer-model-effort-trigger"]')`;
      if ((await ev(`${trigger}.textContent`)).includes(text)) return;
      await ev(`${trigger}.click()`);
      await until(
        `document.querySelectorAll('[data-role="model-options-group"] [role="menuitemradio"], [data-base-ui-portal] [role="menuitemradio"]').length > 0`,
        5000,
        "模型菜单",
      );
      const hit = await ev(
        `(() => { const e = [...document.querySelectorAll('[data-base-ui-portal] [role="menuitemradio"]')].find(x => (x.innerText || "").split("\\n").some(l => l.trim() === ${JSON.stringify(text)})); if (!e) return false; e.click(); return true; })()`,
      );
      if (!hit) throw new Error(`模型菜单里没有「${text}」，先用 --models 看有哪些`);
      await sleep(300);
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" });
      await sleep(200);
    };
    if (val("model")) await pickInMenu(val("model"));
    if (val("effort")) await pickInMenu(val("effort"));

    const kind = val("kind", "plain");
    const project = await ev(`document.querySelector("#project-select").textContent.trim()`);
    if (project !== "test") throw new Error(`当前项目是「${project}」，不是 test，已停止`);
    const modelLabel = await ev(`document.querySelector('[data-role="composer-model-effort-trigger"]').textContent.trim()`);

    if (kind === "chain") {
      // 阶段 0.6 第 4.2 节：并入 steer-chain.mjs 完整链路录制（含点击、回执、推送、引导后读历史、最终历史与队列）
      let threadId = "";
      const reads = [];
      let chainData = null;
      const submitChainText = async text => {
        await ev(`document.querySelector('.ProseMirror').focus()`);
        await send("Input.insertText", { text });
        await until(`(() => { const b = document.querySelector('[data-role="composer-send-button"]'); return b && !b.disabled; })()`, 8000, "发送按钮可用");
        await ev(`document.querySelector('[data-role="composer-send-button"]').click()`);
      };
      try {
        await ev(`(() => {
          window.__elvesChain?.es?.close?.();
          const C = window.__elvesChain = { t0: performance.now(), net: [], events: [], clicks: [], ready: false, id: "", es: new EventSource("/api/events") };
          const now = () => Math.round(performance.now() - C.t0);
          C.es.onopen = () => { C.ready = true; };
          C.es.onmessage = e => C.events.push([now(), e.data]);
          if (!window.__elvesChainFetch) {
            const real = window.__elvesChainFetch = window.fetch.bind(window);
            window.fetch = async (...a) => {
              const url = String(a[0]?.url ?? a[0]);
              const hit = /\\/api\\/action\\/(createThread|send|steerQueued|interrupt|stop\\w*)/.exec(url);
              const from = window.__elvesChain ? Math.round(performance.now() - window.__elvesChain.t0) : 0;
              const r = await real(...a);
              if (hit && window.__elvesChain) {
                r.clone().text().then(body => window.__elvesChain.net.push([from, Math.round(performance.now() - window.__elvesChain.t0), hit[1], body]));
              }
              return r;
            };
          }
          C.stopShown = () => [...document.querySelectorAll("button")].some(b => b.getBoundingClientRect().width > 0 && /停止/.test((b.getAttribute("aria-label") || "") + (b.title || "")));
          C.hasText = text => [...(document.querySelector('.conversation-pane[data-thread-id="' + C.id + '"]')?.querySelectorAll('[data-role="virtual-transcript-list"] > [data-index]') ?? [])].some(e => !e.querySelector(".user-bubble") && e.innerText.includes(text));
        })()`);
        await until("window.__elvesChain.ready", 10000, "事件流连接");
        const clickMark = name => ev(`window.__elvesChain.clicks.push([Math.round(performance.now() - window.__elvesChain.t0), ${JSON.stringify(name)}])`);
        const ran = (tag, ms) =>
          until(
            `window.__elvesChain.events.some(x => { if (!x[1].includes(${JSON.stringify(tag)})) return false; const p = JSON.parse(x[1]).params || {}; return [p.item, ...(p.turns || []).flatMap(t => t.items || [])].some(i => i && i.type !== "userMessage" && JSON.stringify(i).includes(${JSON.stringify(tag)})); })`,
            ms,
            `跑到 ${tag}`,
          );
        const queued = () => until(`Boolean(document.querySelector('[data-role="queued-steer-btn"]:not([disabled])'))`, 15000, "队列里出现引导按钮");
        const steer = async name => {
          await ev(`document.querySelector('[data-role="queued-steer-btn"]').click()`);
          await until(`!document.querySelector('[data-role="queued-steer-btn"]')`, 60000, `引导 ${name} 被接收`);
          const read = await post("/api/read/history", { threadId });
          const hist = read.body?.data ?? read.body ?? {};
          reads.push([name, JSON.stringify(hist).includes(`【${name}】`), hist]);
        };
        const idle = (after, what) =>
          until(
            `(() => { const C = window.__elvesChain; const mine = C.events.filter(x => x[1].includes(C.id)); const quiet = performance.now() - C.t0 - (mine.at(-1)?.[0] ?? 0) > 2500; return quiet && !C.stopShown() && C.hasText(${JSON.stringify(after)}); })()`,
            90000,
            what,
          );

        await clickMark("发送 首");
        await submitChainText(CHAIN_PROMPTS.首);
        threadId = await until(`(location.hash.match(/#thread=([^&]+)/) || [])[1]`, 60000, "进入新会话").then(decodeURIComponent);
        await ev(`window.__elvesChain.id = ${JSON.stringify(threadId)}`);
        console.log("会话", threadId, "| 模型", modelLabel);
        await ran("step-02", 60000);
        await submitChainText(CHAIN_PROMPTS.甲);
        await queued();
        await clickMark("引导 甲");
        await steer("甲");
        await sleep(5000);
        await clickMark("排队 乙");
        await submitChainText(CHAIN_PROMPTS.乙);
        await queued();
        await sleep(8000);
        await clickMark("引导 乙");
        await steer("乙");
        await sleep(1000);
        await clickMark("排队 丙");
        await submitChainText(CHAIN_PROMPTS.丙);
        await idle("丙收到", "丙自动发出并答完");
        await clickMark("发送 停");
        await submitChainText(CHAIN_PROMPTS.停);
        await ran("stop-01", 60000);
        await submitChainText(CHAIN_PROMPTS.丁);
        await queued();
        await clickMark("引导 丁");
        await steer("丁");
        await sleep(1500);
        await clickMark("停止");
        await ev(
          `[...document.querySelectorAll("button")].find(b => b.getBoundingClientRect().width > 0 && /停止/.test((b.getAttribute("aria-label") || "") + (b.title || ""))).click()`,
        );
        await sleep(8000);
        chainData = JSON.parse(
          await ev(
            `JSON.stringify({ clicks: window.__elvesChain.clicks, net: window.__elvesChain.net, events: window.__elvesChain.events.filter(x => x[1].includes(window.__elvesChain.id)) })`,
          ),
        );
      } finally {
        await ev("window.__elvesChain?.es?.close?.()").catch(() => {});
      }

      const history = await post("/api/read/history", { threadId });
      const queueEnd = await post("/api/read/queue", { threadId });
      const out = val("out");
      const rawEvents = (chainData.events || []).map(([t, d]) => [t, JSON.parse(d)]);
      const record = cleanRecording({
        name: path.basename(out).replace(/\.json(\.gz)?$/, ""),
        model: modelLabel,
        kind: "chain",
        recordedAt: new Date().toISOString(),
        commit: val("commit"),
        cliVersion: val("cli") ?? rawEvents.map(([, d]) => d.params?.thread?.cliVersion).find(Boolean),
        pushContract: computePushContract()[backendOf(threadId)].hash,
        threadId,
        clicks: chainData.clicks,
        net: chainData.net,
        reads,
        events: rawEvents,
        history: history.body,
        queueEnd: queueEnd.body,
      });
      const outcome = validateAndSaveRecording({ out, record, expectedAnswer: null });
      console.log(outcome.summary, outcome.ok ? "| 合格" : `| 不合格，未覆盖保存：${outcome.problems.join("；")}`);
      if (outcome.saved) {
        console.log("历史接口", history.status, "| 写入", out, `${Math.round(fs.statSync(out).size / 1024)}KB`);
      }
      await done(outcome.ok ? 0 : 1);
    }

    const steps = Number(val("steps", 12));
    const copyPrompt = `把下面两条分隔线之间的内容原样输出，一个字都不要改，也不要加别的话。\n=====\n${LONG_ANSWER}\n=====`;
    const prompt =
      kind === "plain"
        ? `不要调用任何工具。${copyPrompt}`
        : `按顺序做两件事，不要做别的。\n第一件：逐条运行下面 ${steps} 个命令，一次只运行一个，不要合并；每运行完 4 个，用一句话说明进展。\n${Array.from({ length: steps }, (_, i) => `${i + 1}. echo step-${String(i + 1).padStart(2, "0")}`).join("\n")}\n第二件：${copyPrompt}`;

    let threadId = "";
    let over = null;
    let raw = [];
    // T9 ② 用户要求：事件流在 finally 中强制关闭，避免超时或报错时残留 EventSource 连接。
    try {
      await ev(
        `(() => { window.__elvesRec?.es.close(); const r = window.__elvesRec = { t0: performance.now(), list: [], ready: false, es: new EventSource("/api/events") }; r.es.onopen = () => { r.ready = true; }; r.es.onmessage = e => r.list.push([+(performance.now() - r.t0).toFixed(1), e.data]); })()`,
      );
      await until("window.__elvesRec.ready", 10000, "事件流连接");
      await ev(`document.querySelector('.ProseMirror').focus()`);
      await send("Input.insertText", { text: prompt });
      await until(`(() => { const b = document.querySelector('[data-role="composer-send-button"]'); return b && !b.disabled; })()`, 5000, "发送按钮可用");
      await ev(`document.querySelector('[data-role="composer-send-button"]').click()`);
      threadId = await until(`(location.hash.match(/#thread=([^&]+)/) || [])[1]`, 60000, "进入新会话").then(decodeURIComponent);
      console.log("会话", threadId, "| 模型", modelLabel);

      over = await until(
        `(() => { const r = window.__elvesRec; const id = ${JSON.stringify(threadId)}; const claudeEv = ${JSON.stringify(CLAUDE_HISTORY_EVENT)}; const mine = r.list.filter(x => x[1].includes(id)); r.end ??= mine.find(x => { const e = JSON.parse(x[1]); return e.method === "turn/completed" || (e.method === claudeEv && e.params?.turns?.length > 0 && e.params?.thread?.status?.type === "idle"); })?.[0]; return r.end && performance.now() - r.t0 - mine.at(-1)[0] > 3000 ? { 事件数: mine.length, 秒: Math.round(mine.at(-1)[0] / 1000) } : null; })()`,
        Number(val("timeout", 600)) * 1000,
        "这一轮结束",
      );
      raw = await ev(`window.__elvesRec.list.filter(x => x[1].includes(${JSON.stringify(threadId)}))`);
    } finally {
      await ev("window.__elvesRec?.es?.close?.()").catch(() => {});
    }

    const history = await post("/api/read/history", { threadId });
    const out = val("out");
    const record = cleanRecording({
      name: path.basename(out).replace(/\.json(\.gz)?$/, ""),
      model: modelLabel,
      kind: val("kind"),
      recordedAt: new Date().toISOString(),
      commit: val("commit"),
      cliVersion: val("cli") ?? raw.map(([, d]) => JSON.parse(d).params?.thread?.cliVersion).find(Boolean),
      pushContract: computePushContract()[backendOf(threadId)].hash,
      threadId,
      events: raw.map(([t, d]) => [t, JSON.parse(d)]),
      history: history.body,
    });
    const outcome = validateAndSaveRecording({ out, record, expectedAnswer: LONG_ANSWER });
    console.log(outcome.summary, outcome.ok ? "| 合格" : `| 不合格，未覆盖保存：${outcome.problems.join("；")}`);
    if (outcome.saved) {
      console.log("录到", JSON.stringify(over), "| 历史接口", history.status, "| 写入", out, `${Math.round(fs.statSync(out).size / 1024)}KB`);
    } else {
      console.log("录到", JSON.stringify(over), "| 历史接口", history.status, "| 未写入", out);
    }
    await done(outcome.ok ? 0 : 1);
  } finally {
    try {
      ws.close();
    } catch {}
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runCli().catch(err => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
