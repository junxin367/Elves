# 重复实现防控规则（ARCH-R32）

适用范围：新增、修改或评审 `crates/`、`apps/*/src-tauri/src`、`assets/harness`（不含 `vendor/`、`management/`）的生产代码；新增函数、组件、样式块或后端能力；登记、盘点、合并重复实现。纯文档、测试夹具不适用。

**唯一判定规则：同一职责在仓库里只有一份实现。** 第二份实现（含复制后改名、改参数名、小改几行）一律算重复。处理只有三种：复用已有实现；给已有实现加参数后复用；两份行为确实不同时，停下问用户（见第 7 节）。

## 1. 动手前（必做）

1. **先搜再写。** 新增函数、组件或一组 CSS 类之前，用 `rg` 在 `crates/`、`assets/harness` 搜职责关键词（业务词、字符串字面量、CSS 类名），并核对第 3 节归属表。命中同职责实现就复用。
2. **三后端能力先看另外两个后端。** 会话队列、会话存储、额度、删除、发现、命名、命令分发：在 Claude、Antigravity（AGY）、Codex 任一处新增或修改前，先查另外两处有没有同职责函数。有就抽到共享模块，后端只传差异参数；不得复制另一个后端的函数再改名。
3. **前端第二处相同结构就抽组件。** 同一组 DOM 结构或 class 组合出现第二次，抽成 `assets/harness/ui/` 下的组件或所属功能的共用函数；不得手写 `ui-button`、`ui-skel`、对话框骨架等已有组件的 class 串。
4. **通用小工具不另写。** `now_ms`、`sha256_hex`、`isPlainObject`、`pad2` 等见归属表，直接导入。

## 2. 工具分工

| 工具（固定版本） | 职责 | 性质 | 何时用 |
| --- | --- | --- | --- |
| jscpd 4.3.0 | 逐字复制与改名复制，四范围重复行数只降不升 | 硬门禁 | 每次提交前、CI：`node scripts/check-arch-ratchets.mjs` |
| ast-grep 0.51.4 | 锁定已合并的共用函数，禁止在原位置重新定义 | 硬门禁：命中数必须为 0，规则单测必须通过 | 同上；单独检查：`npm --prefix apps/elves-management run dup:lock` |
| slopo 0.9.1 | 发现“同职责各写一套”，含前端没抽成组件；盘点存量，审查新改动 | 报告，不做硬门禁（向量相似度会随语料波动） | 第 4 节 |
| code-maat 1.0.4 | 按共同修改比例排合并先后 | 排序参考 | 开始一批合并前 |

jscpd 查不到改名与重构后的重复，所以“jscpd 通过”不能证明没有重复；slopo 与 ast-grep 分别补发现和防回退。

## 3. 唯一实现归属表（已合并，由 ast-grep 锁定）

重新定义下表函数，`ast-grep` 规则会让 `node scripts/check-arch-ratchets.mjs` 失败。

