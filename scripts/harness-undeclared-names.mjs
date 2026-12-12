// 网页模块的轻量静态分析：未声明名字、重复对象键、重复声明（no-redeclare）与未使用变量/导入（no-unused-vars）。
//
// 为什么需要：缺少导入不会在 ES module 链接阶段报错（链接只核对“导入了但对方没导出”），截取源码的 vm 测试也不会发现。
// 更隐蔽的是，页面里有 id="notice" 这类元素时，浏览器会把它变成同名全局变量，漏掉导入的调用只会在运行时报
// “notice is not a function”，而不是“未定义”；历史编辑失败的提示因此变成一条看不懂的报错（2026-11-25 实际发生）。
// 同理，重复声明与死代码导入/局部变量在大型 ES 模块演进中极易残留，复用现有 TypeScript 编译器单次完成全量静态门禁（OPT-006）。
//
// 做法：用 TypeScript 自带的绑定与名称解析，只关注明确语义诊断码，不加载完整类型库（保持秒级检查），
// 全局名字清单取自 Node 的 globalThis 加 TypeScript 随包的 lib.dom.d.ts / lib.webworker.d.ts，随 TypeScript 升级自动更新。
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// 管理端前端依赖 typescript；这里只借用它的解析器，缺失时由调用方跳过检查。
export function loadTypeScript(packageJsonPath) {
  try {
    return createRequire(packageJsonPath)("typescript");
  } catch {
    return null;
  }
}

function libraryGlobals(ts) {
  const names = new Set(Object.getOwnPropertyNames(globalThis));
  // typescript 包的 lib.*.d.ts 与 typescript.js 同级。
  const directory = dirname(ts.sys.getExecutingFilePath());
  for (const file of ["lib.dom.d.ts", "lib.webworker.d.ts"]) {
    let text = "";
    try {
      text = readFileSync(join(directory, file), "utf8");
    } catch {
      continue;
    }
    for (const match of text.matchAll(/^declare (?:var|let|const|function|class|namespace|enum) ([A-Za-z_$][\w$]*)/gm)) names.add(match[1]);
  }
  for (const name of ["undefined", "globalThis", "arguments"]) names.delete(name);
  return [...names].filter(name => /^[A-Za-z_$][\w$]*$/.test(name));
}

const virtualGlobals = "/__harness_globals__.d.ts";
// 2304 找不到名字、2552 找不到名字（并建议了相近名字）、18004 简写属性 { name } 没有对应的值。
const undeclaredCodes = new Set([2304, 2552, 18004]);
// 1117 对象字面量声明了重复属性键（曾导致 syncLiveStore 重复定义）。
const duplicatePropertyCode = 1117;
// no-redeclare：重复标识符（2300）、块级重复声明（2451）、重复函数实现（2393）、冲突声明（2403/2440/2481）、catch 重声明（2492）。
const redeclareCodes = new Set([2300, 2451, 2393, 2403, 2440, 2481, 2492]);
// no-unused-vars：未使用的局部变量/参数/导入（6133/6192/6196/6198/6199），允许非导入绑定以 `_` 前缀显式忽略。
const unusedCodes = new Set([6133, 6192, 6196, 6198, 6199]);

