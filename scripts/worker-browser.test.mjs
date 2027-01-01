import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createSharedWorkspaceIslandBrowser } from "./workspace-ts-test-loader.mjs";

test("生产 Worker：文档按页渲染、拒绝旧版、保留净化、无线程回退与代码块一致性", async t => {
  const browser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-worker-browser-" });
  t.after(() => browser.close());
  const { cdp, waitFor } = browser;
  await cdp.eval(`(async()=>{
    const {mountIsland}=await __ISLAND__.ensureRuntime();
    window.issued=[];
    window.sent=[];
    const Native=Worker;
    window.Worker=class extends Native{
      constructor(url,options){super(url,options);this.path=url; issued.push(url);}
      postMessage(data,...rest){sent.push([this.path,data.input?.start,!!data.input?.text]);super.postMessage(data,...rest);}
    };
    window.longText="# Current\\n\\n**粗体** [引用][ref]\\n\\n<img src=\\"/x\\" onerror=\\"window.bad=1\\">\\n\\n<script>window.bad=2</script>\\n\\n"+
      Array.from({length:600},(_,i)=>"## Part "+i+"\\n\\n"+("sample ".repeat(20))+"\\n\\n").join("")+"[ref]: https://example.org/\\n";
    window.props={fileDocument:true,text:longText.replace("Current","Old")};
    window.handle=mountIsland(document.getElementById("island-host"),"markdown-view",props);
  })()`);
  await waitFor("sent.length>0");
  await cdp.eval(`handle.update({...props,text:longText})`);
  await waitFor("document.querySelector('h1')?.textContent==='Current'");
  assert.equal(await cdp.eval("document.querySelector('a')?.href"), "https://example.org/");
  assert.equal(await cdp.eval("!!window.bad || !!document.querySelector('.markdown [onerror],.markdown script')"), false);
  assert.ok(await cdp.eval("document.querySelectorAll('.md-viewport-placeholder').length>600"));
  await cdp.eval("document.querySelector('.md-viewport-slot:last-child').scrollIntoView()");
  await waitFor("[...document.querySelectorAll('h2')].some(node=>node.textContent==='Part 599')");
  assert.equal(await cdp.eval("sent.some(([path,start,full])=>path==='/app/document-worker.js'&&start>0&&!full)"), true);
  assert.deepEqual(await cdp.eval("[...__ISLAND__.runtimeErrors,...__ISLAND__.cspViolations]"), []);
  await cdp.eval(
    `handle.unmount();window.codeText="\`\`\`ts\\n"+"export const foo = 1;\\n".repeat(300)+"\`\`\`";__ISLAND__.mount("markdown-view",{text:codeText})`,
  );
  await waitFor("document.querySelectorAll('code span').length>500");
  assert.equal(await cdp.eval("issued.includes('/app/highlight-worker.js')"), true);
  const length = await cdp.eval("window.highlighted=document.querySelector('code').innerHTML;highlighted.length");
  await cdp.eval(`window.Worker=undefined;__ISLAND__.mount("markdown-view",{text:codeText})`);
  await waitFor("document.querySelectorAll('code span').length>500");
  await waitFor(`document.querySelector('code').innerHTML.length===${length}`);
  assert.equal(await cdp.eval("document.querySelector('code').innerHTML===highlighted"), true);
  await cdp.eval(`__ISLAND__.mount("markdown-view",{text:longText,fileDocument:true})`);
  await waitFor("document.querySelector('a')?.href==='https://example.org/'");
  assert.equal(await cdp.eval("!!window.bad || !!document.querySelector('.markdown [onerror],.markdown script')"), false);
  assert.deepEqual(await cdp.eval("[...__ISLAND__.runtimeErrors,...__ISLAND__.cspViolations]"), []);
});