| 职责 | 唯一实现位置 |
| --- | --- |
| 当前 Unix 毫秒、SHA-256 十六进制 | `crates/elves-core/src/lib.rs`：`now_ms`、`now_ms_i64`、`sha256_hex`（两份 `build.rs` 在构建脚本阶段不能依赖 elves-core，保留各自的 `sha256_hex`） |
| MCP 与 Skills 的后端存储、HTTP、传输 | `crates/elves-harness/src/extension_store.rs` 与 `extension_store/{http,transport}.rs`：`backend_rank`、`claude_config_dir_override`、`parse_expected_instance_revisions` |
| 三后端“存在可见排队”判定、空队列快照 | `recent_priority.rs::has_active_visible_queue`；`queue_input.rs::empty_queue_snapshot` |
| 删除回执：已完成的永久删除判定与恢复 | `session_deletion.rs`：`is_permanently_deleted_completed_receipt`、`recover_receipt` |
| 会话存储元数据构建、对账、批量提交、写前补偿与惰性导出 | `crates/elves-harness/src/session_store_bridge.rs`：`build_session_store_meta`、`build_session_store_payload`、`conversation_meta_mirror_changed`、`build_pre_write_rollback_plans`、`commit_batch_sync_counted`、`for_each_backend_recovery_snapshot`、`reconcile_backend_from_session_store`、`open_backend_startup_context`、`export_session_store_snapshot_with_legacy`、`is_exportable_session_id` |
| 历史会话已知运行环境实例回填 | `crates/elves-harness/src/instances.rs`：`append_known_backend_instances` |
| MCP 与 Skills 设置页外壳 | `assets/harness/features/settings/extension-settings-shell.js`：热缓存、作用域键、共享读取、可取消等待、同步结果文案、环境分组图标 |
| MCP 与 Skills 弹窗字段 | `assets/harness/features/settings/extension-modals-common.js`：字段槽、动态错误、保留字错误、输入绑定、焦点返回 |
| 动效判定与等待 | `assets/harness/ui/motion.js`：`nowMs`、`canAnimateMotion`、`prefersReducedMotion`、`waitForMotionEnd` |
| UI 组件 DOM 辅助 | `assets/harness/ui/dom.js`：`element`、`mergeClassList`、`normalizeSize`、`setAttr`（`createNode` 已删除，用 `element`） |
| 弹出层坐标与键盘右键判定 | `assets/harness/ui/popup.js`：`hasFiniteContextPoint`、`isKeyboardContextMenuEvent`（`isKeyboardContextMenu` 已删除） |
| 格式化与类型判断 | `assets/harness/format.js`：`isPlainObject`、`pad2`、`finiteTime`、`nonempty`、`duration` |
| 会话状态类型 | `assets/harness/session-status.js`：`statusTypeOf`、`isActiveStatusType` |
| 其他已合并函数 | `core/object-capabilities.js::utf8ByteLength`；`core/action-guards.js::normalizeBackend`；`features/conversation/windowed-transcript.js::textFromParts` |

未用函数名锁定、但同样先复用的共享模块：`crates/elves-harness/src/session_command_guard.rs`（Antigravity 与 Claude 的写命令前导门控、锁序、外部占用探测）、`crates/elves-harness/src/turn_list.rs`（Claude 与 Antigravity 共用的 `TurnList<P>` 轮次 COW/LRU 容器与 `SqliteTurnLoader`）、`open_in.rs`（终端打开与释放校验）、`conversation_naming.rs`（命名上下文）。存量重复由首次全量盘点登记，不在本文件维护。

## 4. 日常命令与时机

先运行 `node scripts/dup-tools.mjs status` 确认工具已装；缺失时运行 `node scripts/dup-tools.mjs install`（下载约 240 MB，Python 依赖按哈希锁安装；全部校验固定的 SHA-256，落在已被忽略的 `.dev-tools/`，共约 630 MB，其中 `uv-cache` 约 335 MB 可删除）。前提：Windows 宿主机的 Node、`uv` 或 Python 3.12～3.14、Java 8 以上（code-maat）、git。

| 场景 | 命令 | 说明 |
| --- | --- | --- |
| 提交前 | `node scripts/check-arch-ratchets.mjs` | 含 jscpd 四范围与 ast-grep 锁定规则 |
| 只查锁定规则 | `npm --prefix apps/elves-management run dup:lock` | 秒级 |
| 新增了函数或组件，要确认没有同职责实现 | `node scripts/dup-tools.mjs slopo agent-review --config-version=1` | 自动启动本机向量服务；只对改动单元算向量；可加 `--base=<提交>` |
| 排合并先后 | `node scripts/dup-tools.mjs cochange --cross-backend` | 约 10 秒；输出 `temp/dup-tools/`，用完删除 |
| 首次全量盘点 | 只有用户在当前对话明确要求才运行，三步都经同一入口：`node scripts/dup-tools.mjs slopo index`（建库约 30 秒）、`… slopo embed`、`… slopo analyze` | 约 2.4 万个单元，每秒 3～4 个，约 1.5～2 小时，默认 8 线程低优先级，期间会拖慢同机其他测试；可用 `--threads N` 调整，中断后重跑 `embed` 从断点继续 |
| 分簇判定 | `node scripts/dup-tools.mjs slopo agent-analyze --config-version=1`（加 `--single --cluster=<哈希>` 看单个簇） | 需先完成全量向量 |

- 索引库不存在（报 `No data in database`）或未向量化单元超过 1000（首次全量盘点完成前）时，`agent-review`、`agent-analyze` 都会拒绝运行：告知用户需要先做首次全量盘点，不要改用人工逐个比对。
- 工作区混有其他会话未提交的改动时，`agent-review` 会把它们也当作“本次改动”；报告里出现不是自己写的文件时，在汇报里标明。
- 本机向量服务由 `slopo` 命令自动启停；`--keep-server` 会让服务继续占用 CPU，用完必须 `node scripts/dup-tools.mjs server stop`。
- 工具目录可用环境变量 `ELVES_DEV_TOOLS_DIR` 指向其他位置（只共享二进制，索引库仍在仓库根的 `.dev-tools/slopo/`）。

