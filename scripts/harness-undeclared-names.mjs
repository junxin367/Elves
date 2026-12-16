// 网页模块的轻量静态分析：未声明名字、重复对象键、重复声明（no-redeclare）与未使用变量/导入（no-unused-vars）。
//
// 为什么需要：缺少导入不会在 ES module 链接阶段报错（链接只核对“导入了但对方没导出”），截取源码的 vm 测试也不会发现。
// 更隐蔽的是，页面里有 id="notice" 这类元素时，浏览器会把它变成同名全局变量，漏掉导入的调用只会在运行时报
// “notice is not a function”，而不是“未定义”；历史编辑失败的提示因此变成一条看不懂的报错（2026-11-25 实际发生）。
// 同理，重复声明与死代码导入/局部变量在大型 ES 模块演进中极易残留，基于 oxc-parser Rust NAPI ESTree 单次完成全量静态门禁（OPT-006）。
//
// 做法：使用 TypeScript 7 随包的 lib.dom.d.ts / lib.webworker.d.ts 加 Node globalThis 生成全局名字清单，
// 由 oxc-parser 解析 ESTree AST 并执行精确词法/函数作用域与绑定分析（秒级变毫秒级）。

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  collectPatternIdentifiers,
  getPropertyKeyName,
  isFunctionLikeNode,
  lineOfOffset,
  parseJsAst,
  resolveHarnessAstRuntime,
  unwrapParens,
} from "./harness-ast.mjs";

// 加载 TypeScript 7 元数据 + oxc-parser AST 解析运行时；缺失时返回 null 交由调用方硬门禁拦截。
export function loadTypeScript(packageJsonPath) {
  return resolveHarnessAstRuntime(packageJsonPath);
}

const globalsCache = new WeakMap();

function libraryGlobals(runtime) {
  if (runtime && typeof runtime === "object" && globalsCache.has(runtime)) {
    return globalsCache.get(runtime);
  }
  const names = new Set(Object.getOwnPropertyNames(globalThis));
  const libDir = runtime?.libDir;
  if (libDir) {
    for (const file of ["lib.dom.d.ts", "lib.webworker.d.ts"]) {
      let text = "";
      try {
        text = readFileSync(join(libDir, file), "utf8");
      } catch {
        continue;
      }
      for (const match of text.matchAll(/^declare (?:var|let|const|function|class|namespace|enum) ([A-Za-z_$][\w$]*)/gm)) {
        names.add(match[1]);
      }
    }
  }
  // 标准 JS/Web 运行时关键字与全局标识
  for (const extra of ["undefined", "globalThis", "NaN", "Infinity", "window", "self", "document", "navigator", "location", "caches", "clients"]) {
    names.add(extra);
  }
  const result = new Set([...names].filter(name => /^[A-Za-z_$][\w$]*$/.test(name)));
  if (runtime && typeof runtime === "object") globalsCache.set(runtime, result);
  return result;
}

function isLexicalVariableKind(kind) {
  return kind === "let" || kind === "const" || kind === "using" || kind === "await using";
}

function createScope(kind, parent = null) {
  const isVarScope = kind === "module" || kind === "function" || kind === "static-block";
  return {
    kind,
    parent,
    varScope: null,
    decls: new Map(),
    allDecls: [],
    blockedVars: new Set(),
    isVarScope,
  };
}

function initScope(kind, parent = null) {
  const scope = createScope(kind, parent);
  scope.varScope = scope.isVarScope ? scope : parent?.varScope || scope;
  return scope;
}