test("3.7-3: 生产 WorkerDocument 卸载保留 4 槽指纹 LRU、关签重开免重传源文本与 authEpoch 清空", async t => {
  const browser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-worker-lru-" });
  t.after(() => browser.close());
  const { cdp, waitFor } = browser;
  await cdp.eval(`(async()=>{
    await __ISLAND__.ensureRuntime();
    window.docSent=[];
    const Native=Worker;
    window.Worker=class extends Native{
      constructor(url,options){super(url,options);this.path=url;}
      postMessage(data,...rest){
        if(this.path==='/app/document-worker.js'){
          docSent.push({kind:data?.input?.kind??'page',start:data?.input?.start,full:typeof data?.input?.text==='string',key:data?.input?.key??null});
        }
        super.postMessage(data,...rest);
      }
    };
    window.makeLongDoc=tag=>"# Doc "+tag+"\\n\\n"+Array.from({length:620},(_,i)=>"## Sec "+tag+"-"+i+"\\n\\n"+("word-"+tag+" ").repeat(12)+"\\n\\n").join("");
    window.docs=["A","B","C","D","E"].map(tag=>({tag,text:makeLongDoc(tag)}));
  })()`);

  // 1) 首次打开文档 A -> 卸载（不得发送 discard）-> 重开文档 A（start=0 须命中 4 槽 LRU，full=false 免重传源文本）
  await cdp.eval(
    `__ISLAND__.mount("markdown-view",{fileDocument:true,fileDocumentPath:"docs/A.md",documentTarget:{authEpoch:1,scopeKey:"th:1",targetId:"t-a1",revision:"1"},text:docs[0].text})`,
  );
  await waitFor("document.querySelector('h1')?.textContent==='Doc A'");
  await cdp.eval(`__ISLAND__.unmount()`);
  assert.equal(await cdp.eval("docSent.some(x=>x.kind==='discard')"), false, "WorkerDocument 卸载不得发送 discard 清空缓存");
  const sentAfterUnmount = await cdp.eval("docSent.length");

  await cdp.eval(
    `__ISLAND__.mount("markdown-view",{fileDocument:true,fileDocumentPath:"docs/A.md",documentTarget:{authEpoch:1,scopeKey:"th:1",targetId:"t-a2",revision:"1"},text:docs[0].text})`,
  );
  await waitFor("document.querySelector('h1')?.textContent==='Doc A'");
  const reopenCalls = await cdp.eval(`docSent.slice(${sentAfterUnmount})`);
  const reopenFirstPages = reopenCalls.filter(x => x.start === 0);
  assert.equal(reopenFirstPages.length, 1, "关签重开命中 4 槽 LRU 仅需 1 次首页轻量请求");
  assert.equal(reopenFirstPages[0].full, false, "关签重开命中 4 槽 LRU 首页不得重复传输大文本");
  assert.equal(
    reopenCalls.some(x => x.full),
    false,
    "关签重开命中 4 槽 LRU 全程不得补发整份源文本",
  );

  // 2) 连续打开 B、C、D、E 占满并驱逐最老的 A，再重开 A 须自动兜底补发 text 成功渲染
  for (const idx of [1, 2, 3, 4]) {
    const tag = ["A", "B", "C", "D", "E"][idx];
    await cdp.eval(
      `__ISLAND__.mount("markdown-view",{fileDocument:true,fileDocumentPath:"docs/${tag}.md",documentTarget:{authEpoch:1,scopeKey:"th:1",targetId:"t-${tag}",revision:"1"},text:docs[${idx}].text})`,
    );
    await waitFor(`document.querySelector('h1')?.textContent==='Doc ${tag}'`);
  }
  const beforeEvictedA = await cdp.eval("docSent.length");
  await cdp.eval(
    `__ISLAND__.mount("markdown-view",{fileDocument:true,fileDocumentPath:"docs/A.md",documentTarget:{authEpoch:1,scopeKey:"th:1",targetId:"t-a3",revision:"1"},text:docs[0].text})`,
  );
  await waitFor("document.querySelector('h1')?.textContent==='Doc A'");
  assert.equal(await cdp.eval(`docSent.slice(${beforeEvictedA}).some(x=>x.start===0&&x.full===true)`), true, "被 4 槽 LRU 淘汰的 A 重开须补发源文本重建");

  // 3) 切换 documentTarget.authEpoch 后重开刚缓存的 A，不得复用旧授权缓存（必须重新传源文本）
  const beforeAuthBump = await cdp.eval("docSent.length");
  await cdp.eval(
    `__ISLAND__.mount("markdown-view",{fileDocument:true,fileDocumentPath:"docs/A.md",documentTarget:{authEpoch:2,scopeKey:"th:1",targetId:"t-a4",revision:"1"},text:docs[0].text})`,
  );
  await waitFor("document.querySelector('h1')?.textContent==='Doc A'");
  assert.equal(await cdp.eval(`docSent.slice(${beforeAuthBump}).some(x=>x.start===0&&x.full===true)`), true, "authEpoch 变化后必须清空缓存并重新传输源文本");
  assert.deepEqual(await cdp.eval("[...__ISLAND__.runtimeErrors,...__ISLAND__.cspViolations]"), []);
});

