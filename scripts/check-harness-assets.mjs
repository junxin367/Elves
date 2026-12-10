import { readFile, readdir } from "node:fs/promises";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseThemeDocument, parseThemeManifest } from "../assets/harness/features/appearance/theme-files.js";
import { listHarnessUiResources, harnessResourceContentTypes, separatelyServedResources } from "./harness-resources.mjs";
import { checkTestHygiene } from "./harness-test-hygiene.mjs";
import { analyzeHarnessModules, loadTypeScript } from "./harness-undeclared-names.mjs";
import { spawnHiddenSync } from "./hidden-process.mjs";

const root = resolve(import.meta.dirname, "..");
const assetRoot = resolve(root, "assets/harness");

function localImports(source, { dynamic = true } = {}) {
  const imports = new Set();
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    ...(dynamic ? [/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g] : [])
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1].startsWith(".")) imports.add(match[1]);
    }
  }
  return imports;
}

// 模块分层：ui 为通用组件，不依赖会话业务；core 为跨领域状态与基础设施，不依赖功能模块；
// features 为业务功能模块；app.js 为入口。根目录的既有独立模块不得反向依赖上述分层。
function layer(file) {
  if (file === "app.js") return "entry";
  const top = file.split("/")[0];
  return ["ui", "core", "features"].includes(top) ? top : "root";
}
const forbiddenLayers = {
  root: ["core", "features", "entry"],
  ui: ["core", "features", "entry"],
  core: ["features", "entry"],
  features: ["entry"],
  entry: [],
};

const errors = [];
const resources = await listHarnessUiResources(assetRoot);
const jsFiles = resources.filter(resource => resource.file.endsWith(".js") || resource.file.endsWith(".mjs"))
  .map(resource => resource.file);
for (const file of separatelyServedResources) if (file.endsWith(".js")) jsFiles.push(file);
const sources = new Map();

for (const file of jsFiles.sort()) {
  const path = resolve(assetRoot, file);
  const source = await readFile(path);
  sources.set(file, source.toString("utf8"));
  for (const specifier of localImports(source.toString("utf8"))) {
    const target = resolve(dirname(path), specifier);
    if (!target.startsWith(`${assetRoot}${sep}`)) {
      errors.push(`${relative(root, path)}: import 越过远程资源目录：${specifier}`);
      continue;
    }
    const targetFile = relative(assetRoot, target).split(sep).join("/");
    if (!resources.some(resource => resource.file === targetFile)) {
      errors.push(`${relative(root, path)}: import 目标不是已提供的网页资源：${specifier}`);
      continue;
    }
    if (forbiddenLayers[layer(file)].includes(layer(targetFile)))
      errors.push(`${relative(root, path)}: 分层违规，${layer(file)} 模块不能依赖 ${layer(targetFile)} 模块：${specifier}`);
  }
}

// 静态 import 不得成环（2026-11-15 用户要求完整分层重构、消除循环依赖）：环会让模块求值顺序依赖入口导入次序，
// 加载期读取未初始化的绑定即报错。下层需要调用上层时经 core/actions.js 的注册动作反转依赖，
// 见 docs/harness-web-architecture.md；动态 import 的可选模块不参与求值顺序，不计入。
{
  const graph = new Map([...sources].map(([file, text]) => [file, [...localImports(text, { dynamic: false })]
    .map(specifier => posix.normalize(posix.join(posix.dirname(file), specifier))).filter(target => sources.has(target))]));
  let index = 0;
  const order = new Map(), low = new Map(), stack = [], onStack = new Set();
  const visit = file => {
    order.set(file, index); low.set(file, index); index++; stack.push(file); onStack.add(file);
    for (const target of graph.get(file)) {
      if (!order.has(target)) { visit(target); low.set(file, Math.min(low.get(file), low.get(target))); }
      else if (onStack.has(target)) low.set(file, Math.min(low.get(file), order.get(target)));
    }
    if (low.get(file) !== order.get(file)) return;
    const component = [];
    let member;
    do { member = stack.pop(); onStack.delete(member); component.push(member); } while (member !== file);
    if (component.length === 1 && !graph.get(file).includes(file)) return;
    // 给出分量内一条最短的具体环，便于定位应反转或下沉的依赖
    const inside = new Set(component), start = component.sort()[0], previous = new Map([[start, null]]), queue = [start];
    let cycle = null;
    while (queue.length && !cycle) {
      const current = queue.shift();
      for (const target of graph.get(current)) {
        if (!inside.has(target)) continue;
        if (target === start) { cycle = [current]; break; }
        if (!previous.has(target)) { previous.set(target, current); queue.push(target); }
      }
    }
    for (let node = cycle && previous.get(cycle[0]); node; node = previous.get(node)) cycle.unshift(node);
    errors.push(`静态 import 存在循环依赖（${component.length} 个模块）：${[...(cycle || component), start].join(" → ")}`);
  };
  for (const file of [...graph.keys()].sort()) if (!order.has(file)) visit(file);
}

