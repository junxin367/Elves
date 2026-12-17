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