test("3.7: 8K-32K fileDocument 共享单一视口 IntersectionObserver 且代码块离线程着色并跨重开复用缓存", async t => {
  const browser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-md-shared-io-" });
  t.after(() => browser.close());
  const { cdp, waitFor } = browser;
  await cdp.eval(`(async()=>{
    const {mountIsland}=await __ISLAND__.ensureRuntime();
    window.ioCreated=0;
    const NativeIO=IntersectionObserver;
    window.IntersectionObserver=class extends NativeIO{
      constructor(cb,opts){super(cb,opts);window.ioCreated+=1;}
    };
    window.hlSent=0;
    const NativeW=Worker;
    window.Worker=class extends NativeW{
      constructor(url,opts){super(url,opts);this.path=url;}
      postMessage(data,...rest){if(this.path==='/app/highlight-worker.js')window.hlSent+=1;super.postMessage(data,...rest);}
    };
    window.midMd=Array.from({length:36},(_,i)=>"## Sec "+i+"\\n\\n"+("第 "+i+" 段长文内容验证 8K 至 32K 分片与缓存隔离，确保同实例静默追加更新不会误用旧快照。").repeat(4)+"\\n\\n\`\`\`ts\\nexport const s"+i+" = "+i+";\\n\`\`\`\\n").join("\\n");
    window.midTarget={authEpoch:1,scopeKey:"th:mid",targetId:"mid-1",revision:"r1"};
    const host=document.getElementById("island-host");
    host.style.height="420px";
    host.style.overflowY="auto";
    window.readyCalls=0;
    window.m2Handle=mountIsland(host,"markdown-view",{
      fileDocument:true,
      fileDocumentPath:"README.md",
      documentTarget:midTarget,
      text:midMd,
      onDocumentReady:()=>{window.readyCalls+=1;},
    });
  })()`);
  await waitFor("document.querySelectorAll('.md-viewport-slot').length === 108");
  await waitFor("document.querySelectorAll('code[data-highlight-complete=\"true\"]').length >= 4");
  const ioCount = await cdp.eval("window.ioCreated");
  const firstHlSent = await cdp.eval("window.hlSent");
  const readyCountAfterCold = await cdp.eval("window.readyCalls");
  assert.equal(ioCount, 1, `数十个非首屏块必须共享 1 个 IntersectionObserver，实际=${ioCount}`);
  assert.ok(firstHlSent >= 1, `fileDocument 围栏代码块须走 highlight-worker 离线程着色，实际=${firstHlSent}`);
  assert.ok(readyCountAfterCold >= 1, `阶段 3.7 [MUST-4]：冷挂载分片步进完成时必须触发 onDocumentReady 恢复滚位，实际=${readyCountAfterCold}`);

  // 验收复现（M2 & [MUST-4]）：滚至中段后执行 textA -> textB 同实例静默追加，块数与 scrollHeight 均不得塌缩，scrollTop 零跳回
  const scrollBeforeUpdate = await cdp.eval(`(() => {
    const host = document.getElementById("island-host");
    host.scrollTop = 1800;
    const beforeTop = host.scrollTop;
    const beforeHeight = host.scrollHeight;
    window.minSlotsDuringUpdate = document.querySelectorAll(".md-viewport-slot").length;
    window.minHeightDuringUpdate = beforeHeight;
    window.minScrollTopDuringUpdate = beforeTop;
    const mo = new MutationObserver(() => {
      const slots = document.querySelectorAll(".md-viewport-slot").length;
      if (slots < window.minSlotsDuringUpdate) window.minSlotsDuringUpdate = slots;
      if (host.scrollHeight < window.minHeightDuringUpdate) window.minHeightDuringUpdate = host.scrollHeight;
      if (host.scrollTop < window.minScrollTopDuringUpdate) window.minScrollTopDuringUpdate = host.scrollTop;
    });
    mo.observe(host, { childList: true, subtree: true });
    window.__m4Mo = mo;
    window.appendedMd = window.midMd + "\\n\\n## AppendedTail\\n\\nAPPENDED_SENTINEL_37_M2\\n";
    window.m2Handle.update({
      fileDocument: true,
      fileDocumentPath: "README.md",
      documentTarget: { ...midTarget, revision: "r2" },
      text: window.appendedMd,
      onDocumentReady: () => { window.readyCalls += 1; },
    });
    return { beforeTop, beforeHeight };
  })()`);
  await waitFor("document.querySelectorAll('.md-viewport-slot').length === 110");
  const afterUpdateMetrics = await cdp.eval(`(() => {
    window.__m4Mo?.disconnect();
    const host = document.getElementById("island-host");
    return {
      minSlots: window.minSlotsDuringUpdate,
      minHeight: window.minHeightDuringUpdate,
      minScrollTop: window.minScrollTopDuringUpdate,
      afterScrollTop: host.scrollTop,
      afterHeight: host.scrollHeight,
    };
  })()`);
  assert.ok(scrollBeforeUpdate.beforeTop >= 1200, `前置滚位应滚至中段（实际=${scrollBeforeUpdate.beforeTop}）`);
  assert.ok(afterUpdateMetrics.minSlots >= 108, `[MUST-4] 同实例 textA->textB 刷新块数不得塌缩（minSlots=${afterUpdateMetrics.minSlots}）`);
  assert.ok(
    afterUpdateMetrics.minHeight >= scrollBeforeUpdate.beforeHeight - 2,
    `[MUST-4] 同实例 textA->textB 刷新 scrollHeight 不得塌缩（before=${scrollBeforeUpdate.beforeHeight}, min=${afterUpdateMetrics.minHeight}）`,
  );
  assert.ok(
    Math.abs(afterUpdateMetrics.afterScrollTop - scrollBeforeUpdate.beforeTop) <= 2 &&
      Math.abs(afterUpdateMetrics.minScrollTop - scrollBeforeUpdate.beforeTop) <= 2,
    `[MUST-4] 同实例 textA->textB 刷新 scrollTop 必须零丢失（before=${scrollBeforeUpdate.beforeTop}, min=${afterUpdateMetrics.minScrollTop}, after=${afterUpdateMetrics.afterScrollTop}）`,
  );
  await cdp.eval("document.querySelector('.md-viewport-slot:last-child')?.scrollIntoView()");
  await waitFor("document.body.textContent.includes('APPENDED_SENTINEL_37_M2')");
  await cdp.eval("window.m2Handle.unmount()");

  // 重开原 midMd 命中共享 Shiki 缓存（不再重复派发 highlight-worker），重开 appendedMd 命中未受污染的完整缓存
  const beforeReopenHlSent = await cdp.eval("window.hlSent");
  await cdp.eval(
    `__ISLAND__.mount("markdown-view",{fileDocument:true,fileDocumentPath:"README.md",documentTarget:{...midTarget,targetId:"mid-2"},text:midMd})`,
  );
  await waitFor("document.querySelectorAll('code span[class*=\"elves-hl-\"]').length>0");
  assert.equal(await cdp.eval("window.hlSent"), beforeReopenHlSent, "重开同一 fileDocument 须命中共享 Shiki 缓存，不再重复派发 highlight-worker");
  await cdp.eval("__ISLAND__.unmount()");
  await cdp.eval(
    `__ISLAND__.mount("markdown-view",{fileDocument:true,fileDocumentPath:"README.md",documentTarget:{...midTarget,targetId:"mid-3",revision:"r2"},text:window.appendedMd})`,
  );
  await waitFor("document.querySelectorAll('.md-viewport-slot').length === 110");
  await cdp.eval("document.querySelector('.md-viewport-slot:last-child')?.scrollIntoView()");
  await waitFor("document.body.textContent.includes('APPENDED_SENTINEL_37_M2')");
  assert.deepEqual(await cdp.eval("[...__ISLAND__.runtimeErrors,...__ISLAND__.cspViolations]"), []);
});

