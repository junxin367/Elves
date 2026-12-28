---
name: semantic-duplicate-scan-evaluation
description: 跨文件同职责重复扫描工具选型依据（淘汰 similarity-rs/ts 与 Qlty）、slopo 数据库复扫技巧及去重合并的价值判断原则
metadata:
  node_type: memory
  type: reference
---

工具链日常命令、唯一实现归属表与 `ast-grep` 锁定门禁已收编入 `docs/agent-rules/duplicate-code.md`。后续评估工具或编写去重合并方案时保留以下实证结论与取舍原则：

### 1. 工具横向评估结论（勿再引入已淘汰方案）

- **淘汰 `similarity-rs`（0.5.0）**：仅比较单文件内部，未实现跨文件比较，抓不到三后端平行重复。
- **淘汰 `similarity-ts`（0.5.0）**：大工厂/DOM 构造函数误报极多，且默认尺寸惩罚会漏掉 15 行级辅助函数。
- **淘汰 `Qlty CLI`（`qlty smells`）**：基于刚性 AST 结构哈希，多一条语句或花括号写法不同即漏报（25 组真实重复仅命中 2～9 组且半数误报），且默认开启向 Segment/Sentry 上报的遥测（须 `QLTY_TELEMETRY=off`）。
- **现行组合**：`jscpd`（逐字复制门禁）+ `slopo`（本地 `llama-server` + `jina-embeddings-v2-base-code` GGUF 语法块向量聚类，25 组命中 20 组）+ `code-maat`（按共同修改率排优先级）+ `ast-grep`（合并后防回流门禁）。

### 2. `slopo` 实操与干净副本复扫技巧

- **不读 `.gitignore`**：配置必须排除 `.*/`（防扫进 `.worktrees` 等副本），且经 `scripts/dup-tools.mjs` 固定在仓库根执行；脚本内禁出现裸 `child_process`（统一走 `scripts/hidden-process.mjs`）。
- **增量复扫与防损毁**：簇哈希仅由（相对路径, 正文哈希）决定，与行号无关；将 `.dev-tools/slopo/slopo.db` 复制进 `git archive` 干净副本并设 `ELVES_DEV_TOOLS_DIR` 指向主仓 `.dev-tools` 即可秒级增量复扫。Windows 进程写库期间切勿从 WSL 侧直接复制数据库文件；`analyze`/`review` 会覆盖 `temp/slopo-report/`，只读查看用 `agent-analyze`/`agent-review`（需先 `index`）。

### 3. 去重合并取舍原则（2026-12-14 用户纠偏）

- **按价值判断而非硬行数门槛**：满足①守着跨调用方一致性规则、②多处副本经常共同修改、③可直接改用标准库或项目已有依赖之一即值得合并；行数仅作排序与汇报参考，不设“≤9 行一刀切”或“单包净行数 ≤0”硬门槛。
- **严控测试与规则膨胀**：优先调用标准库与现有依赖（新增直接依赖须先问用户）；小簇候选交未参与执行的另一 AI 盲审后由用户确认；合并过程中的等价验证测试跑通即删、不入库，长期单测只留多分支边界，锁定规则优先追加到既有规则文件。

相关：[[prefer-existing-tools-only-provide-rules]]、[Agent 工作流适配](../../docs/agent-rules/agent-workflow-profile.md)