function createHarnessProgram(ts, sources) {
  const globals = libraryGlobals(ts)
    .map(name => `declare var ${name}: ${name === "NaN" || name === "Infinity" ? "number" : "any"};`)
    .join("\n");
  const options = {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    noResolve: true,
    noLib: true,
    skipLibCheck: true,
    types: [],
    noUnusedLocals: true,
    noUnusedParameters: true,
    moduleDetection: ts.ModuleDetectionKind.Force,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
  };
  const host = ts.createCompilerHost(options, true);
  const originals = {
    getSourceFile: host.getSourceFile.bind(host),
    fileExists: host.fileExists.bind(host),
    readFile: host.readFile.bind(host),
  };
  // TypeScript 内部统一用正斜杠的路径；Windows 上传入的反斜杠路径要先对齐，否则按文件名取不到源码。
  const byName = new Map([...sources].map(([name, source]) => [name.replaceAll("\\", "/"), source]));
  const text = name => (name === virtualGlobals ? globals : byName.get(name));
  host.getSourceFile = (name, languageVersion, ...rest) =>
    text(name) !== undefined
      ? ts.createSourceFile(name, text(name), languageVersion, true)
      : originals.getSourceFile(name, languageVersion, ...rest);
  host.fileExists = name => text(name) !== undefined || originals.fileExists(name);
  host.readFile = name => text(name) ?? originals.readFile(name);
  // 只做名称解析，不需要跟进导入：直接当作未解析，省掉对每个相对路径逐个探测磁盘（Windows 盘上数千次查询要十几秒）。
  // “导入了但对方没导出”由 check-harness-assets.mjs 的链接检查负责。
  host.resolveModuleNameLiterals = literals => literals.map(() => ({ resolvedModule: undefined }));
  host.resolveModuleNames = names => names.map(() => undefined);
  host.resolveTypeReferenceDirectiveReferences = references => references.map(() => ({ resolvedTypeReferenceDirective: undefined }));
  host.directoryExists = () => false;
  const files = [...byName.keys()];
  const program = ts.createProgram([virtualGlobals, ...files], options, host);
  return { files, program };
}

/**
 * 返回 { undeclared, duplicates, redeclared, unused }，单次编译同时完成四项静态检查。
 */
export function analyzeHarnessModules(ts, sources) {
  const { files, program } = createHarnessProgram(ts, sources);
  const undeclared = [];
  const duplicates = [];
  const redeclared = [];
  const unused = [];
  for (const file of files) {
    const sourceFile = program.getSourceFile(file);
    if (!sourceFile) continue;
    const seenRedeclared = new Set();
    const recordRedeclared = (line, name) => {
      const key = `${line}:${name}`;
      if (seenRedeclared.has(key)) return;
      seenRedeclared.add(key);
      redeclared.push({ file, line, name });
    };
    for (const diagnostic of program.getSemanticDiagnostics(sourceFile)) {
      if (typeof diagnostic.start !== "number") continue;
      const line = sourceFile.getLineAndCharacterOfPosition(diagnostic.start).line + 1;
      if (undeclaredCodes.has(diagnostic.code)) {
        const name = sourceFile.text.slice(diagnostic.start, diagnostic.start + diagnostic.length);
        if (insideTypeof(ts, sourceFile, diagnostic.start)) continue;
        undeclared.push({ file, line, name });
      } else if (diagnostic.code === duplicatePropertyCode) {
        const name = sourceFile.text.slice(diagnostic.start, diagnostic.start + diagnostic.length);
        duplicates.push({ file, line, name });
      } else if (redeclareCodes.has(diagnostic.code)) {
        const name = sourceFile.text.slice(diagnostic.start, diagnostic.start + diagnostic.length);
        recordRedeclared(line, name);
      } else if (unusedCodes.has(diagnostic.code)) {
        const snippet = sourceFile.text.slice(diagnostic.start, diagnostic.start + diagnostic.length);
        const collapsed = snippet.replace(/\s+/g, " ").trim();
        if (diagnostic.code === 6192) {
          // 6192：整条 import 语句的所有导入都未使用
          unused.push({ file, line, name: collapsed });
        } else {
          const isImport = insideImportDeclaration(ts, sourceFile, diagnostic.start);
          if (!isImport && snippet.startsWith("_")) continue;
          const boundNames = isImport ? [] : collectBindingNamesAt(ts, sourceFile, diagnostic.start, diagnostic.start + diagnostic.length);
          const effective = boundNames.filter(name => !name.startsWith("_"));
          if (!isImport && boundNames.length > 0 && effective.length === 0) continue;
          unused.push({
            file,
            line,
            name: effective.length ? effective.join(", ") : collapsed,
          });
        }
      }
    }
    for (const { line, name } of findAstRedeclarations(ts, sourceFile)) {
      recordRedeclared(line, name);
    }
    // TypeScript 5.x 原生 noUnusedLocals 会静默跳过 `_` 前缀导入；此处 AST 补齐以确保仅非导入绑定允许 `_` 忽略。
    for (const { line, name } of findUnusedUnderscoreImports(ts, sourceFile)) {
      unused.push({ file, line, name });
    }
  }
  return { undeclared, duplicates, redeclared, unused };
}