test("阶段 3.7（空载热点 #3）：WorkerDocument 多 DeferredPage 共享单一 IntersectionObserver 且按每帧 1 页节流不单帧并发挂载", async t => {
  const browser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-worker-shared-io-" });
  t.after(() => browser.close());
  const { cdp, waitFor } = browser;
  await cdp.eval(`(async()=>{
    await __ISLAND__.ensureRuntime();
    window.workerIoCreated = 0;
    window.workerDocPagesSent = 0;
    const NativeIO = IntersectionObserver;
    window.IntersectionObserver = class extends NativeIO {
      constructor(cb, opts) {
        super(cb, opts);
        window.workerIoCreated += 1;
      }
    };
    const NativeWorker = Worker;
    window.Worker = class extends NativeWorker {
      constructor(url, opts) {
        super(url, opts);
        this.path = url;
      }
      postMessage(data, ...rest) {
        if (this.path === "/app/document-worker.js") window.workerDocPagesSent += 1;
        super.postMessage(data, ...rest);
      }
    };
    // 须 >= 24,000 UTF-16 字符（确保进入 WorkerDocument 而非主线程分片路径，且超过 30 个 DeferredPage）
    window.heavyMd40k = "# Heavy 40K\\n\\n" + Array.from({ length: 240 }, (_, i) =>
      "## 第 " + i + " 节：性能测试\\n\\n第 " + i + " 段正文内容用于触发 WorkerDocument 多分页（超过 30 个 DeferredPage），检验共享单一观察器与按帧节流。\\n\\n\`\`\`ts\\nexport const sec_" + i + " = " + i + ";\\n\`\`\`\\n"
    ).join("\\n");
    const host = document.getElementById("island-host");
    host.style.height = "600px";
    host.style.overflowY = "auto";
    __ISLAND__.mount("markdown-view", {
      fileDocument: true,
      fileDocumentPath: "README.md",
      documentTarget: { authEpoch: 1, scopeKey: "th:40k", targetId: "doc-40k", revision: "r1" },
      text: window.heavyMd40k,
    });
  })()`);
  await waitFor("document.querySelector('h1')?.textContent === 'Heavy 40K'");
  await waitFor("document.querySelectorAll('.md-viewport-slot').length >= 600");
  assert.ok((await cdp.eval("window.workerDocPagesSent")) >= 1, "必须实际命中 WorkerDocument (/app/document-worker.js) 离线程分页路径");
  const ioCount = await cdp.eval("window.workerIoCreated");
  assert.equal(ioCount, 1, `WorkerDocument 超过 30 个 DeferredPage 必须共享严格 1 个 IntersectionObserver，实际创建了 ${ioCount} 个`);
  await cdp.eval("document.querySelector('.md-viewport-slot:last-child')?.scrollIntoView()");
  await waitFor("[...document.querySelectorAll('h2')].some(n => (n.textContent || '').includes('第 239 节'))");
  assert.deepEqual(await cdp.eval("[...__ISLAND__.runtimeErrors,...__ISLAND__.cspViolations]"), []);
});