function analyzeSingleFile(runtime, file, sourceText, globals) {
  const parsed = parseJsAst(runtime, file, sourceText, { lang: "js", sourceType: "module", preserveParens: true });
  const { program, lineStarts } = parsed;
  const lineOf = offset => lineOfOffset(lineStarts, Math.max(0, offset || 0));

  const undeclared = [];
  const duplicates = [];
  const redeclared = [];
  const unused = [];
  const seenRedeclared = new Set();

  const recordRedeclared = (line, name) => {
    const key = `${line}:${name}`;
    if (seenRedeclared.has(key)) return;
    seenRedeclared.add(key);
    redeclared.push({ file, line, name });
  };

  const allScopes = [];
  const importGroups = [];

  const registerScope = (kind, parent) => {
    const scope = initScope(kind, parent);
    allScopes.push(scope);
    return scope;
  };

  const addDecl = (scope, decl) => {
    const name = decl.name;
    if (decl.kind === "var") {
      const targetVarScope = scope.varScope;
      // 1) 同 var 作用域已存在同名 var/形参/顶层非 var，或中间存在解构 catch 参数阻断
      let blocked = false;
      for (let cur = scope; cur; cur = cur.parent) {
        if (cur.blockedVars.has(name)) {
          blocked = true;
          break;
        }
        if (cur === targetVarScope) break;
      }
      if (blocked || targetVarScope.decls.has(name)) {
        recordRedeclared(decl.line, name);
      }
      if (!targetVarScope.decls.has(name)) {
        targetVarScope.decls.set(name, decl);
        targetVarScope.allDecls.push(decl);
      }
      return;
    }

    // 非 var 声明（import / let / const / function / class / param / catch / fn-expr-name / class-expr-name）
    if (scope.decls.has(name)) {
      const existing = scope.decls.get(name);
      // 形参重复、词法重复、catch 内重声明等均计入 redeclared
      if (existing.kind !== "fn-expr-name" && existing.kind !== "class-expr-name") {
        recordRedeclared(decl.line, name);
      }
    } else {
      scope.decls.set(name, decl);
      scope.allDecls.push(decl);
    }

    if (scope.kind === "module" && decl.kind !== "var") {
      scope.blockedVars.add(name);
    }
    if (decl.kind === "param") {
      scope.blockedVars.add(name);
    }
  };

  // 为当前词法块的直接语句预收集提升声明（function / class / let / const / import）
  const hoistStatements = (statements, scope, { isModule = false, allowExport = false } = {}) => {
    for (const stmt of statements || []) {
      if (!stmt) continue;
      if (isModule && stmt.type === "ImportDeclaration") {
        const group = { stmt, line: lineOf(stmt.start), decls: [] };
        for (const spec of stmt.specifiers || []) {
          if (!spec.local) continue;
          const decl = {
            name: spec.local.name,
            kind: "import",
            line: lineOf(spec.local.start),
            isExported: false,
            used: false,
            node: spec.local,
          };
          addDecl(scope, decl);
          group.decls.push(decl);
        }
        if (group.decls.length > 0) importGroups.push(group);
        continue;
      }

      const isExportNamed = allowExport && stmt.type === "ExportNamedDeclaration" && stmt.declaration;
      const isExportDefault = allowExport && stmt.type === "ExportDefaultDeclaration" && stmt.declaration;
      const inner = isExportNamed || isExportDefault ? stmt.declaration : stmt;
      const exported = Boolean(isExportNamed || isExportDefault);

      if (inner.type === "FunctionDeclaration" && inner.id) {
        addDecl(scope, {
          name: inner.id.name,
          kind: "function",
          line: lineOf(inner.id.start),
          isExported: exported,
          used: false,
          node: inner.id,
        });
      } else if (inner.type === "ClassDeclaration" && inner.id) {
        addDecl(scope, {
          name: inner.id.name,
          kind: "class",
          line: lineOf(inner.id.start),
          isExported: exported,
          used: false,
          node: inner.id,
        });
      } else if (inner.type === "VariableDeclaration" && isLexicalVariableKind(inner.kind)) {
        for (const d of inner.declarations || []) {
          const ids = [];
          collectPatternIdentifiers(d.id, ids);
          for (const id of ids) {
            addDecl(scope, {
              name: id.name,
              kind: inner.kind,
              line: lineOf(id.start),
              isExported: exported,
              isRestSibling: Boolean(id.isRestSibling),
              used: false,
              node: id,
            });
          }
        }
      }
    }
  };

  // 递归预收集本 var 作用域内（不穿透函数和类静态块）的全部 var 声明
  const hoistVarsInVarScope = (node, scope) => {
    if (!node || typeof node !== "object" || typeof node.type !== "string") return;
    if (isFunctionLikeNode(node) || node.type === "StaticBlock") return;

    if (node.type === "CatchClause") {
      const catchScope = scope;
      const hasDestructuredParam = node.param && (node.param.type === "ObjectPattern" || node.param.type === "ArrayPattern");
      if (hasDestructuredParam) {
        const tempScope = createScope("catch-var-guard", catchScope);
        tempScope.varScope = catchScope.varScope;
        const ids = [];
        collectPatternIdentifiers(node.param, ids);
        for (const id of ids) tempScope.blockedVars.add(id.name);
        hoistVarsInVarScope(node.body, tempScope);
        return;
      }
      hoistVarsInVarScope(node.body, catchScope);
      return;
    }

    if (node.type === "ExportNamedDeclaration" && node.declaration?.type === "VariableDeclaration" && node.declaration.kind === "var") {
      for (const d of node.declaration.declarations || []) {
        const ids = [];
        collectPatternIdentifiers(d.id, ids);
        for (const id of ids) {
          addDecl(scope, {
            name: id.name,
            kind: "var",
            line: lineOf(id.start),
            isExported: true,
            isRestSibling: Boolean(id.isRestSibling),
            used: false,
            node: id,
          });
        }
      }
      return;
    }

    if (node.type === "VariableDeclaration" && node.kind === "var") {
      for (const d of node.declarations || []) {
        const ids = [];
        collectPatternIdentifiers(d.id, ids);
        for (const id of ids) {
          addDecl(scope, {
            name: id.name,
            kind: "var",
            line: lineOf(id.start),
            isExported: false,
            isRestSibling: Boolean(id.isRestSibling),
            used: false,
            node: id,
          });
        }
      }
      return;
    }

    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      const child = node[key];
      if (!child || typeof child !== "object") continue;
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item === "object" && typeof item.type === "string") {
            hoistVarsInVarScope(item, scope);
          }
        }
      } else if (typeof child.type === "string") {
        hoistVarsInVarScope(child, scope);
      }
    }
  };

  const resolveIdentifier = (idNode, scope, { insideTypeof = false } = {}) => {
    const name = idNode.name;
    for (let cur = scope; cur; cur = cur.parent) {
      const decl = cur.decls.get(name);
      if (decl) {
        decl.used = true;
        return;
      }
    }
    if (name === "arguments") {
      for (let cur = scope; cur; cur = cur.parent) {
        if (cur.kind === "function") return;
      }
    }
    if (insideTypeof || globals.has(name)) return;
    undeclared.push({ file, line: lineOf(idNode.start), name });
  };

  // 遍历解构模式中的表达式（默认值与计算属性键），不把绑定名本身当值引用
  const visitPatternExpressions = (pattern, scope) => {
    if (!pattern || typeof pattern !== "object") return;
    switch (pattern.type) {
      case "Identifier":
        return;
      case "RestElement":
        visitPatternExpressions(pattern.argument, scope);
        return;
      case "AssignmentPattern":
        visitPatternExpressions(pattern.left, scope);
        visitExpr(pattern.right, scope);
        return;
      case "ArrayPattern":
        for (const el of pattern.elements || []) {
          if (el) visitPatternExpressions(el, scope);
        }
        return;
      case "ObjectPattern":
        for (const prop of pattern.properties || []) {
          if (!prop) continue;
          if (prop.type === "RestElement") {
            visitPatternExpressions(prop.argument, scope);
          } else if (prop.type === "Property") {
            if (prop.computed) visitExpr(prop.key, scope);
            visitPatternExpressions(prop.value, scope);
          }
        }
        return;
      case "MemberExpression":
        // 解构赋值目标 `({ a: obj.prop } = src)`
        visitExpr(pattern, scope);
        return;
      default:
        return;
    }
  };

  // 遍历赋值左值（标识符本身仍是值引用；解构左值内叶子标识符是值引用，默认值是表达式）
  const visitAssignmentTarget = (target, scope) => {
    const node = unwrapParens(target);
    if (!node) return;
    switch (node.type) {
      case "Identifier":
        resolveIdentifier(node, scope);
        return;
      case "MemberExpression":
        visitExpr(node, scope);
        return;
      case "AssignmentPattern":
        visitAssignmentTarget(node.left, scope);
        visitExpr(node.right, scope);
        return;
      case "RestElement":
        visitAssignmentTarget(node.argument, scope);
        return;
      case "ArrayPattern":
        for (const el of node.elements || []) {
          if (el) visitAssignmentTarget(el, scope);
        }
        return;
      case "ObjectPattern":
        for (const prop of node.properties || []) {
          if (!prop) continue;
          if (prop.type === "RestElement") visitAssignmentTarget(prop.argument, scope);
          else if (prop.type === "Property") {
            if (prop.computed) visitExpr(prop.key, scope);
            visitAssignmentTarget(prop.value, scope);
          }
        }
        return;
      default:
        visitExpr(node, scope);
    }
  };

  const visitFunction = (fnNode, outerScope, { isMethod = false } = {}) => {
    let parentScope = outerScope;
    // 仅具名函数表达式（非方法）在其专属外层词法作用域内可见，允许函数体内部重声明同名局部绑定
    if (!isMethod && fnNode.type === "FunctionExpression" && fnNode.id) {
      const nameScope = registerScope("fn-expr", outerScope);
      addDecl(nameScope, {
        name: fnNode.id.name,
        kind: "fn-expr-name",
        line: lineOf(fnNode.id.start),
        isExported: false,
        used: true,
        node: fnNode.id,
      });
      parentScope = nameScope;
    }

    // 参数作用域与函数体作用域分离：确保参数默认值 `f(a = _x) { var _x = 1; }` 看到的是外层 `_x`，而非函数体提升的 `var _x`！
    const paramScope = registerScope("block", parentScope);
    const bodyScope = registerScope(fnNode.type === "ArrowFunctionExpression" ? "block" : "function", paramScope);
    if (fnNode.type === "ArrowFunctionExpression") {
      bodyScope.isVarScope = true;
      bodyScope.varScope = bodyScope;
    }

    const params = fnNode.params || [];
    for (const param of params) {
      const ids = [];
      collectPatternIdentifiers(param, ids);
      for (const id of ids) {
        const decl = {
          name: id.name,
          kind: "param",
          line: lineOf(id.start),
          isExported: false,
          isRestSibling: Boolean(id.isRestSibling),
          used: false,
          node: id,
        };
        addDecl(paramScope, decl);
        bodyScope.blockedVars.add(id.name);
      }
      visitPatternExpressions(param, paramScope);
    }

    if (fnNode.body) {
      if (fnNode.body.type === "BlockStatement") {
        hoistStatements(fnNode.body.body, bodyScope, { isModule: false, allowExport: false });
        hoistVarsInVarScope(fnNode.body, bodyScope);
        for (const stmt of fnNode.body.body || []) {
          visitStmt(stmt, bodyScope);
        }
      } else {
        visitExpr(fnNode.body, bodyScope);
      }
    }
  };

  const visitDecorators = (decorators, scope) => {
    for (const decorator of decorators || []) {
      if (decorator?.expression) visitExpr(decorator.expression, scope);
    }
  };

  const visitClass = (classNode, outerScope) => {
    visitDecorators(classNode.decorators, outerScope);
    if (classNode.superClass) visitExpr(classNode.superClass, outerScope);
    let bodyParentScope = outerScope;
    if (classNode.type === "ClassExpression" && classNode.id) {
      const nameScope = registerScope("class-expr", outerScope);
      addDecl(nameScope, {
        name: classNode.id.name,
        kind: "class-expr-name",
        line: lineOf(classNode.id.start),
        isExported: false,
        used: true,
        node: classNode.id,
      });
      bodyParentScope = nameScope;
    }
    for (const item of classNode.body?.body || []) {
      if (!item) continue;
      if (item.type === "StaticBlock") {
        const staticScope = registerScope("static-block", bodyParentScope);
        hoistStatements(item.body, staticScope);
        for (const stmt of item.body || []) hoistVarsInVarScope(stmt, staticScope);
        for (const stmt of item.body || []) visitStmt(stmt, staticScope);
      } else if (item.type === "MethodDefinition") {
        visitDecorators(item.decorators, bodyParentScope);
        if (item.computed) visitExpr(item.key, bodyParentScope);
        if (item.value && isFunctionLikeNode(item.value)) {
          visitFunction(item.value, bodyParentScope, { isMethod: true });
        }
      } else if (item.type === "PropertyDefinition" || item.type === "AccessorProperty") {
        visitDecorators(item.decorators, bodyParentScope);
        if (item.computed) visitExpr(item.key, bodyParentScope);
        if (item.value) visitExpr(item.value, bodyParentScope);
      }
    }
  };

  const visitObjectExpression = (objNode, scope) => {
    const seenKeys = new Map();
    for (const prop of objNode.properties || []) {
      if (!prop) continue;
      if (prop.type === "SpreadElement") {
        visitExpr(prop.argument, scope);
        continue;
      }
      if (prop.type === "Property") {
        const staticKey = getPropertyKeyName(prop.key, prop.computed, true);
        if (staticKey !== null) {
          const prev = seenKeys.get(staticKey);
          const propKind = prop.kind || "init";
          if (!prev) {
            seenKeys.set(staticKey, new Set([propKind]));
          } else {
            const conflicts = propKind === "init" ? true : prev.has("init") || prev.has(propKind);
            if (conflicts) {
              duplicates.push({ file, line: lineOf(prop.key.start), name: staticKey });
            }
            prev.add(propKind);
          }
        }
        // 计算属性名在外层作用域求值（方法/存取器不得被其参数或函数体局部变量遮蔽）
        if (prop.computed) visitExpr(prop.key, scope);
        if ((prop.method || prop.kind === "get" || prop.kind === "set") && prop.value && isFunctionLikeNode(prop.value)) {
          visitFunction(prop.value, scope, { isMethod: true });
        } else {
          visitExpr(prop.value, scope);
        }
      }
    }
  };

  const visitExpr = (rawNode, scope) => {
    const node = unwrapParens(rawNode);
    if (!node || typeof node !== "object") return;
    switch (node.type) {
      case "Identifier":
        resolveIdentifier(node, scope);
        return;
      case "Literal":
      case "ThisExpression":
      case "Super":
      case "MetaProperty":
      case "PrivateIdentifier":
        return;
      case "TemplateLiteral":
        for (const expr of node.expressions || []) visitExpr(expr, scope);
        return;
      case "TaggedTemplateExpression":
        visitExpr(node.tag, scope);
        visitExpr(node.quasi, scope);
        return;
      case "ArrayExpression":
        for (const el of node.elements || []) {
          if (!el) continue;
          if (el.type === "SpreadElement") visitExpr(el.argument, scope);
          else visitExpr(el, scope);
        }
        return;
      case "ObjectExpression":
        visitObjectExpression(node, scope);
        return;
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        visitFunction(node, scope);
        return;
      case "ClassExpression":
        visitClass(node, scope);
        return;
      case "UnaryExpression":
        if (node.operator === "typeof") {
          const arg = unwrapParens(node.argument);
          if (arg?.type === "Identifier") {
            resolveIdentifier(arg, scope, { insideTypeof: true });
            return;
          }
        }
        visitExpr(node.argument, scope);
        return;
      case "UpdateExpression":
        visitAssignmentTarget(node.argument, scope);
        return;
      case "BinaryExpression":
      case "LogicalExpression":
        visitExpr(node.left, scope);
        visitExpr(node.right, scope);
        return;
      case "AssignmentExpression":
        visitAssignmentTarget(node.left, scope);
        visitExpr(node.right, scope);
        return;
      case "ConditionalExpression":
        visitExpr(node.test, scope);
        visitExpr(node.consequent, scope);
        visitExpr(node.alternate, scope);
        return;
      case "SequenceExpression":
        for (const expr of node.expressions || []) visitExpr(expr, scope);
        return;
      case "MemberExpression":
        visitExpr(node.object, scope);
        if (node.computed) visitExpr(node.property, scope);
        return;
      case "ChainExpression":
        visitExpr(node.expression, scope);
        return;
      case "CallExpression":
      case "NewExpression":
        visitExpr(node.callee, scope);
        for (const arg of node.arguments || []) {
          if (!arg) continue;
          if (arg.type === "SpreadElement") visitExpr(arg.argument, scope);
          else visitExpr(arg, scope);
        }
        return;
      case "AwaitExpression":
      case "YieldExpression":
        if (node.argument) visitExpr(node.argument, scope);
        return;
      case "ImportExpression":
        visitExpr(node.source, scope);
        if (node.options) visitExpr(node.options, scope);
        return;
      case "SpreadElement":
        visitExpr(node.argument, scope);
        return;
      default:
        return;
    }
  };

  const visitStmt = (stmt, scope) => {
    if (!stmt || typeof stmt !== "object") return;
    switch (stmt.type) {
      case "ImportDeclaration":
      case "EmptyStatement":
      case "DebuggerStatement":
      case "BreakStatement":
      case "ContinueStatement":
        return;
      case "ExpressionStatement":
        visitExpr(stmt.expression, scope);
        return;
      case "ReturnStatement":
      case "ThrowStatement":
        if (stmt.argument) visitExpr(stmt.argument, scope);
        return;
      case "BlockStatement": {
        const blockScope = registerScope("block", scope);
        hoistStatements(stmt.body, blockScope);
        for (const child of stmt.body || []) visitStmt(child, blockScope);
        return;
      }
      case "VariableDeclaration":
        for (const d of stmt.declarations || []) {
          visitPatternExpressions(d.id, scope);
          if (d.init) visitExpr(d.init, scope);
        }
        return;
      case "FunctionDeclaration":
        visitFunction(stmt, scope);
        return;
      case "ClassDeclaration":
        visitClass(stmt, scope);
        return;
      case "IfStatement":
        visitExpr(stmt.test, scope);
        visitStmt(stmt.consequent, scope);
        if (stmt.alternate) visitStmt(stmt.alternate, scope);
        return;
      case "WhileStatement":
      case "DoWhileStatement":
        visitExpr(stmt.test, scope);
        visitStmt(stmt.body, scope);
        return;
      case "WithStatement":
        visitExpr(stmt.object, scope);
        visitStmt(stmt.body, scope);
        return;
      case "LabeledStatement":
        visitStmt(stmt.body, scope);
        return;
      case "SwitchStatement": {
        visitExpr(stmt.discriminant, scope);
        const switchScope = registerScope("switch", scope);
        const caseStmts = [];
        for (const c of stmt.cases || []) {
          for (const s of c.consequent || []) caseStmts.push(s);
        }
        hoistStatements(caseStmts, switchScope);
        for (const c of stmt.cases || []) {
          if (c.test) visitExpr(c.test, switchScope);
          for (const s of c.consequent || []) visitStmt(s, switchScope);
        }
        return;
      }
      case "ForStatement": {
        const isLexicalInit = stmt.init?.type === "VariableDeclaration" && isLexicalVariableKind(stmt.init.kind);
        const loopScope = isLexicalInit ? registerScope("for", scope) : scope;
        if (stmt.init?.type === "VariableDeclaration") {
          if (isLexicalInit) {
            hoistStatements([stmt.init], loopScope);
          }
          visitStmt(stmt.init, loopScope);
        } else if (stmt.init) {
          visitExpr(stmt.init, loopScope);
        }
        if (stmt.test) visitExpr(stmt.test, loopScope);
        if (stmt.update) visitExpr(stmt.update, loopScope);
        visitStmt(stmt.body, loopScope);
        return;
      }
      case "ForInStatement":
      case "ForOfStatement": {
        const isLexical = stmt.left?.type === "VariableDeclaration" && isLexicalVariableKind(stmt.left.kind);
        const loopScope = isLexical ? registerScope("for", scope) : scope;
        if (isLexical) {
          hoistStatements([stmt.left], loopScope);
          visitStmt(stmt.left, loopScope);
        } else if (stmt.left?.type === "VariableDeclaration") {
          visitStmt(stmt.left, loopScope);
        } else {
          visitAssignmentTarget(stmt.left, loopScope);
        }
        visitExpr(stmt.right, loopScope);
        visitStmt(stmt.body, loopScope);
        return;
      }
      case "TryStatement": {
        visitStmt(stmt.block, scope);
        if (stmt.handler) {
          const catchScope = registerScope("catch", scope);
          if (stmt.handler.param) {
            const ids = [];
            collectPatternIdentifiers(stmt.handler.param, ids);
            for (const id of ids) {
              addDecl(catchScope, {
                name: id.name,
                kind: "catch",
                line: lineOf(id.start),
                isExported: false,
                used: true,
                node: id,
              });
            }
            visitPatternExpressions(stmt.handler.param, catchScope);
          }
          // catch 块与 catch 参数共享同一词法冲突检查，拦截 catch(e) { let e; / function e(){} / class e{} }
          hoistStatements(stmt.handler.body?.body || [], catchScope);
          for (const child of stmt.handler.body?.body || []) visitStmt(child, catchScope);
        }
        if (stmt.finalizer) visitStmt(stmt.finalizer, scope);
        return;
      }
      case "ExportNamedDeclaration":
        if (stmt.declaration) {
          visitStmt(stmt.declaration, scope);
        } else if (!stmt.source) {
          for (const spec of stmt.specifiers || []) {
            if (spec.local?.type === "Identifier") {
              resolveIdentifier(spec.local, scope);
            }
          }
        }
        return;
      case "ExportDefaultDeclaration":
        if (stmt.declaration) {
          if (stmt.declaration.type === "FunctionDeclaration" || stmt.declaration.type === "ClassDeclaration") {
            visitStmt(stmt.declaration, scope);
          } else {
            visitExpr(stmt.declaration, scope);
          }
        }
        return;
      case "ExportAllDeclaration":
        return;
      default:
        return;
    }
  };

  const moduleScope = registerScope("module", null);
  hoistStatements(program.body, moduleScope, { isModule: true, allowExport: true });
  hoistVarsInVarScope(program, moduleScope);
  for (const stmt of program.body || []) {
    visitStmt(stmt, moduleScope);
  }

  // 汇总未使用导入（支持整条多行 import 折叠报告与局部未使用导入报告，不豁免 `_` 前缀导入）
  const reportedImportDecls = new Set();
  for (const group of importGroups) {
    const deadDecls = group.decls.filter(d => !d.used);
    if (deadDecls.length === 0) continue;
    if (deadDecls.length === group.decls.length && group.decls.length > 1) {
      const collapsed = sourceText.slice(group.stmt.start, group.stmt.end).replace(/\s+/g, " ").trim();
      unused.push({ file, line: group.line, name: collapsed });
    } else {
      for (const decl of deadDecls) {
        unused.push({ file, line: decl.line, name: decl.name });
      }
    }
    for (const d of group.decls) reportedImportDecls.add(d);
  }

  // 汇总未使用的非导入局部绑定与形参（放行导出绑定与非导入 `_` 前缀忽略写法）
  for (const scope of allScopes) {
    for (const decl of scope.allDecls) {
      if (decl.used || decl.isExported || decl.isRestSibling || reportedImportDecls.has(decl)) continue;
      if (
        decl.kind === "import" ||
        decl.kind === "catch" ||
        decl.kind === "fn-expr-name" ||
        decl.kind === "class-expr-name" ||
        decl.kind === "using" ||
        decl.kind === "await using"
      )
        continue;
      if (decl.name.startsWith("_")) continue;
      unused.push({ file, line: decl.line, name: decl.name });
    }
  }

  return { undeclared, duplicates, redeclared, unused };
}