/**
 * 返回 [{ file, line, name }]：在 sources（文件名 → 源码）里使用了未声明、未导入、也不是已知全局的名字。
 * `typeof 名字` 的写法在运行时不会抛错，不计入。
 */
export function findUndeclaredNames(ts, sources) {
  return analyzeHarnessModules(ts, sources).undeclared;
}

export function findDuplicateObjectKeys(ts, sources) {
  return analyzeHarnessModules(ts, sources).duplicates;
}

export function findRedeclaredNames(ts, sources) {
  return analyzeHarnessModules(ts, sources).redeclared;
}

export function findUnusedNames(ts, sources) {
  return analyzeHarnessModules(ts, sources).unused;
}

function insideTypeof(ts, sourceFile, position) {
  let found = null;
  (function visit(node) {
    if (position < node.getStart(sourceFile) || position >= node.getEnd()) return;
    found = node;
    ts.forEachChild(node, visit);
  })(sourceFile);
  return !!found && found.parent?.kind === ts.SyntaxKind.TypeOfExpression;
}

function insideImportDeclaration(ts, sourceFile, position) {
  let found = null;
  (function visit(node) {
    if (position < node.getStart(sourceFile) || position >= node.getEnd()) return;
    found = node;
    ts.forEachChild(node, visit);
  })(sourceFile);
  for (let current = found; current; current = current.parent) {
    if (current.kind === ts.SyntaxKind.ImportDeclaration) return true;
  }
  return false;
}

function collectBindingNames(ts, bindingName, out) {
  if (!bindingName) return;
  if (ts.isIdentifier(bindingName)) {
    out.push(bindingName.text);
  } else if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
    for (const element of bindingName.elements) {
      if (ts.isBindingElement(element)) collectBindingNames(ts, element.name, out);
    }
  }
}

function collectBindingNamesAt(ts, sourceFile, start, end) {
  let target = null;
  (function visit(node) {
    const nodeStart = node.getStart(sourceFile);
    if (start < nodeStart || end > node.getEnd()) return;
    target = node;
    ts.forEachChild(node, visit);
  })(sourceFile);
  const names = [];
  if (!target) return names;
  (function walk(node) {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      collectBindingNames(ts, node.name, names);
      return;
    }
    if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
      collectBindingNames(ts, node, names);
      return;
    }
    ts.forEachChild(node, walk);
  })(target);
  return names;
}