test("OPT-031: 生产 image-worker 离线程将 BMP 转码为 PNG、校验尺寸并兼容剪贴板 convertImage", async t => {
  const browser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-image-worker-" });
  t.after(() => browser.close());
  const { cdp } = browser;
  const out = await cdp.eval(`(async () => {
    await __ISLAND__.ensureRuntime();
    const buildBmp24 = (width, height) => {
      const rowStride = (width * 3 + 3) & ~3;
      const pixelBytes = rowStride * height;
      const buf = new ArrayBuffer(54 + pixelBytes);
      const view = new DataView(buf);
      const bytes = new Uint8Array(buf);
      bytes[0] = 0x42;
      bytes[1] = 0x4d;
      view.setUint32(2, 54 + pixelBytes, true);
      view.setUint32(10, 54, true);
      view.setUint32(14, 40, true);
      view.setInt32(18, width, true);
      view.setInt32(22, height, true);
      view.setUint16(26, 1, true);
      view.setUint16(28, 24, true);
      view.setUint32(34, pixelBytes, true);
      for (let y = 0; y < height; y += 1) {
        const base = 54 + y * rowStride;
        for (let x = 0; x < width; x += 1) {
          bytes[base + x * 3] = (x * 7 + y) & 0xff;
          bytes[base + x * 3 + 1] = (y * 11) & 0xff;
          bytes[base + x * 3 + 2] = (x + y * 5) & 0xff;
        }
      }
      return new Blob([buf], { type: "image/bmp" });
    };

    const worker = new Worker("/app/image-worker.js", { type: "module" });
    const callWorker = (taskId, input) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("image-worker timeout")), 10000);
        worker.onmessage = ev => {
          if (ev.data?.taskId !== taskId) return;
          clearTimeout(timer);
          resolve(ev.data);
        };
        worker.onerror = err => {
          clearTimeout(timer);
          reject(err);
        };
        worker.postMessage({ taskId, input });
      });

    try {
      const bmp = buildBmp24(48, 36);
      const attRes = await callWorker("t-att-1", { kind: "attachment-png", blob: bmp });
      const attBlob = attRes?.result?.blob;
      const attHead = attBlob ? Array.from(new Uint8Array(await attBlob.slice(0, 8).arrayBuffer())) : [];

      const clipRes = await callWorker("t-clip-1", bmp);
      const clipBlob = clipRes?.result;
      const clipHead = clipBlob instanceof Blob ? Array.from(new Uint8Array(await clipBlob.slice(0, 8).arrayBuffer())) : [];

      const corruptRes = await callWorker("t-corrupt-1", { kind: "attachment-png", blob: new Blob(["not-an-image"], { type: "image/bmp" }) });

      return {
        attOk: attRes?.result?.ok === true,
        attWidth: attRes?.result?.width,
        attHeight: attRes?.result?.height,
        attHead,
        clipIsBlob: clipBlob instanceof Blob,
        clipHead,
        corruptOk: corruptRes?.result?.ok,
        corruptCode: corruptRes?.result?.errorCode,
        errors: [...__ISLAND__.runtimeErrors, ...__ISLAND__.cspViolations],
      };
    } finally {
      worker.terminate();
    }
  })()`);

  const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  assert.equal(out.attOk, true);
  assert.equal(out.attWidth, 48);
  assert.equal(out.attHeight, 36);
  assert.deepEqual(out.attHead, pngSig, "附件结构化请求须在 image-worker 内产出合法 PNG 头");
  assert.equal(out.clipIsBlob, true, "剪贴板原图复制请求须保持直接回传 PNG Blob");
  assert.deepEqual(out.clipHead, pngSig);
  assert.equal(out.corruptOk, false);
  assert.equal(out.corruptCode, "DECODE_FAILED");
  assert.deepEqual(out.errors, []);
});