/**
 * 返回 { undeclared, duplicates, redeclared, unused }，单次解析同时完成四项静态检查。
 */
export function analyzeHarnessModules(runtime, sources) {
  const globals = libraryGlobals(runtime);
  const undeclared = [];
  const duplicates = [];
  const redeclared = [];
  const unused = [];
  for (const [rawFile, source] of sources) {
    const file = rawFile.replaceAll("\\", "/");
    const res = analyzeSingleFile(runtime, file, String(source ?? ""), globals);
    for (const item of res.undeclared) undeclared.push(item);
    for (const item of res.duplicates) duplicates.push(item);
    for (const item of res.redeclared) redeclared.push(item);
    for (const item of res.unused) unused.push(item);
  }
  return { undeclared, duplicates, redeclared, unused };
}

/**
 * 返回 [{ file, line, name }]：在 sources（文件名 → 源码）里使用了未声明、未导入、也不是已知全局的名字。
 * `typeof 名字` 的写法在运行时不会抛错，不计入。
 */
export function findUndeclaredNames(runtime, sources) {
  return analyzeHarnessModules(runtime, sources).undeclared;
}

export function findDuplicateObjectKeys(runtime, sources) {
  return analyzeHarnessModules(runtime, sources).duplicates;
}

export function findRedeclaredNames(runtime, sources) {
  return analyzeHarnessModules(runtime, sources).redeclared;
}

export function findUnusedNames(runtime, sources) {
  return analyzeHarnessModules(runtime, sources).unused;
}