function findAstRedeclarations(ts, sourceFile) {
  const findings = [];
  const addIdsFromBinding = (nameNode, out) => {
    if (!nameNode) return;
    if (ts.isIdentifier(nameNode)) out.push(nameNode);
    else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      for (const element of nameNode.elements) {
        if (ts.isBindingElement(element)) addIdsFromBinding(element.name, out);
      }
    }
  };
  const record = (seen, id, blocked = null) => {
    if (seen.has(id.text) || blocked?.has(id.text)) {
      const line = sourceFile.getLineAndCharacterOfPosition(id.getStart(sourceFile)).line + 1;
      findings.push({ line, name: id.text });
    } else {
      seen.add(id.text);
    }
  };

  // 1) 顶层导入与模块顶层非 var 声明冲突（noResolve 模式下 TS 会跳过未解析模块的 TS2440，需 AST 补齐）；
  //    同时沉淀 topNonVar，供第 2 步拦截模块顶层块/循环中提升的 var 与顶层 import/let/const/function/class 冲突。
  const topNonVar = new Set();
  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const clause = stmt.importClause;
      if (clause.name) record(topNonVar, clause.name);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          record(topNonVar, clause.namedBindings.name);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const spec of clause.namedBindings.elements) record(topNonVar, spec.name);
        }
      }
    } else if (
      ts.isVariableStatement(stmt) &&
      ((stmt.declarationList.flags & ts.NodeFlags.Let) !== 0 || (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        const ids = [];
        addIdsFromBinding(decl.name, ids);
        for (const id of ids) record(topNonVar, id);
      }
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      record(topNonVar, stmt.name);
    }
  }

  // 2) 同函数/模块作用域内的 var 重复声明、形参/顶层非 var/解构 catch 冲突，以及词法块内重复函数声明
  const isVarScope = node => ts.isFunctionLike(node) || node.kind === ts.SyntaxKind.ClassStaticBlockDeclaration;
  const checkBlockDuplicateFunctions = statements => {
    const seenFns = new Set();
    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) record(seenFns, stmt.name);
    }
  };
  function visit(node, scopeVars, blockedVars) {
    if (isVarScope(node)) {
      const nextScope = new Set();
      const nextBlocked = new Set();
      if (ts.isFunctionLike(node) && Array.isArray(node.parameters)) {
        for (const param of node.parameters) {
          const ids = [];
          addIdsFromBinding(param.name, ids);
          for (const id of ids) nextBlocked.add(id.text);
        }
      }
      ts.forEachChild(node, child => visit(child, nextScope, nextBlocked));
      return;
    }
    if (ts.isCatchClause(node)) {
      const decl = node.variableDeclaration;
      if (decl) {
        const ids = [];
        addIdsFromBinding(decl.name, ids);
        const catchNames = new Set(ids.map(id => id.text));
        for (const stmt of node.block.statements) {
          if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name && catchNames.has(stmt.name.text)) {
            record(catchNames, stmt.name);
          }
        }
        if (ts.isObjectBindingPattern(decl.name) || ts.isArrayBindingPattern(decl.name)) {
          const catchBlocked = new Set(blockedVars);
          for (const name of catchNames) catchBlocked.add(name);
          visit(decl, scopeVars, blockedVars);
          visit(node.block, scopeVars, catchBlocked);
          return;
        }
      }
    }
    if (ts.isBlock(node)) {
      checkBlockDuplicateFunctions(node.statements);
    } else if (ts.isCaseBlock(node)) {
      checkBlockDuplicateFunctions(node.clauses.flatMap(clause => [...clause.statements]));
    }
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Let) === 0 && (node.flags & ts.NodeFlags.Const) === 0) {
      for (const declaration of node.declarations) {
        const ids = [];
        addIdsFromBinding(declaration.name, ids);
        for (const id of ids) record(scopeVars, id, blockedVars);
      }
    }
    ts.forEachChild(node, child => visit(child, scopeVars, blockedVars));
  }
  const topVars = new Set();
  ts.forEachChild(sourceFile, child => visit(child, topVars, topNonVar));
  return findings;
}