// 用户要求缩短编译：在同一个 Node 子进程内完成全部模块的语法解析和链接，避免逐文件启动进程。
// 具名导入须在目标模块中存在：用 V8 只链接、不执行全部模块，缺失或冲突的导出会在链接阶段报错。
// 浏览器遇到这类错误会整页无法加载，而截取源码的 vm 测试无法发现，因此作为静态门禁。
const linkCheck = spawnHiddenSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", `
  import vm from "node:vm";
  const sources = JSON.parse(await new Promise(resolve => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => data += chunk);
    process.stdin.on("end", () => resolve(data));
  }));
  const context = vm.createContext({});
  const modules = new Map(), failures = [];
  for (const [identifier, source] of sources) {
    try { modules.set(identifier, new vm.SourceTextModule(source, { identifier, context })); }
    catch (error) { failures.push(identifier + "：ES module 语法检查失败：" + error.message); }
  }
  const linker = specifier => (_, referencing) => {
    const found = modules.get(new URL(specifier, referencing.identifier).href);
    if (!found) throw new Error("未找到模块：" + specifier);
    return found;
  };
  for (const [identifier, module] of modules) {
    if (module.status !== "unlinked") continue;
    try { await module.link((specifier, referencing) => linker(specifier)(null, referencing)); }
    catch (error) { failures.push(identifier + "：" + error.message); }
  }
  if (failures.length) { console.log(failures.join("\\n")); process.exitCode = 1; }
`], {
  // 构建检查可能由无控制台的客户端启动；由 spawnHiddenSync 统一强制无窗口运行。
  // 源码通过 stdin 传递，使用父进程已读取的同一份内容，避免重复 IO 及 Windows 命令行长度限制。
  input: JSON.stringify([...sources].map(([file, source]) => [pathToFileURL(resolve(assetRoot, file)).href, source])),
  encoding: "utf8",
  maxBuffer: 8 * 1024 * 1024,
});
if (linkCheck.error) throw linkCheck.error;
if (linkCheck.status !== 0) {
  // 同一处错误会在所有依赖它的模块上重复出现：按错误去重，并按导入语句定位实际写错的模块。
  const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = `${linkCheck.stdout || ""}${linkCheck.stderr || ""}`.trim().split("\n").filter(Boolean);
  if (!lines.length) errors.push(`ES module 检查进程异常退出：${linkCheck.status ?? linkCheck.signal ?? "未知原因"}`);
  for (const message of new Set(lines.map(line => line.slice(line.indexOf("：") + 1)))) {
    const missing = message.match(/The requested module '([^']+)' does not provide an export named '([^']+)'/);
    const importers = missing ? [...sources].filter(([, text]) => new RegExp(
      `import\\s*\\{[^}]*\\b${escapeRegExp(missing[2])}\\b[^}]*\\}\\s*from\\s*["']${escapeRegExp(missing[1])}["']`).test(text))
      .map(([file]) => `assets/harness/${file}`) : [];
    errors.push(`ES module 链接检查失败${importers.length ? `（${importers.join("、")}）` : ""}：${message}`);
  }
}