## 5. 处理发现的重复

对 slopo 报告里的每个簇只看报告给出的行范围，按下表处理；拿不准就保留，不登记忽略。

| 判定 | 动作 |
| --- | --- |
| 真重复，且在本次需求范围内 | 合并成一份，同一提交新增锁定规则（第 6 节） |
| 真重复，但超出本次需求 | 不顺手重构；在汇报里列出位置，由用户决定是否登记台账与排期 |
| 两份行为不同 | 停下问用户，附逐条差异（见第 7 节） |
| 明显不是重复：碰巧相似、一两行的小片段、测试夹具、各自独立的数据结构 | 把簇哈希与一句理由追加到 `scripts/dup-tools/slopo.ignore.txt`，格式 `哈希 # 理由` |

## 6. 新增锁定规则

每完成一组合并，**同一提交**内完成：

1. 在 `scripts/dup-tools/ast-grep/rules/js-shared-helpers.yml` 或 `rust-shared-helpers.yml` 把函数名加入对应的 `regex`，唯一实现文件加入 `ignores`；
2. 在 `scripts/dup-tools/ast-grep/rule-tests/` 对应文件补一条 `invalid` 用例（必要时补 `valid`）；
3. 在本文件第 3 节追加一行；
4. 运行 `npm --prefix apps/elves-management run dup:lock` 与 `node scripts/check-arch-ratchets.mjs`，结果写进汇报。

锁定规则命中时：改为导入唯一实现；需要不同行为就给唯一实现加参数。规则只增不减，删除规则或扩大 `ignores` 须用户同意。

## 7. 停下询问用户

| 情况 | 动作 |
| --- | --- |
| 两份实现行为不同（一份修了缺陷另一份没修，文案、校验、错误码不同） | 附差异表，等用户决定以哪份为准；不得静默选一份 |
| 需要首次全量盘点或长时间占满 CPU | 说明耗时与影响，等用户明确要求 |
| 要调整 slopo 阈值、`source_dir_exclude`、`ignores`，或批量写入忽略清单 | 说明依据，等用户同意 |
| 要改用外部向量接口（Jina、Voyage 等） | 不做：代码会发给第三方，未经用户明确同意不得发送；`dup-tools.test.mjs` 会校验配置只指向 `127.0.0.1` |
| 要升级固定版本（`scripts/dup-tools.mjs` 的 `PINNED`、`slopo-requirements.txt`、ast-grep、jscpd） | 先说明来源摘要与改动，再同步更新本文件与单测 |

## 8. 已知局限

- slopo 不支持 `.mjs`，`scripts/` 不在盘点范围；`apps/elves-management/src` 的 TS/TSX 暂未纳入；Rust 文件里内联的 `#[cfg(test)]` 模块无法按语法排除，分析时逐簇判断。
- 默认阈值（相似度 0.93、重排 0.95）在 2026-12-13 对 25 组已确认重复命中 20 组；漏掉 `pause`（0.896）、`has_active_queue`（0.925）等较小或改动较多的函数。小函数仍靠第 1 节的搜索与阅读发现。
- 全量 `analyze` 的耗时与内存尚未在本仓库实测，首次运行时记录并更新本节。
- slopo 是 AGPL-3.0 开发工具：只在本机运行，不随产品分发，不把它的代码复制进仓库；仓库只放配置、哈希锁和粘合脚本 `scripts/dup-tools.mjs`（唯一自写部分：下载校验、向量服务启停、共同修改筛选，不含任何相似度算法）。

## 9. 汇报格式

涉及新增函数、组件或合并重复实现的任务，汇报里加这一段：

```text
重复检查：
- 搜索：<关键词与命中的已有实现 | 无同职责实现>
- 复用或抽取：<复用的共享函数 | 新增的共享模块与位置 | 无>
- 锁定规则：<新增的规则与用例 | 本次无需新增>
- 命令：node scripts/check-arch-ratchets.mjs → <结果>；slopo agent-review → <结果 | 未运行（原因）>
```