function findUnusedUnderscoreImports(ts, sourceFile) {
  const targets = new Map();
  const addImportId = id => {
    if (!id || !id.text.startsWith("_")) return;
    const line = sourceFile.getLineAndCharacterOfPosition(id.getStart(sourceFile)).line + 1;
    if (!targets.has(id.text)) targets.set(id.text, { line, name: id.text });
  };
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    const clause = stmt.importClause;
    if (clause.name) addImportId(clause.name);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        addImportId(clause.namedBindings.name);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const spec of clause.namedBindings.elements) addImportId(spec.name);
      }
    }
  }
  if (!targets.size) return [];

  const used = new Set();
  const addBindingNames = (nameNode, set) => {
    if (!nameNode) return;
    if (ts.isIdentifier(nameNode)) set.add(nameNode.text);
    else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      for (const element of nameNode.elements) {
        if (ts.isBindingElement(element)) addBindingNames(element.name, set);
      }
    }
  };
  const collectHoistedVars = (node, set) => {
    if (ts.isFunctionLike(node) || node.kind === ts.SyntaxKind.ClassStaticBlockDeclaration) return;
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Let) === 0 && (node.flags & ts.NodeFlags.Const) === 0) {
      for (const decl of node.declarations) addBindingNames(decl.name, set);
    }
    ts.forEachChild(node, child => collectHoistedVars(child, set));
  };
  const collectLexicalNames = (statements, set) => {
    for (const stmt of statements) {
      if (
        ts.isVariableStatement(stmt) &&
        ((stmt.declarationList.flags & ts.NodeFlags.Let) !== 0 || (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0)
      ) {
        for (const decl of stmt.declarationList.declarations) addBindingNames(decl.name, set);
      } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
        set.add(stmt.name.text);
      }
    }
  };
  const isValueReference = node => {
    const parent = node.parent;
    if (!parent) return false;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
    if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
    if (
      (ts.isMethodDeclaration(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isGetAccessorDeclaration(parent) ||
        ts.isSetAccessorDeclaration(parent)) &&
      parent.name === node
    )
      return false;
    if ((ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node)
      return false;
    if (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) return false;
    if (
      (ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isFunctionExpression(parent) ||
        ts.isClassDeclaration(parent) ||
        ts.isClassExpression(parent)) &&
      parent.name === node
    )
      return false;
    if (ts.isExportSpecifier(parent)) {
      const exportDecl = parent.parent?.parent;
      if (exportDecl && ts.isExportDeclaration(exportDecl) && exportDecl.moduleSpecifier) return false;
      return parent.propertyName ? parent.propertyName === node : parent.name === node;
    }
    if (ts.isNamespaceExport?.(parent) && parent.name === node) return false;
    return true;
  };

  function walk(node, shadowed) {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isFunctionLike(node)) {
      // 计算属性方法/存取器名在函数外层作用域求值，不得被自身参数或函数体局部变量遮蔽
      if (node.name && !ts.isIdentifier(node.name)) {
        walk(node.name, shadowed);
      }
      const paramShadowed = new Set(shadowed);
      // 仅函数表达式的具名标识符在函数内部创建局部遮蔽（方法名不创建局部词法绑定）
      if (ts.isFunctionExpression(node) && node.name && ts.isIdentifier(node.name)) {
        paramShadowed.add(node.name.text);
      }
      for (const param of node.parameters || []) addBindingNames(param.name, paramShadowed);
      for (const param of node.parameters || []) walk(param, paramShadowed);
      if (node.body) {
        const bodyShadowed = new Set(paramShadowed);
        collectHoistedVars(node.body, bodyShadowed);
        if (ts.isBlock(node.body)) {
          collectLexicalNames(node.body.statements, bodyShadowed);
          for (const stmt of node.body.statements) walk(stmt, bodyShadowed);
        } else {
          walk(node.body, bodyShadowed);
        }
      }
      return;
    }
    if (node.kind === ts.SyntaxKind.ClassStaticBlockDeclaration) {
      const next = new Set(shadowed);
      if (node.body) {
        collectHoistedVars(node.body, next);
        collectLexicalNames(node.body.statements, next);
        for (const stmt of node.body.statements) walk(stmt, next);
      }
      return;
    }
    if (ts.isClassExpression(node) && node.name) {
      const next = new Set(shadowed);
      next.add(node.name.text);
      ts.forEachChild(node, child => walk(child, next));
      return;
    }
    if (ts.isBlock(node)) {
      const next = new Set(shadowed);
      collectLexicalNames(node.statements, next);
      ts.forEachChild(node, child => walk(child, next));
      return;
    }
    if (ts.isCaseBlock(node)) {
      const next = new Set(shadowed);
      for (const clause of node.clauses) collectLexicalNames(clause.statements, next);
      ts.forEachChild(node, child => walk(child, next));
      return;
    }
    if (ts.isCatchClause(node) && node.variableDeclaration) {
      const next = new Set(shadowed);
      addBindingNames(node.variableDeclaration.name, next);
      ts.forEachChild(node, child => walk(child, next));
      return;
    }
    if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.initializer) &&
      ((node.initializer.flags & ts.NodeFlags.Let) !== 0 || (node.initializer.flags & ts.NodeFlags.Const) !== 0)
    ) {
      const next = new Set(shadowed);
      for (const decl of node.initializer.declarations) addBindingNames(decl.name, next);
      ts.forEachChild(node, child => walk(child, next));
      return;
    }
    if (ts.isIdentifier(node) && targets.has(node.text) && !shadowed.has(node.text) && isValueReference(node)) {
      used.add(node.text);
    }
    ts.forEachChild(node, child => walk(child, shadowed));
  }

  walk(sourceFile, new Set());
  return [...targets.values()].filter(entry => !used.has(entry.name));
}