// 链接检查只核对“导入了但对方没导出”；用了却没导入的名字要到运行时才暴露，页面里有同名 id 的元素时还会被浏览器
// 变成同名全局变量，表现为“notice is not a function”。因此再用 TypeScript 的名称解析核对一遍（约 3 秒，不含 vendor）。
// TypeScript 随管理端前端安装（CI 均先在 apps/elves-management 执行 npm ci）；缺少必需依赖时必须以非零状态失败，禁止静默跳过并输出“均有效”。
{
  const tsPackageJson = process.env.HARNESS_TS_PACKAGE_JSON || resolve(root, "apps/elves-management/package.json");
  const ts = loadTypeScript(tsPackageJson);
  if (!ts) {
    errors.push("未找到 TypeScript，无法执行网页模块的未声明名字、重复属性键、重复声明与未使用变量/导入检查（请先在 apps/elves-management 执行 npm ci）。");
  } else {
    const checked = new Map([...sources].filter(([file]) => !file.startsWith("vendor/"))
      .map(([file, text]) => [resolve(assetRoot, file), text]));
    const { undeclared, duplicates, redeclared, unused } = analyzeHarnessModules(ts, checked);
    const fmt = finding => finding.file.includes(":") ? finding.file : relative(root, finding.file);
    for (const finding of undeclared)
      errors.push(`${fmt(finding)}:${finding.line}: 使用了没有导入也没有声明的名字 ${finding.name}`);
    for (const finding of duplicates)
      errors.push(`${fmt(finding)}:${finding.line}: 对象字面量存在重复属性键 ${finding.name}`);
    for (const finding of redeclared)
      errors.push(`${fmt(finding)}:${finding.line}: 存在重复声明 ${finding.name}`);
    for (const finding of unused)
      errors.push(`${fmt(finding)}:${finding.line}: 存在未使用的声明或导入 ${finding.name}`);
  }
}

// 静态架构契约门禁：
// 1. 全仓 icon("...") 字面量必须已在 ui/icons.js 注册，杜绝空白图标回归；
// 2. 全仓 /api/action/<name> 与 mutate("<name>") 字面量必须在 Rust 后端 http_api.rs 写动作白名单内；
// 3. 禁止已废弃幽灵选择器 .workspace-reader-dock 回归；
// 4. 禁止在 display-labels.js 之外重复定义思考深度字典或英文思考深度选项表，禁止回流旧称“推理等级”“推理强度”“思路深度”“思考等级”（UI-004）。
{
  const iconsSource = sources.get("ui/icons.js") || "";
  const iconsPathsBlock = iconsSource.match(/const paths = \{([\s\S]*?)\n\s*\};/)?.[1] || iconsSource;
  const registeredIcons = new Set([...iconsPathsBlock.matchAll(/(?:^|[{,\s])([a-zA-Z0-9_]+)\s*:\s*['"`]/gm)].map(m => m[1]));
  if (!registeredIcons.size) {
    errors.push("未能从 assets/harness/ui/icons.js 提取已注册图标列表，无法校验前端图标名");
  }
  const httpApiRs = await readFile(resolve(root, "crates/elves-harness/src/http_api.rs"), "utf8");
  // 使用 [^)]* 严格限定在 action() 的 matches! 块内，避免跨函数误吞 execute_read_value 中的读动作；提取为空必须报错，禁止静默跳过校验。
  const actionBlock = httpApiRs.match(/if !matches!\(\s*action\.as_str\(\),([^)]*)\)\s*\{\s*return Err\(ApiError::new\(404,\s*"不支持的会话操作"\)\);/)?.[1] || "";
  const allowedActions = new Set([...actionBlock.matchAll(/"([a-zA-Z0-9_]+)"/g)].map(m => m[1]));
  if (!allowedActions.size) {
    errors.push("未能从 crates/elves-harness/src/http_api.rs 提取 HTTP 写动作白名单，无法校验网页动作名");
  }

  for (const [file, text] of sources) {
    if (file.startsWith("vendor/")) continue;
    const stripped = text.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ""))
      .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
    if (registeredIcons.size && file !== "ui/icons.js") {
      for (const match of stripped.matchAll(/\bicon\(\s*"([A-Za-z0-9_]+)"\s*\)/g)) {
        if (!registeredIcons.has(match[1])) {
          errors.push(`assets/harness/${file}: 调用了 ui/icons.js 未注册的图标名 icon("${match[1]}")`);
        }
      }
      for (const match of stripped.matchAll(/createMenuItem\([\s\S]{0,400}?\bicon:\s*"([A-Za-z0-9_]+)"/g)) {
        if (!registeredIcons.has(match[1])) {
          errors.push(`assets/harness/${file}: createMenuItem 使用了未注册图标名 "${match[1]}"`);
        }
      }
    }
    if (allowedActions.size) {
      for (const match of stripped.matchAll(/\/api\/action\/([a-zA-Z0-9_]+)/g)) {
        if (!allowedActions.has(match[1])) {
          errors.push(`assets/harness/${file}: 调用了后端 http_api.rs 白名单之外的操作 /api/action/${match[1]}`);
        }
      }
      for (const match of stripped.matchAll(/\bmutate\(\s*"([a-zA-Z0-9_]+)"/g)) {
        if (!allowedActions.has(match[1])) {
          errors.push(`assets/harness/${file}: mutate("${match[1]}") 不在后端 http_api.rs 白名单内`);
        }
      }
    }
    if (stripped.includes(".workspace-reader-dock")) {
      errors.push(`assets/harness/${file}: 禁止使用不存在的幽灵选择器 .workspace-reader-dock，请统一使用 .workspace-reader`);
    }
    if (file !== "display-labels.js") {
      if (/\b(?:const|let|var)\s+effortLabels\s*=/.test(stripped)) {
        errors.push(`assets/harness/${file}: 禁止在 display-labels.js 之外重复定义 effortLabels，请直接从 display-labels.js 导入`);
      }
      // 同一对象字面量内检测 value/label 双向键序的英文思考深度选项，消除跨对象误报并防止键序反写或模板字符串绕过。
      const englishEffortOptionPattern = /\{[^{}]{0,120}(?:\bvalue\s*:\s*["'`](?:minimal|low|medium|high|xhigh)["'`][^{}]{0,80}\blabel\s*:\s*["'`](?:Minimal|Low|Medium|High|Xhigh)["'`]|\blabel\s*:\s*["'`](?:Minimal|Low|Medium|High|Xhigh)["'`][^{}]{0,80}\bvalue\s*:\s*["'`](?:minimal|low|medium|high|xhigh)["'`])[^{}]{0,40}\}/;
      if (englishEffortOptionPattern.test(stripped)) {
        errors.push(`assets/harness/${file}: 禁止在页面内手写英文思考深度选项表，请统一复用 display-labels.js 的 buildReasoningEffortOptions / formatReasoningEffortLabel`);
      }
      // 同一对象字面量内同时出现 xhigh 与 low/medium/high 映射键时视为重复定义思考深度字典（无论变量名）。
      const duplicateEffortMapPattern = /\{[^{}]{0,300}\bxhigh\s*:\s*["'`][^{}]{0,300}\b(?:low|medium|high)\s*:\s*["'`]|\{[^{}]{0,300}\b(?:low|medium|high)\s*:\s*["'`][^{}]{0,300}\bxhigh\s*:\s*["'`]/;
      if (duplicateEffortMapPattern.test(stripped)) {
        errors.push(`assets/harness/${file}: 禁止在 display-labels.js 之外重复定义思考深度映射字典，请统一从 display-labels.js 导入`);
      }
    }
    if (/推理等级|推理强度|思路深度|思考等级/.test(stripped)) {
      errors.push(`assets/harness/${file}: 界面文案禁止使用旧称“推理等级/推理强度/思路深度/思考等级”，请统一使用“思考深度”`);
    }
    // 编辑器焦点架构边界门禁：所有业务模块聚焦 .prompt-editor 须统一经 features/composer/prompt-editor.js 的 focusPromptEditor，
    // 禁止散落裸调 prompt.focus() / prompt.focus?.() 绕过审批紧凑态仲裁与后台焦点快照保护。
    if (file.startsWith("features/") && file !== "features/composer/prompt-editor.js") {
      if (/(?:\b(?:prompt|mainPrompt|promptEl)\s*(?:\(\s*\))?|\bgetMainPaneRef\s*\(\s*["']prompt["']\s*\)|\brefs\s*\??\.\s*prompt)\s*\??\.\s*focus\s*(?:\?\.\s*)?\(/.test(stripped)) {
        errors.push(`assets/harness/${file}: 禁止直接裸调编辑器 .focus()，请统一使用 features/composer/prompt-editor.js 的 focusPromptEditor(prompt, { intent })`);
      }
    }
  }
}

// 入口的静态依赖须全部在 index.html 中预加载，避免首屏逐层发现模块；动态导入的可选模块不预加载。
const html = await readFile(resolve(assetRoot, "index.html"), "utf8");
const scripts = new Set([...html.matchAll(/<script type="module" src="\/([^"]+)"><\/script>/g)].map(match => match[1]));
const preloads = new Set([...html.matchAll(/<link rel="modulepreload" href="\/([^"]+)">/g)].map(match => match[1]));
const closure = new Set();
(function visit(file) {
  if (closure.has(file) || !sources.has(file)) return;
  closure.add(file);
  for (const specifier of localImports(sources.get(file), { dynamic: false }))
    visit(posix.normalize(posix.join(posix.dirname(file), specifier)));
})("app.js");
for (const file of [...closure].sort()) {
  if (!scripts.has(file) && !preloads.has(file)) errors.push(`index.html 缺少入口静态依赖的预加载：/${file}`);
}
for (const file of preloads) {
  if (!closure.has(file)) errors.push(`index.html 预加载了入口不再静态依赖的模块：/${file}`);
}

// 校验延迟按需模块依赖闭包：
// 1. 设置页等 5 个动态入口的“非首屏静态依赖闭包”必须与 core/lazy-page.js 的 preloadDeps 及 sw.js deferredResourcePaths 严格对齐；
// 2. 防止后续向延迟子模块新增静态 import 后漏配预检或 SW 列表，导致离线/弱网下首次进入污染 ES Module Map。
{
  const deferredEntries = [
    { entry: "features/appearance/dialog.js", preloadConst: "SETTINGS_PAGE_PRELOAD_DEPS" },
    { entry: "features/scheduled-tasks.js", preloadConst: null },
    { entry: "features/remote-access.js", preloadConst: null },
    { entry: "features/composer/prompt-optimization.js", preloadConst: null },
    { entry: "features/desktop-update.js", preloadConst: null },
  ];
  const deferredClosureOf = entry => {
    const visited = new Set();
    (function walk(file) {
      if (visited.has(file) || closure.has(file) || !sources.has(file)) return;
      visited.add(file);
      for (const specifier of localImports(sources.get(file), { dynamic: false })) {
        walk(posix.normalize(posix.join(posix.dirname(file), specifier)));
      }
    })(entry);
    return new Set([...visited].map(file => `/${file}`));
  };
  const lazyPageSource = sources.get("core/lazy-page.js") || "";
  const settingsDepsMatch = lazyPageSource.match(
    /export const SETTINGS_PAGE_PRELOAD_DEPS = Object\.freeze\(\[([\s\S]*?)\]\);/
  );
  if (!settingsDepsMatch) {
    errors.push("assets/harness/core/lazy-page.js: 未找到 SETTINGS_PAGE_PRELOAD_DEPS 声明，无法校验设置页延迟依赖闭包");
  }
  const declaredSettingsDeps = settingsDepsMatch
    ? new Set([...settingsDepsMatch[1].matchAll(/"(\/[^"]+)"/g)].map(m => m[1]))
    : new Set();

  const swSource = sources.get("sw.js") || "";
  const swDeferredMatch = swSource.match(/const deferredResourcePaths = new Set\(\[([\s\S]*?)\]\);/);
  if (!swDeferredMatch) {
    errors.push("assets/harness/sw.js: 未找到 deferredResourcePaths 声明，无法校验延迟资源集合");
  }
  const swDeferredPaths = swDeferredMatch
    ? new Set([...swDeferredMatch[1].matchAll(/"(\/[^"]+)"/g)].map(m => m[1]))
    : new Set();

  const allDeferredModulePaths = new Set();
  for (const { entry, preloadConst } of deferredEntries) {
    if (closure.has(entry)) {
      errors.push(`assets/harness/${entry}: 延迟入口被 app.js 静态导入，破坏首屏按需拆分`);
      continue;
    }
    const deps = deferredClosureOf(entry);
    for (const path of deps) allDeferredModulePaths.add(path);
    if (preloadConst === "SETTINGS_PAGE_PRELOAD_DEPS" && settingsDepsMatch) {
      for (const path of [...deps].sort()) {
        if (!declaredSettingsDeps.has(path)) {
          errors.push(`assets/harness/core/lazy-page.js: SETTINGS_PAGE_PRELOAD_DEPS 缺少设置页延迟依赖 ${path}`);
        }
      }
      for (const path of [...declaredSettingsDeps].sort()) {
        if (!deps.has(path)) {
          errors.push(`assets/harness/core/lazy-page.js: SETTINGS_PAGE_PRELOAD_DEPS 包含设置页不再独占依赖的陈旧条目 ${path}`);
        }
      }
    } else if (!preloadConst) {
      // 其余 4 个延迟入口当前无额外独占子模块；若未来新增独占静态依赖，须同步补充 preloadDeps 并在门禁登记。
      const extra = [...deps].filter(path => path !== `/${entry}`).sort();
      if (extra.length) {
        errors.push(`assets/harness/${entry}: 新增独占延迟依赖 ${extra.join("、")}，请为其 loadDeferredModule/mountLazyPage 调用补充 preloadDeps 并在 check-harness-assets.mjs 登记`);
      }
    }
  }
  if (swDeferredMatch) {
    for (const path of [...allDeferredModulePaths].sort()) {
      if (!swDeferredPaths.has(path)) {
        errors.push(`assets/harness/sw.js: deferredResourcePaths 缺少延迟模块 ${path}`);
      }
    }
    for (const path of [...swDeferredPaths].sort()) {
      const rel = path.slice(1);
      if (closure.has(rel)) {
        errors.push(`assets/harness/sw.js: deferredResourcePaths 包含已被 app.js 静态导入的模块 ${path}`);
      }
      if ((path.startsWith("/features/") || path.startsWith("/ui/") || path.startsWith("/core/"))
          && !allDeferredModulePaths.has(path)) {
        errors.push(`assets/harness/sw.js: deferredResourcePaths 包含不再由延迟入口独占的陈旧模块 ${path}`);
      }
    }
  }
}

// 校验内置主题目录 assets/harness/themes/：清单与各主题 JSON 必须符合统一主题文件协议，且无缺失或未登记的孤立文件。
{
  const themeDir = resolve(assetRoot, "themes");
  try {
    const entries = await readdir(themeDir, { withFileTypes: true });
    const jsonFiles = entries.filter(entry => entry.isFile() && entry.name.endsWith(".json")).map(entry => entry.name).sort();
    const manifestText = await readFile(resolve(themeDir, "index.json"), "utf8");
    const manifest = parseThemeManifest(manifestText);
    const listedFiles = new Set(["index.json"]);
    for (const item of manifest.themes) {
      listedFiles.add(item.file);
      try {
        const themeText = await readFile(resolve(themeDir, item.file), "utf8");
        parseThemeDocument(themeText, { expectedId: item.id });
      } catch (error) {
        errors.push(`assets/harness/themes/${item.file}: 主题文件校验失败：${error.message}`);
      }
    }
    for (const file of jsonFiles) {
      if (!listedFiles.has(file)) errors.push(`assets/harness/themes/${file}: 主题文件未在 themes/index.json 中登记`);
    }
  } catch (error) {
    errors.push(`assets/harness/themes/index.json: 无法读取或校验主题清单：${error.message}`);
  }
}

// 各端按同一目录规则生成网页资源清单；规则变化时须同步修改下列实现。
const ruleImplementations = [
  "crates/elves-assets/build.rs",
  "apps/elves-android/app/build.gradle",
];
for (const implementation of ruleImplementations) {
  let text;
  try { text = await readFile(resolve(root, implementation), "utf8"); }
  catch { errors.push(`${implementation}: 无法读取网页资源清单规则实现`); continue; }
  for (const name of separatelyServedResources)
    if (!text.includes(name)) errors.push(`${implementation}: 未排除独立提供的 ${name}`);
  for (const extension of Object.keys(harnessResourceContentTypes))
    if (!text.includes(`"${extension.slice(1)}"`)) errors.push(`${implementation}: 未按统一规则处理 .${extension.slice(1)} 资源`);
}

// 前端测试卫生防回归门禁（ARCH-006）：禁止新增 harness-source.mjs / vm.runInContext / vm.createContext 与直接读取 style.css 债务。
for (const finding of checkTestHygiene(root)) {
  errors.push(finding);
}

if (errors.length) {
  console.error(errors.join("\n\n"));
  process.exitCode = 1;
} else {
  console.log(`Harness 资源检查通过：${resources.length} 个网页资源，${jsFiles.length} 个 JS 文件语法、import 与导出链接、未声明名字、重复声明、未使用变量/导入、分层、无循环依赖与预加载均有效。`);
}
