# Elves 冗余代码审计台账

## 预计删除行数

**P5 清理实施（224，2026-12-15）**：已落实 203–212 裁决的可删部分。相对 `ca1b8250b`，19 个测试或夹具文件**删 285、增 19、实际净减 266 行**，不含台账。删除 1 条重复用例，新增 0 条，产品代码和依赖无变化。原估算 251 行已包含在本次清理中，**这批已确认范围待删 0 行**。详见 [224 实施与验收](#224p5-测试清理实施与验收)。

**P5 测试复核快照（203–223，2026-12-15）**：`ca1b8250b` 下，19 个测试或夹具文件预计净减 **251 行**，其中本轮新发现 **238 行**，与 010、013、014、091、104 重合 **13 行**。整条用例只减少 **1 条**，没有整文件、整目录退出。以下为实施前估算，详见 [203–223 逐项裁决](#逐项裁决)。

| 分组 | 项数 | 预计净减 | 范围 |
| --- | ---: | ---: | --- |
| 确认删除 | 5 | 221 | 203、204 两组失效 Mock 189 行，205 重复表头测试和专用导入 22 行，207、209 无消费者的准备和导入 10 行 |
| 部分删除 | 5 | 30 | 206 旧命名通知链 17 行；208、210 仅旧实现缺席 9 行；211、212 重复断言 4 行 |
| 驳回删除 | 10 | 0 | 213–222，构造出只被拟删检查发现的行为差异，或验证两条路径不可互替 |
| 证据不足 | 1 | 0 | 223，图片缩放仍有动态导入，保留 |
| 去重合计 | 21 | **251** | 归档副本 `git diff --no-index --stat` 为删 267、增 16；16 行是删掉同行词元后的剩余内容，无新增接替逻辑 |

原版前端 **1,854/1,854**，最终候选版 **1,853/1,853**，逐名只少 Skills 表头纯规则用例。可减少的主要是测试准备，不是大批有效场景。历史交集为 `010:4 + 013:2 + 014:1 + 091:4 + 104:2 = 13`，104 仅计 CSS 两行，不含其原列的 DOM 检查。不得将本表直接加到前几轮估算。

**测试维护实施（202，2026-12-15）**：落实 186–188、190–192。相对 `59909c95b`，不含台账共 8 个测试和夹具文件，**删 64、增 65、净增 1 行**，产品和依赖 0 行。修改 8 个现有测试场景，无新增、删除测试或测试文件，不计作纯删除收益。

**Mock 与断言复核（190–201，2026-12-15）**：基于 `59909c95b`，12 项裁决中，**6 项在已测范围内漏报、3 项局部漏报但其他用例能拦截、3 项驳回**。其中只有 190 对故障版运行了完整前端清单。建议整删 **0 条**，预计纯删除 **0 行**，产品与正式测试增删均为 0。测试应保留原职责并校正验证方式，不重复计入 185–189。

**测试维护性复核（185–189，2026-12-15）**：基于 `59909c95b`，复现 2 类业务回归漏报、1 类清理异常漏报、1 类环境误报，另列 1 项既有时序风险。本轮建议整删用例 **0 条**，计入预计冗余删除 **0 行**；审计时产品和正式测试增删均为 0。后续实施范围见 202。

**测试维护 P2 实施（184，2026-12-15）**：相对 `965cc4953`，不含台账共 4 个文件，**删 102、增 220、净增 118 行**。测试源码净增 51 行，开发依赖声明和锁文件净增 67 行，产品代码 0 行。原有测试行为没有取消，不把替换的 102 行计作废弃代码清理收益。

| 编号 | 按改动分摊，含对应测试依赖 | 删除 | 新增 | 净变化 |
| --- | --- | ---: | ---: | ---: |
| 184.1 | Playwright 试点已撤回 | 0 | 0 | 0 |
| 184.2 | ACP 错误矩阵：测试源码净减 45，`rstest` 声明和锁文件增 34 | 102 | 91 | -11 |
| 184.3 | 历史错误重放：测试源码增 36，`proptest` 声明和锁文件增 33 | 0 | 69 | +69 |
| 184.4 | 官方 CLI 脱敏响应回放，复用原有进程夹具 | 0 | 60 | +60 |

**测试维护 P1 实施（181–183，2026-12-15）**：相对 `3ac64404d`，35 个文件 **删 4,358、增 4,753、净增 395 行**（不含台账）。其中测试与夹具净增 330 行，CI 和 Gradle 净增 65 行，产品代码 0 行。移位、缩进和场景拆分均计入 Git 增删量，不把 4,358 行记作废弃代码删除收益。

| 编号 | 按文件去重 | 文件 | 删除 | 新增 | 净变化 |
| --- | --- | ---: | ---: | ---: | ---: |
| 181 | Main、PR、可复用 JVM 工作流及 Gradle 测试任务 | 4 | 0 | 65 | +65 |
| 181 | Claude 历史、进程和连接测试 | 1 | 29 | 29 | 0 |
| 182 | 共享节点、媒体夹具及分片外的挂载修正 | 7 | 17 | 20 | +3 |
| 182 | 现有 Chromium 测试中的日期选择器 | 1 | 0 | 195 | +195 |
| 182–183 | 20 个状态分片中的 19 个改动文件，含撤下的手写日期场景 | 19 | 3,942 | 4,096 | +154 |
| 183 | 输入区矩阵、隔离运行器、流式审批就绪条件 | 3 | 370 | 348 | -22 |
| 合计 | 不含台账与临时验证材料 | 35 | 4,358 | 4,753 | +395 |

**测试维护 P0 实施（178–180，2026-12-15）**：相对 `aab2f9e40` 加上已接入的 170、172 前端改动，19 个文件 **删 310、增 589、净增 279 行**（不含台账）。本轮解决测试漏报和误报，不以缩减总量为目标。下表按文件归属去重，同一文件中的 179、180 不拆算。

| 编号 | 实际改动 | 文件 | 删除 | 新增 | 净变化 |
| --- | --- | ---: | ---: | ---: | ---: |
| 178 | Harness 模块替身及状态场景 | 8 | 27 | 46 | +19 |
| 179–180 | 管理器真实浏览器用例、运行夹具，撤掉手拼页面 | 2 | 120 | 369 | +249 |
| 180 | 撤掉源码断言、过期测试和共享样式直读豁免 | 6 | 160 | 26 | -134 |
| 180 | 管理器整页缺省态样式 | 1 | 3 | 7 | +4 |
| 179–180 | 开发依赖清单和锁文件 | 2 | 0 | 141 | +141 |
| **合计** | **测试及配套工具净增 134，产品样式净增 4，依赖记录净增 141** | **19** | **310** | **589** | **+279** |

其中 13 行是 135 已估算的 `PrimaryRouteControls` 旧测试，已在 180 移除。135 原估 1,301 行中只剩 1,288 行产品侧候选，未在本轮执行；保留下方各轮的历史基线，不重复相加。

**测试底层逻辑实际接入（170–172，2026-12-15）**：以 `aab2f9e40` 为基线，5 个测试辅助源码文件 **删 493、增 219、净减 274 行**，清单及锁文件净增 26 行，**合计净减 248 行**（不含台账）。自维护判断点 **478 → 422，减少 56 个（11.7%）**；函数及回调 **277 → 264**，直接断言调用 **104 → 104**。只替换 CSS 语法解析、两处 HTTP 模拟上游和 WebSocket 测试服务端，不改产品实现。详见下文「170–172 实际接入」。

**测试底层逻辑替换评估（167–177，2026-12-15）**：以下为同一基线的早期隔离试验，不是实际改动量。此类逻辑仍有职责，必须由库和适配代码接替，不按死代码计入 001–166，试验值也不再与实际接入相加。

| 隔离试验范围（各行是独立口径，不相加） | 源码删除 | 适配新增 | 源码净减 | 清单及锁文件净增 | 入库净减 | 自维护判断点减少 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 优先：171–172，HTTP 和 WebSocket 协议模拟 | 251 | 109 | 142 | 24 | **118** | 34 |
| 加上 170 的 CSS 语法解析 | 452 | 198 | **254** | 26 | **228** | **53** |
| 再计 168 的两个 DOM 试点（不建议为此单独引库） | 827 | 257 | 570 | 394 | 176 | 111 |
| 另含 167、169 的静态门禁及预加载工具（仅技术试算） | 1,434 | 310 | 1,124 | 394 | 730 | 214 |

试验和实际接入的判断点、函数及断言均只统计各方案涉及的源码文件，不代表整个项目的复杂度或维护工时按比例下降。

**业务职责与残余依赖复核（141–166，2026-12-15）**：基线 `103fa975f`。按仓内交付范围，在 Windows 归档副本验证了 22 个可整删或收窄的范围。**本轮独立净减 1,911 行**；若同时实施旧项 138，另可撤 2 行依赖声明，**本轮增量净减 1,913 行**。旧项 138 的 26 行本体不重复计数。主工作区实际删除产品和测试代码 **0 行**。

| 裁决 | 项数 | 产品代码及样式净减 | 测试、夹具净减 | 清单、锁文件净减 | 预计净减 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 确认删除 | 8 | 1,069 | 326 | 0 | 1,395 |
| 部分删除，含 159 的前置条件 | 14 | 348 | 168 | 2 | 518 |
| 驳回删除 / 证据不足 | 3 / 1 | 0 | 0 | 0 | 0 |
| **合计** | **26** | **1,417** | **494** | **2** | **1,913** |

| 归属（含对应测试） | 涉及文件 | 删除 | 新增 | 预计净减 |
| --- | ---: | ---: | ---: | ---: |
| `crates/elves-core/` | 11 | 1,302 | 1 | 1,301 |
| `crates/elves-harness/` | 13 | 126 | 77 | 49 |
| `assets/harness/` | 10 | 365 | 12 | 353 |
| `scripts/` | 13 | 235 | 26 | 209 |
| 根 `Cargo.lock` | 1 | 1 | 0 | 1 |
| **去重合计** | **48** | **2,029** | **116** | **1,913** |

两张表是同一批差异，不能相加。正收益的 141–159 合计 1,936 行（含条件项 159），160 净减 0；165、166 解除旧依赖后，因保留有效断言、路径校验及正常格式化而分别**净增 11、12 行**，已扣回。只做本轮、不含 159 时是 46 个文件、删除 2,027 行、新增 116 行。数量不含本台账、资源版本或历史审计原估值，不代表全仓剩余上限。

**六项疑似僵尸模块复核（135–140，2026-12-15）**：以 `404aa9d56` 为基线，仅在 Windows 归档副本中试删。按当前仓内产品及测试范围，预计净减 **1,799 行**，其中确认删除 **1,445 行**、部分删除 **354 行**。主工作区产品和测试实际删除 **0 行**。这是六项的去重结果，覆盖旧项 001、088、113 的相关范围，不与前九轮或 P0–P2 相加。

| 编号 | 候选范围 | 裁决 | 产品及构建源码（含样式） | 测试及夹具 | 预计净减 |
| --- | --- | --- | ---: | ---: | ---: |
| 135 | 管理器旧远程访问页、表单镜像及专属依赖 | 确认删除 | 1,288 | 13 | 1,301 |
| 136 | 旧端口选择、锁守卫及测试包装，不含存活探测 | 部分删除 | 194 | 138 | 332 |
| 137 | 旧会话备份清理程序，不含任何备份文件 | 确认删除 | 100 | 0 | 100 |
| 138 | 旧 `projectless_workspace_root` 路径解析函数 | 确认删除 | 26 | 0 | 26 |
| 139 | Composer 添加菜单的离散参数推断及覆写 | 部分删除 | 20 | 2 | 22 |
| 140 | 桌面 `client_update_check` 专用桥，不含更新功能 | 确认删除 | 18 | 0 | 18 |
| **合计** | **20 个涉及文件，含 1 个只删同行词元的权限文件** | **4 项确认、2 项部分** | **1,646** | **153** | **1,799** |

口径为原文件与省略版的物理行数之差，包含随代码块移除的分隔空行；同行清理、文档换链和资源版本变更不计行。136 含两处测试调用去包装，三个真实监听器不减；若要求这条 Windows 测试的调用也完全不动，136 只计 307 行，六项合计 **1,774 行**。139 不计需要改接现有测试的两条分支。Rust 公共符号和桌面注入接口的仓外兼容边界见文末。

**P2（132–134，2026-12-15）**：原审计估算净减 23,000–30,000 行。相对 P1 工作树，非文档部分实际删除 **13,577** 行、新增 **2,115** 行，**净减 11,462 行**。8 个实机用例保留并迁出，不能将旧位置删掉的行数算成净收益。P1 与 P2 相对 P0 合计净减 **13,799 行**，不含文档及图纸。

| P2 用途 | 文件数 | 删除 | 新增 | 净减 |
| --- | ---: | ---: | ---: | ---: |
| 132 旧数据访问库及库内测试、清单 | 10 | 9,783 | 0 | 9,783 |
| 132 工作区、依赖、锁文件与存储边界注释 | 5 | 30 | 5 | 25 |
| 132 专属门禁、测试与旧排除项 | 4 | 114 | 1 | 113 |
| 133 前端 20 组用例 | 20 | 1,823 | 323 | 1,500 |
| 133 共享模拟与 DOM 夹具 | 8 | 361 | 317 | 44 |
| 134 手工验收迁出及原入口（含 6 个新文件） | 12 | 1,466 | 1,469 | -3 |
| **P2 合计，不含文档及图纸** | **59** | **13,577** | **2,115** | **11,462** |

**P1 测试与门禁清理（126–131，2026-12-15）**：原审计估算净减 15,800–21,600 行。以 P0 提交 `70de147e5` 为基线，工作树非文档部分实际删除 **3,173** 行、新增 **836** 行，**净减 2,337 行**。明细见第 126–131 项。原估算包含仍有效的场景，不作为删行配额。

| P1 用途 | 文件数 | 删除 | 新增 | 净减 |
| --- | ---: | ---: | ---: | ---: |
| Rust 测试与测试专用入口 | 18 | 2,402 | 455 | 1,947 |
| 前端及脚本测试（含迁入的扫描器用例） | 11 | 633 | 231 | 402 |
| 门禁脚本、配置与两份 CI 工作流 | 4 | 138 | 150 | -12 |
| **P1 合计，不含说明文档** | **33** | **3,173** | **836** | **2,337** |

**前九轮只读审计（001–125）**：当时裁决预计删除 **3,253 个物理行**，探测阶段未执行删除。其中源码、测试和工具脚本合计 **3,134 行**，另外 **119 行**为配置、锁文件、静态资源和文档。第九轮新增 **89 行**，均为 Android 原生源码。以下三表按当时基线保留，不是当前待删余额，也不与 iframe、P0、P1 或 P2 实施数字相加。

### 按用途

| 用途 | 第一轮 | 第二轮 | 主会话专项 | Claude 专项 | SQLite 专项 | Rust 新增 | 构建与资源专项 | 防回流测试专项 | Android 与宿主专项 | 旧项核减 | 去重合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 产品源码（含样式） | 1,279 | 1,046 | 30 | 10 | 5 | 288 | 0 | 0 | 89 | 0 | 2,747 |
| 测试、Mock 与夹具 | 122 | 161 | 27 | 36 | 6 | 18 | 4 | 16 | 0 | -37 | 353 |
| 开发与验收工具脚本 | 25 | 0 | 0 | 0 | 0 | 0 | 9 | 0 | 0 | 0 | 34 |
| 配置与锁文件 | 20 | 74 | 0 | 0 | 0 | 2 | 0 | 0 | 0 | 0 | 96 |
| 静态资源 | 0 | 13 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 13 |
| 文档 | 8 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 10 |
| **合计** | **1,454** | **1,296** | **57** | **46** | **11** | **308** | **13** | **16** | **89** | **-37** | **3,253** |

### 按所属模块

| 模块 | 第一轮 | 第二轮 | 主会话专项 | Claude 专项 | SQLite 专项 | Rust 新增 | 构建与资源专项 | 防回流测试专项 | Android 与宿主专项 | 旧项核减 | 去重合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 代理管理器及其关联引用 | 1,259 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1,259 |
| Core、协议类型与依赖清单 | 116 | 1,152 | 0 | 0 | 0 | 169 | 0 | 0 | 0 | -37 | 1,400 |
| Harness 服务、网页与 PWA | 43 | 21 | 57 | 46 | 11 | 139 | 4 | 14 | 0 | 0 | 335 |
| Windows 原生与安装集成 | 4 | 108 | 0 | 0 | 0 | 0 | 0 | 2 | 0 | 0 | 114 |
| Android 原生及资源 | 0 | 13 | 0 | 0 | 0 | 0 | 0 | 0 | 89 | 0 | 102 |
| 独立开发与验收工具 | 32 | 2 | 0 | 0 | 0 | 0 | 9 | 0 | 0 | 0 | 43 |
| **合计** | **1,454** | **1,296** | **57** | **46** | **11** | **308** | **13** | **16** | **89** | **-37** | **3,253** |

### 按裁决

| 裁决 | 第一轮 | 第二轮 | 主会话专项 | Claude 专项 | SQLite 专项 | Rust 新增 | 构建与资源专项 | 防回流测试专项 | Android 与宿主专项 | 旧项核减 | 去重合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 确认删除 | 92 | 782 | 34 | 40 | 1 | 75 | 5 | 2 | 82 | 0 | 1,113 |
| 部分删除中确认可删 | 1,362 | 514 | 23 | 6 | 10 | 233 | 8 | 14 | 7 | -37 | 2,140 |
| 驳回删除 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| 证据不足 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| **合计** | **1,454** | **1,296** | **57** | **46** | **11** | **308** | **13** | **16** | **89** | **-37** | **3,253** |

## 统计与维护口径

- 序号按审计轮次连续分配；同轮条目按预计删除物理行数降序展示，补证或裁决变化不改原序号。
- 路径及行号相对各轮固定 Git 快照。按文件及行号去重，完整移除的行才计入物理行数；同行删除词元、选择器或导入名称单列，不折算成整行。
- 按所属模块统计时，相关测试、配置和文档归发起删除的模块。源码、测试、工具脚本、配置、资源、文档在用途维度分开统计。
- 每项按 A 发现、B 独立反证、主会话复核裁决。命中静态搜索、历史名称、低频或未接 CI，都不是单独的删除依据。历史验收证据、用户数据和安全分支默认不随旁边的死代码删除。
- 本台账记录预计范围。未执行删除的项目不描述为已交付；未运行的删除后验收不描述为通过。不得为防止旧代码回流而新增长期无效测试。

## 第一轮

固定提交：`efa5582371a701a1317c08db800301504a1ea884`。对应 881 个跟踪源码文件、854,088 个物理行的盘点母集，历史文档工具另查。确认范围 22 个文件、1,454 行，不代表已经穷尽全库。

| 序号 | 目标与范围 | A 的发现 | B 的反证与保留边界 | 裁决 | 预计删除行数 | 实施后验收 |
| --- | --- | --- | --- | --- | ---: | --- |
| 001 | 旧代码 N1：`apps/elves-management/src/components/RemoteAccessScreen.tsx` 全文件 749 行、`PrimaryRouteControls.tsx` 全文件 249 行、`src/remote-access.css` 全文件 108 行、`src/styles.css:4`、`src/remote-access-types.ts:23–162`、`scripts/remote-access-primary-order.test.mjs:3,70,247–255`、`docs/remote-public-access.md:55` | 管理器只挂载现行三页，旧 React 页没有挂载点 | JS 构建不含旧组件；旧 CSS 仍入包，但现行管理页没有对应元素。保留类型前 21 行的设置默认值、归一化、Harness 实际远程会话页面与 API。旧组件名注释不另计物理行 | 部分删除 | 1,259 | 管理器 JS 内存对照逐字节相同；删除后保留三条实际公网入口测试 |
| 002 | 旧代码 C3：`crates/elves-core/src/relay_config/codex_builtin_catalog.rs:215–236,538–611`（首轮范围） | 旧导出链的运行时候选发现和排序测试不走生产入口 | schema 1 缓存仍由 `relay_config.rs:138` 读取并影响生成提示词。第六轮固定快照中，旧辅助函数已移除，发现测试已改调现行函数；仅 `:515–546,548–574` 的旧排序、筛选测试仍可删。与 070 同一条调用链，但物理行不重叠 | 部分删除 | 96（原估；复核保留 59） | 保留缓存读取、现行版本比较、现行运行时发现与缓存兼容测试 |
| 003 | 旧代码 T1：`docs/validation/remote-ui-20261018/button-sizing/serve-preview.mjs` 全文件及同目录 `README.md:35–41` | 可选 HTTP 服务只返回自包含对照页 | 深色、浅色及辅助边框三态下 32 个样本的内存渲染输入一致；保留 HTML、截图和测量，未做浏览器像素对照 | 确认删除 | 32 | 直接打开现有 HTML，切换主题和辅助边框 |
| 004 | 旧代码 H3：`crates/elves-harness/src/antigravity/local_store/occupancy.rs:714–731`，`wsl_session_occupancy_detailed` | 无豁免包装只转发空集合 | WSL 删除使用显式豁免检查，Windows 走独立探测；占用、未知时拒绝删除的逻辑不经该包装 | 确认删除 | 18 | Harness 编译，占用与未知状态保护用例通过 |
| 005 | 旧代码 C1：`crates/elves-core/Cargo.toml:15,17,19,21,23,31,34,41,48`，`Cargo.lock:1291,1293,1295,1297,1299,1307,1310,1317,1326` | Core 的 9 条直接依赖未使用 | Harness 仍声明相同版本和 feature；只删 Core 的 9 条声明和 9 条锁文件依赖边，不删包 | 确认删除 | 18 | 检查锁文件差异，运行全目标、全 feature 编译 |
| 006 | 旧代码 Q3：`scripts/conversation-pane.test.mjs:929–933`、`scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:2845` | 旧排队样式检查和豁免没有现行选择器 | 菜单有删除操作不能排除独立删除按钮同时出现，保留 `conversation-pane.test.mjs:2318` 的 DOM 断言 | 部分删除 | 6 | 现行排队菜单、单一删除入口和样式审计通过 |
| 007 | 旧代码 H1：`crates/elves-harness/src/turn_cache.rs:106–110`，`unwrap_turns_vec` | 无调用的轮次快照深拷贝 | 无 crate 内、测试或平台调用；缓存现行写入用 `wrap_turns` | 确认删除 | 5 | Harness 编译和轮次缓存测试 |
| 008 | 旧代码 H2：`crates/elves-harness/src/permissions.rs:64–68`，`config_lock` | 无调用的全局读写锁包装 | 现行调用走 `config_lock_for`；不能删除独占写锁 `config_write_lock` | 确认删除 | 5 | 同实例串行、不同实例隔离的测试通过 |
| 009 | 旧代码 N2：`apps/elves/src-tauri/src/updates.rs:425–428`，`check()` | 只为 `check_for` 填充编译版本的无调用包装 | 正式版通过 `desktop_updates::run_check` 调用 `check_for`，Debug 提前返回；未找到仓内消费者或 Rust SDK 发布入口 | 确认删除 | 4 | 编译正式版和 Debug 目标，不触发真实更新 |
| 010 | 旧代码 Q2：`scripts/conversation-pane-dom.test.mjs:1705–1706,1712–1713` | 探测并断言旧 `handleEscape` 内部属性缺席 | 现有测试实际按 Esc 校验只关菜单；主侧租约断言仍有效 | 确认删除 | 4 | 保留真实 Esc、浮层登记和租约断言 |
| 011 | 旧代码 C2：根 `Cargo.toml:34,52` | workspace 的 `futures-util`、`winresource` 模板无人继承 | 成员有效的 `futures-util` 独立声明不变；无 `winresource` 锁定包 | 确认删除 | 2 | Cargo 离线锁定解析图不变 |
| 012 | 旧代码 Q4：`scripts/conversation-pane.test.mjs:516–517` | 旧 `pane-composer.js` 不存在的重复检查 | `scripts/check-harness-assets.mjs:565` 已覆盖；保留现行布局、授权和响应头回归 | 确认删除 | 2 | 架构用例与 Harness 资源检查通过 |
| 013 | 旧代码 Q5：`scripts/harness-ui-state/13-context-menu-live-store.case.mjs:1937–1938` | 只断言旧 `data-workspace-side-panel` 选择器缺席 | 同文档面板、手机整页和只读权限都有现行断言，不经旧属性 | 确认删除 | 2 | 保留现行布局和跨端侧边会话用例 |
| 014 | 旧代码 Q1：`scripts/harness-ui-state/01-navigation-settings.case.mjs:2278` | 只断言旧命名失败条 CSS 类不存在 | 第 2110 行可以拦截设置页空状态下凭空渲染失败条；保留 DOM 断言及后台静默、手动失败提示测试 | 部分删除 | 1 | 运行现有设置页和命名失败行为用例 |
| 015 | 旧工具 T2：`scripts/check-test-source-reads.mjs`、运行时探针、专项测试及 `scripts/arch-ratchets.json:184–188`，共 881 行 | 未找到自动门禁入口 | 探针能发现动态拼路径的测试读盘，存在手工复核记录，未证明该门禁目的已退役 | 证据不足 | 0 | 保留；未接 CI 不是删除依据 |
| 016 | 旧工具 T3a：`docs/prompts/evals/claude-opus-blocked-2026-10-11/` 的在线运行及重放脚本 | 干净检出不含原始运行数据，不属产品或 CI | 有历史运行合同；重放需要本地留存数据且会重新发起上游请求。本轮未读取本地数据或联网运行 | 证据不足 | 0 | 保留已记录的实验入口，不把缺少跟踪输入当成无人使用 |
| 017 | 旧工具 T3b：`docs/prompts/evals/gpt-6-astra-2026-10-10/` 的分析和归档 | 看似一次性实验 | 入库 `raw-evidence.zip` 可提供历史输入，现有分析工具还能离线复核 | 驳回删除 | 0 | 保留归档和离线分析链 |
| 018 | 旧工具 T4：`scripts/harness-e2e-evidence.mjs:2320`，旧 `queue.edit_cancel` 校验 | 现行 runner 不再跑该案例 | 可按显式旧合同校验原位置、原输入和编辑锁；现行 `queue.edit_draft` 还复用观察器 | 驳回删除 | 0 | 保留旧合同校验和现行观察路径 |
| 019 | 旧代码 F1：`assets/harness/core/request-scheduler.js:477–490`，`resetRequestSchedulerForTests` | 仅测试调用 | 隔离共用模块的计时器、挂起读及计数器，现行调度用例依赖 | 驳回删除 | 0 | 保留现行调度隔离测试 |
| 020 | 旧代码 F2：`assets/harness/features/conversation/stream-pacer.js:474–480`，测试帧推进 | 仅测试和测试替身调用 | 当前流式收尾帧数用例依赖确定性帧推进 | 驳回删除 | 0 | 保留流式追赶与收尾覆盖 |
| 021 | 旧代码 F3：`assets/harness/core/state.js:359–362`，`resetCoreStateStore` | 无生产调用 | 现行测试同时验证 session 清空、连接标志和路由复位；仅重置底层 store 不等价 | 驳回删除 | 0 | 保留状态复位覆盖 |
| 022 | 旧代码 H4：`crates/elves-harness/src/instance_settings/catalog_visibility.rs:128–135`，`decorate_claude_model_visibility` | 生产直接调 `_for_mode`，旧包装只被测试调 | 按实例隐藏、默认可见与恢复显示仍是现行行为；直接删会导致现有测试失效 | 驳回删除 | 0 | 保留模型可见性覆盖，不新增替代测试 |

已执行：管理器内存构建对照、4 项现有公网入口测试、5 项设置和侧边会话相关测试、Harness 资源检查、相关 Rust crate 编译与依赖图检查。没有执行删除后的全平台安装或运行验收。

## 第二轮

固定提交：`eb0c7c1869c0c57bf1eb7acfd74284b1f0b7e4de`。范围为此前未深查的 Windows 与 Android 宿主入口、依赖闭包、状态协议、运行时与样式断链、构建交付入口。已裁决范围预计删除 1,296 行。

| 序号 | 目标与范围 | A 的发现 | B 的反证与保留边界 | 裁决 | 预计删除行数 | 实施后验收 |
| --- | --- | --- | --- | --- | ---: | --- |
| 023 | `crates/elves-core/src/app_paths.rs:1–450` 全文件，含 `resolve_codex_app_dir`、`codex_app_version`；`crates/elves-core/src/lib.rs:2` | 旧桌面 Codex App 的 Windows/MSIX、macOS 安装位置、版本与数据目录发现链。拆分 Elves 时旧 launcher 和路由调用随 `786770fb4` 退出 | 反查 Windows/macOS 条件、旧集成测试和公开导出，未发现现行调用或仓库承诺的 Rust SDK 发布入口。`codex_service.rs:676,716` 的原生 CLI 候选与版本探测、`entrypoint.rs:230` 的历史数据迁移不经该模块 | 确认删除 | 451 | 编译受支持产物，验证原生 CLI 启动及现有迁移用例；不动用户目录 |
| 024 | `crates/elves-core/src/cli_wrapper.rs:7–12,29–117,521–692`，`ensure_cli_wrapper`、C# 生成/编译/修复及专属路径；`crates/elves-core/tests/cli_wrapper.rs:1–2,4,6,8,10–34,79–157`；第 5 行只删无效导入名 | 旧 `ensure_cli_wrapper` 调 `install_cli_wrapper_to` 生成并编译 `.exe`，也能从旧 C# 保留 API 设置。未发现入口启动这条链 | 已存在 Wrapper 时确实有修复分支，但安装器 `--install-harness-upgrade` 在 `entrypoint.rs:145–167` 走的是 `storage_upgrade::install`，不调 Wrapper。保留源文件 `:119–520` 与候选解析测试 `:36–77`、目录/版本探测、设置字段和 `legacy_migration.rs:68,802` 的旧日志处理；不清理用户已有 Wrapper | 部分删除 | 376 | CLI 版本、路径选优、安装升级各走现有测试；不触发真实安装 |
| 025 | `crates/elves-core/src/proxy.rs:1–238` 全文件，含 `detect_system_proxy`、`has_proxy_environment` 与 `:187–238` 自测；`crates/elves-core/src/lib.rs:29` | 旧 Windows 注册表/macOS `scutil` 代理探测模块只剩导出和内部测试 | 当前 HTTP 经 `http_client.rs:63–85` 的客户端构造，回环显式直连、非回环代理仍有效；WebSocket 在 `gateway/upstream_ws.rs:1172` 有独立环境代理、`NO_PROXY` 和 CONNECT 路径，不经旧模块 | 确认删除 | 239 | 跑现有 HTTP 回环/非回环代理用例与 WebSocket 上游代理用例；分别检查平台编译 |
| 026 | `crates/elves-core/src/windows_integration.rs:50–53,155–235,1486–1508`，`ShortcutSpec`、`create_shortcut`、`desktop_dir`、`set_current_user_string_value` 及两项专属辅助；`:30–31,40,61` 只删废弃导入名 | Rust 快捷方式与注册表字符串写入入口不再由任何壳、安装/修复脚本或测试调用；下游辅助仅服务这些入口 | NSIS `Elves.nsi:1167–1171` 创建桌面/开始菜单快捷方式。保留 `env_conflicts.rs:164,178` 的注册表读删、`ComApartment`、`windows_integration.rs:1711` 用到的窗口常量及 `service.rs:467–484` 的安装关停令牌 | 部分删除 | 108 | Windows 编译、现有 3 项令牌验证/清理测试，安装快捷方式与环境冲突路径按原合同验收 |
| 027 | 根 `Cargo.toml:28`、`crates/elves-harness/Cargo.toml:18`、`Cargo.lock:1350` 及下列 7 个锁包段落 | `aes-gcm` 在固定树只有 workspace 模板和两个成员声明，没有源码或 feature 消费 | 单删 Harness 边仍由 Core 留住全部包；要与 005 中 Core 的声明和锁边同时删。对全 feature、MSVC 与未过滤平台的依赖图做删边可达性核算，确认仅下列 7 包成为孤儿，不能移除 `aes`、`cipher` 或 `subtle` | 确认删除 | 74 | 两条成员边同时删除后重新生成锁，核对差异仅是目标及孤儿闭包，再检查 workspace 全目标全 feature |
| 036 | `assets/harness/styles/features.css:421–428,492,1110,1112–1114,1118,1166–1167` 的旧外观入口、主题、环境与分组规则；`:1643`、`assets/harness/styles/tokens.css:142` 仅删旧按钮排除项 | 现行主题、导航、环境文案及分组已用另一套 DOM；桌面、网页/PWA、Android 从同一份资源生成 | 登录与普通设置的 `dialog.js:576,1192` 生成 `.appearance-nav-item`、`.appearance-mode-option`；`remote-settings.js:36,377` 是复数环境状态 ID，`instance-catalog.js:139–141` 仍有 `.appearance-environment-copy`。保留 `features.css:1115–1117,1123`、整条混合规则和其他例外 | 部分删除 | 16 | 内存省略后 1,701 条其余规则相同；实施后验收 PC 与窄屏的登录/普通设置及主题切换 |
| 028 | `apps/elves-android/app/src/main/res/drawable/browser_forward.xml:1–13` 全文件 | 旧浏览器前进图标已无资源使用者 | 检查 Android `R`、XML、别名、动态 `getIdentifier` 及 Gradle 变体均无引用。`BrowserActivity.java:2236` 的 `browser_arrow_right` 是地址提交图标，不删实际按钮或导航逻辑 | 确认删除 | 13 | 分别校验 Debug/Release 资源链接；确认地址提交与浏览器返回仍正常；未构建 APK |
| 029 | `crates/elves-core/src/http_client.rs:7–9,37–39,48–53`，`proxied_client`、`proxied_streaming_client`、`proxied_client_with_timeout` | 三个旧的无 URL 包装仅调用共享工厂，没有仓库消费者 | 保留实际使用的三个 `_for_url` 入口及共享缓存、SSE 禁 gzip、回环识别和代理绕过；公开导出只证明可被外部引用，未找到受支持的下游使用 | 部分删除 | 12 | 现有 8 项 HTTP 客户端用例和网关编译；储存的代理设置不动 |
| 030 | `assets/harness/features/appearance/dialog.js:121–124`，`installPwaCacheStateListener` 及注释 | `6fc1b698a` 移除 app 启动调用。安装函数只登记全局监听，未见其他入口 | 登录设置 `login.js:508–510` 和普通设置 `shell.js:728–729` 均经 `mountSettingsPage`；`dialog.js:563–564,793,1860` 负责监听、首次渲染、卸载。保留 `pwa.js:130` 的事件及 Android 状态处理 | 确认删除 | 4 | 设置与 PWA 缓存现有两项测试；原版与内存省略旧导出后均 2/2 通过 |
| 031 | `README.md:109`、`README_EN.md:109` 两行便携产物；两份 `:152` 只去掉便携副本词元 | `a5b16ed14` 移除生成和上传便携版，当前构建、更新与 Release 工作流只提供正常客户端构建或正式安装包 | 旧发布流程曾上传便携版，不能改写历史版本记录。当前快速开始不是历史发行索引；保留 `:153` 的增量客户端命令和 `release-fast` 说明 | 部分删除 | 2 | 中英文与 `build-windows-client.ps1:10–11`、`release-assets.yml:183–195` 一致；保留历史发布 |
| 037 | `assets/harness/styles/conversation.css:22`，`.native-turn-error-text` | `e1c916556` 把生成该类的旧 AGY 错误 DOM 替换为统一错误渲染 | 历史恢复也走 `history-view.js:883,1046` → `renderTurnErrorNotice` → `turn-error.js:426` 的 `.turn-error-text` / `.is-verbatim`；保留现行语义色、断行和原文，毗邻旧注释未计入 | 确认删除 | 1 | 内存省略后 1,434 条其余规则相同；保留三实例错误与 AGY 历史用例 |
| 032 | `crates/elves-protocol-types/src/action.rs:42,129,232,317`，`ReadAction::Events` 与映射 | HTTP/WS 只读白名单不接受 `events`；现行订阅走 `/api/events`、`/api/events/ws` | `backend_dispatch.rs:659–665` 将 `Read` 拒绝与 `Other` 转发分开；`codex/mod.rs:1757–1762` 还有内部 `events` 动作，现有 56 项协议回归保留分类。A 复核收窄为 0；三类 HTTP/WS 入口拒绝不等于其余调用合同等价 | 证据不足 | 0 | 保留协议分类与现行事件路由；没有新增业务代码弥补的验证前不计 |
| 033 | `.zeroone/hook-debug/stop-await-submission.ndjson:1–210` | 历史合入的 Hook 调试记录，无执行入口 | 只有记录本身和忽略规则，未证实可以放弃历史取证；不是可执行代码，不能作为删除行数 | 证据不足 | 0 | 不改历史记录、用户状态或忽略规则 |
| 034 | `scripts/dev-management.ps1:1–13` | 未找到自动调用，只包装管理前端 `npm run dev` | 有独立手工入口、可指定 `-Port` 并转发退出码；未证实停用 | 证据不足 | 0 | 保留管理前端手动开发入口，不启动服务验证频率 |
| 035 | `apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserSession.java:2134–2136,2141–2144,2169`，`canGoForward`、`forward` 与 `stepHistory` 的前进分支 | 028 查资源时发现未见 Activity 调用前进入口 | 第二轮未完成导航入口反证。第九轮补证后收窄为两方法及一处同行分支，保留 `:2137–2140` 的返回入口和共同历史处理 | 第二轮证据不足；第九轮改判部分删除 | 0 | 第九轮计 7 行；不与 028 资源重计 |
| 038 | `assets/harness/styles/layout.css:86,161` 混合行内的 `.sidebar-controls`、`.thread-dot`、`.pin-button` | 目前侧栏用头部筛选、状态标记和行菜单置顶，旧选择器无现行 DOM | `shell.js:156–157`、`sidebar/list.js:152,1610–1614`、`sidebar/actions.js:423` 仍提供筛选/状态/置顶。同一行的会话列表布局、手机抽屉和遮罩有效，只删旧规则片段 | 部分删除 | 0 | 现有置顶、卸载及窄屏抽屉回归；不整行删 |
| 039 | `assets/harness/styles/conversation.css:16,18` 混合行内的 `.stop-button`、`.composer-note` | 主侧统一 composer 没有这些旧类 | 主侧均由 `composer-dom.js:254` 生成 `.send-button`；`composer-view-model.js:765–766`、`composer-editor-bindings.js:454` 切换实际停止动作。同一行的当前输入区、工具栏及发送样式有效 | 部分删除 | 0 | 复用主侧输入、发送/停止与窄屏用例；不整行删 |

027 的新增 `Cargo.lock` 整行：`20–29 aead`、`41–54 aes-gcm`、`973–981 ctr`、`1956–1965 ghash`、`3330–3335 opaque-debug`、`3576–3587 polyval`、`5709–5718 universal-hash`，共 71 行，外加 1 条 Harness 锁边和 2 条声明。`crates/elves-core/Cargo.toml:15` 与 `Cargo.lock:1291` 已计入 005，不再计。锁文件差异为固定依赖图推算，尚未重生成。

第二轮已运行：`cargo test --locked --offline -p elves-core --lib http_client::tests` 8/8、`--lib cli_wrapper::tests` 5/5、`--lib installer_close_token_` 3/3，以及 PWA 两项内存省略对照和 CSS 17 条规则内存解析对照。未移除 Rust 代码、未做跨端实际渲染、未编译 Android 或构建安装包。公开 Rust 接口的裁决只覆盖仓库及其受支持的产品交付路径，不声称检查了未知树外项目。

## 第三轮：旧主会话单例专项

固定提交：`28e83f6e2019ca5876bc4e96226ad73bbb2d20a1`。审计 `assets/harness/` 的主会话状态访问器、全局镜像、动作类型/转发/注册、DOM ID、事件、全局选择器和主侧统一后的挂载入口，并核对运行时依赖与测试。预计删除 57 行，其中 30 行产品源码、27 行测试及夹具。

| 序号 | 目标与范围 | A 的发现 | B 的反证与保留边界 | 裁决 | 预计删除行数 | 实施后验收 |
| --- | --- | --- | --- | --- | ---: | --- |
| 047 | `assets/harness/features/conversation/history-state.js:18–21,26–29` 的模块级 `historyLoadFrame` / `messageFrame` 及 setter；`assets/harness/features/conversation/transcript.js:10,12,13,15,46–49`；`scripts/harness-ui-state/modules.mjs:997–1000` | 旧全局帧槽初值和唯一运行时写入都是 `null`，取消调用从未拿到实调度 ID，旧夹具也只给空值 | B 查验换线程、登出/授权变化、动态写入与测试。实际帧在 `conversation-pane.js:640,643,1225,1606` 实例内持有和调度，重置/销毁经 `:2021–2045,2211–2217,3048–3061` 清理。保留实例帧、workspace 隐藏行为、`recentHistoryPage` 及它在 `thread-cache.js:88` 的读取 | 确认删除 | 20 | 正文重置、跨授权与切会话现有用例，原版和内存省略后各 1/1；实施后验证真实非空实例帧 ID 在 reset/dispose 时被取消 |
| 040 | `scheduleStreamItemUpdate` 旧主面板转发：`assets/harness/core/actions.js:123,173,332–335`、`assets/harness/app.js:80`、`assets/harness/features/conversation/history-view.js:124–126`、`assets/harness/features/conversation/conversation-pane.js:2659`；`scripts/conversation-pane-dom.test.mjs:142`、`scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:122`、`08-reconnect-side-drafts.case.mjs:611`；`app.js:22`、`scripts/session-active-sync.test.mjs:207` 仅删同行词元 | 旧类型、白名单、装配、转发和 `pane` 方法构成孤链；32 个注册项中只确认此项无产品调用 | 未见动态动作名或宿主调用；B 补出旧测试替身，A 已复核。`session-reader.js:2475,2491` → `conversation-pane.js:1266` → `scheduleStreamItemUpdateFor` 仍处理实际增量。保留 `_For`、`onStreamItemUpdate`、相关缓存及帧清理 | 确认删除 | 14 | 内存省略后的 app 入口与现行流式用例 2/2；实施后跑 Harness 资源检查及现有主侧流式、DOM 注册用例 |
| 041 | `scripts/session-model.test.mjs:1362,1364–1365,1499–1509`，只去掉 10 条旧 setter/状态导出断言、注释和三个专属导入 | `[M1 审查回归]` 混合了有效状态测试和旧导出不存在的断言；后者与现行源码门禁重复 | B 核对 10 个名称均在 `scripts/check-harness-assets.mjs:485–524`，A 再查导出形式。主会话逐名向门禁输入旧导出均被拦下。AST 与运行时命名空间并非普遍等价，但四个模块无未覆盖的星号转出入口。保留 `approvalState`、队列版本和快照、审批隔离等行为断言；不删其他文件的否定检查 | 部分删除 | 14 | 现有 `[M1 审查回归]` 原版和内存省略后各 1/1；保留并运行现有门禁 |
| 042 | `assets/harness/core/pane-registry.js:181–183` 的 `olderCursor` 投影；`scripts/conversation-pane.test.mjs:1850,1857,1864` 和 `scripts/windowed-transcript.test.mjs:4629,4638,4649` 的专属断言与夹具，测试标题仅去旧投影描述 | 只读视图的该属性仅被测试读取，生产分页直接读取 `windowController.olderCursor` 或 `liveStore.olderCursor` | B 未找到对整份视图做动态索引或枚举。保留窗口游标本体、`winMod` 的兄弟面板用法、请求所带游标及返回更新、DETACHED 上翻和返回最新位置用例 | 部分删除 | 9 | 内存省略后 DETACHED 上翻和 `[QA-R1]` 两项通过；实施后不改变游标、已加载历史或切回最新位置 |
| 043 | `assets/harness/core/pane-registry.js:56–71,123–158,160–314`，`getMainConversationPane`、`readMainComposerState`、`readMainSessionState` 整体；`assets/harness/features/shell.js:185–196,894–898` | 名称像单例，实为当前主面板实例指针和实时读取视图，不是第二份会话状态。主、侧会话共用 `createSessionPanel` | 草稿/模型、事件分发与缓存保护仍依赖这些入口；`pane-registry.js:363–389` 需要主面板参与订阅和占用保护。四项现有用例验证挂载、动态重绑、分发隔离和镜像回滚 | 驳回删除 | 0 | 保留三入口及主侧同文档挂载；不是 042 所删单个无消费者属性 |
| 044 | `assets/harness/features/conversation/history-state.js:74–92,95,108–120`，无主面板时全局 `#messages`、滚动及历史按钮回退 | 主侧统一后看似仅剩测试调用的全局 DOM 路径 | B 找到登出 `shell.js:697–705`、授权重连 `lifecycle.js:200–215` 的注销后等待窗口；`conversation-pane.js:3105–3111` 保留 attached DOM。迟到图片回调 `media.js:166–174` 仍改滚动按钮，页面读取退役 `lifecycle.js:491–514` 仍清理历史按钮。A 复核无可纯删缩小范围 | 驳回删除 | 0 | 现有历史按钮作用域用例 1/1；模拟未注册主面板且旧 DOM 尚在，真实 helper 仍隐藏滚动按钮并还原历史按钮文字和禁用态 |
| 045 | `assets/harness/features/composer/skill-catalog.js:61–75,222–228`、`skills.js:243–263` 的 `skillChoices` / `skillScope` 主面板镜像 | 新共享目录被优先读取，但镜像仍随目录载入、新建和换授权写入或清空 | B 确认 `composer-editor-bindings.js:119–158` 的粘贴身份表及 `messages/tool-info.js:28` 的历史 Skill 名仍读镜像；`thread-cache.js:630–632` 防止换授权后回退读到旧目录。纯删需要补真实消费者职责 | 驳回删除 | 0 | 保留粘贴、历史工具信息、实例隔离和授权切换清理 |
| 046 | `assets/harness/features/composer/prompt-editor.js:126`、`drafts.js:539,542–546` 对 `selectedInlineQuotes` 的主面板读取 | `readMainComposerState` 缺该 getter，主面板活动排队编辑存档读取会落到空数组 | 正常编辑器仍由 `composer-editor-bindings.js:354–365` 注入真实面板行内引用状态；侧边草稿也直读面板。现有投影缺口不是删除存档能力的理由，本轮不修复或改写 | 证据不足 | 0 | 保留行内引用字段及侧面板路径；另行实测主面板排队编辑重开时的恢复 |

专项核对口径：32 个当前注册项以固定提交的 `ACTION_NAMES` 和 `app.js` 为准；架构文档已有的示例数量不是本次删除的行数来源。041 之外的其他镜像架构断言未成组删除；模型目录主镜像在 `model-catalog.js:106–120` 仍有显式读取。

专项验证使用 Node 22，工作区有漂移时在内存从固定 Git blob 覆盖有差异的 JS 模块，未切换工作区或新建测试文件。已运行现有主面板挂载、换绑、派发及窗口回归；对帧槽、动作链、重复断言和游标投影分别做内存省略对照，保留的用例通过。未执行真实 PC/PWA/Android 运行验收。

## 第四轮：Claude 旧 daemon 专项

固定提交：`fca7819e6768c39c08c15bca4a9a0b2d76b2bb78`，Git 树 `58185c4ceab05d3a01e83f3218c074804b01c2da`。2026-11-23 的 `cb622ee28` 已移除旧 daemon 连接、终端画面识别及旧自动回收实现。现行 Claude 走原生 CLI `stream-json`：`claude/runtime.rs:63–126` 按实例选择 Windows Rust 宿主或 WSL `host.py`，`claude_sdk/mod.rs:100–118,150–166` 构造 CLI 启动参数并连接对应宿主。未发现可整目录或整文件删除的旧执行实现。

| 序号 | 涉及代码 | 删除原因 | A 的证据 | B 的对抗结果 | 最终裁决 | 预计删除行数 | 验收方式 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 048 | `scripts/claude-shared-history.test.py:36–54,337–347`，`dialog_text`、`waiting_dialog()` 和 `TOOL_GROUP_LINES`（含专属注释） | 旧终端对话框和工具分组画面夹具，现已无验证入口 | A 找到 `waiting_dialog()` 调用已不存在的 `screen.feed`；主会话补查了同类的工具分组样本 | B 核对 `unittest` 收集和引用，没有调用或动态读取。保留真实模型设置、历史事件及原生审批回归 | 确认删除 | 30 | 固定源码省略后，现有 43 项的收集和逐项结果不变；不删除仍有效的测试用例 |
| 049 | `crates/elves-harness/src/claude_shared.py:1422,1425,1428–1429,1433–1434,2498,2749,2776,2836`，`NativeSession`、`SdkReader.poll`、`sdk_edit_lock_release`、`sdk_rewind` 和 `main` 的旧实例属性赋值 | `requests`、`incoming`、`preview_user`、`preview_basis`、`preview`、`preview_emitted` 只写不读 | 主会话补查旧 daemon 入队和预览属性在迁移后的剩余赋值；帧字段来自另外的代码 | B 反查动态属性访问和回退。`main()` 的局部输入队列、帧内 `"requests"`、`delivery_started`、两个实际预览缓存及 Rust 实时预览仍有效，不在删除范围 | 确认删除 | 10 | 发现和会话读取两个角色的协议回执不变；两条合成回退路径的正文截断、实际缓存清空、释放锁、发快照顺序一致 |
| 050 | `scripts/claude-shared-history.test.py:214–216,332–333,1146`，两项测试与 `native_active()` 的旧 `lookup` 替身；`:406` 的 `job_id` 形参是同行词元 | 旧任务查询已移除，赋值不影响现行读取或断言 | A 查到只赋值的 `lookup`；其中 `:50` 已随 048 计入。保留历史工具消息不伪装运行态、真实设置投影及上下文阈值验证 | B 确认没有 `lookup` 消费者，`read()` 的 41 个调用均未使用 `job_id` 形参。只去掉驱动旧替身的循环，原断言保留一次，去缩进不计入整行删除 | 部分删除 | 6 | 现有读取器用例原版与内存省略的结果一致；保留真实历史、设置、预览和快照断言 |
| 051 | `crates/elves-harness/src/claude_sdk/peer/tests.rs:155` 的 `snapshot()`，只省略 `job_id` 空键；生产 `claude_shared.py:2515` 暂留 | 测试夹具不必发送 Rust 合成时补回的空值 | A 追到 `peer.rs:1403–1408` 只缓存帧，`:559–575` 的统一出口调用 `state.rs:806–824`，无条件补回空 `job_id` | B 只认可删夹具空键，保留 `state.rs:823,1259–1266` 对旧非空值的清洗和测试。A 复核生产帧无语义读者，但主会话确认帧少 12 字节，`peer.rs:45–50,2158–2159,2179` 的估算间隔最多少 600 纳秒；实际长会话节流未验证，生产字段不计 | 部分删除 | 0 | 固定 Rust 状态与后台任务模块的现有测试，原输入与省略输入各 25/25；保留旧非空值的回归 |
| 052 | `crates/elves-harness/src/claude.rs:1769–1773`、`lib.rs:1200–1213,1446–1452,1554–1555`；`service.rs:734–736,836,1272–1297,1372–1379` | `claudeCleanup` 和正常 `cleanup` 为旧回收报告形状，值固定完成 | A 区分报告与 `prepareShutdown` 的实际退出状态；没有发现现行网页或 Android 直接读取这些键 | B 核对 `entrypoint.rs:370–391` 按 `status` 配退出码，`Elves.nsi:1093–1100` 只读退出码。但产品规范 `core/product-behavior.md:1316` 明确保留字段给旧读取方。未知、忙碌、`pending_startup_check` 等不同响应也不得折叠成成功 | 驳回删除 | 0 | 保持报告形状；复用 `service.rs:1775,1827–1831,2028–2036` 的现有退出安全和字段断言 |
| 053 | `crates/elves-harness/src/storage_upgrade.rs:866–878,1111–1119,1256–1281`，`migrate_claude` 清洗；旧 `remote-claude-cleanup.json` | `nativeJobId` 已不随现行业务输出，但安装导入可能收到旧记录 | A 追到 `Elves.nsi:1158` → `entrypoint.rs:145–167` → `storage_upgrade::install`。历史清理文件不由新业务读写 | B 用带 `nativeJobId` 的有效旧记录反证：校验不重建传入 `Value`，去掉清洗行会把旧字段写进 SQLite；未提交失败按旧数据恢复。旧清理文件留给旧版回滚；旧目录通用复制不是恢复旧回收逻辑 | 驳回删除 | 0 | 保留导入前清洗和提交前后的恢复边界；现有安装事务与回滚夹具见 `storage_upgrade/tests.rs:391–418,444–483,632–658`，本轮未运行安装 |
| 054 | `assets/harness/background-tasks.js:54–74` 的数量摘要回退，以及 `claude.rs:617–640,2993–2998`、`claude/runtime.rs:108–114` 的摘要链 | 曾怀疑只匹配旧宿主的字符串；当前 SDK 仍有结构化任务明细 | A 找到 `backgroundTasks` 被传到网页，且仍有历史任务通知消费者 | B 查到 `claude_sdk/state.rs:782–789` 仍生产摘要，缺少明细时返回 `null`，只含 `"1 shell"` 的快照仍须判忙并支持重连。主会话复现仅有摘要时显示 3 项；直接删回退会在调用端读 `.length` 时报错。A 复核无可缩小的行为删除 | 驳回删除 | 0 | 保留无明细回退、空明细优先、占用和重连；既有用例 `claude/tests.rs:454–456`、`01-navigation-settings.case.mjs:2518–2535` |
| 055 | `crates/elves-harness/src/claude_shared.py:1090–1094,1114–1161,1327–1333`、`claude_local/holders.rs:223–230`、`scripts/claude-shared-history.test.py:2221–2229,2241–2247`，旧任务登记 ID 与显式释放 | 名称含 daemon，但测试的不是已退役的自动回收 | A 追到用户确认「关闭其他占用」经 `claude/commands.rs:588–591`、`claude/runtime.rs:225–244` 重新枚举外部持有者 | B 确认有效 `jobId` / `parkedJobId` 仍用于停止旧后台任务；仅发信号可能被旧 daemon 重新拉起。主会话用假持有者对照：普通占用查询不停止，确认释放才对有效任务走原生停止；未执行真实 CLI 或信号 | 驳回删除 | 0 | 保留显式操作、真实身份复核和非法任务 ID 拒绝；不恢复自动停止、接管或迁移旧 daemon |
| 056 | `crates/elves-harness/src/claude.rs:1800–1807,3021`、`claude_deletion.rs:85`、`claude_sdk/peer.rs:459–471,2054–2071` 的 `shared_shutdown` | 沿用旧名字，实际用于请求关闭现行空闲 CLI | A 核对到该帧仍从 `shutdown_process()` 发出 | 现行 peer 接收并处理，只在没有执行和后台任务时尝试关闭 CLI；否则返回未停止。现有 `claude/tests.rs:683,695,718` 校验此帧，不能因旧 daemon 的退出回收删除就移除 | 驳回删除 | 0 | 保留空闲会话删除清理及忙碌拒绝；托盘退出、升级仍按当前策略保留进行中的工作 |
| 057 | `crates/elves-harness/src/claude_shared.py:1454–1456,1477`、`claude_sdk/state.rs:849–850` 与 `claude_queue.rs:721–744,909–925` 的 `versionRecovery` | Python 端未找到非空写入，不能据此判全部恢复逻辑失效 | A 区分固定空投影、Rust 合成净化和历史持久化状态 | 旧存档含 `pending/native_draft` 时，`claude.rs:1322–1326` 仍暂停未发队列，且 `claude_queue/tests.rs:1662–1681` 验证不会自动重试。整个链不能删；仅删除 Python 空投影的兼容性未闭合 | 驳回删除 | 0 | 保留旧草稿、未知送达和编辑暂停保护；不把 `compaction_screen_active` 混入，它仍由 SDK 压缩事件更新 |
| 058 | `crates/elves-harness/src/claude_subagents.rs:199,211`、`antigravity/subagents.rs:3108,3131–3135` 的 `cliCommand`；`scripts/harness-ui-state/03-files-subagents-filters.case.mjs:1309` 的旧 attach 字符串 | 生产字段恒空，当前前端复制不读取它 | A 查到普通 Claude 会话不输出该字段，子代理详情仍把空字段放入 `thread` 响应 | B 未找到当前仓内字段读者，但省略会改子代理响应结构；`thread-cache.js:576–590` 保留未剔除的旧字段，现有夹具校验复制的是 `nativeId`。尚未闭合可支持的旧客户端合同 | 证据不足 | 0 | 保留返回字段与复制断言；不能只凭当前 UI 忽略它就删整个测试或公共键 |
| 059 | `crates/elves-harness/src/claude_shared.py:1369`、`claude_local/discovery.rs:452`、`claude_local/reader.rs:257`、`claude_sdk/peer.rs:1528,1619` 的其他 `job_id` / `jobId` | 同为旧任务空值，但不能套用 051 的流式合成结论 | A 区分直接 `read_history` 快照、本机源、发送及原生命令成功回执 | B 确认真实旧进程登记和 stale 值净化必须保留；上述其他源及成功回执尚未全部闭合。本轮只批准 051，不假定这些输出可一并省略 | 证据不足 | 0 | 分别核对本机与 WSL 历史、编辑重发和原生命令回执，不把内部帧、公开响应、磁盘数据和进程登记合并验证 |

本轮确认删除 40 行，部分删除中另确认 6 行；合计 46 行（产品源码 10、测试与夹具 36），去重后项目累计 2,853 行。另核实 050、051 的同行词元，不折算成整行。`remote-access-guide.md:65–74` 混有旧后台协议、旧数据布局和仍有效的未确认消息不重发、合并写盘规则；另作过时说明留存，不整段删除或计量。

专项验证在 Windows 上从固定 Git blob 执行。Python 3.12.1 的现有读取器类在原版和内存省略范围内均为 41 项通过、1 项同样失败（原版已出现 `/model` 记录仍被投影）、1 项同样报错（Windows 创建符号链接 `WinError 1314`）；针对 POSIX 导入、UID、回退和持有者操作使用了不会启动真实进程的隔离替身。Node 22 验证摘要反例；Rust 1.95.0 在临时目录编译固定的纯状态模块及所需依赖，原输入和省略输入各 25/25 通过，不是整项目编译。未运行实际 Claude、WSL、安装升级或跨端验收；临时验证产物已清理，未修改源码、测试或用户数据，未提交。

## 第五轮：SQLite 迁移后的旧 JSON 存储

固定提交：`fb3c2d732c2900f75c16632ab7880cbe2b9c9938`，Git 树 `53c12241af6713793c380702b5bd2f3485beccd9`。`53e4087f1` 于 2026-11-30 将业务主档迁入 SQLite，`cfc3634ad` 于 2026-12-04 调整安装事务备份与提交后清理。下表未注明根路径的 Rust 文件相对于 `crates/elves-harness/src/`。

运行边界：正常启动不导入或双写旧业务 JSON 主档；没有 `harness.db` 时只检查旧文件和恢复标记，不能据此初始化空库。`scripts/installer/windows/Elves.nsi:1145–1158` 在关停、旧目录复制之后调用 `--install-harness-upgrade`，经 `apps/elves/src-tauri/src/entrypoint.rs:144–168` 进入 `storage_upgrade::install`。安装转换持有服务锁和存储锁，先核对来源与备份、阻断运行，再启用并回读主库；提交前失败恢复旧程序和旧数据，提交后才清理。旧服务关停与迁移清理是两条链，此结论不代表旧版运行中的任务能跨升级继续。

| 序号 | 涉及代码 | 删除原因 | A 的证据 | B 的对抗结果 | 最终裁决 | 预计删除行数 | 验收方式 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 060 | `receipts.rs::load`、`ReceiptLog::start` / `start_with_recovered`（`:98–102,142–184,233,454–456,473–474,506,523,536`）；`auth_runtime.rs::AuthRuntime::load:104–122` | 旧 journal 脏标志已不可能触发启动时整表重写；仅保留有效恢复与测试 | A 追到 `load` 只读 SQLite，校验通过恒返回 `false`；测试专用 `start` 的两处调用也恒传 `false` | B 查明没有其他生产或 `cfg(test)` 调用可传 `true`。复核后保留测试构造器，不改测生产构造器；仅删失效参数、整表重写和恒假断言。启动仍将 `pending` 改为 `unknown`，在接收请求前按键提交，写入失败仍阻断启动 | 部分删除 | 10 | 产品整行 `receipts.rs:165,168–169`、`auth_runtime.rs:121`；测试整行 `receipts.rs:145–146,149–151,474`。元组、实参与 `else` 等只删同行词元，不另计。保留 FIFO、精简、落盘失败、非法回执和不双写断言；删后复跑，并检查冷启动仅更新待确认键且不重发 |
| 061 | `storage_upgrade.rs::prepare_data:1170`，第二次捕获 `remote-access-receipts.journal` | 同一来源已登记，第二次返回值丢弃 | `Domain::ALL` 包含回执；`:1102–1107` 走 `read_receipts:824–826`，首次 `capture` 连文件不存在也登记原指纹 | B 反查 `Pending::capture:453–473` 与 `backup_dir:328–342`：第二次不读 journal、不添备份、不改清单；紧随还有两次校验相同备份目录的 `capture`，激活和回滚仍检查来源、目录和哈希。没有移除处理实际文件的校验或锁 | 确认删除 | 1 | 只删重复列表项，保留首次捕获、`verify_sources:574–582`、迁移白名单与恢复。复验无 journal、有效 journal、迟到来源被拒绝及升级中断恢复 |
| 062 | `storage.rs::Domain::legacy_file:170–191`、`codex/store.rs::Store::open:368–372`、`storage_upgrade.rs::prepare_data:1064–1127` 的 `remote-harness-state.json` / `taskRecords` | 旧主档运行时读取已移除；不能因此去掉安装导入 | A 确认新运行读 SQLite；无库升级导入旧主档，专门剔除 `taskRecords`，再校验并回读 | B 构造无库、旧主档含置顶及任务字段：删导入会丢置顶等业务数据；只删 `object.remove("taskRecords")` 会把旧字段一起导入。有效库与旧根文件共存时先验证并提前返回，不以旧档覆盖库，也不走该分支清理旧档 | 驳回删除 | 0 | `codex/store.rs:929–960` 校验置顶保留、旧字段不入库；`storage_upgrade/tests.rs:444–483` 校验中断后恢复旧主档与程序。已有库与旧根文件共存的结论来自源码，不是旧版安装包实测 |
| 063 | `storage.rs::legacy_present:366–385`、`Database::open:463–477`、`read_only:952–969`；`storage_upgrade.rs::Pending::target:367–383`、`prepare_data:1169–1175` 的 `remote-harness-task-records.json` | 旧任务侧档不再被业务解析，但文件仍用于缺库保护和安装处置 | A 未找到侧档运行时读取器；安装只捕获来源，不导入、不解析内容 | B 用只有损坏侧档、没有库的场景反证：移除门禁会把目录当作新装并创建空库；移除事务登记会跳过旧侧档的备份与成功后清理。不能把这些存储门禁当成旧服务的任务关停逻辑 | 驳回删除 | 0 | 保留 `codex/store.rs:963–973`：打开被拒绝，安装不解析损坏侧档，成功后侧档清理且数据库可打开 |
| 064 | `docs/harness-architecture.md:406–407` 的 `sync_task_records`、`migrate_legacy_layout` | 两个名字是历史实现，不是存量代码 | `53e4087f1^` 中分别做旧任务侧档合并和 Claude 内联正文拆分，`53e4087f1` 已移除两个函数 | B 对固定仓库和安装入口核对：只剩架构文档的历史名称；现行 `prepare_data` 和 `migrate_claude` 并非旧函数的死别名 | 驳回删除（无源码目标） | 0 | 在固定提交上检查精确符号；保留历史记录和当前有调用方的安装代码 |
| 065 | `codex/mod.rs:1781–1783`、`codex/background.rs::read_background_tasks:149–208`；`assets/harness/features/shell.js:939`、`assets/harness/session-menu.js:782–783`、`assets/harness/task-views.js:688–707` | 名称近似 `taskRecords`，实际是现行后台任务历史功能 | A 分离 `backgroundTaskRecords`、`taskRecordsAvailable` 与旧主档字段 | B 经菜单、API、Codex 原生 rollout 及后台终端查询闭合调用链。删除会使会话后台任务记录和详情不可用，与旧 JSON 是否存在无关 | 驳回删除 | 0 | 保留会话记录、任务详情与子代理/临时会话入口边界；不把当前原生 rollout 解析计入旧格式代码 |
| 066 | `storage_upgrade.rs::read_receipts:824–864`、`prepare_data:1102–1123`、`receipts.rs::validate_storage:104–125` 和 `ReceiptLog::compact:207–226` | 旧 snapshot + journal 的安装重放仍有效；当前压缩不是旧日志压缩 | A 区分旧档安装重放与运行时增量提交 | B 复核有旧快照和 journal 时按序覆盖、删除并保留身份；仅可忽略解析明确为 EOF 的未换行末条，不忽略中间损坏或未知版本。拆掉安装路径会丢未确认回执；运行时精简与淘汰仍写 SQLite | 驳回删除 | 0 | `storage_upgrade/tests.rs:200–246` 与 `receipts.rs:494–538` 验证重放、非法日志不启用、失败不覆盖已提交回执。保留旧版回执不双写和防重复执行用例 |
| 067 | `storage_upgrade.rs::migrate_claude:866–914`、`claude_store.rs::load_turns_with_cache:280–328`、`claude_turn_loader:89–108`；`turn_list.rs::SqliteTurnLoader::load_turns:63–126` | 旧共享正文仍用于真实升级，非共享或非规范 ID 的内联正文仍是现行表示 | A 确认旧规范共享内联正文安装拆为侧文件；新写入正文进 `session-store.db`，旧侧文件只读 | B 验证安装后若 `session_meta` 尚无该会话，打开历史会读侧文件；已有会话但零轮次以及 SQLite 读取报错均不会回退。主会话另核实 `claude.rs:1304–1313` 经 `turn_list.rs:593–605` 在启动时靠旧侧文件识别已有正文。固定版本 `0.1.3`，源码计划 `v0.1.5` 再审视，版本号不代替数据证据 | 驳回删除 | 0 | 保留 `claude_store.rs:1184–1273` 对非规范身份、升级后重开、内联优先于旧侧档的验证；不删除现有用户侧文件 |
| 068 | `claude_store.rs::write_files:504–515`，非 `MAIN_FILE` 的 `atomic_write`（`:510–511`）；`Writer::submit` 及 `:1357–1388` 两项测试 | 产品路径不再提交旧 JSON 侧文件；但不是无消费者的整段代码 | 正文另写 SQLite，`claude.rs:2347–2375,2501–2503,2533–2538` 提交的 `main_file` 由 `claude_store.rs:439–445` 固定，主档分支实际写 `Domain::Claude` | B 反证：直接删非主档分支，`ordered.json` 用例收到成功却读不到结果，`blocked.json` 用例也不再收到写盘失败。A 重查后不缩减任何有效断言；替换测试路径不属于本轮纯删除 | 驳回删除 | 0 | 保留 FIFO、失败回执和 SQLite 主档写入用例；产品不可达的分支也不以删除有效测试换取行数 |
| 069 | `public_prices.rs::refresh:221–278`、`read_cache:282–307`；`storage_upgrade.rs::upgrade_prices:916–939`、`prepare_data:1176–1186` | 旧 LiteLLM 格式仍是运行时离线回退；它是价格缓存，不是已迁移的业务主档 | A 确认安装转换已知源和格式并标记刷新，但运行时仍接受旧单源输入；`docs/harness-architecture.md:408` 的「只读当前价格格式」不符当前源码 | B 构造有有效主库同时保留旧价格表、冷启动且刷新失败：当前先把旧表载入内存，失败时仍返回价格；删回退则无法查到该表。Claude 与 Antigravity 仍调用价格缓存，已有主库的重装不一定转换旧表 | 驳回删除 | 0 | `public_prices.rs:1678–1717` 验证安装转换后离线可用及刷新成功；`storage_upgrade/tests.rs:172–184` 验证未知格式不冒充可用价格。原始旧格式未经安装直接离线的场景来自源码反证，不把上述用例当成它的实测 |

本轮确认删除 **1 行**（061），部分删除中确认 **10 行**（060），共 **11 行**（产品源码 5、现有测试 6），没有整文件删除。062–069 不计入：分属仍有效的升级/恢复、当前产品能力、仍有真实验证的测试路径或已经移除的历史名称。没有仅靠证据不足而计入的候选。全台账去重后 **2,864 行**；实际删除 **0 行**，未提交。

验证：在 Windows 上从 `git archive` 导出的固定快照用 Rust 1.100.1 执行 `cargo test --locked --offline -p elves-harness --lib --no-run`，随后在隔离状态目录运行现有用例。安装与回滚、回执、价格、Codex 旧档和 SQLite 缺库保护合计 **55/55**；`claude::store::tests::` **22/22**，合计 **77/77**。固定文本核对 060–061 只删除整行或同行词元，编号与三种统计维度核对一致。测试均为原版基线，未执行拟删除后的回归、真实旧版安装、WSL 或实际联网取价；无新测试文件入库。

## 第六轮：Rust 未使用代码与编译入口

固定提交：`9a5979ef4a4133f80a5f29224c01dd0546cf7099`，Git 树 `c83e45a6f80700a958aa3af4b2d037d59a6379b7`。`docs/harness-architecture.md:415–424,455` 在 2026-11-30 记录了未使用代码警告，未列出符号。本轮重新取证，不把历史告警当作当前删除清单。下表未注明根路径的 Harness Rust 文件相对于 `crates/elves-harness/src/`。

编译证据：在 Windows 上从 `git archive` 导出固定快照，用 Rust/Cargo 1.100.1 运行 `cargo check --locked --offline --workspace --all-targets -j 4 --target-dir ../build --message-format json`，默认和追加 `--all-features` 均成功。默认 35 条去重 Rust 警告：`dead_code` 27、`unused_variables` 5、`unused_assignments`、`unused_imports`、`unused_mut` 各 1；全 Feature 34 条，少的那条是 `apps/elves/src-tauri/build.rs:7` 的 `unused_mut`，同一变量在 Debug 构建需要设置图标。归档不含 `apps/elves-management/dist/manager`，编译使用了复制到快照的本机既有产物，未重新构建前端。

隐藏诊断：对 Core/Harness 库运行 `cargo clippy --locked --offline -p elves-core -p elves-harness --lib --no-deps -j 4 --target-dir ../build --message-format json -- --force-warn=dead_code --force-warn=unused_imports --force-warn=unused_crate_dependencies`，得到 72 条 `dead_code`、3 条 `unused_imports`。Rust 源中 65 行命中相关屏蔽属性，包含条件属性与同行字段属性；未见独立 `#[allow(unused)]`。这些数值是排查入口，不是可删数量。Cargo 清单警告另算；已有 005、011、027 的依赖范围不重记。

### 前轮核减

002 的旧 96 行按 `efa55823..9a5979ef` 逐行映射。`7e7f9f016` 已移除原 22 行测试辅助函数；当前 `codex_builtin_catalog.rs:576–588` 的 13 行测试改用 `cli_wrapper::codex_runtime_candidates_from_bin`，该函数仍被 `cli_wrapper.rs:138,145` 的生产候选发现使用。两条空分隔行不再计入。旧条目剩余 **59 行**（`:515–546,548–574`），累计核减 **37 行**；不把其他提交已经删掉的行当作本轮删除。`004` 的 `occupancy.rs:714–731` 仍与旧快照一致，新增范围从 `:732` 开始。`007`、`008`、`009` 的无调用辅助函数保持原计量。

### 独立裁决

| 序号 | 涉及代码 | 删除原因 | A 的证据 | B 的对抗结果 | 最终裁决 | 预计删除行数 | 验收方式 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 070 | `crates/elves-core/src/relay_config/codex_builtin_catalog.rs` 的 `refresh_if_stale`、CLI 候选发现与导出、版本探测、`CodexCandidate` 及旧排序/筛选 | 生成模型目录曾从外部 Codex CLI 导出，现行入口只消费缓存和实例模型规格 | 强制 lint 命中入口；`2020e914d` 移走 `relay_config.rs` 的刷新调用。旧链为 `refresh_if_stale` → `export_bundled_catalog` → 候选查找、版本探测、排序过滤及子进程导出 | B 核对私有模块、平台目标与现行测试。旧排序优先托管候选并过滤已过时版本，与共享 CLI 排序不等价，但只有旧子链和 002 的两个旧测试依赖该策略。保留 `relay_config.rs:138` 的 schema 1 缓存读取、`refresh_if_stale_with` 夹具及当前共享函数的比较/发现测试 | 部分删除 | 169 | 删除后复跑 Core 库测试，检查已有缓存仍影响系统提示词、失败时仍保留可用缓存；不启动 Codex CLI |
| 071 | `antigravity/mod.rs::OwnedLeaseEntry.kind`、`OwnedSessionTracker::acquire`、`IdleDetachSpec.lease_reason` 及跨模块标签传参 | 启动、分支、回退、同步和关闭流程只写入分类标签，未用于状态或诊断 | A 追到分支与回收只传入静态标签，结构体只写入；真实占用检查读取 `owner_thread_id` | B 复核关闭、重连、权限切换和请求取消，`Drop` 仅按 `lease_id` 移除租约并更新缓存代次；无序列化、格式化或统计读取，也无标签实参副作用。主会话核对全部透传层与现有门禁、取消用例，仅删标签，不动锁序、守卫、读缓存和诊断中的真实 `hitKind` | 部分删除 | 48 | 复跑本会话豁免、其他会话拒绝、空闲摘除、取消外层请求后仍释放、缓存失效用例 |
| 072 | `antigravity/local_store/occupancy.rs:732–753`，`wsl_session_occupancy_detailed_with_exempt` | 已没有入口使用固定 `require_exempt_hit=false` 的中间包装 | A 找到 wrapper 只被 004 的旧空豁免包装调用，二者不接现行占用管理器 | B 检查 Windows/WSL 条件、重导出与测试；`occupancy_sync.rs:1269` 直达 `_with_exempt_mode`（`:950`），仍覆盖真实豁免、探测失败为未知、批次、拒绝删除与 `/proc` 扫描。只新增第二层包装，第一层 18 行仍归 004 | 确认删除 | 22 | 复跑 Windows 占用和未知保护、WSL 锁门控用例；落地时再验证真实 WSL 占用及豁免 |
| 073 | `workspace.rs:2035–2054`，`resolve_strict_workspace_quote_target` | 旧单项包装未被接入，严格路径核验仍在使用 | A 找到 Codex 引用实际经 `controller_dispatch/cross_project.rs:310,491` 走批量入口 | B 核对可见性、测试及平台，旧单项返回目标错误、批量静默跳过，行为不完全相同但没有调用方依赖旧契约。保留 `workspace.rs:1980,2059–2083` 的共享校验、工作区外路径和 `.git` 拒绝 | 确认删除 | 20 | 复跑 `workspace/tests.rs:6180–6196` 批量解析，核对缺失、越界、`.git` 及可创建时的软链接逃逸 |
| 074 | `turn_list.rs::TurnList::{first,to_vec,pop}`（`:356–359,377–380,530–540`） | 两个固有方法没有当前调用；深拷贝方法仍有有效测试 | A 发现 `first`、`to_vec`、`pop` 被屏蔽死代码告警，提议删除三个包装 | B 在 `claude/tests.rs:2027` 找到 `read.turns` 为 `TurnList<ClaudeTurnMeta>`，测试修改 `Vec<Value>` 副本验证后台通知不误报未读；切片的 `.to_vec()` 得到不同类型，不能替代。仅 `first`、`pop` 无任何路径调用；保留现有截断与 SQLite 脏标记 | 部分删除 | 15 | 保留 Claude 通知深拷贝、缓存与正文写入测试；只删 `:356–359,530–540` |
| 075 | `queue_edit.rs:38–39` 的 `QueuedEditMessage::message_id`，`codex/store.rs:67–69`、`claude_queue.rs:195–197`、`antigravity/queue.rs:76–78`、`queue_edit.rs:613–615` | 三端队列视图适配器遗留一个无消费者的 getter | A 由默认 lint 追出 trait、三个实现及测试替身 | B 核查无默认实现调用、限定 trait 调用或派发入口；真实编辑仍通过具体消息 ID 做查找、身份校验和确认。删除 getter 不删 ID 字段、序列化或业务断言 | 确认删除 | 14 | 复跑 `queue_edit::tests` 及三端队列用例，核对编辑冲突、草稿恢复和消息身份 |
| 076 | `antigravity/sides.rs:598–604`，`filter_side_local_turns` | 旧仅测试包装只丢弃分界信息，不再使用 | A 追到 `bb1033691` 改用物理分界后，编译器在测试目标标记该函数未用 | B 检查没有测试或间接调用；`antigravity/admin.rs:381–389`、`conversation.rs:1014–1025` 调用 `sanitize_side_local_turns` 且保留分界标记，不受此包装影响 | 确认删除 | 7 | 保留并复跑侧会话物理分界、任务输出和压缩后显示用例 |
| 077 | `service.rs:1303–1308`，`try_request` | 首次启动链不再二次获取已验活端点 | A 追到 `6fc1b698a` 将 `request_or_start` 改为直接请求 `ensure_running_endpoint` 的返回端点 | B 未发现生产、测试、宏或回调注册；`:1310–1315` 仍执行支持动作校验、验活、按需启动和请求，不删除 `request`、`active_endpoint` 或安全退出路径 | 确认删除 | 6 | Harness 生产与测试目标编译，复跑后台端点验活和管理动作相关用例 |
| 078 | `claude/runtime.rs:322–325`，`sdk_catalog` | 缓存改造后失效的仅测试转发函数 | A 检查 `0ca954fca` 后现行模型目录使用带 freshness 的返回值 | B 未找到闲置包装的测试调用；`:71,288,327` 的真实目录读取、主动探测和缓存刷新均独立存在 | 确认删除 | 4 | 保留并复跑目录缓存、失败回退和刷新用例，不调用在线模型 |
| 079 | `crates/elves-harness/Cargo.toml:33`、`Cargo.lock:1372`，Harness 的 `if-addrs` 直接依赖边 | Harness 没有使用该 crate，Core 才是网卡查询的实际消费者 | A 在全平台 feature 树中分别找到 Core、Harness 两条 `link-local` 边；`elves-core/src/lan_proxy.rs:22–33` 使用它 | B 从 Core 清单 `:29` 及锁图核对全目标和 Windows 下包、版本与 feature 均仍由 Core 保留。仅去掉 Harness 的边，不能删包、根模板或局域网代理能力 | 确认删除 | 2 | 核对锁文件仅少一条 Harness 依赖边，独立 Harness 和 workspace 的默认/全 Feature 编译 |
| 080 | `instance_settings.rs:8–9`，父级 `ConfigFile` 导入及屏蔽属性 | 类型名导入无消费者；权限模块绑定有效 | 强制 lint 命中尚被屏蔽的 `ConfigFile`，测试的 `use super::*` 并不引用它 | B 初步建议删除整条导入；主会话复查 `:12–13` 的 `#[path]`，`instance_settings_api.rs:13,1459` 仍从逻辑父模块获取 `permissions` 并锁定实例配置。B 重新核实后收窄为删第 8 行和第 9 行后缀 `::{self, ConfigFile}`，不是删除权限模块 | 部分删除 | 1 | 保留 `use super::permissions;`，编译实例设置 API 和测试，复跑配置锁用例；同行只删词元，不折算整行 |
| 081 | `crates/elves-harness/Cargo.toml:15,25` 的 `elves-data` 边 | 旧会话数据类型直接调用已移除，仍有间接 feature 作用 | `9d4ada9de` 去掉原调用，源码已无 `elves_data` 路径 | B 用独立 `-p elves-harness` 的 `chrono` 反向 feature 树反证：`elves-data/Cargo.toml:11` 是 `clock`/`now` 来源；Harness 只声明 `std`，但 `session_metrics.rs:102` 使用 `Utc::now()`。单删依赖边破坏独立构建 | 驳回删除 | 0 | 保留依赖边；不要用 workspace 全 Feature 通过代替独立包解析 |
| 082 | `http_api.rs:416,888–899` 的 `/api/entry-check`；`primary_route.rs::probe_entry`（`:378–416`） | 表层 GET handler 固定 404，但路径不是废弃入口 | A 没在浏览器调用中找到消费者，将固定 handler 作为候选 | B 找到 FRP 候选和主入口切换经 `primary_route.rs:356,570` 发 HTTP 探测，由中间件在短期探测许可有效时响应。无有效探测时，已注册的 GET-only 路径对其他方法是 405，默认无路由是 404；删除不能假定响应或中间件等价 | 驳回删除 | 0 | 保留 `primary_route.rs:734–780` 候选探测、错误挑战拒绝与旧入口继续可用的测试，不试切真实公网入口 |
| 083 | `apps/elves/src-tauri/Cargo.toml:13,22,47`、`local_inputs.rs:339–367`；Core/Harness 的 `debug-edition` 定义 | 无显式 Rust 名称不等于未使用依赖；Debug Feature 有活动目标 | A 检查独立 Feature、构建脚本及 Windows 附件选择入口 | B 证实 `#[implement]` 由锁定的 `windows-implement 0.60.2` 生成 `::windows_core` 引用；`elves-debug` 需要 `debug-edition`，显式转发到 Core/Harness，并启用图标、隔离端口和禁用更新逻辑。未确认失效的命名 Feature | 驳回删除 | 0 | 保留正式和 Debug 的编译、混合文件/目录选择及独立状态目录验证 |
| 084 | `claude/discovery.rs:755–795`、`antigravity/discovery_read.rs:605–638` 的占用缓存；`antigravity/mod.rs:1839`、`claude.rs:1496,1689`、`shared_settings.rs:361` 的预热/侧栏 | 测试条件剪掉消费者，不能据此删生产逻辑 | A 将默认日志中变量、赋值、缓存 TTL、指纹及预热警告定位到测试目标与生产差异 | B 追到生产占用缓存的读写、启用实例的预热及 `controller_dispatch/backend_sidebar.rs:206,251` 的侧栏变更读取。删除会改变占用探测成本、目录冷启动或侧栏通知，不属于无效缓存 | 驳回删除 | 0 | 保留生产与测试目标双编译及现行占用、侧栏和预热验收 |
| 085 | `permissions.rs:44–57` 的读写守卫；`claude_sdk/peer.rs:126–143` 的 `guard`；`antigravity/acp.rs:177,488–490` 的 `order`；`antigravity/transcript_metrics.rs:39` 的 `Snapshot.usage` | 未显式读或只在测试读的字段仍有职责 | A 分了生命周期、生产排序、测试排序与累计账本字段 | B 查到守卫持有期决定解锁、CLI 进程/读取器释放；`SessionRoute.order` 在 `acp.rs:357,362,933,942` 参与路由，`AcpClient.order` 用于现有测试的顺序屏障。账本仍读取合并结果计算 `complete`，字段用于用例验证重启恢复与账单 | 驳回删除 | 0 | 保留权限串行、进程释放、事件顺序、账本重启恢复用例；不能只按字段读点删 guard |
| 086 | `lib.rs:703`、`conversation_naming.rs:982,988`、`codex/store.rs:500`、`quote_refs.rs:572`、`workspace/mention_index.rs:563` 等仅在测试消费的辅助入口；`open_in/windows.rs:26`、`antigravity/subagents.rs:21` 的导入 | 一些生产目标发出告警，实际承担现行回归覆盖 | A 按测试目标追查附件恢复、命名投影、排队、引用、索引，以及其它有测试调用的 setter/适配器 | B 找到 `tests/remote_api_and_media.rs:919,1199,1214`、`conversation_naming/tests.rs:128,218,226`、`quote_refs.rs:2965`、`workspace/tests.rs:6232` 的使用。`WslShellContext` 被 Windows 测试消费，`MAX_DESCENDANT_DEPTH` 被 AGY 测试消费且限额本体仍在生产使用；去掉这些包装或导入会打断实际断言，本轮不迁移测试 | 驳回删除 | 0 | 保留对应现有用例；不把 `cfg(test)` 改造算作纯删除 |
| 087 | `session_store_bridge.rs:808–819,869,1562–1578,2273–2292`；`antigravity/queue.rs:355–376` | 名称源自旧镜像 worker、旧队列副本，但剩余调用已接现行数据与并发语义 | A 确认 `PendingMirrorOp`、旧 worker、精确名 `enqueue_checked` 已由 `5d0a3ba4c`、`4b51bd607` 删除，不是当前存量 | B 追到 Claude/AGY 的 `commit_incremental_sync` 与生产 `enqueue_checked_unpausing`，现有测试保护代次、脏轮次合并、重启后单调、防复活、冲突 409 及不解除已有暂停。不能删现行提交/排队入口或用历史副本覆盖代替 | 驳回删除 | 0 | 保留现有落盘与恢复、队列冲突回归；方法测试不等于完整 HTTP 集成覆盖 |
| 088 | `apps/elves/src-tauri/src/desktop.rs:314–327,3355` 的 `client_update_check`，`build.rs:34`、`permissions/connection.toml:44`、`apps/elves/web/theme-bridge.js:28` | 仓内未找到 `checkForUpdate` 的消费点；候选不是未注册命令 | A 将定义、handler、构建许可及前端桥列为 17 行候选，现行更新按钮走状态机 | B 逐项核了 Elves 16 个和管理器 2 个命令全部注册。该命令注入本机主工作区、受 ACL 与调用窗口校验；正式版强制检查并立即返回原快照，Debug 不更新。原生菜单能强制检查，但更新按钮在其他状态可能下载或启动，不是同合同。无证据确认已退役此桥 | 证据不足 | 0 | 明确 IPC 兼容边界后再评估；不启动真实更新，保留共享 `run_check`，不重计 009 |
| 089 | 整个 `crates/elves-data/`；`src/lib.rs:1–17`、`.github/workflows/main-tests.yml:70–78` | 移走原直接调用不能证明整个公开数据访问 crate 没有现行用途 | A 将成员与 `elves-harness` 的窄依赖边分开核对，整库约 9,917 行不计入 | B 核实公开的本地会话目录、导出与同步能力，workspace 测试仍覆盖，架构文档仍分配职责。独立构建的具体 feature 反例见 081；未核实发布边界或实际仓外用户，不把整库计为孤儿 | 证据不足 | 0 | 先核清公开接口与消费者，再验证成员和锁图；当前不删模块、测试或依赖闭包 |

### 计量明细与验证

- 070 新增产品源码：`codex_builtin_catalog.rs:8,11,17–20,54–60,66–75,161–200,202–213,215–222,224–246,248–263,265–282,284–312`。`:3,10` 只删同行 `CodexCliVersion`、`PathBuf` 及必要导入分组符号，不计整行。现快照的 `:215–222` 是非测试的 `candidate_key`，不是旧快照 `:215–236` 的发现辅助函数。旧排序和筛选测试仅计 002 的 59 行，保留缓存读取及共享解析、比较与发现测试。
- 071 产品 44 行：`antigravity/mod.rs:459–460,477,491,693,1952,1973,2065,2245,2931`；同目录 `occupancy_sync.rs:44,701,810,816,847,863,930`、`runtime_host.rs:559,623,956–962,971`、`runtime_reclaim.rs:476–480`、`commands.rs:779,1354`、`sides.rs:1256,1290,2059`、`turn_dispatch.rs:2695,2734`、`admin.rs:339`、`compaction.rs:160`、`deletion.rs:461,1270`、`discovery_read.rs:2166`。测试 4 行：`tests/turn_dispatch_and_stop.rs:1092,1113,1130`、`runtime_reclaim/tests.rs:860`；`runtime_host.rs:480`、`sides.rs:1677`、`runtime_reclaim/tests.rs:540,661` 仅删除同行标签词元。
- Harness 的动态 HTTP action 仍受白名单和二次派发约束。Android 真实调用 `POST /api/read/notifications`，`workspace_context` 是 `/api/workspace/context` 的共享内部 helper；本机附件/管理路由的 `desktop` 注册条件是产品权限边界。独立服务的 `/admin/{action}` 有实际脚本消费。没有发现可计入的未注册 Tauri 命令、失效 Cargo Feature 或整目录；`item_ref`、`public_sanitize` 的有效重导出也不按屏蔽属性删除。
- 本轮 **7 项确认删除，共 75 行**（072、073、075–079），**4 项部分删除，共 233 行**（070、071、074、080）；总计 **308 行**（产品源码 288、现有测试 18、依赖和锁文件 2）。081–087 为驳回，088–089 证据不足，均不计入。去重后项目累计 **3,135 行**，实际删除 **0 行**。
- 固定快照定向基线 **20/20**：`cargo test --locked --offline -p elves-core -p elves-harness --lib -j 4 --target-dir ../build -- --test-threads=1 owned_session_lease_exempts_self_blocks_others_and_invalidates_read_cache queue_edit::tests relay_config::codex_builtin_catalog::tests` 通过 16 项；复用同一 Harness 测试二进制执行 WSL 空批次锁门控、Claude 重启后通知未读、空闲摘除门禁和取消关闭调用后的租约释放，共另通过 4 项。WSL 锁用例没有执行真实 WSL 探测。
- 仅更新台账，未改产品源码、测试、清单、锁文件或用户数据，未提交。以上是 Windows 隔离原版结果，未实际删代码做删后回归，未启动正式服务或真实 Agent，未执行非 Windows 编译、真实 WSL 或更新安装验收。工作区 `HEAD` 已推进，实施删除前须将范围重新映射到拟实施的提交。

## 第七轮：构建、历史验收、测试夹具与前端资源

固定快照：`4429c2960759d5921e8a11494a29fd2b66c26806`，树 `5b4e09564693330149734fd6190e149453e4abf7`。优先追查旧管理页构建输出的生产、手工和测试用途，再核对脚本导入、共享测试夹具、资源清单和历史验收入口。路径和行号均以该快照为准，不用推进后的 `HEAD` 替代。

| 编号 | 涉及代码 | 删除原因 | A 的证据 | B 的对抗结果 | 最终裁决 | 预计删除行数 | 验收方式 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 090 | `scripts/check-arch-ratchets.mjs:26,28,30–31,33–35,37–38`，`parseInternalKeyDefinitions`、两项 jscpd 工具及七项 Mock 计数辅助绑定 | 门禁曾在文件内使用辅助实现；现行实现只需保留部分本地绑定和独立重导出 | TypeScript 诊断定位 10 个本地未用绑定；同名 `export … from` 并不读取这些绑定 | 独立区分导入和重导出。潜在反例是删掉同名公开入口会中断外部调用和现有测试；主会话仅在内存省略上述导入，56 个导出名和 10 个相应重导出对象均不变 | 部分删除 | 8 | 只删 8 个导入整行及 `:28` 的 `parseJscpdScriptArgs`、`resolveJscpdEntry` 两个词元。保留 `:42–64`、模块加载和现行门禁；复跑架构门禁用例 |
| 091 | `scripts/workspace-tabs.test.mjs:5,18–20,25` 的文件图标、时间格式、DOM 和文本菜单绑定；`scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5` 的 `stub` | 测试已通过实际模块或 loader 提供桌面标签、移动端叠层和重连替身，旧局部导入无使用 | A 检查直接绑定及相应测试，`workspace-tabs.test.mjs:7457` 用的是 `realFormat`，后续三项是 Mock 属性；内存省略前后工作区选定用例各 3/3、重连用例各 1/1 | B 追查 ESM 初始化：图标表和 DOM 工具不自动装配界面，菜单监听在显式安装时执行；`channels.js:60–65` 的 Android 探测仍由工作区测试 `:4` 直接导入触发，`format.js` 仍由 `:17` 导入。两处 `stub` 不是 loader 或 DOM Mock 的调用对象 | 确认删除 | 4 | 只去掉 `:5,18–20` 四行和各处 `stub` 词元；保留模块加载器、重连 DOM 工具及所有断言。复跑工作区和 Harness UI 状态测试 |
| 092 | `scripts/harness-e2e.mjs:19` 的 `verifyQueueRecoveryStage` | 主编排脚本不再直接绑定队列恢复校验器，校验由证据模块完成 | A 定位未用导入和现行证据模块调用 | B 确认 `scripts/harness-e2e-evidence.mjs:1708,2327` 仍定义并执行报告中的队列恢复校验；误删下游函数会降级验收。仅省略本地绑定时，主编排模块的 36 个公开名称不变 | 确认删除 | 1 | 保留下游队列恢复校验、编排和证据失败路径，复跑 `scripts/harness-e2e-evidence.test.mjs` 相应用例 |
| 093 | `scripts/check-test-source-reads.mjs:15` 的 `relative` | 路径工具改用其余绑定，此名字不再参与运行时源码读取统计 | A 分开核对局部名字和整个观察脚本；不因所查 CI 未触发就提议删工具 | B 核实动态路径读取归集和基线只许收紧仍可主动执行，已有用例能检出超标；省略 `relative` 后 10 个公开名称不变 | 确认删除 | 0 | 只删同行词元。保留 `join`、`resolve` 及脚本，复跑 `scripts/check-test-source-reads.test.mjs` 的运行时读取观察项 |
| 094 | `.github/workflows/main-tests.yml:58–66`、`pr-build.yml:115–123` 的管理前端双构建；`crates/elves-assets/build.rs:81–84`、`scripts/dev-harness.mjs:56`、`apps/elves-android/app/build.gradle:182` 的旧资源排除 | 候选理由：Tauri 消费 `dist/manager`，不是 `assets/harness/management`，旧页不应随 Harness 发布 | A 从 `apps/elves-management/vite.config.ts:55–61` 追到两个构建输出，并证实正确排除时有无旧页的 Rust 资源表逐字节相同 | B 找到 `crates/elves-harness/src/desktop.rs:694–715` 的管理页 404 边界。主会话隔离去掉排除条件后，只有输入中存在旧页时 `/management/index.html` 才进入供 `http_api.rs:382–387` 注册的表；没有旧构建输入，两种正确性不同的实现会得到相同资源表，验收无法发现这类错包 | 驳回删除 | 0 | 保留 CI 的负向输入和各端排除规则；按现有流程检查管理页不可由 Harness 提供，同时独立管理器可用。此轮只跑资源生成对照，未跑真实 HTTP 或 Vite |
| 095 | `apps/elves-management/scripts/build-frontend.mjs` 全文件 84 行、`package.json:9–10` 的 `build` / `build:frontend` | 候选理由：正式客户端和独立管理器不消费旧缓存入口生成的目录 | A 沿三个 `scripts/build-windows-*.ps1` 核实正式构建使用独立产物 | B 找到仍可用的 `npm run build` → `build:frontend` 手工入口，负责输入与产物校验、缓存命中和 `--force`。`docs/build-performance.md:33` 另有 `vite:build` 的参数透传合同，两者不能互相代替，也不能用 `build:manager` 代替 | 驳回删除 | 0 | 保留两条手工构建合同、`check:harness` 及独立管理器构建；不要以正式打包成功替代对这些入口的验证 |
| 096 | `scripts/harness-e2e.mjs::adoptRemoteAccessE2EThread`（`:495–625`）、`recoverRemoteAccessEnvironmentLease`（`:1459–1506`） | 候选理由：在仓内看不到普通编排调用 | A 从导出和调用关系分出人工接入及中止恢复入口 | B 按 `docs/remote-access-e2e.md:261,305` 构造反例：外层真实 UI 创建会话后，用原始创建回执、同轮 marker 和目标身份接入；进程中止后用原 scope 和 leaseKey 幂等归还环境。删除分别丢失外层验收关联和异常恢复，正常编排不能接替 | 驳回删除 | 0 | 保留文档合同与符合身份约束的证据，恢复过程不重发、不改原业务结果；本轮未执行真实 E2E 或故障注入 |
| 097 | `scripts/fixtures/agy-discovery/cases.json` 169 行；`scripts/fixtures/session-deletion/agy-prepare-cases.json` 436 行、`claude-prepare-cases.json` 132 行 | 候选理由：不在产品包内，文件名像旧脚本数据 | A 枚举 3 份共享 JSON，共 24 个场景，并定位 Rust `include_str!` 与 Python 加载器 | B 核对 Harness 的 `antigravity/local_store/tests.rs:2310`、`session_deletion/agy.rs:2104` 和 `claude.rs:650`，以及 `scripts/agy-discovery.test.py:22`、`session-deletion.test.py:23,412–432`。两种实现共用发现、身份和删除准备的预期值；两个 CI 均执行相关测试，产品规范 `product-behavior.md:1247,1331` 仍要求双实现 | 驳回删除 | 0 | 保留双端夹具与测试；干净归档包含三份 JSON，不能只跑消费端之一或从另一套复制预期值 |
| 098 | `assets/harness/` 下的 `features/appearance/dialog.js` 1,865 行、`markdown-renderer.js` 1,387 行、`vendor/mermaid.esm.js` 4,296 行、`ui/image-zoom.js` 117 行、`style.css` 10 行 | 候选理由：入口图按静态导入扫描时未遍历延迟模块和 CSS | A 核对入口脚本、按需资源及资源清单，不将未见普通 import 当作死代码 | B 追到 `assets/harness/login.js:505–519`、`shell.js:724–730` 的外观动态导入、Markdown 和图片预览的按需入口、SW 延迟清单及现有 UI 用例；`style.css` 直接加载五个分层样式。删文件会破坏登录或工作区外观、图表、媒体预览或布局 | 驳回删除 | 0 | 保留延迟加载及页面样式，按现有 UI 用例覆盖各入口；本轮不声称完成浏览器验收 |
| 099 | `assets/harness/cache-recovery.html` 21 行、`cache-recovery.js` 248 行；`crates/elves-assets/build.rs` 的 `web_assets` 表 | 候选理由：恢复页不在普通清单中，旧二元组资产表看起来已被带哈希的表替代 | A 核对清单生成、恢复页和嵌入包的两种读取接口 | B 找到 `assets/harness/index.html:222` 的恢复入口、`crates/elves-harness/src/http_api.rs:313–320,413–414` 的单独 no-store 提供，`tests/auth_and_transport.rs:1410–1411,1467` 同时约束「不入清单」和「可访问」。同一 `http_api.rs:383` 仍消费 `web_assets()` 注册路由，带 SHA-256 的表另供 HTTP 清单及 Windows 缓存；Android 和 PWA 也有独立清单消费链 | 驳回删除 | 0 | 保留恢复页、路由表和清单，复跑现有缓存恢复用例；不在真实服务上模拟资源损坏 |
| 100 | `assets/harness/icons/elves-logo-light.svg` 全文件 13 行 | 候选理由：仅查 Harness 页面引用时看似只有暗色资源生效 | A 将源码删除与仅裁剪某端包内副本分开 | B 找到 `apps/elves-management/src/ManagementApp.tsx:48` 的实际导入及品牌生成脚本。整文件删除会影响独立管理器浅色资源，不能只按网页资源图决定 | 驳回删除 | 0 | 保留品牌源文件、管理器浅色展示和生成入口；分发副本另见 102 |
| 101 | `docs/validation/image-preview-window-20261023/index.html:55`，内联 `dataset.galleryReady` 标记 | 线索：画廊主体是静态 HTML，标记不像展示所需 | A 分离同行脚本与闭合标签，保留正文和 18 张归档截图 | B 未找到仓内读取、属性选择器或调用记录，历史也未说明同步合同。主会话复核脚本确实会写入 DOM 属性，未做画廊渲染或采集对照，静态无读点不足以确认是否可以清除标记 | 证据不足 | 0 | 暂保留；补证仅针对标记的真实消费者和渲染结果，不提出移除 HTML 或图片。同处删词元也不计整行 |
| 102 | `assets/harness/icons/elves-logo-light.svg` 的 Harness 分发副本，非源文件 | 线索：如果某个消费者只用暗版，也不能推断全部资源交付端均不用浅版 | A 查到 Windows 和 Android 打包、PWA 缓存均不只按 JS 静态依赖消费资源 | B 反证源文件可达（100），并指出 Harness 资源清单会向各端公布。现有对照仅验证旧管理目录，未证明只裁浅版副本对资源清单、外观和缓存都无影响，也未确认能以纯删除完成 | 证据不足 | 0 | 在明确分发合同前保留，暂不改资源包、清单、生成逻辑 |

### 计量明细与验证

- **确认删除 5 行**（091、092；093 只删同行词元），**部分删除中确认可删 8 行**（090）；094–100 驳回，101–102 证据不足，不计行数。合计新增 **13 行**，与 001–089 无重叠；`docs/validation/remote-ui-20261018/button-sizing/serve-preview.mjs` 的 25 行和同目录 README 手工启动说明已计 003，不重计，保留自包含按钮页、截图及测量。`assertOwnedState` 的未用 `ctx` 参数只是线索，未完成对抗，不列为删除目标。
- Windows Node `22.23.4`、TypeScript `5.9.3`：固定快照下扫描 110 个 `scripts/**/*.mjs` 得 64 条未用诊断，其中 18 条在导入，诊断数量不等于可删量。使用 `node --test --test-name-pattern` 分别运行选定架构门禁 3/3、E2E 证据 2/2、工作区 3/3、CLI 文件发现和重连合跑 2/2、运行时源码读取观察项 1/1。架构门禁初测的两项失败源于隔离快照未能按本地路径找到 TypeScript，补齐锁定版本后同条件通过。仅在进程内拦截指定导入行再跑工作区 3/3、重连 1/1；无新测试或断言，不是全库回归。
- Windows Rust `1.100.1` 独立编译、运行固定快照的资源生成脚本：分别给隔离输入加入和不加入旧 `management/index.html`，两份 `web_assets.rs` 的 SHA-256 均为 `93D4C7E0330B8E435F967260D379D0265FFA148C5CC493EFDC066811F58F0FBF`。仅在另一份隔离编译输入中省略排除条件，结果为 `ROUND7_NEGATIVE_FIXTURE_DISTINGUISHES_EXCLUSION_REGRESSION: artifact present=True absent=False`。这验证了负向输入的判别力，不等同完整 `cargo test`、真实 HTTP 请求或 Vite 构建通过。
- 本轮仅维护本台账，实际删除 **0 行**，未提交、未推送。未执行真实 Agent、WSL、浏览器、Android 打包、安装或发版验收。实施前需把固定快照的行号映射到拟实施提交，再运行表中对应的既有验收。

## 第八轮：废弃代码防回流测试

固定快照：`9ec7398630bcf6f094e37c6ee51cc607f59827d0`，树 `89a423e4eb7221dd6d20ef948e99c2e4d5f0f29e`。从 `scripts/` 的 47 个独立 Node 测试文件、20 个 UI 分片、4 个 Python 测试文件，以及含 Rust 测试标记的 244 个文件和 Android 的 3 个 JVM 测试文件中筛查旧文件、导出、路由、控件、文案和布局标记。「防回流」指专查退役产物或实现痕迹是否再出现，不等同于为当前产品验证“不能发生某事”。这是检索与重点对抗抽查，不是逐用例全量突变。

| 编号 | 涉及代码 | 删除原因 | A 的证据 | B 的对抗结果 | 最终裁决 | 预计删除行数 | 验收方式 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 103 | `scripts/harness-core-primitives.test.mjs:8,2734–2738`，`[P2-6]` 的三份旧 VM 夹具存在性检查 | 核心状态 setter 用例顺带重复了同一文件禁止检查 | A 找到 `harness-source.mjs`、`harness-ui-state/shared-core.mjs` 和 `shared-harnesses.mjs` 两处逐路径检查；此处的 `existsSync` 只服务该块 | B 核对 `scripts/harness-test-infra.test.mjs:511–513` 同根路径、同三文件，两套 CI 组合执行。主会话模拟文件出现，省略重复块后，专用卫生测试仍失败，七个 setter 用例通过 | 部分删除 | 6 | 保留 `:2740` 后的实际 setter、修订号与活绑定断言及卫生测试；标题 `:2733` 和注释 `:2740` 只移除旧描述词元 |
| 104 | `scripts/harness-ui-state/01-navigation-settings.case.mjs:477–480,531–532`，命名方案 A 的退役阈值 DOM/CSS 类检查 | 旧选择器不是用户合同，当前按控件、行数和行为验收 | A 定位 `.conversation-naming-thresholds-row` 的 DOM/CSS 断言；`:471–476` 已检查更新卡片只有一行且无消息数、字数输入框 | B 核实这两段没有单独覆盖不同状态。主会话在真实模块里只恢复类名，原断言失败；省略后仍能检出新增阈值输入。只恢复旧 CSS 也不会影响现行底栏间距和静默命名检查的判别 | 部分删除 | 6 | 只删旧类检查及只供它使用的 `sheet`；保留卡片结构、可访问名称、文案、保存、只读和离线用例；`:2278` 已计 014，不重计 |
| 105 | `scripts/windows-remote-titlebar.test.mjs:107–108`，窗口标题测试读取 capability JSON 后匹配旧权限名 | 旧权限字符串黑名单重复实际能力分配的精确断言 | A 分出当前原生标题同步、Rust 旧函数名断言和 capability 旧字符串断言 | B 核实 `:234–270` 已精确比较 `content-appearance` 等权限组、拒绝 `core:window:*`，正式版与 Debug 共用相同安全配置。主会话省略两行后两项通过，在同一 capability 增加额外权限名，保留的精确列表仍失败；它不等于测试了权限组内部 `commands.allow` 的所有变化 | 部分删除 | 2 | 保留 `:106`、窗口标题同步、正式与 Debug 能力矩阵；不改 ACL、IPC 注册或原生窗口逻辑 |
| 106 | `scripts/conversation-pane.test.mjs:1040`，旧 `core/main-session-bridge.js` 的文件存在性断言 | 同一文件名已由现行资源门禁精确拒绝 | A 找到 `scripts/check-harness-assets.mjs:565–566,1356–1359` 的路径拒绝和标准 `check:harness` 入口 | B 确认所用 TypeScript 和 `npm run check` 在两套 CI 中均可用，旧路径即便无引用也能被门禁检测。主会话用无调用的合成源验证旧桥和旧 `pane-composer.js` 均被拒绝；单跑此测试文件不替代资源门禁 | 确认删除 | 1 | 保留主面板挂载、读写边界和扫描器自检。旧 `pane-composer.js` 的两行已计 012；实施 012、106 后可同时删 `:4` 的 `access` 同行词元 |
| 107 | `scripts/harness-ui-state/12-instances-ui-components.case.mjs:1262`，远程官方 WebSocket 状态下旧探测按钮 ID 断言 | 同一渲染器、同一官方状态下的重复检查 | A 找到 `11-compaction-fork-scheduled.case.mjs:5395` 另一处同 ID 检查 | B 核实 `assets/harness/features/settings/instance-settings.js:1254–1266,2259` 的公共渲染不按本机或远程分支处理官方开关。临时在公共渲染中恢复探测按钮后，两处原断言都失败；省略远程重复项后，保留项仍失败 | 确认删除 | 1 | 保留 `11:5395`、官方开关只读、远程 API 设置入口隐藏与本机自定义 provider 可切换等现行断言，不删除其他 WebSocket 探测或恢复用例 |
| 108 | `scripts/harness-ui-state/01-navigation-settings.case.mjs:530,2110`，命名更新页旧说明与失败提示 DOM | 旧文案和类名用于验证仍有效的用户可见边界 | A 找到正向精简文案、卡片结构、旧提示类检查和后台静默的独立用例 | B 复核 `docs/product-standards/core/product-behavior.md:606,612`：正确精简文案可以和错误说明同时出现；设置页不显示失败提示条，与后台失败不弹全局 Toast 是两件事。隔离中把旧阈值说明追加到正确文案时，`:530` 能检出，省略后其他断言通过。`:2110` 仍保护空状态不出现该失败条；它并非任意类名下都能检出的完整行为断言 | 驳回删除 | 0 | 保留这两处及 `16-ws-binary-media-collapsed.case.mjs:1444` 的 Toast 和手动失败反馈验证；不把旧失败 CSS 检查 014 混入 |
| 109 | `scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:5370–5371`，旧默认模型与思考深度 ID | 名称虽旧，仍是防止现行实例设置重新提供被禁用的默认栏 | A 找到两条 ID 断言和现行分组顺序检查 | B 指出 `product-behavior.md:415,501` 仍要求从输入区按实例记忆，而不是由设置页提供实例默认值；把旧控件加进已有分组不会改变标题顺序，现有正向断言不能替代 | 驳回删除 | 0 | 保留默认栏边界与模型选择记忆的两种测试，不改现有设置页 |
| 110 | `scripts/mcp-settings.test.mjs:417`，MCP 主界面禁止「未纳管或存在差异」 | 词语源自旧实现，但反映当前只统计未纳管项、已纳管差异另看 | A 找到同用例当前角标和正确提示的 `:415,418` | B 核实 `assets/harness/features/settings/mcp-settings.js:79,87`、`crates/elves-harness/src/mcp/reconcile.rs:472–474` 和 `mcp/tests.rs:771–787` 分别控制提示和发现数据；Skill 仍可使用类似词语。主会话给正确提示追加旧说法时，此断言失败，省略它则通过 | 驳回删除 | 0 | 保留正负文案及后端「已纳管但有差异不计入发现」用例，不按全局旧术语删测试 |
| 111 | `scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:956,994,1296`，旧思考深度术语断言 | 旧词仍是现行术语统一规则的反例 | A 找到子智能体提示、关联会话展示及原生确认卡的旧词检查 | B 核对 `assets/harness/display-labels.js:4–8` 和 `product-behavior.md:564`；这些是不同输出位置。显示了正确术语不代表同一路径没有额外旧术语，未找到覆盖相同位置的等价断言 | 驳回删除 | 0 | 保留各输出位置的当前术语检查，不连带删技术日志的产品例外 |
| 112 | `scripts/harness-core-primitives.test.mjs:3212`，管理器 `harness-bridge.css` 不引用整个 `assets/harness/style.css` | 候选理由：断言表面只禁止旧样式路径出现在注释里 | A 按断言消息将其列为只检查过期注释的候选 | B 指出它也能拦截真实 CSS 导入：`apps/elves-management/src/ManagementApp.tsx:45` 确实加载 bridge，导入整个样式会把布局、会话及功能层带进管理器。隔离中解析得到旧导入目标确实存在，原断言失败，省略它后其余正向检查通过 | 驳回删除 | 0 | 保留这一位置的直接导入检查；它不覆盖任意 TSX 位置，也未做 Vite 构建或实机视觉验证 |
| 113 | `scripts/harness-core-primitives.test.mjs:772–786`，`buildComposerAddMenuOptions` 的旧参数调用 | 候选理由：当前产品入口已经传入统一 guard，旧离散参数似乎无人用 | A 追到 `assets/harness/features/composer/session-menu-controller.js:1989`，现行调用传 `guards` 和 `scheduledDisabled: null` | B 查到 `composer-rules.js:1417–1425,1495–1497` 仍保留兼容与显式覆盖，`scripts/session-model.test.mjs:291–302` 仍测试无 guard 调用。该块还精确验证共用菜单顺序；单删会缩小断言，不是删除一个禁止旧功能出现的检查 | 驳回删除 | 0 | 保留菜单顺序、禁用状态和兼容契约，不趁本轮改参数或迁移测试 |
| 114 | `scripts/conversation-pane.test.mjs:503–507`，旧 iframe 标记扫描器自测 | 用例名字虽与已删架构相同，断言对象是仍在运行的资源门禁 | A 区分三条合成样本与运行中的主、侧、子会话 ID 验证；HTTP 路由测试只查可访问行为 | B 核对 `scripts/check-harness-assets.mjs:452–466,1339–1355` 的 CI 入口；样本证明扫描器能拒绝仍未挂载的旧标记且接受正常源。删样本会丢失扫描器自测，不能用实际 HTTP 404 代替，也不能把它描述成禁止所有 iframe | 驳回删除 | 0 | 保留正反样本、主/侧/子 DOM 行为及现行预览 iframe 的独立测试 |
| 115 | `scripts/conversation-pane.test.mjs:633–636,640`，旧 `/side-thread` 路由/嵌入例外和 Windows 白名单的文本检查 | 候选理由：真实 HTTP 回归已经验证公开入口的部分结果 | A 找到 `crates/elves-harness/src/tests/auth_and_transport.rs:1360–1464` 的公开资源清单、旧路径 404 及当前安全头 | B 确认公开 HTTP 比源码匹配更直接，但不能以它推断全部入口等价。主会话核对 `crates/elves-harness/src/http_api.rs:372–411`，本机 `desktop` 分支可独立注册路由，公开端 404 不覆盖本机分支或 Windows 白名单；未做同授权状态、同入口的替代验证 | 证据不足 | 0 | 暂保留文本检查及 `:637–639` 的现行头部约束；本轮不启动 HTTP 服务，也不为此新增防回流测试 |
| 116 | `scripts/windows-remote-titlebar.test.mjs:567,573`，托盘旧菜单项和公共分发旧 ID 检查 | 两处不是重复的旧名称检查，分别约束显示与分发 | A 找到托盘项和帮助菜单的现行正向清单及共享 dispatch 检查 | B 追到 `apps/elves/src-tauri/src/desktop.rs:2541–2546`、`app_menu.rs:1169–1183`、`app_bar.rs:1207`，分发还服务文件、帮助和调试菜单。仅查托盘显示不能保护公共分发；独立窗口正常最小化/最大化不走这些旧菜单 ID | 驳回删除 | 0 | 保留托盘和公共菜单测试、帮助菜单的检查更新入口；不误删当前窗口控制 |
| 117 | `scripts/check-arch-ratchets.test.mjs:670–682`，旧窗口字段标识符、字符串键和注释样本 | 直接为防旧字段回流而写，但现行 0 上限门禁依赖它验证检测器 | A 分开了旧字段子块和相邻仍有效的相对导入兜底测试 | B 核对 `scripts/arch-ratchets-r14.mjs:217–230`、`scripts/check-arch-ratchets.mjs:2670–2684` 与两套 CI：这是检测旧属性和同名字符串键的显式正例。没有样本时，检测器失效可能在干净库上继续报 0 | 驳回删除 | 0 | 保留检查器测试与退役期限测试；两项选例在基线通过，不把门禁执行成功当成检测器已被验证 |
| 118 | `crates/elves-harness/src/desktop.rs:456` 管理边界；`crates/elves-core/src/legacy_migration.rs:1155` 旧目录迁移；`crates/elves-harness/src/claude/tests.rs:637` 显式释放；`apps/elves/src-tauri/src/devtools_debug.rs:1410,1462` 本机 WebView2 安全 | 这些负向回归看似涉及旧架构，但测试的是现行能力 | A 从 Rust、Python 与 Android 测试入口筛查，将已计 048–050 的 Claude 旧终端夹具和实际源迁移分开 | B 核对远程请求不能取得本机管理权限，升级要保留旧数据来源并跳过运行态文件，显式释放仍用于外部占用且不释放自有进程，Elves 自身 WebView2 调试仍检查来源和目标。未找到可以互相替代的证据；迁移用例不是字节级未改证明，释放用例也不是真实进程实测 | 驳回删除 | 0 | 保留授权、迁移、占用和调试来源回归；本轮没有确认 Rust、Python 或 Android 的整条测试可据此删除 |

### 计量明细与验证

- **确认删除 2 行**（106、107），**部分删除中确认可删 14 行**（103–105），均为测试文件内物理行，合计新增 **16 行**。108–114、116–118 驳回，115 证据不足。006、010、012–014 已登记的旧样式、旧属性、旧路径或旧类检查不重计；本轮实测重合的 012、014 合计 3 行仍留原序号。未发现可有证据地整删的测试用例或测试文件。
- 从固定 Git 对象隔离归档，用 Windows Node `22.23.4`、TypeScript `5.9.3` 跑 `node --test --test-name-pattern`：设置、MCP 和 Windows 原生选例 9/9，当前实际实例页另 1/1，会话架构、核心 setter 和测试卫生 4/4，ARCH-R14 两项 2/2，菜单和样式桥接两项 2/2。未做全库或多端实机回归。
- 只在测试进程内改输入或省略精确断言，不修改跟踪文件。模拟旧文件存在时，原版四个检查全失败；省略重复项后通过 3 项，卫生测试仍识别旧 VM 夹具，同时资源门禁仍识别两个旧会话文件；无旧文件时省略版 4/4。旧阈值类只复原类名会击中旧断言，真实多出阈值输入仍被现行结构断言拦住；删除旧 CSS 检查后当前底栏间距错误仍被检出。假权限和共享 WebSocket 探测按钮分别被保留的能力矩阵与公共渲染用例检出。
- 反向对照：在正确命名说明和正确 MCP 提示后追加错误旧说明，原版 0/2、去掉两条否定断言后 2/2，因此保留；在 bridge 对照文本中加入指向实际存在的完整 Harness 样式的 `@import`，原断言失败、省略后其余检查通过，因此保留。对照仅覆盖选定场景，不代表真实 Vite、窗口、WSL、Agent 或 HTTP 服务验收。
- 本轮只更新台账，实际删除测试或业务代码 **0 行**，未新增测试、未提交、未推送。工作树 `HEAD` 已推进，实施前须以拟实施提交重新映射行号，再跑表内现有验收。

## 第九轮：模块覆盖、Android 原生与 Windows 交付

固定提交 `750c06206898b3415188ef4fcb7b23c05d69a1ca`，树 `fb5d66edbce971e86508608576aa0f1528615eaf`。以干净 `git archive` 统计固定树，并与 `git ls-tree -rlz` 的 2,020 个跟踪条目核对；文本归档的 CRLF 转换按 Git blob 内容归一校验。本轮确认 **89 行**，不是 874,897 行逐行判定后的剩余量。Windows 宿主、Android 及下表已复核的发布入口在验收时的 `HEAD`（`ea6191d`）与固定提交之间无相关文件差异；其他模块仍按固定提交解释。

### 模块规模与本轮覆盖

统计后缀：`rs js mjs cjs jsx ts tsx mts cts html css java kt kts gradle py ps1 psm1 sh bash bat cmd nsi nsh c cc cpp h hpp swift go rb lua sql`。计所有物理行（含空白、注释和符合后缀的测试、vendor、文档工具），不计锁文件、一般配置、二进制和无后缀文件；与第一轮母集口径不同。表中「盘点」只计量，「筛查」只找线索，「追踪」「对照」只覆盖列出的调用链或候选。

| 模块 | 文件 | 物理行 | 本轮覆盖 |
| --- | ---: | ---: | --- |
| `crates/elves-harness` | 291 | 351,014 | Rust 模块名筛查；追踪会话存储调用，非全条件可达性 |
| `scripts` | 128 | 219,514 | 追踪 Windows 交付及 Android 测试引用；其余未在本轮专项核验 |
| `assets/harness`（不含 vendor） | 243 | 148,353 | 追踪 WebView 页内历史恢复；其余沿用前轮专项 |
| `crates/elves-core` | 74 | 65,534 | Rust 模块名筛查；核对安装迁移与关停约束 |
| `apps/elves-android` | 51 | 22,843 | 追踪 Manifest、资源和导航；七项候选做双变体 Java 对照 |
| `apps/elves-management` | 38 | 16,155 | 盘点；此前已有入口、资源和测试专项 |
| `apps/elves` | 28 | 15,568 | 追踪宿主模式、安装器入口及内嵌工具，未做安装验收 |
| `crates/elves-data` | 9 | 9,893 | Rust 模块名筛查；未重判整库 |
| `docs` 中符合后缀的文件 | 13 | 7,980 | 盘点 |
| `assets/harness/vendor` | 4 | 6,925 | 盘点；第三方替换不在本轮范围 |
| `crates/elves-protocol-types` | 6 | 4,668 | Rust 模块名筛查 |
| `crates/elves-session-store` | 6 | 4,465 | 追踪 Harness 读取、恢复、分页和正文水合调用 |
| `apps/elves-manager` | 4 | 1,347 | 追踪独立管理器的 `--proxy-service` |
| `crates/elves-assets` | 2 | 405 | 盘点；此前已有 Web 资源打包专项 |
| `crates/elves-unpack` | 1 | 163 | 盘点 |
| `signing` | 1 | 45 | 盘点 |
| 仓库根目录 | 1 | 25 | 追踪 Windows 手工构建入口 |
| **合计** | **900** | **874,897** | **规模，不可作为审计覆盖率** |

`scripts` 中 67 个 `.test.mjs`、`.test.js`、`.test.py` 或 `.case.mjs` 文件共 **180,735 行**，包含此前定向审查的用例，未全量验证。`crates` 和 `apps` 的 `src` 共 384 个 Rust 文件；排除 `lib/main/mod.rs` 和 `src/bin` 后的 359 个文件都能匹配模块声明或文件名文本。这个筛查未发现孤立文件，不是有效调用、宏或条件编译证明。`session_store_bridge.rs:354,363,376,396,411,542,570–572,612` 有生产调用，不能删除整个会话存储 crate。固定树中仍保留的 001、025、028 不重计。

### 独立裁决

Android Java 路径下文相对 `apps/elves-android/app/src/main/java/com/junxin367/elves/`。

| 序号 | 涉及代码 | 删除原因 | A 的证据 | B 的对抗结果 | 最终裁决 | 预计删除行数 | 验收方式 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 119 | `StartupStagingCleaner.java:1–74`：`cleanupOnce`、`cleanupAtProcessStart`、路径检查和递归删除 | 旧的启动时遍历全部服务目录的清理器，没有触发入口 | Java AST 找到无调用的 `cleanupOnce`；扩查固定树，余下方法也只有类内调用 | 两变体、Manifest、测试与配置均无加载入口；`MainActivity.java:98,171,733–735,1386–1394` 通过同一资源线程调用 `ResourceStore`，由 `ResourceStore.java:51–53,633–650` 首次按 origin 清理，`:359–360` 清理本次更新。`:browser` 进程不用它；`MainActivity.java:173` 调的 HEIF 清理另有职责 | 确认删除整文件；保留真实清理、并发门禁和 HEIF 文件回收 | 74 | 原版/省略版均通过缓存取消、重试、暂存与已发布资源隔离检查；实施后用测试设备验证中断下载、重启和继续加载 |
| 035（复核） | `BrowserSession.java:2134–2136,2141–2144,2169`：`canGoForward`、`forward`、`stepHistory` 的同行前进分支 | 旧原生前进入口未接 UI 或桥接 | 唯一 `stepHistory(1)` 在 `forward`；实际 `BrowserActivity.java:3611–3617` 只调 `canGoBack` 和 `back` | 查按键、JS bridge、JNI、反射及变体未发现前进入口；当前 `related.js:428–438` 通过浏览器 `history.go` 恢复预览的历史位置，不走旧 Java 方法。`:2169` 的 `goBack`、共同历史读取和地址更新有效 | 部分删除；两方法 7 行；同行只删 `else view.goForward();`，保留后退、WebView 历史和 028 原计量 | 7 | 双变体符号编译和 JVM 状态机 28/28；实施后验证系统返回、主页退出和 WebView 预览历史 |
| 120 | `ResourceStore.java:163–165`，`isTrial` | 旧的试用状态查询，不参与更新或回滚 | 包内无调用；只读 `trial`，与提交路径独立 | `MainActivity.java:1194,1559` 仍调用 `markReady`/`rollbackTrial`；`ResourceStore.java:51–70,167–184` 和 `ResourceStatePolicy.recoverInterruptedTrial` 仍处理恢复，不删状态或路径 | 确认删除只读方法 | 3 | 双变体编译、现有状态机；实施后验证冷启动试用中断、资源回滚和更新确认 |
| 121 | `WebViewVersionPolicy.java:76–78`，`detectChromiumMajor` | 只取旧的单一主版本号，无消费者 | 该包装只读 `detect` 的 `chromiumMajor` | `MainActivity.java:2689` 直接调用 `detect` 并消费结果；保留 ROM 异常时的 UA/包版本回退、诊断版本和最低门槛 | 确认删除包装方法 | 3 | 双变体编译、现有版本策略 5/5；实施后用设备核对常规 WebView 和不可读包信息 |
| 122 | `BrowserNavigationState.java:113`，`isLoadingStopped` | 未被引用的导航状态 getter | AST、固定树及测试未发现调用 | `:258` 仍用 `loadingStopped` 过滤停止后的迟到进度，`:479` 仍写入；保留字段和所有状态变化 | 确认删除 getter | 1 | 双变体编译、现有导航状态机 28/28；实施后验证停止加载和迟到进度 |
| 123 | `BrowserSession.java:1878`，`diagnosticPageUrl` | 未被引用的诊断 URL 读取包装 | 只转调 `redactDiagnosticUrl(url)`；未发现调用 | `:1702,2247,2316,2336,2359,2415,2433,2841` 仍使用 `:2554` 的脱敏器，生产诊断事件不随包装删除 | 确认删除包装方法 | 1 | 双变体编译、核对保留调用；实施后确认诊断 URL 仍脱敏 |
| 124 | `BrowserSession.java:2380`，`collectPerformanceSnapshot` 中 `SDK_INT < 19` | 低于现行安装下限 | `app/build.gradle:59` 两变体均 `minSdk 26`；`:2380` 与空值检查同行 | `:1143,1150` 仍调用诊断采集；必须保留 `webView == null` 和后续脚本。其他覆盖 API 26、27 的兼容分支仍有效 | 部分删除；只删 `Build.VERSION.SDK_INT < 19 \|\| ` 片段 | 0 | 双变体符号编译；实施后在 API 26 及现行设备核对诊断快照 |
| 125 | `scripts/installer/windows/Elves.nsi:1058,1084,1093,1108,1158` 与 `apps/elves/src-tauri/src/entrypoint.rs:95,107,145,228,335–356` | 旧名称易误判为已停用的安装和迁移入口 | 正式安装、卸载与升级脚本仍发出对应五个参数 | 五个参数均命中现行 Rust 分支；迁移失败在替换程序前中止，升级失败保留现场，`crates/elves-core/src/legacy_migration.rs:1461–1492` 仍约束关停顺序 | 驳回删除；会影响有运行中客户端的升级、卸载及旧数据保留 | 0 | 现有迁移、关停顺序测试；本轮未运行安装器 |

### 计量明细与验证

- **确认删除 82 行**（119–123）；**部分删除中确认可删 7 行**（035），另有 035、124 各一处同行片段不折算。合计 **89 行**，均为产品 Java，测试、脚本、配置和资源无新增。驳回 125；本轮无新增未闭环计量项，未专项覆盖的目录不等于无冗余。
- 手工构建脚本 `scripts/build-windows-installer.ps1` 的 285 行仍由 `build.ps1:15–17` 调用，也是 `CONTRIBUTING.md:32–37` 的手工入口；`.github/workflows/release-assets.yml:128–181` 的独立发版步骤不取代它。`apps/elves/src-tauri/src/main.rs:3–16`、`entrypoint.rs:3–50`、管理器的 `main.rs:3–12` 和 `apps/elves/src-tauri/build.rs:59–83` 分别保留服务启动、原生宿主与内嵌工具校验；它们不作为待删项。
- Windows 上用 JDK `17.0.20.1`、Android SDK 35、现有 WebKit `1.17.1`、Core `1.1.0`、OkHttp `4.12.0` 等依赖和各变体现存的 `R.jar`、`BuildConfig.java`，在隔离目录执行 `javac` 等价的 `--release 17 -g:none -proc:none -implicit:none` 符号编译。Debug、Release 均是原版 48 个 Java 编译单元、省略版 47 个（均含 `BuildConfig`）；每组只少一个 `StartupStagingCleaner.class`，其余 144 个 `.class` 中 140 个字节相同，变化仅在表内其余四个类。
- 两变体的原版、省略版均运行三项现有 `main` 入口：`BrowserStateMachineTest` 28/28、`HeifImagePolicyTest` 7/7、`WebViewVersionPolicyTest` 5/5。另在隔离目录直接运行 `ResourceStore.cleanupAbandonedStaging`：取消不删，重试删除遗留的 UUID 暂存目录，保留已发布内容和非匹配目录，同一 Store 重入不删除新建暂存目录。该检查绕过 Android `Context` 初始化，不等于 Activity 并发、真实下载、试用回滚或 WebView 实机验收。
- 未运行 Gradle、APK、NSIS、真实服务或真机；没有新增持久测试，也未删跟踪代码、提交或推送。删除实施前按目标提交重新映射行号，并跑表内现有验收。

## P1：存量测试与门禁清理

来源：Antigravity 会话 `70db1dc4-bb0d-4fb1-86a7-2862b41c64ac` 的 `full-test-and-ratchet-audit.md` 第四节，原报告基线 `843c22735`。P0 提交 `70de147e5` 已先行净减 14,808 行（含文档）。本次仅以 `70de147e5f3d6fac10fa909b5944fa0b371c7b6a` 为起点，按 `git diff --numstat 70de147e5 -- . ':!docs'` 统计。与纯删除候选不同，本节同时记下合并测试、迁入检查所需的新增行。行号指本次工作树，已删除项标注原位置。

| 编号 | 涉及代码 | 原预计净减 | 复核及裁决 | 删 / 增 | 实际净减 | 验收 |
| --- | --- | ---: | --- | ---: | ---: | --- |
| 126 | `scripts/` 前端用例，见下表 | 12,000–17,400 | 部分删除。合并同输入与同输出的重复夹具、同组已有实际交互覆盖的 CSS 检查；保留跨端、时序及可访问性差异 | 631 / 173 | 458 | 两份 CI 的 Node 文件清单一致，含全部 20 组界面用例 |
| 127 | `crates/elves-core/src/`、`crates/elves-harness/src/`、`crates/elves-session-store/src/tests.rs:1349` | 约 1,400 | 部分删除。合并错误矩阵、偏好保存、计价和存储的重复准备；不删除协议字段往返、缓存淘汰和手工联调 | 523 / 302 | 221 | Core、Harness 和会话存储定向测试 |
| 128 | `crates/elves-harness/src/` 的 `antigravity/queue.rs:760`、`antigravity/tests/{elicitation_and_queue.rs:823,discovery.rs:573}`、`claude_queue/tests.rs:842`、`claude/tests.rs:27` | 约 960 | 部分删除。并发取回、暂停、提交、取消共用队列准备；保留真实后端快照、错误码、顺序、图片来源、WSL 命令校验。Codex 的系统暂停和新旧轮次隔离不等于共享状态机 | 320 / 132 | 188 | `queue_edit`、`queue_input`、`queue_gate`、`claude::remote_queue`、Antigravity 队列及实例校验 |
| 129 | `crates/elves-harness/src/wsl_python.rs` 原 `389–1180,1316–1534`，`scan_direct_python_c_sites`、`scan_include_str_py_sites` | 约 950 | 迁移后删除独立词法扫描器。原脚本传输规则与正反例移入 130，不能裸删；运行态引导、编解码、管道、超时和执行许可测试仍在 | 1,011 / 1 | 1,010 | `wsl_python::tests`、7 个嵌入脚本和 12 个违规样本；此行只计 Rust 侧 |
| 130 | `scripts/check-arch-ratchets.mjs:542,2254,2930`、同名测试、`scripts/arch-ratchets.json`、`.github/workflows/{main-tests,pr-build}.yml` | 约 750 | 部分实施。删除重复 `cargo fmt`，三个 Mock 报告合一但六个上限独立，迁入 129。显式 `--quick` 仅用于日常自查，无参和 CI 继续全检。保留退役期限 | 140 / 208 | -68 | 完整门禁、快检、超限与资源缺失反例、两份 YAML 解析 |
| 131 | `crates/elves-harness/src/tests/r02_sqlite_history_read.rs:271`，原 `antigravity/mod.rs:3337`、`claude/discovery.rs:1206` | 约 450 | 删除两条针对已退场内存实现的逐字段对照及两个 `history_inline_for_test` 和 `history_from_memory_turns`。保留压缩指标，改用同一真实 SQLite 响应补水前后比较；不再声称与旧实现逐字段等价 | 548 / 20 | 528 | Claude、Antigravity 各 40 轮，`limit=4/10`；Phase B、崩溃窗口和双库写失败回滚 |
| | **合计** | **原报告总体估算见页首** | **129、130 合计净减 942 行；同一文件只统计一次** | **3,173 / 836** | **2,337** | |

### 126 前端裁决

| 分项 | 文件与实测入口（相对 `scripts/`） | 反例与保留范围 | 净减 |
| --- | --- | --- | ---: |
| 126.1 | `network-probe.test.mjs:855`、`conversation-pane-dom.test.mjs:1875` | 真实手机宽度用例已验硬离线草稿、发送禁用、审批焦点和菜单收起。将单独的上下文用量提示断言并入该场景，保留业务只读与定时编辑拦截 | 189 |
| 126.2 | `harness-ui-state/12-instances-ui-components.case.mjs:1566`、`18-skills-effort-approval-deck.case.mjs:4674`、`19-scroll-install-focus-catalog.case.mjs:323,1697,2573,3035,3078` | 19 已覆盖 LTR/RTL 和嵌套滚动，保留 18 的普通正文点击；删重复组件样式检查。焦点、4:6 位置及菜单退场有浏览器验证，保留高对比度、旧 WebView、管理器和特殊关闭状态 | 161 |
| 126.3 | `workspace-tabs.test.mjs:1757,8391` | 左右推栏共用动画断言，保留方向、尺寸、搜索框和 GPU 子块差异。手机和 Android 合并拒绝开标签的准备，但不删除导航、子智能体只读或授权边界 | 51 |
| 126.4 | `quote-references.test.mjs:856,2529`、`priority-sort.test.mjs:805`、`harness-test-infra.test.mjs:453`、`windows-remote-titlebar.test.mjs:445` | 精简选择器断言，保留产品规范 `product-behavior.md:842,844` 的宽度、间距和横滚。关于窗口旧函数名失效，验证 `apply_about_window_state` 内的原生调用；第 20 组 `:1887` 另验 DWM 与共享 Profile 隔离 | 57 |
| 126.5 | `windowed-transcript.test.mjs:2848–4205`、主侧与子智能体测试 | 驳回按轮次或主题整删。挂起期间完成、部分落盘、迟到补水、游标错位、主侧共看、跨端只读和标签重绑的触发顺序及可见结果不同 | 0 |

### 127–131 保留依据

- 127：`gateway/ir.rs:3205` 保留 ID 与签名缓存组合，`gateway/dispatch.rs:1805` 仍执行真实响应处理，`relay_rotation.rs:508` 仍测回退和成员变化。`layered_compaction/tests.rs:804` 合并六种 SSE 失败，`proxy_log/tests.rs:45` 仍区分三种 usage 结构。`instance_settings/tests.rs:1899,2034` 保留修订冲突和方案镜像，`tests/remote_api_and_media.rs:1417,1457` 保留 Skill 严格度、长度、数量和图片缓存字节限制。`antigravity/usage/tests.rs:1541` 仍验证未知价格与基础型号归一；会话存储将补水往返并入 WAL 中止恢复。
- 127、128：`crates/elves-protocol-types/src/item_ref.rs:1800` 的访问器往返不是无效样板。`codex/mod.rs:2772,2802,2871,2904` 的手工 smoke 含真实运行时、次序或耗时校验，不按纯打印清理。`antigravity/commands.rs:539` 调用自有 `reorder_with_expected`，不是共享的 `queue_input::reorder_visible_items`，保留重复 ID 返回 409 且不改原序测试；`codex/queue_gate.rs:955,1018` 保留真实状态转换。
- 129、130：复用 `stripRustProductionTokens` 和 `findMatchingToken`，`collectPythonTransport` 检查嵌入脚本与 `python -c` 实参。快检跳过四范围 jscpd；≥300 行函数、`export let`、预加载规模和 `!important` 只报告，不允许 `--quick --update`。`Cargo.toml:17` 仍为 `0.1.3`，`antigravity/mod.rs:1256` 和 `claude.rs:1233` 的旧 JSON 只读惰性导入计划在 `v0.1.5` 退役，`retirementDeadlines` 仍有对象。
- 131：`r02_phase_b_write_and_memory.rs:16` 和 `r02_crash_window_recovery.rs:18` 仍使用认证、数据构造及补水夹具，不能整文件删除。两后端 `limit=4` 均为 120,089 → 5,813 字节（95.16%），`limit=10` 均为 299,015 → 13,325 字节（95.54%），超过保留的 85% 门槛。

### P1 验收记录

Windows，Node `v22.23.4`、Cargo `1.100.1`。仅测试与工程检查，未调整生产实现、发布版本或既有数值上限。对 7 个混有测试的 Rust 文件，逐个比较基线与工作树经 `stripRustProductionTokens` 剥离测试后的词法内容，结果一致。`apps/`、`assets/` 无差异。

- **Rust 定向 271/271**：`cargo test --offline --locked -p <crate> --lib -- <过滤串> --test-threads=1 --quiet`。`elves-core` 137 项（`gateway::ir::`、`gateway::dispatch::`、`layered_compaction::tests::`、`proxy_log::tests::`、`relay_rotation::`），`elves-session-store` 全部 16 项，`elves-harness` 最终定向 118 项（下列过滤串）。较早的 226 项和复测 13 项有交集，不累计。未执行整个 workspace 或真实 Agent 手工联调。
- **Node 1,572/1,572**：解析 `main-tests.yml`、`pr-build.yml` 确认两份 `node --test --test-concurrency=8` 清单一致，按该清单在本机执行，最终无跳过。首跑主侧回执矩阵等待 `Page.loadEventFired` 超时，单独复测 2/2 和整组重跑均通过。`windows-remote-titlebar.test.mjs:453` 的旧 `sync_about_theme` 断言在 `git archive 70de147e5` 副本同样失败；`a5c499d7f` 已将其合入 `apply_about_window_state`，校正后关于窗口和系统主题用例 2/2 通过。临时副本与归档已清理。
- **门禁与格式**：`npm --prefix apps/elves-management run format:changed`、`npm --prefix apps/elves-management run check`、`git diff --check` 通过。`node scripts/check-arch-ratchets.mjs` 两次全检均 23/23；`npm --prefix apps/elves-management run dup:lock` 64/64，无新增锁定规则。jscpd 依次为前端生产 603、前端测试 2,115、Rust 生产范围 6,018、Rust 测试范围 745 行；按文件归类的 Rust 生产范围包含内联测试，不代表生产代码减少。未运行不覆盖 `.mjs` 的 slopo，本轮没有新增产品函数。
- **快检与反例**：`node scripts/check-arch-ratchets.mjs --quick --json` 15/15，额外报告 4 项规模并明确跳过 `duplicatedLines`。在内存中逐一抬高 6 项 Mock 计数，快检和全检的 12 次超限均被拦截；缺嵌入脚本、预加载资源缺失仍阻断，预加载仅字节超限时快检报告、全检阻断。没有保留临时探针。P0 无参全检单次 98.968 秒，P1 并行验收期间两次全检 132.075 / 194.021 秒，快检 23.006 / 18.545 秒；运行负载与检查范围不同，不能据此认定完整门禁有加速。

`elves-harness` 最终定向过滤串：

```text
wsl_python::tests:: r02_ r21_ scans_local_transcript_windows_by_group_and_normalized_model_pricing
queue_edit:: queue_input:: queue_gate:: claude::remote_queue::tests:: antigravity::queue:: elicitation_and_queue::
local_and_wsl_instance_ids_and_edit_replay_prompt claude_wsl_command_uses_shared_instance_validation instances::tests::
try_save_compaction_preference_validates_and_persists_all_keys save_preferences_patch_respects_expected_and_profile_sync
validate_skills_selection_enforces_bounds_and_strict_keys_mode image_registry_evict_for_insert_respects_count_and_inline_byte_limits
```

## P2：旧数据访问库、共享夹具与手工验收

来源：同一 Antigravity 会话的 `full-test-and-ratchet-audit.md` 第五节。基于 Windows `main`、P0 提交 `70de147e5` 上的 P1 工作树。用独立 Git 索引记录 P1 树 `70d865e262c3c4cb54b34ce983197dca280a446e` 和 P2 代码树 `1b5a757ad334efa260697c0fb67a9a9699b44b89`，两者均非提交，未修改正式暂存区。按 `git diff --numstat <P1树> <P2树> -- . ':!docs' ':!*.md'` 计入新增文件，两个本地树对象可能被 Git 回收。以下“原”指 P1 树。

| 编号 | 涉及代码 | 删除原因及原报告依据 | 独立反证与复核 | 最终裁决 | 删 / 增 | 实际净减 | 验收方式 |
| --- | --- | --- | --- | --- | ---: | ---: | --- |
| 132 | 原 `crates/elves-data/`、`crates/elves-harness/Cargo.toml:15,25`、`scripts/check-arch-ratchets.mjs:733` | 原生数据访问库已没有仓内产品调用，专属 SQLite 检查随之失去作用 | 081 的间接时钟依赖成立，089 的公开 API 也真实存在。补明已有时钟特性后分别核对 Harness、客户端和工作区依赖图 | 确认下线仓内库及专属检查；不涉及用户存档 | 9,927 / 6 | 9,921 | 库下线前 80 项；下线后独立编译、全目标编译、Rust 两组和门禁 |
| 133 | `scripts/harness-ui-state/` 中 20 个 `.case.mjs`、8 个共享文件 | 原报告把 48,463 行顶层私有代码作为候选，估净减 18,000–25,000 行 | 顶层函数还包含直接断言、真实模块加载及交互编排；统一节点也曾改变事件接线、滚动高度和媒体释放，已按场景保留差异 | 部分删除，仅合并等价夹具与默认值 | 2,184 / 640 | 1,544 | 同名 1,003 项、直接断言逐文件比对、5 个双向故障对照 |
| 134 | 原 `crates/elves-harness/src/` 下 6 个文件的 8 个 `#[ignore]` 用例 | 原报告建议删除或外迁 1,466 行重型联调 | 默认不跑不等于无效；仍验证真实进程、断开恢复、文件权限、资源释放与外网凭据校验 | 驳回直接删除，迁到 `src/tests/acceptance/`，保留原筛选名 | 1,466 / 1,469 | -3 | 6 份源码比对、编译、全部及忽略名单核对；未运行实机联调 |

### 132 下线边界

- 原 `src/lib.rs:1–17` 导出 `markdown.rs:7` 的 `export_markdown_from_paths`、`provider_sync.rs:300,365` 的同步及保护入口、`storage.rs:35,174,241` 的原生删除、`SQLiteStorageAdapter` 与会话目录聚合。仓内移除调用的历史见 `9d4ada9de`、`2863b141a`。现行 Codex 列表和读取经 `crates/elves-harness/src/codex/catalog.rs:119` 的 `thread/list`、`codex/reads.rs:673` 的 `thread/read`；`apps/elves-manager/src-tauri/Cargo.toml:18` 依赖 `elves-core`。未发现仓内独立发布该库的工作流。仓外自行引用这些公开 API 的代码不在验收范围，不能声称 `elves-session-store` 已替代导出或供应商同步。
- 原库 9,783 行 = 非测试 Rust 6,044 + `tests/` 3,365 + `storage.rs:2450–2799` 内联测试 350 + 清单 24。按整文件和完整内联块计测试相关 3,715 行，含 `tests/common/mod.rs`，区别于原报告 3,623 行的估算。下线前 `cargo test --locked --offline -p elves-data -- --test-threads=1 --quiet`：内联 9、Markdown 4、供应商同步 29、目录 10、适配器 28，均通过。这些是随库退役的测试，不是原本失效的测试。
- `session_metrics.rs:102` 仍调用 `Utc::now()`。原 Harness 只声明 `std`，`cargo tree -p elves-harness -e normal,build,features -i chrono` 显示 `clock` 来自旧库。现由 `crates/elves-harness/Cargo.toml:24–25` 直接声明 `clock`。在归档副本分别对 `-p elves-harness`、`-p elves`、`--workspace` 比较 `cargo tree --locked --offline --all-features -e normal,build --prefix none --format "{p}:{f}"`，去本地路径和重复标记后为 304→303、461→460、464→463，均只少 `elves-data v0.1.3`。锁文件只删 18 行，未升级依赖。
- 移除工作区成员、两个发布 profile 专项、路径依赖、`countElvesDataDirectSqliteOpens` 的采集和裁决、`scripts/arch-ratchets.json` 对应基线、专属测试及 `scripts/dup-tools/slopo.ignore.txt` 的一个过期条目。未放宽其他阈值，未删除 `ELVES_DATA_DIR`、原生 CLI、现行 SQLite、安装迁移和恢复逻辑。同步模块说明与总体架构图，历史发布和验收记录保留。

### 133 夹具裁决

按物理行统计，20 组用例 104,655→103,155，整个目录 110,655→109,111。P1 已有 20 组引用 `modules.mjs`、18 组直接引用 `element.mjs`。按 TypeScript AST 只取文件顶层 `FunctionDeclaration` 的源码范围，P1 共 43,657 行，其中 147 个含 `assert` 或 `assert.*` 调用的函数覆盖 21,086 行；`verify*` 函数覆盖 14,454 行，两者有重叠。这些是函数范围，不是断言本身行数，也不是可删行数。原估算不作为删除配额。

| 编号 | 共享入口（相对 `scripts/harness-ui-state/`） | 被替代的重复代码与保留范围 |
| --- | --- | --- |
| 133.1 | `element.mjs:54,287,319,345,376,414` | 01、03、04 的 `createDomEnv` 复用树、控件、选择器和事件；10 的 `WorkspaceElement` 保留工作区尺寸、文本和点击；13 的 `DomNode` 保留跨节点捕获、冒泡顺序与对话框。01 的文字逐层采集、03 的未写高度、04 的节点归属检查不可抹平。 |
| 133.2 | `receipt-fixture.mjs:4`、`fixtures.mjs:93`、`composer-fixture.mjs:206` | 06/11 共用回执事件与焦点，保留 11 禁用点击及变更、关闭处理；10/17/19 共用斜杠菜单初始化，保留项目选择器、文件提及、菜单定位和加载销毁边界。02/09 的媒体属性与单监听器、05/07/08/20 的输入和发送隔离差异仍保留。 |
| 133.3 | `12-instances-ui-components.case.mjs:81,111`、`r30-media-stream-fixture.mjs:40,47`、`15-streaming-scheduler-worker.case.mjs:64` | 12 的两个输入框保留缺少 `addEventListener` 时的接线，见 `assets/harness/ui/input.js:175,198`；图标改用共享节点。14–16 及文件提及复用树与监听器；保留滚动重算、媒体离屏和全屏卸载流程。18 去掉重复的属性存储。 |
| 133.4 | `modules.mjs:2542,2547,2567`、`fixtures.mjs` | 比对 `stub` 的实际默认描述符、调用处 AST 和绑定，删除 57 处与工厂相同的整行覆盖，另移除 10 重复弹层配置。保留不同返回值、动态覆盖、读取时机、每场景新建的可变状态和真实 ESM 挂载。 |

### 134 手工验收位置

下列路径以 `crates/elves-harness/src/` 为根。原模块用 `include!` 引入 `tests/acceptance/` 中的文件，保留私有访问、`#[cfg(windows)]`、`#[ignore]` 和原模块路径。迁入文件 1,463 行，原模块入口 6 行，净增 3 行；仍参与测试编译，不宣称减少编译时间。

| 编号 | 原位置 | 新文件及入口（相对 `tests/acceptance/`） | 保留原因 |
| --- | --- | --- | --- |
| 134.1 | `isolated_inference/mod.rs:384–797` | `isolated_inference.rs:3` `live_cli_wire_capture_proves_zero_tools_and_zero_leak_without_proxy` | 真实 CLI 对接本地模拟上游，检查工具及敏感上下文隔离 |
| 134.2 | `tests/service_side_queue.rs:606–975` | `service_side_queue.rs:3,18` `harness_service_side_real_app_server_lifecycle` 及助手 | `ELVES_SERVICE_CHECK_EXE` 验收真实临时及持久侧会话、恢复和删除 |
| 134.3 | `tests/diagnostics_and_instances.rs:647–994,2301–2373` | `diagnostics_and_instances.rs:4,353` `claude_wsl_api_end_to_end`、`claude_recap_native_wsl_file_preserves_linux_permissions` | WSL 审批、停止、恢复和隔离文件权限；前者第 117 行仍指定原模型，与现行 WSL 约定不同，本次不改也不执行 |
| 134.4 | `tests/deletion.rs:686–838` | `deletion.rs:4,27` `permanent_deletion_native_wsl_transport`、`permanent_deletion_native_agy_end_to_end` | Claude 缺失会话清理计划和隔离 `agy` 删除、重连 |
| 134.5 | `tests/auth_and_transport.rs:451–534` | `auth_and_transport.rs:3` `channel_ngrok_live_token_validation` | 必须显式授权的 `ELVES_NGROK_LIVE_TEST` 外网校验 |
| 134.6 | `workspace/tests.rs:621–643` | `workspace.rs:4` `workspace_preview_owned_wsl_project_reads_real_file` | WSL 实际 5 MiB 文件和 256 KiB 预览截断 |

### P2 验收记录

环境：Windows，Node `v22.23.4`、Cargo `1.100.1`。以下统计不叠加重复执行、故障注入或子集。未生成安装包、切换服务、触发真实账号或公网联调。

- **编译**：`cargo check --locked --offline -p elves-harness --lib` 与 `cargo check --locked --offline --workspace --all-targets --all-features` 均通过。原有警告未作为清理目标。P2 相对 P1 的 `apps/`、`assets/`、`.github/` 无变更。
- **Rust**：`cargo test --locked --offline -p elves-harness --lib -- --test-threads=6 --quiet` 1,724 通过、21 忽略；`cargo test --locked --offline --workspace --exclude elves-harness --no-fail-fast -- --test-threads=5 --quiet` 461 通过、1 忽略。合计 2,185 通过、0 失败、22 忽略。未改 4 个供多进程测试调用的子入口。
- **验收迁移**：用 `rustfmt --edition 2024 --emit stdout` 统一原片段格式，再用 `tokenizeRust` 逐词比较属性、函数和字符串；去掉搬迁片段及对应的 `include!` 后也比较原文件剩余部分，6 组均一致。另用 `rustfmt --edition 2024 --check crates/elves-harness/src/tests/acceptance/*.rs` 验证。对 `cargo test --locked --offline -q -p elves-harness --lib -- --list` 及追加 `--ignored` 的输出，取 `: test` 结尾行排序、以 LF 连接并计算 SHA-256。前后全部 1,745 项均为 `01233723274c2ca663fdb6b6e22833d5753cfcee0e9131b63742c96d70aeeee7`，忽略 21 项均为 `7f050c239eb6638ee2011bf5490439e50424ef3260eefa94b028b6f6a03bc2c6`。
- **前端**：P1、P2 归档分别执行 `node --test --test-concurrency=5 --test-reporter=tap "scripts/harness-ui-state/*.case.mjs"`，均为 1,003/1,003，零跳过。取 `# Subtest:` 行排序后以 LF 连接，SHA-256 均为 `78547548acd5da44b6c9c50f91d9fffaf3cdf1f75f02572cf6f09723f5c324a9`。逐文件 AST 比较 974 处 `test` 调用的首个参数和 11,660 处直接断言，内容及次序不变。两份工作流的 `node --test --test-concurrency=8` 清单一致，本机按清单 1,571/1,571；较 P1 仅少旧库专属门禁用例。
- **反向验证**：P1、P2 隔离副本分别先跑原用例，再单独注入同一故障。将 `features/settings/conversation-naming.js:176` 的无效状态固定为假、`session-files.js:407` 的紧凑高度写成空字符串、`features/composer/composer-dom.js:214` 移除优化按钮类名、`features/messages/tool-output.js:203` 禁用既有正文复用、`file-preview.js:848` 跳过全屏时卸载视频源（均相对 `assets/harness/`）。两版原用例各 5/5 通过，注入后各 5/5 在预期断言处失败；不推及未测分支。
- **工程检查**：`npm --prefix apps/elves-management run format:changed`、`check`（256 个资源、238 个 JS 及 TypeScript）、`dup:lock`（64/64）及 `git diff --check` 通过。`node scripts/check-arch-ratchets.mjs` 全检 22/22，`--quick` 快检 14/14。jscpd 前端生产 603→603、前端测试 2,115→1,951、Rust 生产 6,018→5,880、Rust 测试 745→729。复用原 `TestElement` 与 `mockModules`，没有新增产品实现或锁规则；`.mjs` 不在 slopo 扫描范围，未将其计为已验证。

## 135–140：六项疑似僵尸模块复核

2026-12-15，基线 `404aa9d5627c44a8a801ad377d89c49eec39222c`。以下行号均指省略前的源码。结论限当前仓库交付的 Elves、代理管理器、Harness 和配套脚本，不把仍可显式调用的接口说成不可达。只在 `git archive` 副本做删除实验，不要求新增业务代码接替职责。

| 编号 | 涉及代码 | 删除原因 | A 的证据 | B 的对抗结果 | 最终裁决 | 预计删除行数 | 验收方式 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 135 | `apps/elves-management/src/components/RemoteAccessScreen.tsx:23`、`PrimaryRouteControls.tsx:24,66` 及管理器专属依赖 | 旧远程访问页未挂载，剩余镜像不负责保存远程配置 | 三页路由无入口，旧页独占两个子组件及重试时间格式化 | URL 也进不去；CSS 会入包、表单字段会随保存发送，但后端只写代理字段。Harness 同名页面和格式化仍在用 | 确认删除 | 1,301 | 对比三次构建，验证远程配置保留、并发写冲突、真实 frp/zrok 入口 |
| 136 | `crates/elves-core/src/ports.rs:8–35,44–54,110–267` 选端口和锁守卫；`crates/elves-harness/src/service.rs:2064–2069,2082,2084` 测试包装 | 旧启动器退出后，守卫不再保护现行进程 | 选择器、文件锁、占用回退只剩链内调用及专测 | 活跃的监听查询会阻止重复拉起代理；Windows 测试需真实套接字，但无须旧 Guard。A 复核后保留三个套接字、重绑断言及模块重导出 | 部分删除 | 332 | 监听队列满、短暂缺失、服务监管、子进程启动及关停后端口释放 |
| 137 | `crates/elves-core/src/paths.rs:1,3,37–40,171–264` 旧备份清理链 | 旧启动流程的一次性任务已无入口 | 两个公开入口均失去上层，内部锁、标记、文件名识别只服务它们 | 查回旧启动点，未发现当前启动、恢复、SQLite 迁移或升级路径调用。删除源码不能顺便清文件 | 确认删除 | 100 | 省略后编译及路径、服务测试，不调用清理程序 |
| 138 | `crates/elves-core/src/codex_home.rs:4–29` 的 `projectless_workspace_root` | 旧管理器设置展示不再需要解析桌面默认目录 | 旧设置调用已移除，无项目创建使用实例目录 | 无项目会话是真功能；核到 `thread/start` 的实际 `cwd` 不来自旧函数 | 确认删除 | 26 | 保留项目归属和运行目录选择测试，核对无项目创建链 |
| 139 | `assets/harness/features/composer/composer-rules.js:1417–1506` 的离散推断、`session-menu-controller.js:1994` 及两行旧参数测试材料 | 正式菜单有完整门禁结果，未使用旧推断及显式覆写 | 主侧面板共用回调；旧显式值在生产恒为 `null` | 缺少结果时旧参数能改变禁用态；快照、控制器后备另有有效测试依赖。A 复核后收窄到布尔分支 | 部分删除 | 22 | 三后端菜单对照、缺省参数反例和 1,076 项现有测试 |
| 140 | `apps/elves/src-tauri/src/desktop.rs:314–328,3346` 的 `client_update_check` 及构建、权限、JS 桥 | 已注册但无随产品交付的调用者 | 当前按钮只查询状态和触发状态对应动作，原生菜单直接调用检查函数 | 手工调用确能强制检查，和状态动作不等价；只移除此专用接口，不能撤整个更新权限 | 确认删除 | 18 | 模拟 IPC、生成权限表、帮助菜单及更新状态机测试 |

### 135 管理器旧页

- **入口**：`apps/elves-management/src/main.tsx` → `ManagementApp.tsx:51–75,161–163,963–997`。`data-management-page` 和 `?page=` 均受三页白名单限制，`remoteAccess` 回到 `relay`。`RemoteAccessScreen.tsx:16,455,470–572` 是 `PrimaryRouteTabs` 和 `PrimaryRouteControls` 的消费方。真正的本机远程会话页由 `assets/harness/features/main-navigation.js:17,72,117` → `features/shell.js:744` 按需导入 `features/remote-access.js`，不是这套 React 页面。
- **整文件删除**（相对 `apps/elves-management/src/`）：`components/RemoteAccessScreen.tsx` 749、`components/PrimaryRouteControls.tsx` 249、`remote-access.css` 108、`remote-access-types.ts` 162。再移除 `styles.css:4` 的导入、`management-screens.tsx:37,87,269,350–352` 的 6 行镜像、`lib/format.ts:123–135` 的 `formatTimeOnly` 及分隔空行。后者只为旧页 `:571` 的 zrok 重试时间服务。不删其他格式函数、Harness `format.js` 或 `features/remote-access.js:1441`。
- **镜像有执行，但不承担写回**：`ManagementApp.tsx:321–334,453–498` 用 `normalizeSettings` 生成表单并把合成对象交给 `save_settings`。`apps/elves-manager/src-tauri/src/lib.rs:118–170` 解析设置及版本；`crates/elves-core/src/settings.rs:457–458` 允许字段缺省。`apps/elves-manager/src-tauri/src/commands.rs:181–207,218–253` 的写入白名单不含 `remoteAccess`，`settings.rs:871–940` 校验版本、合并最新磁盘配置并验证端口。不能删 Rust 类型、`settings.rs:1416–1438` 的实际远程配置更新、端口校验、版本锁、远程 API、凭据或隧道。
- **关联清理**：删除 `scripts/remote-access-primary-order.test.mjs:3,70,246–255` 的旧源文件读取及排序检查，保留 `:128,219` 两个真实 Harness 用例；仅删 `scripts/harness-ui-state/12-instances-ui-components.case.mjs:1972` 的管理器同名函数对照，保留 `:1862–1863` 及其余跨端断言。`docs/remote-public-access.md:55` 改指 Harness，`features/remote-access.js:414` 仅去旧组件名，保留键盘和 DOM 顺序要求。旧项 001 的保留边界被新证据收窄，旧表不回填为当前数。
- **反证**：只去旧页面、页面专属类型与样式，管理器 JS 前后均为 435,407 字节，SHA-256 均为 `ff9a34d985888b7b2ae5cfc8b80e887dd9aa6268d5ae6edaa831206f0a77a3b7`；再去表单镜像和专属格式函数后为 435,201 字节。CSS 从 194,512 降至 186,000 字节。逐条解析构建产物，差异含旧页规则、zrok 动画、20 个旧页工具类和 16 个不再引用的默认变量；其余选择器、上下文、声明及顺序相同。剩余 JS 的工具类字面量命中来自样式合并规则和图标路径，不是页面使用。
- **数据保护**：在临时目录用合成设置分别测试不传 `remoteAccess`、传入与磁盘相反的值。经实际参数解析和 `persist_manager_settings_with_expected_revision` 保存压缩开关，两次均完整保留磁盘远程对象（含自定义端口、只读、审批及未知字段）；再次用旧版本写入均返回 `SettingsRevisionConflict`，磁盘字节不变。临时探针与原管理器测试共 4/4，移除探针后原测试 3/3。

### 136 端口保护链

- **旧调用链**：`786770fb4^` 的 `crates/codex-elves-core/src/launcher.rs:722` 用选择器，`apps/codex-elves-launcher/src/main.rs:289` 用守卫。现行产品已无这些入口。`crates/elves-core/src/ports.rs:8–35` 的 `select_platform_loopback_port` → `select_platform_loopback_port_with` → `can_bind_loopback_port` 旧逻辑在 Windows 冲突时改选空闲端口。移除它们，但不沿链删 `find_available_loopback_port:37–42`，它仍供 `:312` 的瞬时监听测试使用。
- **删除旧锁链**：`acquire_resilient_loopback_port_guard` → `_at` → `_with` → `acquire_lock_guard` / `normalize_lock_error`、`acquire_loopback_port_guard`、`guard_listener_is_active` → `can_connect_loopback_port` / `listener_owners_are_gone`。一并去掉 `LoopbackPortGuard` 的监听、锁文件、回退路径及访问器。物理范围 `ports.rs:1,3–35,44–55,110–268,273–280,322–434`，第 2 行只去 `ToSocketAddrs`。共 326 行，其中测试 132 行，含只被自测调用的 `listener_owner_state:110–119`、该自测及 6 个旧锁链专测。它不是 Windows 生产监听查询的实现。
- **唯一跨模块使用**：`crates/elves-harness/src/service.rs:2057–2119` 的 `owned_service_job_stops_service_and_releases_ports` 在创建子进程前绑定三个监听器。`:2064–2069` 的两个 `LoopbackPortGuard::listener` 只把原 socket 放入 `Arc`，`shared_listener` 只增加引用计数，不复制系统句柄，也不获取文件锁。测试直接持有原来两次 `crate::tests::bind_loopback_std_listener().0` 的结果作为 `manager_wake` 和 `launcher_control`，去掉两层包装和 `:2082,2084` 对应的释放，净减 6 行。保留三个端口、启动时机、释放顺序、逐端口重新绑定、鉴权拒绝及 `drop(job)` 后的退出和端口回收。不能仅为删类型而少测两个端口。
- **推翻整文件删除**：`local_proxy_service.rs:172,233,298,320,322` 及 `apps/elves-manager/src-tauri/src/commands.rs:532` 仍经 `loopback_listener_is_running_once` / `loopback_listener_is_running` → `probe_loopback_listener_once:56–108` 做启动前检查、监管、设置收敛和状态显示。保留 Windows 监听表和进程存活检查、查询不可用时的 TCP 探测、重试及 `:281–321` 两个测试。保留 `crates/elves-harness/src/lib.rs:34` 的 `ports` 重导出、`windows_integration.rs:342,375`、代理 `local_proxy_service.rs:86`、管理器 `lib.rs:291` 和 Harness `service.rs:903,1394` 的实际锁或绑定，不能撤掉仍在用的 `fs2`。
- **两次省略**：保留 `Arc`、`LoopbackPortGuard::listener/shared_listener` 和整条 Windows 测试时先减 307 行；再去无必要包装后合计 332 行，不叠加。两版均保留并通过相同的 10 项 Core、3 项 Harness 定向测试，含队列已满时仍识别监听、短暂缺失后重试、子进程不继承启动器端口、受控关停不改设置。

### 137–138 旧文件入口

- **137**：`786770fb4^` 的 `apps/codex-elves-launcher/src/main.rs:104` 曾从启动流程触发。`crates/elves-core/src/paths.rs:171,175` 的 `obsolete_session_backup_cleanup_needed` / `cleanup_obsolete_session_backups` → `:179,183` 两个 `_at` → `:206` 的 `session_backup_cleanup_marker_path_from`、`:212` 的 `cleanup_obsolete_session_backup_files` → `:252` 的 `obsolete_session_backup_filename`。它专门在锁内二次检查 `migrations/session-backups-v1.done`，筛选 `backups/<数字>-<32 位十六进制>.json` 普通文件并尝试清空目录。现行路径只剩内部互调。连同 `:1,3` 两个导入、`:37–40` 四个常量，共 100 行。`70de147e5` 已删的旧专测不再计入。**只删源码，不执行清理、不补写标记、不删任何已有目录、文件或用户配置**；保留当前存档、升级、备份恢复及通用状态目录逻辑。
- **138**：`2863b141a^` 的 `apps/elves-manager/src-tauri/src/commands.rs:54,335,364` 曾为管理器设置读取桌面目录。`crates/elves-core/src/codex_home.rs:4–29` 单独解析 `config.toml` 的 `desktop.projectlessWorkspaceRoot` 并回退 `Documents/Codex`，旧消费者移除后无仓内调用。只去此函数及空行，保留 `codex_home` 模块其他实例路径函数、`paths` 和两者的 Harness 重导出；`model_catalog.rs:556` 仍用 `toml`。
- **推翻删除无项目能力**：`crates/elves-harness/src/http_api.rs:1473` 暴露 `projectlessCreation`，`assets/harness/features/composer/composer-view-model.js:291` 与 `session-send-controller.js:1886` 检查能力。`crates/elves-harness/src/codex/commands.rs:2019,2048–2063,2090` 的 `create` 有项目走 `creation_project`，无项目走 `codex_home_dir_for_settings` → `remote-workspaces/<UUID>` → 建目录 → `thread/start`。旧路径解析器不参与两条分支。`codex/catalog.rs:706` 证明的是无项目归属保留，不等于用真实账号创建会话。

### 139 Composer 添加菜单

以下路径相对 `assets/harness/features/composer/`。必须区分三条支路，不能把“生产不取结果”和“从未执行”混为一谈。

1. **计入 22 行**：`session-composer.js:267,297–299` 给主侧菜单注入 `sendController.evaluateActionGuards`，经 `session-send-controller.js:267–310` → `assets/harness/core/action-guards.js:1015–1027` 得到完整结果。`session-menu-controller.js:1986–1995` 传 `guards`，`scheduledDisabled` 恒为 `null`。删 `composer-rules.js:1424,1451,1485–1492,1497–1505` 两处参数和 `fallbackScheduleGuard` / `fallbackGoalGuard`，同行去 `:16,1418,1493,1495,1506` 的专属导入、说明及覆写；去控制器 `:1994` 和 `scripts/harness-core-primitives.test.mjs:762,765` 旧说明与传参。保留 `:763–776` 中五项次序、定时和目标可用性断言以及 `scripts/session-model.test.mjs:291–302` 的图标与顺序断言，不推翻 113 对整块测试的保留裁决。
2. **快照桥不计**：`composer-rules.js:1406–1414,1444,1471,1475` 的 `evaluateComposerActionGuards` 和 `guardSnapshot` 不是生产输入，但 `scripts/harness-core-primitives.test.mjs:713,734,752` 直传快照。省略快照入口时 **32/33**，额度受限且 Antigravity 运行中的目标禁用断言失败。若后续单独清理，应让三个场景经现有 `evaluateComposerGuards` 传 `guards`，保留额度排队、编辑中、未完成目标的状态及原因断言，再移除包装器及 `:35,813–817` 的专属对照。不可把有效测试整段算作废弃。
3. **控制器后备不计**：`composer-view-model.js:755`、点击和键盘路径都会调用 `session-menu-controller.js:1912` 的 `syncAddMenuOptions`。`:1924,1928–1937,1941–1988` 先读状态并构造本地 `rawGuardSnapshot`，即使有正式回调也执行，只是不用该结果。`sendController` 参数和无注入时的本地评估仍由测试直建控制器触发。强制只用正式回调时 **1,062/1,076**，出现 `evaluateActionGuards is not a function`。`scripts/harness-core-primitives.test.mjs:2040–2069,2498–2550` 的直接装配不等于 `session-composer.js` 的生产装配。后续如改接现有测试，须注入真实评估器，保留四入口一致性、删除锁、只读、实例三态、侧会话目标、附件和过期改期断言；不能用固定结果代替。

**必须保留**：`scheduledAtMs: null` 让过期时间仍可修改，`supportsScheduled` / `supportsGoal` 按面板覆盖；保留全局锁、目标取消、`goalDisabled`、附件及压缩独立门禁、弹层重绘与点击回调。`session-menu-controller.js:798–825` 也读取回执和队列。核心 `canScheduleMessage` / `canStartGoal` 仍由 `scheduled-message.js:97`、`session-aux-controller.js:152`、`session-send-controller.js:561,569,1744` 等使用，只删旧推断的局部引用。

**对照边界**：Codex、Claude、Antigravity × 两种说明样式 × 12 个二值状态（只读、删除、他处占用、队列编辑、未完成目标、发送中、待回执、目标、定时、执行中、额度受限、实例启用），给两版传同一正式评估结果，24,576 组序列化菜单选项一致，不把函数回调算作已比较。反例：无 `guards` 和快照、只传已选定时时，旧版会禁用目标，删推断后不会；只读时强传 `scheduledDisabled: false` 旧版可强开定时，新版不能。正式调用同时传门禁结果和目标限制，不满足这两个条件。该裁决不保证旧的独立参数调用语义不变。

### 140 桌面更新桥

- **不是未注册命令**：`apps/elves/web/theme-bridge.js:20–30` 顶层注入 `window.__ELVES_CLIENT__.checkForUpdate` → `client_update_check` → `apps/elves/src-tauri/src/desktop.rs:314–327` 复核调用窗口、取原快照、异步 `run_check(..., true)`，立即返回原快照。`5507e9074` 引入桥；核查本地 `v0.1.0` 至 `v0.1.3` 的 Harness 和脚本及当前树，没有找到产品消费者。旧项 088 此前是证据不足，本次只确认删除仓内无人使用的专用接口。
- **同时移除**：`desktop.rs:314–328,3346` 函数、空行和处理器注册；`apps/elves/src-tauri/build.rs:34` 构建登记；`apps/elves/web/theme-bridge.js:28` 桥方法。`apps/elves/src-tauri/permissions/connection.toml:43–44` 只收窄说明及命令列表，保留 `capabilities/content-appearance.json:7` 的 `remote-desktop-updates` 和调用方校验。17 行代码及 1 行分隔空行。
- **不能顺删**：`assets/harness/features/desktop-update.js:126,363,386` 实际使用 `getUpdateState`、`triggerUpdateAction` → `desktop.rs:291–312,3344–3345`。`desktop_updates.rs:575–609` 按状态可能无操作、检查、下载或启动，并非强制检查的等价替身。托盘和帮助 `desktop.rs:1385,1493,2598–2605` 直接手动检查，定时任务 `desktop_updates.rs:500,518` 独立运行；保留 Debug 禁用。Android `MainActivity.java:1394` → `ResourceStore.java:259` 是另一套资源更新。
- **反证**：离线加载两版注入脚本，模拟顶层和子框架及 IPC。原版手工调用会发出 `client_update_check`，省略版只少 `checkForUpdate`；另外两个动作仍发原命令，子框架均不注入。核验 Tauri 生成的 `acl-manifests.json` 只保留 `client_update_state`、`client_update_action`，`capabilities.json` 仍授权原更新权限。未触发真实下载、安装或更新。

### 验收与保留项

- **确认删除**：135、137、138、140，共 1,445 行。**部分删除**：136、139，只计上述 354 行。**驳回**：整删 `ports` / 重导出、削减三个端口重绑覆盖、直接删菜单快照和控制器后备及相关行为断言、删除真实远程访问或无项目会话、撤销整个更新权限。均有当前调用或失败反例，不另计行。
- **证据不足**：不能证明仓外 Rust 调用方、第三方注入脚本或任意自定义历史网页都不依赖这些符号。136–138 通过 `crates/elves-core/src/lib.rs:7,24–25` 公开，并经 `crates/elves-harness/src/lib.rs:25,33–34` 重导出；去掉具体符号会使仍直接引用它们的仓外源码无法编译。139 的旧参数、140 的强制检查桥也有可观察的兼容差异。若这些接口另有对外支持承诺，应保留对应接口，不能把仓内绿测当作外部兼容证明。未覆盖 Windows 以外的实际运行、已安装旧版升级、实机视觉或账号、公网联调。
- **前端**：Windows、Node `v22.23.4`，`apps/elves-management` 下 `node node_modules/vite/bin/vite.js build --mode manager` 原版、去旧页面、再去表单镜像均通过。最终副本 `npm --prefix apps/elves-management run check` 通过（256 个资源、238 个 JS 和 TypeScript）。`node --test --test-concurrency=5 scripts/harness-core-primitives.test.mjs scripts/session-model.test.mjs scripts/file-mentions.test.mjs "scripts/harness-ui-state/*.case.mjs"` 菜单基线及最小省略版各 1,076/1,076。`node --test` 运行 `scripts/` 下 `remote-access-primary-order`、`desktop-update`、`windows-remote-titlebar`、`windows-remote-cache` 四个 `.test.mjs`，24/24 → 23/23，少的是旧 React 组件排序测试。最终副本另按 `.github/workflows/main-tests.yml:86` 全部 Node 测试清单执行，退出码 0，不叠加子集。
- **Rust**：Windows、Cargo `1.100.1`，在副本中执行 `cargo check --locked --offline --workspace --all-targets`，默认及追加 `--all-features` 均通过，仍有编译警告。`cargo test --locked --offline -p <包名> --lib` 最终定向 20/20：`elves-core` 的 `ports::`、`paths::`、`codex_home::`、`local_proxy_service::` 从 17/17 到 10/10，差额为 7 项失去对象的专测；`elves-harness` 的 `owned_service_job_stops_service_and_releases_ports`、`controlled_shutdown_exits_service_without_changing_saved_settings`、`harness_sidebar_preserves_saved_projects_and_explicit_projectless_membership` 3/3；`elves-manager` 3/3；`elves` 的 `desktop_updates::` 和 `help_menu_spec_keeps` 4/4。配置临时探针不计入 20 项。
- **实施边界**：本轮只登记方案。实际删除时应同步处理关联引用、格式化及 Harness 资源版本；不新增替代业务实现，不保留验证用探针，不把工作区外的历史文件或用户数据纳入删除。

## 141–166：业务职责消亡与残余依赖

2026-12-15，基线 `103fa975f65bfea2e5feaa1b65c271859aafa4cf`，行号均指原版。审计对象是仓库交付的应用、脚本、测试和已声明的接口契约。A 先从产品入口追到残留依赖；B 再独立查找调用者、旧发布、编译条件和可触发的反例；有冲突时回交 A 缩小范围。主会话另查入口并在 `git archive` 副本做省略对照。允许把现有调用直接接到同一实现，不允许补一套业务接替。没有发现另一个证据足够、可以整个退出工作区的 crate。

**阅读方式**：下表 `C/` = `crates/elves-core/src/`，`H/` = `crates/elves-harness/src/`，`W/` = `assets/harness/`，`F/` = `assets/harness/features/`，`U/` = `scripts/harness-ui-state/`。末列为应保留的验收对象，实际执行结果及未覆盖边界见下文。删除行数为格式化后净减，负数表示净增。141、143、145、146、148、152 等 Rust 公共符号的裁决仅适用于仓内交付边界，不承诺未登记的仓外调用源码兼容。

| 编号 | 涉及代码 | 删除原因 | A 的证据 | B 的对抗结果 | 最终裁决 | 预计删除行数 | 验收方式 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 141 | `C/model_catalog.rs:1–571`，`crates/elves-core/tests/model_catalog.rs:1–285`，`C/lib.rs:22`、`H/lib.rs:32` | 旧 Codex 目录读取和单渠道拉模型整条链无现行入口 | 最后使用旧目录的提示优化已改；仅剩模块内调用、重导出及 6 项专测 | 实例 `models`、管理器渠道模型和内置目录缓存是三条独立活链。专测夹带的 Home 解析另有相同条件断言 | 确认删除 | 858 | 独立 Core/Harness、实例目录同步、WebSocket、原生目录与缓存回归 |
| 142 | `F/settings/remote-settings.js:8,360–521` 的 `mountClaudeRecapSettings`，`W/styles/features.css:1242–1245,1634` 及旧 UI 测试 | 旧回顾页不再挂载，新入口为实例常规设置 | 现行对话框只挂普通远程设置和实例页；旧控件由测试自行创建 | 规范仍提兼容选择器，HTTP/WS 仍可调用。A 收窄为旧前端、专属样式和仅针对该组件的夹具；禁删接口、默认初始化和现行设置 | 部分删除 | 344 | 对照真实挂载链；在实例页验证保存、只读、换实例、未知回执、授权和失败 |
| 143 | `C/env_conflicts.rs:1–193`、`C/lib.rs:13`、`C/windows_integration.rs:45–46,243–340` | 管理器环境变量冲突检测、备份及清理命令已退出 | 反向追到旧 Tauri 命令后，当前无注册、无启动或安装调用 | 旧 026 找到的注册表访问是真的，但其上层也已退出。仅连删专属读删和独立无消费者的删键函数，系统代理仍需 Registry | 确认删除 | 293 | Windows 独立编译、服务和代理回归；不执行环境清理 |
| 144 | `F/composer/prompt-editor.js:186–210,252–294`、`selected-skills.js:3,6,24–47` 及模拟 | 旧选区边界、空行与相邻原子删除入口无人调用 | 选区和删除已在 ProseMirror 事务及编辑器绑定处理，残余引用为模拟字段 | 退格、粘贴和移除 Skill 仍有效；反查键盘事件和导出后只去四个未被取用的入口 | 确认删除 | 105 | 检查生成模块、编辑器原子删除、选择、粘贴及草稿回归 |
| 145 | `C/settings.rs:272–313,1848–1871`，`infer_relay_protocol_for_model` 及专测 | 旧默认协议按模型族猜测，已无调用者 | 旧中继配置和提示优化调用均已撤出 | 当前协议选择依赖入站协议、探测和失败反馈，不是固定名称映射；保留现行回退和枚举 | 确认删除 | 66 | 对照模型族专测及网关跨协议回归 |
| 146 | `C/layered_compaction.rs:2255–2259,2524–2546,2814–2834,2893–2897` | 旧压缩成功、失败包装和预算、摘要查询失去调用 | 核对 `gateway/compaction.rs:289,652` 实际传入已校验的 rollout | 不能丢失引用校验、失败 SSE 或基础估算；旧默认 Home 入口并非现行入口的通用替身 | 部分删除 | 54 | 保留压缩成功、校验失败、上游错误及响应模型还原 |
| 147 | 旧 086，`H/conversation_naming.rs:982–1004`、`conversation_naming/tests.rs:128,217–229` | `messages` 仅转发；`split_refresh_turns` 只算旧增量边界 | 现行 `workflow.rs:1221` 取紧凑轮次和任务锚点，旧字段仍用于识别历史提示 | 不能连删提示迁移、正文过滤和超长截断。保留 `refresh_context` 断言，只去旧拆分专测块 | 部分删除 | 36 | 命名更新、手动再生成、最终回答优先与最新轮保留 |
| 148 | `C/gateway/ir.rs:1189–1192,1201–1204`、`gateway/responses.rs:1564–1575`、`request_headers.rs:46–55` | 四个工具查询、编码和请求头构造入口无消费 | 实际走带上下文编码及 HTTP 头解析 | 自定义工具、工具搜索、用户代理头仍在处理；仅撤旧函数，不动字段或过滤链 | 部分删除 | 30 | 校验工具别名、搜索、协议编码和敏感头过滤 |
| 149 | `F/conversation/stream-pacer.js:401–420` 的 `flushMainStreamPacer` 及 3 个测试文件 | 统一面板后不再按“非 pane 即主会话”冲刷 | 正式终态按面板前缀；旧入口只有单测和空模拟 | 无参调用会冲刷所有面板，不能直接替换。改用夹具的 `main:` 前缀，继续断言侧边监听与进度 | 部分删除 | 26 | 保留全量广播、主侧流式隔离及可控帧推进 |
| 150 | `F/composer/model-choice.js:1,4–5,9–10,63–82` 的 `remoteFastKey` 及 `U/modules.mjs:578–581` | 旧 Fast 键只留定义和模拟 | `session-send-controller.js:1112–1154` 已从实例与会话计算 Fast 状态 | 实例、私有范围、模型默认值和 Fast 仍有消费；仅删旧键和专属导入 | 确认删除 | 25 | 切换实例、创建会话、Fast 发送状态及模块对照 |
| 151 | 旧 113/139，`F/composer/composer-rules.js:16,1406–1417,1444,1471,1475`、`scripts/harness-core-primitives.test.mjs:35,713–762,812–817` | 菜单旧 `guardSnapshot` 输入和 `evaluateComposerActionGuards` 仅为测试保留 | 正式控制器传 `guards`，测试可先调用相同 `evaluateComposerGuards` | 直接删会改变 16,520 组只传旧快照的输入；改接后菜单等价。不扩大到控制器后备，不重算旧 139 | 部分删除 | 22 | 三后端、两种菜单、12 个布尔维度；检查顺序、原因、禁用态及回调 |
| 152 | `H/lib.rs:1578–1597` 的 `local_settings_command` | 旧管理器直连本机设置分发已退出 | 旧 `management/dispatch.rs` 移除，现有前端走桌面专用路由 | 读凭据、生成和更换密钥仍需本机授权；核实三动作另有入口，不能撤真实动作、锁及管理 RPC | 确认删除 | 20 | 本机桌面路由授权和拒绝非本机请求的测试 |
| 153 | `F/queue/state.js:308–322` 的 `queuedEditAttachmentKeys` 及两处模拟 | 排队附件键串无生产或断言消费 | `F/composer/drafts.js:398–404` 直接比对附件字段 | 旧键串缺 `url`，不能替换当前比较；保留附件原稿及恢复链 | 确认删除 | 17 | 附件差异、排队编辑和原稿恢复 |
| 154 | `F/local-files.js:13,194–206` 的 `inferFallbackFileMenuCapabilities` 及 6 次测试调用 | 旧七字段投影只供测试 | 已有 `W/core/object-capabilities.js:511,614` 推断与实际消费链 | 不能删文件能力兜底；只改接所断言字段，后端探测和真实菜单时序均保留 | 部分删除 | 12 | 空 SVG、大图、PDF、Android、已删除文件、关闭取消及菜单顺序 |
| 155 | `F/goal/state.js:234–243` 的 `assignGoalEditPending`、`U/modules.mjs:1264` | 单例 setter 已无写入者 | `setGoalEditPendingFor` 按线程维护，现行调用在 `F/goal/status.js:135–145` | 旧空值清全部与按线程清理不等价；确认无调用后只去旧写入口。保留镜像、全清、请求及持久化 | 确认删除 | 11 | 跨会话目标编辑、回执及清理隔离 |
| 156 | 旧 086，`H/quote_refs.rs:630–635,2948` 的 `copy_thread` | 测试包装只传固定 `None` | 测试直接调 `copy_thread_filtered(source,target,None)` | 从历史中间分叉需白名单，真实 `controller_dispatch/cross_project.rs:737` 不可改成无过滤 | 部分删除 | 6 | 父删子存，分叉点后的引用不泄漏 |
| 157 | `H/antigravity/queue.rs:664–668` 的 `reorder`、`antigravity/tests/elicitation_and_queue.rs:829` | 仅非法排序测试依赖的无预期值包装 | 直接调 `reorder_with_expected(None,ids)` | `antigravity/commands.rs:539` 仍传当前预期顺序；不能删冲突检查或 087 的入队/暂停职责 | 部分删除 | 5 | 重复 ID 拒绝且队列不变，保留冲突、暂停回归 |
| 158 | 旧 086，`H/lib.rs:700–704` 的 `attach_history_images`，`input_files.rs:1769`、`tests/remote_api_and_media.rs:919,1199,1214` | 仅四次测试调用旧图片恢复包装 | 夹具没有显式线程；直接调 `attach_history_images_for_thread(None,value)` | `lib.rs:724–732` 本身会回读 `threadId`；保留 `http_api.rs:2121` 的实际身份和引用懒加载 | 部分删除 | 4 | 保留历史媒体、扁平轮次及附件恢复断言 |
| 159 | `crates/elves-core/Cargo.toml:45`、`Cargo.lock:1322` | 仅 141 和旧 138 都退出后 Core 才不再解析 `toml` | `C/model_catalog.rs:556`、`C/codex_home.rs:4–29` 分别持有依赖 | 仅做 141 时仍需此边；独立包图缩小，工作区图不变。不能删根声明、Harness 依赖或相同包的锁定记录 | 部分删除 | 2 | 独立 Core、管理器及工作区的依赖图与编译 |
| 160 | 旧 086，`H/codex/store.rs:499–502,856,1033,1052,1072` 的 `Store::queue` | 只替测试补传同一 Store 的 revision | 改为 `store.data.queue(thread,epoch,store.revision)` | 不能硬编码代次或改生产读取；`H/codex/mod.rs:1790–1791` 使用快照。格式化抵消节省 | 部分删除 | 0 | 重开、队列视图、epoch 与 revision 断言 |
| 161 | `crates/elves-session-store/src/turn_store.rs:1026–1035` 的 `query_latest_turn_plan`，`src/lib.rs:7–9,41` | 仓内分页不再单独调用 | 现行分页在同一 WAL 快照读最新计划 | 已有连接可只读计划，不要求加载分页。独立 API 有明文用途，与分页成本及契约不同 | 驳回删除 | 0 | 核对独立调用合同及分页快照，不拿内部零引用抵消合同 |
| 162 | 旧 086，`H/workspace/mention_index.rs:559–582`、`workspace/tests.rs:6166–6190` 的 `load_mention_change_set` | 看似能直接改测生产搜索 | 试改后也能拿到真实 Git 状态 `M` | 生产超时 1,200 ms，真实 Git 断言给 10 s；高负载会丢变更标记。A 追查历史修复后撤回，最终副本已恢复 | 驳回删除 | 0 | 分开验证慢 Git 的正确性和暂停时钟下的超时回退 |
| 163 | `W/ui/menu-parts.js:287–300` 的 `createMenuButton`、`U/10-workspace-metrics-prosemirror.case.mjs:4281–4285` | 运行入口图未用到该导出 | 省略按钮和桩不影响当前入口 | 组件规范仍明确提供独立的图标文字居中按钮，菜单项不能等价替代。A 复核后保留组件、模拟与样式 | 驳回删除 | 0 | 核对共享组件契约；最终副本已恢复，不计这 19 行 |
| 164 | `H/http_api.rs:469–470,1858,1910`、`H/permissions.rs:871–1136` 的 Claude 回顾接口 | 142 移除后疑似仅剩兼容路径 | 当前常规页走 `/api/settings/instance` | 仍接受独立 HTTP/WS 请求，旧客户端和回执合同未证实退出；新页可保存不等于旧请求可撤 | 证据不足 | 0 | 保留读写、只读拒绝、初始化及旧调用协议 |
| 165 | 旧 068，`H/claude_store.rs:504–515,1358–1388` 的非主档 `atomic_write` 路径 | 仅两个 Writer 测试提交任意文件名 | 真实提交只有 Claude 主档；两项用例可改接同一 SQLite 域 | 直接删会假成功，去掉路径判定又可能误写主域。仅在拒绝非法路径、保留顺序与失败断言后成立 | 部分删除 | -11 | 用真实 `Saved` 连续提交 20 轮并注入写失败；丢最后一写和吞错均须检出 |
| 166 | 旧 022，`H/instance_settings/catalog_visibility.rs:129–137`、`instance_settings.rs:54–57`、`instance_settings/tests.rs:69,84,86,114,125` | `decorate_claude_model_visibility` 只固定 API 模式为真 | 已有 `_for_mode`，5 处可原参追加 `true` | 不能删真实模型隐藏和实例隔离测试。原断言全部保留，格式化后测试增长超过包装长度 | 部分删除 | -12 | 模型默认可见、隐藏、恢复、新增模型及实例隔离 |

### 旧入口及下游范围

- **141、145**：`7a0d5c4e7^:crates/elves-harness/src/prompt_optimization.rs:38,87` 曾读旧模型目录并推断协议；`9d4ada9de^:crates/elves-core/src/relay_config.rs:1040` 也曾推断协议。旧 `C/model_catalog.rs:30,35,41,50` 的 `read_codex_model_catalog`、`read_codex_model_catalog_for_home`、`read_configured_model_catalog_model_ids_from_home`、`read_codex_model_catalog_from_home` 及配置、来源、解析私有链整体退出；`:301` 的 `fetch_relay_profile_model_ids` 另查渠道取模入口，未被管理器调用。只撤两个模块声明/重导出、整源文件和 6 项专测；`tests/model_catalog.rs:89–93` 涉及设置缺失、已有 `CODEX_HOME` 的公共解析行为，`C/codex_home.rs:120–138` 仍直接断言该条件。145 另撤 42 行推断与 24 行专测。
- **会继续工作的模型路径**：`H/instance_settings/settings_dispatch.rs:284,711` → `native_config.rs:726–742` → 带授权和 `instanceId` 的 `models`；`apps/elves-manager/src-tauri/src/commands.rs:387,426,434` 的 `list_active_relay_models` → `models_cache().fetch_or_cached(profile)`；`C/relay_config.rs:65,137,305` 保留实例规格读写和 WebSocket 同步，`H/instance_settings/settings_dispatch.rs:961` 仍发起同步。`C/gateway/mod.rs:629` 的 `candidate_protocols` 仍选择协议。不得把 002/070 涉及的内置目录缓存、`reqwest`、`RelayProtocol` 或已配置实例数据一并去掉。
- **143**：`2020e914d^:apps/elves-manager/src-tauri/src/commands.rs:1391,1400,1404,1406,1421`、同版本 `lib.rs:98` 是原管理器入口。`detect_env_conflicts:69` → 进程变量与 `detect_user_env_conflicts:163` → `read_current_user_string_values:268`；`remove_env_conflicts:82` → 备份、`remove_user_env_value:177` → `delete_current_user_value:244`。检测 `OPENAI_`、测试专用移除入口、非 Windows 回退与 `Pipe` 都在旧模块内。**不能先单删注册表函数**。`delete_current_user_key:334` 是另一个无调用的删键入口，不是上面两条链的必要步骤。合计模块 193、声明 1、底层 98 和导入净 1 行。旧 026 的字符串写入、快捷方式和创建键辅助不重复计数。`C/proxy.rs:107` 和 `windows_integration.rs:225` 仍需注册表能力；不动系统代理、进程枚举、Shell、安装器、用户变量或历史备份。
- **146、148**：只去 `remote_compaction_v2_failure_sse`、`build_compaction_success_response`、`DEFAULT_COMPACTION_OUTPUT_RESERVE_TOKENS`、`estimate_compaction_request_tokens`、`compaction_output_reserve_tokens`、`has_completed_compaction_summary`。成功响应生产路径保留 `verified_rollout_reference` 和 `build_compaction_success_response_with_rollout`；`gateway/compaction.rs:604,726,763` 仍分别处理成功、HTTP 错误、校验失败。另去 `is_custom_alias`、`has_tool_search`（共 8）、`encode_response_with_custom_tools`（12）、`RequestContext::from_user_agent`（10）。保留 `is_tool_search_alias`、`tool_search_alias`、`can_execute_client_web_search`、`encode_response_with_context`、`from_headers`、`from_http_request` 及真实头值、工具调用和压缩载荷处理。
- **152**：旧 `9d4ada9de^:crates/elves-harness/src/management/dispatch.rs:157` 直调路径已无上层；现行 `F/remote-access.js:300` → `/api/desktop/remote-access/{action}` → `H/http_api.rs:404` → `H/desktop_remote_access.rs:61–73,119,154–161`，仍实现 `credentials`、`setKey`、`generateKey`。保留 `H/lib.rs:162,1572` 的凭据导出、`service_admin_request` 和 `H/desktop.rs:766–821` 授权边界。`apps/elves/src-tauri/src/settings.rs:278` 的同名测试核对 URL，不调用旧函数。

### 页面、菜单与测试接线

- **142、164**：`551f7a538^:assets/remote-access/features/appearance/dialog.js:37,273,893` 曾创建旧容器。核对 `v0.1.0` 至 `v0.1.3` 和本轮基线的产品 JS，旧挂载名只剩定义。当前 `F/appearance/dialog.js:1521,1573–1590` → `mountRemoteSettings` / `mountInstanceSettingsPage`，后者经 `F/settings/instance-settings.js:1296,2396,2657–2764` 调 `/api/settings/instance`，发送 `section: general`、`operation: save`、`settings.awaySummaryEnabled` 和两种 revision；`H/instance_settings/native_config.rs:277,495` 读取和校验布尔设置。旧组件仍可被手工构造，使用的是另一条 `settings/claude-recap` 协议。`docs/product-standards/core/product-behavior.md:413,491` 和 `frontend/workspace-architecture-and-components.md:58` 保留兼容选择器或旧文件描述，实施时要区分旧组件和有效的实例选择、授权及回顾能力，不能据旧 UI 退出下线接口。
- **142 计数**：仅去专属 JS 163 行（含开关导入）、CSS 4 行和同行旧 ID，`U/04-permissions-composer-theme.case.mjs:923–987,2632–2720` 去夹具、4 项直接构造旧组件的测试共 154 行，`U/15-streaming-scheduler-worker.case.mjs:233–235,256,302,307,355–373` 去旧挂载片段净 23 行。四项测试的 API 是模拟函数，不是旧服务的集成验收。保留 `04:2564,2595` 默认关闭失败及授权隔离、`01-navigation-settings.case.mjs:1345–1368` 常规页、`instance-catalog.js:94`、`claude_config_file.py`、权限与原生回顾事件。临时测试在现行实例页验证：保存所选实例及版本、只读拒写、结果未知不重试且须重读、授权变更丢弃迟到回执、读取失败不可写、旧实例控件不能向新实例写入。**6/6 通过，已恢复测试原文件**。这不能证明两种协议等价，也不等于仓内永久新增了这 6 项覆盖。
- **144**：移除 `syncPromptTrailingBreak`、`promptBoundaryOffset`、`promptTokensBeforeBoundary`、`removeAdjacentPromptToken` 及独占导入。`7e821c5c2` 后的 `F/composer/prompt-editor.js:211–249,516–529`、`prosemirror-prompt.js:1264–1280,1366–1369` 的 `deleteAtomicNearCaret`、`composer-editor-bindings.js:389–417` 仍承担选区、删除和草稿同步，不删 `promptTokenKey` 或编辑器事务。11 行模拟净减来自 `U/modules.mjs:713–715,843`、`06-sidebar-prompt-queue-receipts.case.mjs:422`、`07-ownership-deletion-send-recovery.case.mjs:262,271,285`、`10-workspace-metrics-prosemirror.case.mjs:3448,4357`、`17-history-edit-handoff.case.mjs:109` 和 `scripts/network-probe.test.mjs:97`。
- **149、150、153、155**：`F/conversation/conversation-pane.js:457,2687,3119–3124` 分配 `pane:${paneId}:`；`F/composer/session-send-controller.js:2247`、`F/conversation/session-reader.js:2402` 都传前缀。`scripts/conversation-pane.test.mjs:243,611,640,654–659` 按该测试键 `main:r7` 改用 `flushStreamPacer("main:")`，不是把生产主面板写死为 `main:`；去 `U/modules.mjs:1151` 和 `U/17-history-edit-handoff.case.mjs:439` 的空模拟。另计 `U/modules.mjs:580` 的 Fast 桩及格式化净 3 行、`:1504` 和 `U/09-claude-codex-history-models.case.mjs:518` 的附件桩 2 行、`:1264` 目标桩 1 行。`2f18fe5e3` 后的 `computeFastState`、`fe49eaccd` 后的 `F/goal/state.js:282–310` 仍在用。`docs/product-standards/frontend/workspace-architecture-and-components.md:81` 的旧 setter 示例应随实际删除更新；`:113,143` 对 163 则明确规定了组件本身的职责。
- **151**：`F/composer/session-menu-controller.js:1985–1994` 即使未传 `guardEvaluator`，也是先算完 `guards` 才构造菜单。只改三个测试传参为 `guards: evaluateComposerGuards(snapshot)`，保留额度、队列编辑、未完成目标、描述和顺序断言，去掉仅对照薄包装的代码。单独保留旧 139 的离散布尔和 `scheduledDisabled`，也不撤控制器后备。以 Codex、Claude、Antigravity × 两种 `inlineDescriptions` × 12 位布尔组合对照：`readOnly`、`closed`、`ownedElsewhere`、`deleting`、`instanceEnabled`、`editingQueued`、`running`、`quotaLimited`、`hasQueuedMessages`、`hasUnfinishedGoal`、`goalMode`、`scheduling`。三种比较各 **24,576 组一致**：现行 `guards`、原快照改接同一评估器、无快照也无 `guards`。逐项比较菜单属性和测试回调返回的动作标识。故意让旧快照调用不改接，**16,520 组序列化菜单不同**；这证明旧输入有行为，不能向未迁移的外部调用者承诺兼容。
- **154**：`scripts/object-capabilities.test.mjs:939,942`、`U/18-skills-effort-approval-deck.case.mjs:2458–2484` 共六处改用 `inferWorkspaceTargetFallbackCapabilities`。原来只读取结果字段，不依赖“恰好七个键”。不删 `normalizeFileMenuCapabilities`、菜单构建、探测缓存或取消逻辑；保留 `F/local-files.js:191–193` 的产品约束。

### 反例与最小改接

- **159，独立编译反例**：仿照 081/132，先查谁提供依赖，再比较每个产品的解析结果。在省略版中单独恢复 138，仍去掉 141 和 Core 的 `toml` 边，`cargo check --offline --locked -p elves-core --lib` **退出 101**，`C/codex_home.rs:7,9` 均报 ``error[E0433]: cannot find module or crate `toml` in this scope``。恢复清单和锁文件的两行后通过。反过来，原 `C/model_catalog.rs:556–557` 也直接需要 `toml`。只有同时撤两处调用，才可删除 Core 这一条边；不移除 `toml_edit.workspace` 或 `crates/elves-harness/Cargo.toml:53` 的 `toml.workspace`，不升级、降级或移除共享锁包。
- **允许接线而仍被否决的 161、162**：`9ec739863` 后 `H/session_store_bridge.rs:403–416,1547–1611` → `turn_store.rs:948,1009–1010` 在同一快照里取计划，`H/claude/discovery.rs:1200` 仍展示 `sessionPlan`。但已有 `Connection` 只查计划时，`query_latest_turn_plan` 可直接进入 `:1036`，无须读分页或枚举轮次；删公开入口要么破坏现有调用合同，要么增加查询工作。162 曾试把旧测试换成 `mention_search_value`，虽能通过，`795c663d2` 记录的竞态仍成立：若真实 `git status` 耗时介于 1.2 和 10 秒之间，`H/workspace.rs:59,76` 两套预算会产生不同结果。过短预算会把应为 `M` 的文件当作无变更。保留真实 Git 用例和单独的暂停时钟超时用例，前者不能被后者替代。初版节省 25 行作废。
- **147、156–158、160**：147 生产辅助净减 23，测试净减 13。当前刷新用 `compact_refresh_turns`（末 4 轮、6,000 字）和 `activeTaskAnchor`，`H/conversation_naming.rs:137` 的 `earlierContext/newTurnsSinceLastCheck` 仍要识别历史提示。`messages(&turns)` 直接换成 `refresh_context(&turns).turns`，不删同一用例的过滤、截断和最新轮次断言。156、157 固定传 `None` 与原包装逐参数相同。158 去 5 行旧方法，原测试改接净增 1 行。160 去 4 行包装，四处调用格式化后多 4 行；使用每个 `reopened` / `store` 自己的 revision，不跨对象借读。
- **165，数据安全反例**：`H/claude_store.rs:28,439–445` 只生成 `directory.join(MAIN_FILE)`，64 MiB 限制保留。`H/claude.rs:2298,2469` → `Writer::submit` → `spawn_writer` → `write_files` → `storage::save(directory, Domain::Claude, &value)`；直接测试调用 `claude_store.rs:729,1289` 也取自 `prepared.main_file`。只有 `ordered.json`、`blocked.json` 走通用文件写入。保留文件名判断，改为非主档立即报错，不对任意路径写主域；不改写队列、完成通知、运行时重开、事务、正文读入或共享 `settings::atomic_write`。主档名称仍是路由标识，不代表旧主档仍被直接写入。
- **165，反向破坏实验**：保留原 FIFO 和等待失败两项测试，换成真实 `Saved`，顺序提交同会话标题 `0` 至 `19`，从 Claude 域读回；失败路径使用已有 `storage::block_domain_for_tests` 检查等待方收到存储错误。故意跳过最后一写并吞掉失败时，**两项都失败**：读回 `18` 而非 `19`，`unwrap_err()` 收到 `Ok(())`。撤销故障后两项均通过。`claude_store.rs` 删除 14、新增 25，产品块等长，净增 11 行来自测试。禁止通过删除这两项测试来获取正收益。
- **166**：`H/instance_settings.rs:28–31` 已提供 `decorate_claude_model_visibility_for_mode`。`H/claude/runtime.rs:720`、`H/instance_settings/settings_dispatch.rs:1336` 仍需按真实模式处理目录。删除的是硬编码 `true` 的 9 行包装，不是 `_for_mode` 或任一模式。测试导入净减 2，五次调用改接后 `instance_settings/tests.rs` 删除 12、新增 35，合计净增 12 行。不删可见性断言、不为控制行数折叠参数。

### 既往驳回项复核

按旧表 001–125 的原裁决筛出 **48 项驳回、13 项证据不足、1 项曾不足后改判**，共 62 个编号。下表以原编号回指其文件、函数和原始反例，区分已实施、能改接、职责仍在和未证实退役。复核包括当前源码、调用或门禁状态及上面的隔离对照；并未重新执行每一项历史实机、升级或在线验收。更早的“保留”不再自动阻止试验，早已移除的段落也不再当作存量。

| 原编号 | 复核结果及决定性证据 |
| --- | --- |
| 015–018 | 015 的源码读取观察工具已随 P0 `70de147e5` 退出，不重计。016 的重放依赖本地材料且涉及上游请求，退役证据不足；017 的 `raw-evidence.zip` 和分析器仍能离线复核。018 的 `scripts/harness-e2e-evidence.mjs:2320` 仍认 `queue.edit_cancel` 或 `requiresQueueEditCancel`，旧合同能实际触发。 |
| 019–022 | 调度器复位、确定性帧推进、核心状态复位分别服务 `U/15-streaming-scheduler-worker.case.mjs:1338`、`U/14-skeleton-scheduled-redesign.case.mjs:4090,4101,4138` 和 `scripts/harness-core-primitives.test.mjs:952`，不是无效果的空壳。**022 改判为 166**，只撤固定参数包装。 |
| 032–035 | 032 `ReadAction::Events` 不能凭 HTTP 事件路由推断协议可删。`H/controller_dispatch/backend_dispatch.rs:682–685,869–872` 对 `Read` 拒绝、对 `Other` 转发，`H/codex/mod.rs:1726` 还有内部动作；兼容性仍不足。033 取证记录不是源码；034 `scripts/dev-management.ps1` 支持显式端口和退出码，未证实手工入口停用。035 已在第九轮收窄，不再累加。 |
| 043–046 | 主面板注册、草稿、事件、镜像和占用保护仍有调用。`F/session/lifecycle.js:514` 注销/重连过渡期可无主面板，`F/conversation/history-state.js:108–120` 要清历史按钮。Skill 粘贴和历史工具名仍读身份镜像；引用草稿仍有主面板读取。046 缺少所有状态都等价的证据；不能借 144/149 移除这些路径。 |
| 052–057 | 安装入口仍消费退出状态，旧记录的 `nativeJobId` 要在入库前净化；缺明细时任务摘要仍能证明忙碌。`jobId` / `parkedJobId` 的有效旧持有者停止、`shared` 释放、队列 pending 和草稿保护不是简单兼容别名。仅改接测试不能接替这些职责。 |
| 058–059 | `cliCommand` 与其他来源的 `jobId` / `job_id` 仍涉及子代理响应、历史及成功回执。当前页面不读不证明可以改变公开结构；保留，未把本轮结果外推至任意旧客户端。 |
| 062–069 | 062 无库升级仍要导入置顶并清 `taskRecords`，063 损坏侧档会阻止误建空库，064 的 `sync_task_records`、`migrate_legacy_layout` 只剩历史名称，065 后台任务仍有菜单/API。066 旧回执按 snapshot、journal 顺序恢复，067 缺会话的旧侧文件仍可能是唯一正文来源；069 仍有刷新失败时旧价格表可用的路径。**068 改判为 165**，不动升级、只读导入和退役条件。 |
| 081–085 | 081 的 `chrono/clock` 技术依赖已在 P2 132 明确交给 `crates/elves-harness/Cargo.toml:25`，不是新节省。082 `/api/entry-check` 有短期探测许可和方法差异；083 `windows-core` 由宏生成引用，Debug 仍启用独立能力；084 占用缓存和预热存在生产读者；085 锁守卫、进程/读取器析构、ACP 顺序和账单恢复仍会影响实际行为。 |
| 086–089 | **086 局部改判为 147、156、158、160，162 仍驳回**；保留 `WslShellContext` 及 `MAX_DESCENDANT_DEPTH` 的实际测试用途。087 增量提交、代次和 `enqueue_checked_unpausing` 仍在写业务状态，`H/antigravity/commands.rs:315,377` 有实际调用，不是 157。088 已有 140 的窄结论，089 整库已由 132 处理，均不重计。 |
| 094–097 | `management` 资源隔离仍约束公开访问，双构建保留手工 `--force` 与缓存职责。`scripts/harness-e2e.mjs` 的 `assertOwnedState`、外层创建回执接入和中断后归还 lease 仍有效。跨环境发现与删除准备夹具仍由对应测试读取。 |
| 098–102 | 动态加载的设置对话框、Markdown、Mermaid、菜单、缓存恢复页及浅色 Logo 仍有真实入口；101 的 `galleryReady` 与 102 分发副本的历史验收、交付契约未证实退出。不得按静态 import 数量删资源。 |
| 108–112 | `U/01-navigation-settings.case.mjs:141,1834`、`U/11-compaction-fork-scheduled.case.mjs:5322–5323`、`scripts/mcp-settings.test.mjs:417`、`U/18-skills-effort-approval-deck.case.mjs:940,978,1280`、`scripts/harness-core-primitives.test.mjs:3077–3078` 仍分别约束现行文案、设置入口、术语和管理器样式隔离。正向内容存在不能排除额外错误内容。 |
| 113–118 | 113 的顺序与门禁仍有效，只按 139 和本轮 151 拆分。114、115 的旧扫描样本及路由文本检查在现行 `scripts/conversation-pane.test.mjs` 已非原用例，117 的旧窗口字段门禁与专测已退出，不重计；`scripts/check-harness-assets.mjs:452–466,1339` 仍有资源扫描。116 公共菜单分发与托盘检查、118 权限、迁移、显式释放和 WebView2 来源安全仍各有职责。 |
| 125（安装） | `scripts/installer/windows/Elves.nsi` 的五项启动参数仍有 Rust 分支。`elves-unpack` 由安装脚本 `:1120–1122` 和打包工作流使用，不能因不是普通 crate 依赖就撤掉。保留运行中升级、迁移失败中止和恢复。 |

另对旧部分删除项回查：026 仅新增 143 的注册表下游，138 只作 159 前置，139 只新增 151 的输入桥。未把旧估计、曾用测试、已退役工具、本地残留空目录或安装数据加进本轮数字。

### 覆盖与验收记录

- **范围**：Windows，Node `v22.23.4`、Cargo `1.100.1`。按 `git ls-tree -rz --name-only 103fa975f` 清点 1,685 个跟踪文件，选取非 vendor 的 Rust、JS/TS/TSX/MJS、HTML/CSS、Java、Python、PowerShell 和 NSIS 等 **883 个文件、833,235 个换行**。覆盖客户端、管理器、Android、Harness、Core、协议和存储库、资源、打包、脚本与测试；清单、权限、锁文件、文档等另按引用核对。未跟踪的 `crates/elves-data/` 本地残留不算仓库代码。
- **发现不等于可删**：按项目 Rust 分词、测试条件过滤和函数统计，检查 329 个生产候选文件中的 8,432 个函数，174 个标识符在该口径只出现一次。宏、嵌套条件编译及外部入口会造成假阳性，例如 `H/antigravity/input_receipt.rs:961` 仍调用 `inspect_input_observed`。解析 381 个非 vendor 脚本，识别 3,131 个导出声明和 399 个低引用候选；从工作区和管理器入口追到 261 个脚本。未从入口到达的产品文件仅 135 已登记的两个 React 文件和两份类型声明，后者不是运行模块。对注册命令、HTTP/WS、模板导入、资源分发、安装与手工脚本另查，不能把上述候选数当作删除量。
- **前端生成代码**：Rollup 仅作独立引用分析，不替换产品构建。`app`、`pwa`、`events-worker`、`cache-recovery`、`workspace-preview`、`sw`，加上 `W/markdown.js:31,50` 动态加载的 `markdown-renderer`、`marked`、`DOMPurify` 共 9 个入口。两版各 238 个模块、无警告。5 个模块的生成文本不同；按非 vendor 模块去注释后的 JS 词元类型与值、vendor 原文对照，仅 `F/composer/composer-rules.js` 仍不同，见 151 的正反例。此证据不涵盖 CSS、外部动态导入或浏览器视觉。
- **依赖图**：`cargo tree --locked --offline -p <包> --all-features -e normal,build --prefix none --format "{p}:{f}"`，另以 `--workspace` 替代 `-p`。剔除重复展开标记和本机路径后按包、版本、特性去重比较。独立方案 5 张图均与基线一致。联动 138/159 后 Core **264 → 260**、管理器 **428 → 424**，各少 `serde_spanned 0.6.9`、`toml 0.8.2`、`toml_edit 0.20.2`、`winnow 0.5.40`，`toml_datetime 0.6.11` 不再启用 `serde`。Harness **303**、Elves **460**、workspace **463** 均逐项相同。不是从整个工作区删了四个锁包。
- **Rust 实测**：隔离目标目录，`cargo check --locked --offline` 分别加 `-p elves-core --lib`、`-p elves-harness --lib`、`-p elves-manager --all-targets`、`--workspace --all-targets` 及后者追加 `--all-features`。独立方案和联动方案各 **5/5 通过**，不代表编译警告清零。`cargo test --locked --offline --workspace --no-fail-fast -- --test-threads=5` 原版 **2,185 通过 → 联动版 2,178 通过**，均为 0 失败、22 忽略；独立方案未另跑一遍全套 Rust 测试。逐名比较少 141 的 6 个 `model_catalog_*` 和 145 的 `infers_default_protocol_family_from_model_name`，无其他差额。按输出 `test ...` 完整行排序、LF 拼接后取 SHA-256 前 14 位：通过名单 `a71699905bc7e1` → `8226315f18db32`，忽略名单均为 `a0797c68932302`。保留 7 个 `claude_recap` 测试，含 `H/tests/diagnostics_and_instances.rs:1671,1727,1810` 的未授权、只读、冲突、默认值和撤权回归，亦保留 `mention_search_real_git_marks_changed_file`。
- **前端实测**：按 `.github/workflows/main-tests.yml:86` 原清单运行 `node --test --test-concurrency=8 --test-reporter=tap`，基线 **1,571/1,571**，最终版连续两次 **1,567/1,567**。中间版一次为 1,565/1,567，仅留下汇总，没有失败名称和堆栈；同一副本不改代码复跑全过，未认定原因，也不归为已证实的基线问题。按顶层 `# Subtest:` 行排序、LF 拼接，1,528 → 1,524，摘要 `714c024b925bad` → `cbc5886192cd87`；与含嵌套用例的总数口径不同。只少 142 的四个旧挂载用例，149 的一个名称随前缀改接变化。临时探针及菜单矩阵不计入测试总数。
- **门禁与计数**：`npm --prefix apps/elves-management run check` 通过（256 个资源、238 个 JS 及管理器 TypeScript）；`npm --prefix apps/elves-management run dup:lock` 64/64，`node scripts/check-arch-ratchets.mjs` 22/22，含 Rust/前端格式检查。没有放宽门禁。用 `git diff --no-index --ignore-cr-at-eol --numstat` 对照同一基线的跟踪文件，整文件删除按原物理行，同行改动一增一删相抵，按原文件中的 `cfg(test)`、内联测试和独立夹具归类。独立方案与联动增量逐文件比较，差异只有清单和锁文件各 1 行。核对 26 个新编号、62 个旧编号和两种总量，不与历史合计相加。

**裁决汇总**：确认删除 141、143–145、150、152、153、155，共 **1,395 行**。部分删除 142、146–149、151、154、156–160、165、166，共 **518 行**（不联动 138 则 **516 行**）。驳回 161–163；证据不足 164，均不计。原 022、068、086 从“直接删除会破坏测试”收窄为“可以解除特定依赖”，不表示这些测试或它们保护的能力已过时。

**验证边界**：只在归档副本试验，未删除主工作区业务代码、测试或用户资料。未实跑其他操作系统、真实 CLI 账号与上游服务、安装升级、Android 包或真机、多端视觉验收。旧公开 Rust 符号被外部代码显式引用时，删除会导致外部源码编译失败；自定义前端导入和只传旧菜单参数也有可观察差异。若存在另行支持的外部调用合同，应把对应符号排除出可删范围。结论不能外推成所有历史版本和未登记消费者均无损，也不能用扫描结果证明全仓不存在其他遗留。

## 167–177：测试中手写底层逻辑与库替换

2026-12-15，Windows，基线 `aab2f9e40334380031f34f5fa94d38707203ee53`。下列行号均指原版。问题是哪些底层机制值得交给库，不是哪些业务行为可以取消。先用 `git archive` 副本试换，再按用户确认的范围接入 170–172。167、169 是测试相关的共用工具，不算测试用例本身。

### 170–172 实际接入

同一工作区另有压缩行为及其测试变更，以下仅统计干净归档副本上本次替换的差异。两份 Rust 文件只改测试辅助逻辑，现有用例正文不计入本次改动。`git diff --numstat` 对应 7 个文件，合计 **-495/+247**，不含本台账。

| 编号 | 实际接入范围 | 源码删除 | 适配新增 | 源码净减 | 清单及锁净增 | 合计净减 | 判断点前 → 后 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 170 | `scripts/harness-css-helper.mjs`，PostCSS 8.5.15 | 240 | 109 | 131 | 2 | **129** | 180 → 158 |
| 171 | `crates/elves-core/src/gateway/` 下 `compaction/tests.rs`、`downstream_ws.rs`，复用 Axum 0.8.9 | 155 | 86 | 69 | 0 | **69** | 142 → 124 |
| 172 | `scripts/harness-browser-cdp.mjs`、`scripts/conversation-pane-parity-helpers.mjs`，`ws` 8.23.2 | 98 | 24 | 74 | 24 | **50** | 156 → 140 |
| 合计 | 5 份源码 4,838 → 4,564 行 | **493** | **219** | **274** | **26** | **248** | **478 → 422** |

- 相比试验再净减 20 行：170 清掉旧扫描器仅余的回调及无效参数，多减 19 行；171 用具名批次状态在同一把锁下领取响应和记录请求，少减 7 行；172 移除失效说明并简化回执写入，多减 8 行。`apps/elves-management` 的 `devDependencies` 固定两项版本，锁文件只新增 `node_modules/ws` 一个包记录，原 PostCSS 已间接锁定；未变更已有包版本、Cargo 依赖或产品资源。
- **170**：逐字段比较 6 份实际样式，3,980 条规则、52 组关键帧、70 个属性注册、356 条 `@` 规则、10 个共享 UI 块、文件顺序及剥离注释后的内容均相同。另有 6 组正常语法样本一致，2 例未闭合语法现在抛出 `CssSyntaxError`，1 例花括号自定义属性现在能保留。预热后交替清缓存加载 11 轮，中位 **33.7 → 43.7 ms**，增加约 10 ms；这是测试助手的局部成本。
- **171**：两处上游都用真实回环 TCP 发送带查询串的分块 JSON，原版均记作 `null`，接入后均收到 `{"x":1}`。模型探测不占回复，`/v1/models?q=1` 仍按完整目标处理；额外响应头、空队列、超过 2 MiB 的请求体及响应顺序也通过。临时探针 **2/4 → 4/4**，不计入正式用例。
- **172**：同一连接发送分片 RPC 和完整对照，原版只收到 `control`，接入后依次收到 `split`、`control`。两版均通过 6 档中文回显、双客户端广播、非法 JSON 和二进制忽略、主动断开、SSE 后备、迟到回执隔离及重连。保留真实 CDP 客户端及原始报文测试。

**正式验收**（Windows x64、Node 22.23.4、npm 10.9.9、Cargo 1.100.1）：

- 只改 5 份测试辅助源码。正式测试用例：修改 **0**、删除 **0**、新增 **0**；断言调用 104 个不变。临时对照脚本和协议探针不入库。
- 在 `git archive` 导出的原版及接入版分别 `npm ci`，按 `.github/workflows/main-tests.yml:86` 运行 `node --test --test-concurrency=8 --test-reporter=tap`，均 **1,571/1,571**，0 跳过，排序后的 `# Subtest:` 行 SHA-256 前 16 位均为 `8ce9ddecaa9458bc`。
- 两版 Core 单测均 **318/318**。接入版另用独立空输出目录运行 `cargo test --offline --locked -p elves-core -- --test-threads=4`，单测及集成合计 **361 通过、0 失败、1 忽略**。忽略项为 `gateway_websocket.rs:371` 原已要求指定 `ELVES_TEST_CODEX_CLI` 的实机测试。主工作区另跑压缩、下游 WebSocket、HTTP 客户端 **21/21** 及 CSS 助手、会话面板浏览器测试通过。
- `npm --prefix apps/elves-management run format:changed`、`run check`（256 个资源、238 个 JS 及 TypeScript）、`run dup:lock`（64/64）、`node scripts/check-arch-ratchets.mjs`（全量 22/22）及 `git diff --check` 通过，未调整门禁基线。

### 隔离试验原始结果

以下为接入前试算。仅 170–172 的试验版涉及 5 个源码文件、1 份清单和 1 份锁文件，判断点 **478 → 425**，函数及回调 **277 → 266**，直接断言调用 **104 → 104**。

| 编号 | 试验对象及方案 | 源码删除 | 适配新增 | 源码净减 | 判断点前 → 后 | 增加锁包条目 | 含清单和锁文件净减 | 取舍 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 167 | 架构门禁 `tokenizeJs` → 已有 TypeScript | 357 | 31 | 326 | 600 → 545 | 0 | 326 | 暂留；词元不等价，且慢 |
| 168 | 设置弹窗及目标事件的两套 DOM → jsdom | 375 | 59 | 316 | 110 → 52 | 29 | -52 | 不为这两处单独引入 |
| 169 | 测试卫生和预加载共用的 `stripJsComments` → 已有 TypeScript | 250 | 22 | 228 | 205 → 157 | 0 | 228 | 暂留；批量读取时间增加 |
| 170 | `harness-css-helper.mjs` 规则语法 → PostCSS | 201 | 89 | 112 | 180 → 161 | 0 | 110 | 有条件采用；只换语法层 |
| 171 | Core 两处测试 HTTP 上游 → 已有 Axum | 155 | 79 | 76 | 142 → 124 | 0 | 76 | 推荐；保留响应序列及请求断言 |
| 172 | 测试服务端 WebSocket 握手与帧处理 → `ws` | 96 | 30 | 66 | 156 → 140 | 1 | 42 | 推荐；保留 RPC、广播、断连和 SSE |

### 推荐边界

**171，HTTP 上游**。`crates/elves-core/src/gateway/compaction/tests.rs:12–13,50–162,183–199` 的 `write_http_response`、`accept_non_models_http_request`、`spawn_mock_http_upstream`、`spawn_mock_counting_upstream`，以及 `gateway/downstream_ws.rs:1020,1061–1120` 的 `spawn_single_json_http_upstream`，都自己处理读缓冲、首行、头尾分隔、长度或 HTTP 响应拼装。前者净减 44 行、后者 32 行。`crates/elves-core/Cargo.toml:18` 已引入 Axum，`tests/common/mod.rs:21` 也已有路由式测试服务。试验用 Axum 0.8.9 的本地临时端口、路由、请求体和响应处理；不需要新 crate 或改生产代码。

- **保留**：`GET .../models` 后台探测不消费预置响应；按序捕获路径、查询串、JSON，支持计数、额外响应头、原始 SSE 和错误码。末次响应发完才关服务，空响应队列要立即完成。库不负责这些业务条件。不能把有请求上限或不可信输入的正式服务照搬成测试配置。
- **反例**：先发模型探测，再用 HTTP 分块传输发送带查询串的 `{"x":1}`。原夹具只看 `Content-Length`，路径和状态正确，但记录的正文为 `null`。替换后收到原对象，模型探测不占回复；空响应队列两版都能结束。现行 429 透传、重试、独立压缩模型、SSE 汇集等断言仍在。

**172，WebSocket**。`scripts/harness-browser-cdp.mjs:264–316` 的 `encodeWsTextFrame`、`createWsFrameDecoder` 和 `scripts/conversation-pane-parity-helpers.mjs:255–386` 的 `startHarnessMockServer` 手写长度编码、掩码、收包缓冲、握手和连接清理。副本用 `ws` 8.23.2 的 `WebSocketServer({server})` 接既有本机 HTTP 服务，保留 `remote/connected`、RPC 路径映射与回执、非文本忽略、事件广播、主动断连、重连及 SSE 后备。`CdpClient`、真实浏览器启动与 `scripts/dev-harness.mjs` 的上游透明转发不在替换范围。

- **反例**：同一连接先发一个拆成首帧和续帧的 JSON RPC，再发完整对照消息。原版只收到 `control`；替换版依次收到 `split`、`control`。旧实现能缓冲 TCP 拆包，但未重组 WebSocket 续帧。两版均通过广播、6 档含中文的回显、主动断连和重连验证。这是测试夹具的能力差异，并非线上客户端丢消息的证据。

**170，CSS**。`scripts/harness-css-helper.mjs:245–330,400–412,455–623,910,1016` 负责配对花括号、判定语句结束、拆声明、递归解析 `@` 规则和普通规则。试验用 PostCSS 8.5.15 语法树取代这部分。**不替换** `stripCssComments` 对特殊 URL 的处理、选择器与条件归一化、`@import` 文件顺序及防循环、父子选择器展开、共享 UI 注释边界、`CssSheet` 查询及既有断言。`scripts/check-harness-assets.mjs:6` 同样使用这个助手，直接删掉整个 1,031 行文件不可行。

- 原版和替换版对 6 份实际样式按字段深比较：3,980 条规则、52 组关键帧、70 个属性注册、356 条 `@` 规则、10 个共享 UI 块及文件顺序全部相同。另做 7 个小样本，4 个相同；缺闭括号、未闭引号两例由原先容忍改为 `CssSyntaxError`，一个带花括号的自定义属性由丢失改为保留。不能承诺对任意 CSS 文本完全等价。
- 清缓存后交替加载同一路径 11 次，中位 **34 → 50 ms**。仅当接受非法样式更早失败、允许助手依赖管理器安装的开发包时采用。原锁已有 PostCSS，试装显式声明只增清单 1 行、锁文件 1 行；不把间接依赖自动提升当作稳定接口。

### 不建议直接替换

**168，DOM**。试验只替换 `scripts/extension-settings-test-helper.mjs:87–356` 的 `MiniElement`、监听器和 `createModalTestDom`（含三个调用文件合计净减 226 行），及 `scripts/goal-completed-event.test.mjs:9–109,411–412,535–542,580,684–690` 的 `FakeElement`（净减 90 行）。不是把所有 UI 用例统一改为 jsdom。单独试装 jsdom 31.3.0 增加 29 个锁包条目、清单 1 行、锁文件 367 行。锁文件不是人写的逻辑，不能用它抵消判断点收益，但应列出入库成本和依赖范围。

- 直接更换出现 11 个失败结果，其中一个测试文件加载失败，不能当成 11 条独立业务缺陷。原因有 `showModal` 缺失、节点集合不是数组、不同环境的 `Event`、未挂载节点的 `isConnected`、CSS 字符串空格、进入真实退场动画分支。适配保留对话框、滚动、视口、几何和事件错误上报；用 `Array.from`、实际挂载/移除节点、读取 `style.width`、派发动画结束事件，未删行为断言。
- 对照 `desktop-update`、`extension-settings-shared`、`mcp-settings`、`skills-settings`、`goal-completed-event` 五份测试，均为 **34/34**。保持其他脚本相同，预热后交替运行 5 轮，进程墙钟中位 **922 → 2,071 ms**。另将 `assets/harness/features/settings/extension-settings-shell.js:757` 的一个 52 改为 50、去掉 `features/goal/state.js:132` 的断连判定，两版都能分别检出。全部故障已撤销。
- **更直接的对照**：单独将 `goal-completed-event.test.mjs` 的 `FakeElement` 改接已有 `scripts/harness-ui-state/element.mjs:54` 的 `TestElement`，10/10 通过、104 个断言调用保留，净减 **89 行**、少 **18 个判断点**。引入 jsdom 在这个文件只额外少 1 行，不能把 89 和 90 相加。若希望验证更真实的节点连接语义，两者仍有区别。未将 `element.mjs` 的 569 行、`r30-media-stream-fixture.mjs:40` 的 `createMiniDom` 或其他局部节点全部算作库收益。

**169，JS 注释处理**。`scripts/harness-test-hygiene.mjs:71–323,875` 自己区分字符串、正则与除法、模板插值、行尾和块注释，`scripts/sync-harness-preloads.mjs:179–180` 也会使用。副本改为仓库已有 TypeScript 5.9.3 的语法树、前后注释范围，并保留换行和块注释分隔。341 个非 vendor 的工作区 JS 和脚本 MJS 剥离结果相同，测试卫生统计一致，`sync-harness-preloads.mjs --check` 通过。但 `extractLocalImports` 对 234 个工作区脚本交替取样 7 轮，中位 **164 → 1,014 ms**。这条路径单独运行也开始要求 TypeScript；不为少 228 行直接接受这笔开销。

**167，门禁分词**。`scripts/check-arch-ratchets.mjs:60–108,918–1231` 的 `tokenizeJs` 同时服务测试源码读取计数、可变导出和导入后备检查，并非纯测试文件。试用 TypeScript 语法树提取再转为现有词元形态。341 个文件中，4 类消费结果未发现差异，门禁自测 19/19；但 **54 个文件的词元序列不同**，例如 `assets/harness/background-tasks.js:13` 的 JSDoc `@param` 被当成标识符，原版下一条是 `:17` 的 `export`。同一批文件预热后交替 5 轮，分词中位 **368 → 2,298 ms**。不把“本次没有新增违规”当成以后也能准确拦截，326 行仅为未通过等价性要求的试验数。

### 保留的手写职责

| 编号 | 对象 | 保留原因及不计入的部分 |
| --- | --- | --- |
| 173 | `scripts/harness-test-safety.mjs:1–19,836–957,1344` | 1,665 行中包含断言失败时的有界摘要、循环 DOM 或超长文本的内存保护和断言重载兼容；判等已经委托原生方法。未找到能直接接替失败路径保护的证据，不以通用断言库估算整文件收益。未触发高内存实验。 |
| 174 | `scripts/harness-esm-loader.mjs:129–146`、`harness-test-infra.test.mjs:1133` | 已基于 Node 模块钩子。独立模块图、查询参数、并发全局栈、非逆序释放和释放后隔离是项目契约。普通函数替身不等价，478 行不计。 |
| 175 | `scripts/harness-ui-state/fixtures.mjs:67–100,209–255`、`16-ws-binary-media-collapsed.case.mjs:2271`、`13-context-menu-live-store.case.mjs:4615–4694,4754–4775` | 8 个文件的 11 个 `FakeDate` 类共 81 行，不等于可删 81 行。记录待执行回调、时区覆写、手动推进、在事务提交前暂停、撤销授权前检查是否打开数据库，均有独立测试目的。通用时钟或内存数据库不能直接消除这些控制点；未做替换试验。 |
| 176 | `crates/elves-core/src/http_client.rs:150–183,285–315`、`apps/elves/src-tauri/src/devtools_debug.rs:1736`、`crates/elves-harness/src/browser.rs:560–617` | 代理断言要看实际请求行是否含绝对 URL，另有分块响应与干净关连接前排空数据的验证。不能用高层对象重建请求行再验证自己。`resource_cache.rs:1167–1203` 与 `updates.rs:920–934` 的小型 HTTP 服务另有 gzip、顺序、长度和校验和场景，未验证净收益，不并入 171。 |
| 177 | `scripts/claude-shared-history.test.py:19,231–237`、`apps/elves-android/app/src/test/java/com/junxin367/elves/BrowserStateMachineTest.java:10,771–780` 等 | Python 已有 `unittest.mock`，局部时钟驱动的是事件成本；Android 跟踪的三份 Java 测试有直接 `main` 入口和少量 `check` 助手。未证明引入整套框架后能保留原独立运行方式并显著减少自写逻辑。未重跑 Python 或 Android。 |

### 测量口径

- 按固定提交清点 `scripts/` 下 107 个 MJS、`apps/` 和 `crates/` 下 395 个 Rust 文件（含独立、内联及条件测试），另看 4 个 Python 测试和 3 个 Android Java 测试。以语法树和测试条件分词定位候选，再核对实际调用、特殊故障和可替换边界；不是逐行证明其余代码都没有替换空间。
- 源码按正常 `rustfmt` / Biome 格式化后 `git diff --no-index --ignore-cr-at-eol --numstat` 统计；用同一原始 `apps/elves-management/package.json` 和 `package-lock.json` 分别试装，空白安装对照无差异，未改既有包版本。判断点是**涉及文件整体**的 JS `if`、三元、`case`、循环、`catch`，以及 Rust `if`、循环、`match` 分支计数，排除字符串和注释。不统计短路运算、第三方内部复杂度或推算人日。断言调用数按 JS `assert` 调用、Rust 直接断言宏计数，不能等同覆盖率。
- 各行按独立试验去重汇总。直接测试与配套 CSS 工具四项（168、170–172）源码净减 570 行，判断点 **588 → 477**；若把静态门禁也计入，技术试算净减 1,124 行，判断点 **1,393 → 1,179**。后者包含不建议落地的实现，**不是建议执行的删除量**。只比较业务模拟代码时，不把 167、169 的 554 行混入。
- Windows、Node `v22.23.4`、npm `10.9.9`。按 `.github/workflows/main-tests.yml:86` 的清单运行 `node --test --test-concurrency=8 --test-reporter=tap`，原版、全部前端试验版、撤回 DOM 和两项门禁试验后的优先加 CSS 版均 **1,571/1,571**；排序后的 `# Subtest:` 行 SHA-256 前 16 位均为 `8ce9ddecaa9458bc`。`cargo test --offline --locked -p elves-core --lib -- --test-threads=4` 在原版与最终 Axum 副本均为 **318/318**，临时协议探针另算。优先加 CSS 版还通过 `npm --prefix apps/elves-management run check` 与 `node scripts/check-arch-ratchets.mjs --quick`（14/14，未跑全量重复率门禁）。计时只代表所列局部操作，不将并发 CI 一次墙钟差当成性能收益。
- 库接口核验依据：PostCSS 的 `parse` 和节点 API、`websockets/ws` 的外部 HTTP 服务示例、Axum 0.8.9 的 `serve` 与 `with_graceful_shutdown`、jsdom 的布局限制、TypeScript 的编译器 API 及本地 5.9.3 声明。评估阶段仅在隔离副本试装；实际接入范围和最终验证单列于「170–172 实际接入」。

## 178–184：测试维护方式复核

2026-12-15，Windows x64、Node `v22.23.4`、npm `10.9.9`。P0 从 `git archive aab2f9e40334380031f34f5fa94d38707203ee53` 导出副本，叠加 170、172 的三份前端助手和两份 npm 清单作为对照。P1 按下文独立基线统计。均不含并行工作区的 Rust 改动和临时故障注入。行号未标注原版的指各轮实施后。

### 178–180 实施和反例

| 编号 | 位置与问题 | 实施范围 | 同场景对照 |
| --- | --- | --- | --- |
| 178 | `scripts/harness-ui-state/module-fixture.mjs:151,176` 的 `boundaryLoader` 过去为缺失函数补空调用。`assets/harness/features/conversation/selection-state.js:40` 用返回值做加法，测试可在写入 `NaN` 时通过。 | 保留只导入不用的导出；实际调用未声明函数或构造器时报模块路径和名称。侧栏搜索、切会话按需使用真实模块；技能菜单、主题及新建会话声明所需依赖。`13-context-menu-live-store.case.mjs:4491` 检查连续位置 1、2，`20-theme-session-isolation-mobile.case.mjs:3066` 检查项目切换、跨实例模型版本与默认项重置。 | 6 个分片（02、03、05、07、13、20）两版均 **367/367**，用例名摘要 `29242bd3eb1eb941`。仅在隔离副本的 `pushState` / `replaceState` 前记录：18 次写入从 **16 次 NaN、2 次整数** 变为 **18 次非负安全整数**。另将真实 `conversationHistoryPosition` 的返回值改成 `undefined`，新版报 `NaN !== 1`。这是测试环境错误，不代表用户历史数据曾损坏。 |
| 179 | `apps/elves-management/src/ManagementApp.tsx:264,282,321,453` 串行保存和版本推进缺少页面级验证。删除回执的 `revision.current` 更新，原有检查、构建和 1,571 项前端测试仍通过。 | `scripts/conversation-pane-dom.test.mjs:5340,5363,5378,5397` 从真实压缩页和代理页操作，检查串行提交、迟到回执不覆盖编辑、冲突保留草稿、结果未知时拦截重发、刷新恢复、已落盘但代理同步失败。`apps/elves-management/scripts/manager-fixture.jsx` 只控制 Tauri 命令返回与顺序，拒绝未声明命令。 | 同样移除版本更新，9 项管理器测试中恰有 **2 项失败**：连续保存、已落盘但同步失败后的第二个请求均为 `r1` 而非 `r2`。恢复更新后 **9/9**。不改保存逻辑，不读写用户真实配置。 |
| 180 | 原 `19-scroll-install-focus-catalog.case.mjs:3073` 绑定 TSX 三元表达式；原 `conversation-pane-dom.test.mjs:5325,5661` 手拼两个管理器页面，缺失实际 CSS 层序。 | `scripts/conversation-pane-dom.test.mjs:59,5260` 使用管理器 Vite 配置在内存生成入口和资源，仅替换测试挂载入口。用真实 DOM、CSSOM、焦点、键盘、相邻提示及菜单淡出行为替换源码匹配，移除 `harness-test-hygiene.mjs` 两处样式直读豁免。保留 Harness 侧行为和样式检查。 | 颠倒 `initialized` 条件并互换两臂，旧测试误报，新版对应 Harness 用例和管理器 **9/9** 均通过。实际构建发现未分层 `.screen` 的 `grid` 压过 `components` 层的 `flex`，旧夹具未检出。`apps/elves-management/src/styles.css:672` 只让普通页应用网格。 |

### 验收与成本

- **修改**：按 TypeScript 语法树逐文件对照 `test()` 调用文本，直接改动 **14 条**，包括拆出管理器检查后保留的原 Harness 用例。共享助手及独立验证函数的修改不按调用方重复计数。
- **删除**：`scripts/remote-access-primary-order.test.mjs` 原 `:247` 的 **1 条**未挂载组件源码顺序测试。实际远程入口顺序、键盘 Home/End 和状态同步两条仍执行。
- **新增**：在已有 `scripts/conversation-pane-dom.test.mjs` 中加入 **9 条**管理器用例，其中保存与恢复 4 条，加载布局、提示、模态窗和菜单 5 条。复用现有隔离 Chromium，不增加独立测试文件或 CI 入口。临时计数和故障脚本不入库。
- **浏览器**：首次加载及读取失败分别验证 1,200×800、800×600 与浅/深两主题下的纵向留白，顶部占比 0.36–0.44；重试进入正文后恢复网格。提示验证悬停延迟、键盘与指针、禁用/卸载、失焦和 Esc 分层关闭；菜单验证打开无动画、120 ms 退出中间帧及卸载。实测对象为管理器网页及模拟命令边界，不是原生 Tauri 进程。
- **构建与依赖**：仅加开发依赖 `@testing-library/react` 16.3.3、`@testing-library/dom` 10.4.2。`npm ci --offline --ignore-scripts --no-audit --no-fund` 对照 217 包、接入后 228 包，锁文件新增 11 个包记录，已有包记录未变。两版 `npm --prefix apps/elves-management run build:manager` 都转换 1,628 个模块，正式 JS 均为 435,407 字节，SHA-256 都是 `ff9a34d985888b7b2ae5cfc8b80e887dd9aa6268d5ae6edaa831206f0a77a3b7`；CSS 194,512 → 194,549 字节，逐段核对仅 `.screen` 三条网格声明的适用条件变化。
- **全量**：按 `.github/workflows/main-tests.yml:86` 的文件清单执行 `node --test --test-concurrency=8 --test-reporter=tap`，对照 **1,571/1,571**，最终版连续两次 **1,579/1,579**，均无跳过；排序 `# Subtest:` 行摘要 `8ce9ddecaa9458bc` → `c83c13188801e9dd`。主工作区另跑管理器 **9/9**。隔离副本的 `format:changed`、`check`（256 个资源、238 个 JS、TypeScript）、`dup:lock` **64/64**、`node scripts/check-arch-ratchets.mjs` **22/22**、`git diff --check` 通过，未调整门禁上限。
- **波动记录**：中间版一次 1,575/1,579，保留的失败明细包括回执页就绪超时和子智能体页面加载超时，同版不改代码复跑 1,579/1,579。对照副本另一次 1,569/1,571，流式增量等待超时。场景并不相同，未证明同根因；不以重新运行通过认定超时已修复，未延长超时或跳过用例。

### 181–183：P1 实施和反例

基线：`git archive 3ac64404d1ccdc319addd0222bd799ddcb0c2496`，Windows x64，Node `v22.23.4`、npm `10.9.9`。隔离副本只叠加本轮测试和 CI 改动。以下重算替代 P0 前的摸底数，不与历史删除批次累加。

**181，补常规 CI 测试入口。** `.github/workflows/main-tests.yml:91` 与 `pr-build.yml:188` 的 Linux 作业各执行四个 Python 文件；另各调用 `android-jvm-tests.yml`。保留原有检查名称、主分支文档过滤和 PR 打包条件。JVM 测试不依赖是否改动 Android，也不依赖打包作业。

- Python：在 `wsl-elves-us` 的 `elves-test` 下用 Python 3.12.3 逐个执行 `python3 -I -B scripts/<文件>.test.py`。`claude-config-file` **4/4**、`claude-shared-history` **112/112**，连同原 `session-deletion` **13/13**、`agy-discovery` **1/1**，合计 **130/130**。依赖 `getuid`、`fcntl`、`/proc` 等 Linux 能力，不跳过 Windows 不支持的断言。只用测试数据与模拟进程，不访问真实账号。
- 基线历史测试 **111/112**。`claude_shared.py` 的 `native_setting_command` 处理用户设置命令，`native_local_command` 保留系统发出的本地命令。`scripts/claude-shared-history.test.py:608` 改为断言 `system/local_command` 的 `/model opus` 事件、不可编辑且不重复标为用户设置。`:2394` 三条连接测试共用 `attach_cli`，连同持有者测试回收进程、管道与读取器；加 `-W always::ResourceWarning` 复核未再出现原未关闭资源告警。
- Android：`apps/elves-android/app/build.gradle:270` 复用调试单测类路径，三个 Java `main` 分别为 `JavaExec`。Windows JDK 17.0.20.1、SDK 35、Gradle 8.11.1 执行 `gradlew.bat --offline --no-daemon :app:runJvmTests --continue --no-build-cache --rerun-tasks`，浏览器状态 **28/28**、HEIF **7/7**、WebView **5/5**。临时把 WebView 基线 99 改为期望 98，另两套继续通过，Gradle 返回 1；恢复后 23 个任务实际执行，**40/40**。两份 YAML 解析核对入口一致，Ubuntu 运行 `bash gradlew :app:runJvmTests --continue`。未触发远端 Actions，未构建 APK 或安装包，未做 Android 真机测试。

**182，收敛手写 DOM。** `scripts/harness-ui-state/element.mjs` 的 `TestElement` 按祖先挂载状态传播连接，移除 `id`、`class`、`title` 后同步属性；`createTestDocument` 连接 HTML 根，撤去不跟随节点变更的额外 ID 索引。原版新建节点即连接，删 ID 后仍匹配，导致未挂载触发器也能通过判断。相同操作对照 Chromium：创建、挂入离线父级、挂入文档、移除属性、父级移除、重挂、清空子节点共 **7 个检查点一致**。未宣称结构替身完整实现浏览器。

- 校准连接状态后原 1,003 个分片场景中一度有 91 个失败，逐处补齐测试页面或触发器挂载，撤掉媒体节点不传播连接的空实现；保留未挂载和销毁态的负例。
- 原 `12-instances-ui-components.case.mjs:3480,4263` 两段日期模拟迁入 `scripts/conversation-pane-dom.test.mjs:5260`。原两段节点、文档与加载清理准备区（原 3481–3592、4264–4324）共 173 行，新版浏览器公共准备及选时助手（5261–5316）56 行，按物理区间少 **117 行**，不另加到净删除量。日期枚举、几何及样式契约仍在分片。
- 真实页面加载原控件与 CSS。7 个场景分别验证手输与失焦、程序同步和禁用、预设上下限与底栏几何、时分与 Esc、确认回焦、仅日期及范围反选。范围比较完整的本地午夜时间戳。原先手调事件和重绘前节点的做法不再作为交互证据。

**183，拆分独立失败的场景。** 不拆需要同一份缓存、在途请求或版本推进的连续操作。修改 19 个分片；`08` 无改动，仍参与全量。按 TypeScript AST 复核 20 个分片，顶层直接调用按整条 `test(...)` 的物理跨度计数，不以具名回调缩短入口作为复杂度下降证据。

| 同口径指标 | 基线 | P1 |
| --- | ---: | ---: |
| 分片物理行数（LF） | 103,127 | 103,281 |
| 顶层直接 `test()` 声明 | 960 | 1,188 |
| 至少 200 行的顶层直接声明 / 最大跨度 / P95 | 43 / 373 / 194 | 2 / 226 / 148 |
| 所有 `test()` 调用回溯到实际回调后至少 200 行的数量 | 43 | 2 |
| 同一回调顶层依次调用至少两个 `verify*` 验证函数 | 32 | 0 |
| 首个直接断言距顶层声明起点至少 100 行 | 25 | 24 |
| 分片内直接 `assert` 调用 | 11,651 | 11,568 |
| 分片实际运行项 | 1,003 | 1,238 |

- 断言差额：日期交互 84 个单项检查迁到浏览器，以状态组合、真实几何和交互结果校验；分片补 1 个共享设置就绪后保存按钮可用的检查。不同入口的 `assert` 数量不等同于覆盖率。剩余两条长流程为 `14-skeleton-scheduled-redesign.case.mjs:709` 的冷启、持久化重开、静默重检和迟到快照，以及 `19-scroll-install-focus-catalog.case.mjs:1035` 的安装失败、重试、目录刷新与解锁。
- `scripts/conversation-pane-parity-composer.test.mjs:45` 将同一子测试拆成 9 类、34 个目标场景：直发、拒绝恢复、输入法、停止、入队、压缩、无目标能力和已有目标各覆盖 PC 与手机主侧 4 个目标，切会话后的旧请求失败按原范围覆盖两个主面板。输入区文件 436 → 404 行，`openThreadInTarget` 调用点 6 → 2，手动派发提交事件 3 → 1；独立页面次数增加，不作为提速项目。
- `conversation-pane-parity-helpers.mjs:1115` 只给选择隔离的套件逐项创建浏览器上下文和模拟服务。复用页面仅清本地存储时实际读到上项输入法草稿，进场中点击也可能落到页面空处。现核对命中位置、过渡结束和初始输入，失败时在关闭页面前释放在途请求。整组 `ELVES_PARITY_ONLY=Suite6`，按类 `Suite6-queue`，单场景 `Suite6-queue:pc-main`。
- 独跑发现的隐式依赖：优先事项补拉的退避回调在卸载后访问 `document`（`sidebar/list.js:482`），由 `06` 等待在途请求并调用原取消入口。提示词优化保存原先借用命名测试的共享设置，`14` 现在每次独立设置就绪状态。未延长等待或降低断言要求。
- `conversation-pane-parity-streaming.test.mjs:370` 的审批卡与正文异步就绪。全量中一次 **1,852/1,854**，手机侧边读到空审批区，计失败子项及父套件。只把 `approval-deck-render.js` 的本地响应延后 650 ms，基线和修正前版本均在 PC 主面板复现；修正后在同一时限等待正文增量和审批卡挂载，四目标均通过，保留审批保留项、已解决项过滤和零异常三项断言。延迟仅用于临时对照。

### P1 验收

- 按名称差集核对：分片 67 个旧入口对应 302 个独立场景；日期 7 项、输入区 34 项均在既有文件内。逐项启动单独 Node 进程，使用 `--test-name-pattern` 或 `ELVES_PARITY_ONLY`，核对目标名和实际执行数，**302 + 7 + 34 = 343 项通过**。临时使日期首项与直发首项失败，后续 6 项、33 项仍全部通过，两组均以 1 退出。未保留故障注入、临时测试文件或防回流断言。
- 按 `.github/workflows/main-tests.yml:86` 和 `pr-build.yml:140` 同一文件清单执行 `node --test --test-concurrency=8 --test-reporter=tap`。基线 **1,579/1,579**，最终版连续两次 **1,854/1,854**，零跳过、零取消；排序 `# Subtest:` 行摘要 `c83c13188801e9dd` → `7fd44f6d004db139`。净增 275 项来自分片 +235、日期 +7、输入区 +33，不是新增 275 个需求。耗时基线 55.8 秒、最终 93.6 和 67.5 秒，期间有其他门禁并行，不能据此推算稳定的耗时差。
- 修改：原有分片、日期、输入区、流式审批及 Python 测试，连同夹具共 31 份。删除：撤下原混合入口和两段手写日期模拟，没有删除测试文件或取消业务场景。新增：独立执行入口，不新增测试文件或运行库。前端测试用同一 `dup:report:frontend-test` 参数扫描 107 个文件，重复行 **1,951 → 1,950**，均为 213 处；准备代码的局部缩减并不等于全库重复显著下降。
- 门禁：`npm --prefix apps/elves-management run` 下 `format:changed`、`format:check`（341 文件）、`check`（256 个资源、238 个 JS、TypeScript）、`dup:lock` **64/64** 通过；`node scripts/check-arch-ratchets.mjs` **22/22**、`git diff --check` 通过。未改变门禁阈值，未执行本轮范围外的 Rust 全量业务测试。

### 184：P2 测试工具试点

基线：`git archive 965cc495332551b440ee0b47bf963dc47d1ee81a`，2026-12-15，Windows x64，Node `v22.23.4`、npm `10.9.9`、Cargo `1.100.1`。每项只改一组已有测试。将候选与基线运行在相同的业务输入上，再单独注入故障。故障探针、测量脚本和采集程序均不入库。P1 的 ESM 隔离、断言内存保护、安全启动以及真实 CLI 和进程时序验收均保留。

#### 184.1 浏览器定位与点击：不接入

- 对照 `scripts/conversation-pane-parity-composer.test.mjs` 的 34 个 PC、手机主侧面板场景。候选用 `playwright-core@1.66.0` 连接同一启动器创建的 Chromium，逐例隔离上下文，用定位器处理菜单和发送按钮。保留草稿、回执、异常、真实指针、发送诊断和原超时；未下载浏览器。
- 两版各跑 4 轮，每轮 **35/35**（含父测试），无跳过或取消，排序后的测试名称摘要均为 `cdd3d8a18101c730`。在 `composer-editor-bindings.js:451` 临时阻止表单发送，`Suite6-switch:pc-main` 两版均在点击 `(1094,818)` 后报“发送请求未进入在途”。没有发现额外检出能力。
- 4 轮中位数：TAP 耗时 **16.98 → 24.60 秒**，Node 测试进程峰值工作集 **108,686 → 239,964 KiB**、用户与系统 CPU 合计 **8.26 → 20.44 秒**。不含浏览器子进程的资源；部分轮次与 Rust 编译并行，不外推 CI 耗时。输入区文件净减 4 行，共用助手因保留其他套件所需的 CDP 路径净增 35 行，npm 清单和锁文件增 15 行，合计净增 46 行。撤回这 4 个文件的改动，原生浏览器测试继续运行。

#### 184.2–184.4 Rust 试点：保留

以下路径相对 `crates/elves-harness/src/antigravity/`。对照程序额外编入基线 `acp/tests.rs:1–186` 的原用例，每次进程只注入一种故障。未注入时对照原例和新旧相关用例 **18/18**；撤掉探针后对应正式用例 **17/17**，没有修改产品处理逻辑。

| 编号 | 实施范围 | 同一故障下的区别 |
| --- | --- | --- |
| 184.2 | `acp/tests.rs:4–141`，原 `turn_error_marks_local_fallback_vs_upstream_http_code` 拆成 11 个 `rstest` 输入；设备授权与无 RPC 上下文另有 2 个普通入口。逐例区分会话内 401、对外 424、真实上游状态、模型 404 与会话缺失。 | 在 `acp.rs:2426` 只保留正数 RPC 码的上游状态，丢掉 `data.statusCode` 的投影。原例在 529 处停止；新矩阵一次报出 `overloaded`、`data_auth`、`model` 三行（529、401、404），另 10 个入口通过。`case_06_data_auth` 可 `--exact` 独跑。收益是独立定位，不把一次故障算作三个缺陷。 |
| 184.3 | `local_store/tests.rs:579–613`，`history_error_replay_preserves_step_order_and_last_message` 以固定种子 184 生成 64 组 1 至 24 条记录，8 个步骤号、4 种原文。经真实 JSONL 解析，检查首次顺序、同一步最后原文、不同步骤同文、重放幂等以及整轮状态。保留原文、时间、恢复成功两条固定用例。 | 在 `local_store/transcript_parser.rs:747` 把全轮查重改成只查最后一条。原两例仍通过；属性测试失败并缩减到 `[(5,0),(1,0)]`，即两个不同步骤内容相同，重放后应仍为两条，错误实现生成四条。固定种子，失败不在仓库写入额外回归文件。 |
| 184.4 | `acp/tests.rs:489–548`，`replay_unauthenticated_acp_session_load`。官方 `agy acp 1.5.31` 在空用户目录启动，禁用自动更新，登记进程租约，仅握手及两次 `session/load`，未发送提示词。保留协议版本、服务端名称版本、加载能力及两条原始错误 `-32000 Authentication required`、`-32602 Missing sessionId`；不保留本机路径、账号或真实会话。 | 通过原有 `order_fixture_with` 从 stdin 送入样本，响应按实际请求 ID 匹配，走真实读循环、请求分发和错误投影。分别将 `acp.rs:992` 的负错误码读成无符号数、清除 `:2087` 的握手能力缓存。两次均为所测 40 项中其余 39 项通过，只有回放失败，分别得到 `-32603` 而非 `-32000`、`null` 而非 `true`。离线回放不证明已登录、真实生成或 WSL 可用。 |

#### 成本与验收

- `crates/elves-harness/Cargo.toml:93–94` 只在 `[dev-dependencies]` 增加 `rstest 0.29.1` 和 `proptest 1.12.0`，均关闭默认特性，后者仅开启 `std`。锁文件新增 6 个包，未变更既有版本。按 `cargo tree --locked --offline -e normal,build --prefix none -f "{p} {f}"` 归一化路径后去重，Harness 303 条、工作区 463 条均逐项相同。Harness 计入开发依赖后 303 → 318 条。`profile.test.debug=0` 测试程序 136,399,360 → 136,708,096 字节，非发布包体积。
- 同一归档下原版与候选测试程序预热后交替各跑 7 轮，`--test-threads=1`。下表为独立进程墙钟中位数（含启动）和采样的 Windows 峰值工作集中位数，不含夹具子进程。首次测量候选分类组进程有 4 次启动超过 500 ms，框架计时均为 0.00 秒；不把首次启动波动解释为测试逻辑耗时，正式对照不与其他 Rust 测试程序并跑。

| 组别 | 用例数 | 进程耗时（毫秒） | 工作集（KiB） | 框架内计时（秒） |
| --- | ---: | ---: | ---: | ---: |
| `antigravity::acp::tests::turn_error_` | 1 → 13 | 30.66 → 33.83 | 11,756 → 11,760 | 0.00 → 0.00 |
| `antigravity::local_store::tests::history_error_` | 2 → 3 | 32.25 → 71.13 | 13,416 → 14,464 | 0.00 → 0.04 |
| `replay_unauthenticated_acp_session_load` | 0 → 1 | 新增 94.12 | 新增 15,624 | 0.06 至 0.07 |

- 修改：1 个混合用例改为 11 个具名输入和 2 个普通入口。删除：原混合入口被替换，未删业务场景和测试文件。新增：属性测试、离线回放各 1 条，均放入已有测试文件。Harness 清单 **1,745 → 1,759**，名称摘要 `01233723274c2ca6 → d233d047755fc7e3`；忽略名单 21 项、摘要 `7f050c239eb6638e` 不变。
- 门禁：`npm --prefix apps/elves-management run` 下 `format:changed`、`format:check`（341 文件）、`check`（256 个资源、238 个 JS、TypeScript）、`dup:lock` **64/64** 通过。`node scripts/check-arch-ratchets.mjs` **22/22**，前端生产、前端测试、Rust 生产、Rust 测试重复行数分别为 603、1,950、5,880、729。未改门禁阈值。
- 前端按 Main 和 PR 相同清单执行 `node --test --test-concurrency=8 --test-reporter=tap`，独立运行 **1,854/1,854**，零跳过、零取消，53,394 ms，名称摘要 `7fd44f6d004db139`。首次临时测量脚本多设 `NODE_PATH`，两条刻意缺失 TypeScript 的用例可以解析到依赖，1,852/1,854；去掉后两条通过。另一次 1,846/1,854，生命周期、回执、流式、子智能体四项首次打开页面等待连接超时，含父套件计 8 个失败；未改前端代码、等待时限或 CI 并发度，不把重跑通过当作已经修复抖动。
- Rust 用 `cargo test --offline --locked -j 8 --config profile.test.debug=0 -p elves-harness --lib --no-run` 生成测试程序。并行会话在试验期间提交了 `6b71e182d`（只改 `elves-core`）；另取该提交归档叠加同一补丁做最终集成验收。两个副本和工作区的 4 个改动文件按统一换行核对相同。集成版定向 **17/17**。
- 默认并行对照：`965cc4953` 原版 **1,722 通过、2 失败、21 忽略**，`6b71e182d` 加 P2 **1,737 通过、1 失败、21 忽略**。共同失败为 `crates/elves-harness/src/codex/commands.rs:417` 的 `codex_mark_unread_persists_overlays_projection_rejects_side_or_active_and_clears_on_read_and_send`，预期忙碌时 409 却收到成功。`crates/elves-harness/src/tests/helpers.rs:364` 对该用例的普通提示词在 20 ms 后结束模拟轮次，调用前未固定忙碌状态。仅基线另有 `local_store/tests.rs` 的 `windows_concurrent_pid_exempt_probe_never_reports_self_pid_as_external_holder` 预期子进程 PID 却得到空列表。两项在原版和同基线 P2 版各自单线程复跑均 **2/2**。初次原版 4 线程运行被临时外层 270 秒上限中断，不计入以上结果。
- 最终复核：同一集成版测试程序 `--quiet --test-threads=8`，完整 1,759 项，**1,738 通过、0 失败、21 忽略、0 过滤**，230.45 秒。只改变这一次本地运行的并行度，未修改 CI、超时、用例断言或忽略清单，不据此宣称默认并行已经稳定。

## 185–189：测试能否识别真实回归

2026-12-15，Windows x64、Node `v22.23.4`。以 `git archive 59909c95b` 副本做故障注入，环境对照只改变进程变量。浏览器使用隔离的 Chromium、模拟 HTTP/WS 和虚拟设备，不操作真实授权或会话。185、186 是人为损坏产品后的漏报，不代表当前产品已有这些故障；187、188 是测试自身的问题。189 只复核第 184 项已有记录和源码。

### 185：空闲队列恢复补刷由测试替身自行判定

- `scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs:5122` 的 `createQueuedReceiptHarness` 在 `:5175–5178` 自行判断 `resumeQueued` 且空闲就写入 `scheduleReload`，`:5495–5512` 又以这条记录证明补刷。真实路径是 `assets/harness/features/conversation/pending.js:626–650` 分发回执，`conversation-pane.js:2758–2774` 和 `:425–430` 处理队列，主面板经 `history.js:1175`、`event-sync.js:24–59` 重新读取会话。
- 对照：原用例 **1/1**。只切断真实面板的恢复补刷，原用例仍 **1/1**，`scripts/conversation-pane-parity-receipts.test.mjs` 也 **2/2**（含父套件）。只去掉替身写入的标记，产品正常却 **0/1**。现有浏览器回执套件覆盖了暂停，不能代替此处的恢复检查。
- 真实面板反证：PC 主面板 1280×860，空闲会话收到不含 `messageId`、含已解除暂停队列快照的成功回执。经 `savePending → resolvePending`，对同一线程记录 `/api/read/queue` 和 `/api/read/thread`。正常、切断、恢复三次的请求数分别为 **1/1、1/0、1/1**，补刷定时器分别为有、无、有，页面均无异常。缺的是正文补读，未证明消息丢失。
- 优先调整已有浏览器回执用例，要求同一会话实际补读，切断补刷必须失败。分片保留请求分发、旧快照兼容、错误消息 ID、404 和防重复写断言，不让替身替产品决定是否补刷。

### 186：设备撤销测试接受后端不认的字段，未检查确认对象

- `scripts/harness-ui-state/13-context-menu-live-store.case.mjs:1315` 的 `verifyRemoteAccessDevicesInPlaceReuse` 模拟轮询将 d1 改名、移除 d2。`:1387` 按路径后缀返回成功，`:1435` 接受 `deviceId` 或 `id`；`modules.mjs:2316` 的确认框直接同意。`assets/harness/features/remote-access.js:1603–1622、1285–1297` 应读取最新设备显示名称并发送 `{deviceId}`。`crates/elves-harness/src/http_api.rs:404–406` 经 `desktop_remote_access.rs:163–165` 原样转发，`lib.rs:1285–1287` 只读 `deviceId`，缺少时返回“缺少设备 ID”。
- 分别只改一处：正常 **1/1**；改发 `{id:"d1"}` 仍 **1/1**；让点击闭包引用旧对象，按钮已显示“手机 A（新）”但确认框仍显示“手机 A”，也 **1/1**。改发 `{deviceId:"d2"}` 则 **0/1**，证明原断言仍能识别错误设备。
- 保留按钮原位复用、未卸载、标签和目标 ID 检查。让现有替身记录确认内容，校验最新名称及 `/api/desktop/remote-access/revoke` 的实际请求字段和次数。错字段、旧名称、错设备三种故障都应分别失败。

### 187：共享清理栈吞掉了两项真实异常

`scripts/harness-ui-state/fixtures.mjs:4–22` 的 `cleanupStack` 同步和异步清理都用空 `catch`。20 个分片有 18 个使用它。人为令一项清理回调抛错，原测试仍通过；改为倒序执行完所有回调后汇总抛错，才报 `hookFailed`。撤去人为异常后，在完整归档运行 `node --test --test-concurrency=8 --test-reporter=tap "scripts/harness-ui-state/*.case.mjs"`，三次均将 `NODE_PATH` 指向同一管理器依赖目录。

| 同一批 20 个分片 | 通过 | 失败 | 跳过 / 取消 |
| --- | ---: | ---: | ---: |
| 原版 | 1,238 | 0 | 0 / 0 |
| 只让清理失败可见 | 1,236 | 2 | 0 / 0 |
| 保持严格清理，只修正下列两处测试环境 | 1,238 | 0 | 0 / 0 |

- `scripts/harness-ui-state/03-files-subagents-filters.case.mjs:5235、5297–5300` 用纯尺寸对象替换视口，`assets/harness/features/session/open-in.js:569` 卸载时调用 `removeEventListener` 抛 `TypeError`。副本改用带相同尺寸的 `EventTarget`。
- `scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:80、1421、1456–1457` 登记自动清理后又提前卸载页面和加载器。再次卸载时 `assets/harness/features/scheduled-tasks.js:2247` 报 `window is not defined`。副本去掉两行重复手工释放，保留已登记的倒序清理。
- 两项定向 **0/2 → 2/2**。三次完整清单各 1,238 个唯一名称，排序后以换行连接的 SHA-256 前 16 位均为 `a44e773da15bcae8`，产品资源无差异。建议保留全部清理动作并报告异常，不用产品兜底适配残缺的测试对象。未据此认定产品存在资源泄漏。

### 188：缺少 TypeScript 的负例取决于开发机模块路径

- `scripts/harness-test-infra.test.mjs:723–734` 和 `scripts/harness-undeclared-names.test.mjs:20–28` 用不存在的 `package.json` 模拟缺依赖。`scripts/harness-undeclared-names.mjs:15–20` 的 `loadTypeScript` 从该位置解析模块，仍可沿 `NODE_PATH` 找到已安装的 TypeScript；`scripts/harness-test-hygiene.mjs:23–32` 指定路径也不能排除此来源。
- 同一工作区运行 `node --test --test-name-pattern="harness-test-hygiene（TS AST）|缺少 TypeScript 时 check-harness-assets" scripts/harness-test-infra.test.mjs scripts/harness-undeclared-names.test.mjs`。默认环境 **2/2**，只把 `NODE_PATH` 设为 `apps/elves-management/node_modules` 的绝对路径则 **0/2**。解析结果由 `MODULE_NOT_FOUND` 变成实际的 `typescript/lib/typescript.js`，一个未抛预期异常，另一个进程退出码为 0。
- 应隔离这两个负例的模块解析路径，先证明依赖确实不可解析，再验证必须抛错或非零退出。验收要求两种宿主环境下结果一致，不能放宽门禁或把依赖实际存在误报为门禁失效。

### 189：忙碌断言依赖模拟轮次持续时间（已有风险）

第 184 项默认并行对照中，`crates/elves-harness/src/codex/commands.rs:407–425` 在发送普通消息后预期标记未读返回 409，但两版都曾收到成功。`crates/elves-harness/src/tests/helpers.rs:341–368` 的普通模拟轮次 20 ms 后自动结束，断言时未确保仍在执行。建议复用已有 `wait` 模式，确认执行中再断言 409，显式结束后再验空闲成功；不通过延长等待或降低并行度掩盖问题。本轮未重跑 Rust，不能断言历史失败均由该时间窗口造成。另一次 Windows 占用探测返回空 PID 列表的原因仍不明，不调整相关安全断言。

## 190–201：全项目 Mock 业务逻辑复制与无效断言

2026-12-15，Windows x64，`git archive 59909c95b`。本轮只审计。故障均为隔离副本的人为变异，用来检验现有测试，**不是当前产品已经出现这些故障**。优先级按回归影响、能否被其他用例发现排序，不用代码行数或执行速度判断。

### 范围与判据

| 范围 | 本轮实际检查 |
| --- | --- |
| JS、TS 与管理器 | 对 107 个 `scripts/**/*.mjs` 和 `apps/elves-management/scripts/manager-fixture.jsx` 做语法树筛查，含 46 个 `.test.mjs` 和 20 个 `.case.mjs`；对照 272 个非 vendor 前端源文件。检查同名实现、重复条件、同源期望、空集合与条件断言。 |
| Rust | 扫描 395 个 `.rs`，在含测试属性、测试模块或测试路径的 274 个文件中按词元筛查相同表达式、宽松条件、默认值与条件断言，包含内嵌测试。定向编译运行 Harness，未全跑 Rust 工作区。 |
| Python、Android、工具 | 检查 4 个 Python 测试文件的 130 个测试方法和 3 个 Java 测试文件的 40 个测试方法，定向运行 WSL 发现和 HEIF 用例。另清点 64 份规则正反例，未把文档中的模型评估题当作产品测试。 |

静态命中只用于选取候选。先核对业务调用及断言意图，再分别改变产品行为、测试替身或输入，最后查找能推翻结论的其他用例。**全仓筛查不等于对所有断言逐条注入故障**。下文行号均指原版。`分片/` 指 `scripts/harness-ui-state/`，`会话/` 指 `assets/harness/features/conversation/`，`AGY/` 指 `crates/elves-harness/src/antigravity/`。

### 在已测范围内漏报

**190，优先处理：新建会话慢回执的归属由 Mock 自行判断。** `分片/20-theme-session-isolation-mobile.case.mjs:3403–3414、3446–3472、3687` 的 `verifySlowCreateReceiptAutoSelect` 手写 `receiptOwnerKey` 和 `receiptInView`。实际 `会话/pending.js:388、742–760` 根据 `会话/receipt-context.js:45–75` 的设备、授权范围、项目和实例决定是否进入新会话。发起创建后切去会话 B，再切回原项目，新建目标没变，但 `selectionToken` 已从 `tok-1` 变为 `tok-3`。

- 仅给真实 `receiptInView` 增加“记录的选择令牌与当前不同就返回 false”，保留所有测试原文。正常与故障版前端均 **1,854/1,854**，均执行了该用例。相邻的发送中状态和普通创建成功用例也未识别这个慢回执错误。
- 副本中只取消这一场景的 `receiptContext` 替身，继续模拟网络，不改原断言。正常版 **1/1**，会进入 `created-thread-1`；同一故障 **0/1**，实际选择列表为 `[]`。应让现有用例经过真实归属判断，保留切回原项目、创建后首轮失败以及切到其他项目不抢焦点三条检查。

**191，优先处理：WSL 会话发现只比 ID，没验证跨端取新所需的时间。** `scripts/agy-discovery.test.py:50–66` 比较去重 ID 和错误数；`AGY/local_store/tests.rs:2115、2201、2252` 校验本机发现和共享夹具，本机并不消费 Python 输出。真实 `AGY/wsl_discover.py:103–108` 返回 `lastModifiedTime`，`AGY/local_store.rs:1482–1496、336–350` 解析时间并按 ID 取较新记录，相同时间保留首条。

- 只把 Python 输出键改成 `lastModifiedAt`。原 Python 测试前后 **1/1**（各 5 个子场景），本机发现 **4/4**。共享夹具首场景仍有 5 行，带正确时间键的行数 **5 → 0**。
- 将两次脚本真实输出按上述字段映射交给 Rust 的 `normalize_summary_timestamp` 和 `merge_discovery_entries`。同一 `app-b` 原来保留 11:00 的“App 会话”，变异后时间为空，选中了先出现的 09:00“App 会话旧副本”。这不是完整 WSL 服务联调。建议在原共享夹具核对两份记录各自的原始时间和标题，仍允许 Python 返回重复 ID，合并规则只由 Rust 执行。

**192，优先处理：Android 图片内存上限与测试期望一起变化。** `apps/elves-android/app/src/test/java/com/junxin367/elves/HeifImagePolicyTest.java:144–150` 用生产 `MAX_DECODE_PIXELS` 校验 25MP 约束。对应 `app/src/main/java/com/junxin367/elves/HeifImagePolicy.java:21、133–159`、`HeifImageConverter.java:213` 和 `docs/product-standards/core/product-behavior.md:863`。

- 同一 8160×6120 输入，25MP 上限输出 5773×4330（24,997,090 像素），只把上限改为 40MP 后输出 7302×5477（39,993,054 像素），两次均 **7/7**。改为 50MP 后不再缩小，原第 146 行才失败。确认测试能查“缩没缩”，不能独立验证 25MP。应保留比例和小图原尺寸断言，直接按规范校验输出像素上限；未实测真机内存或 OOM。

**193：隐藏直发与可见队列并存时，活跃标志错了也能通过。** `AGY/queue.rs:982–1016` 的 `direct_message_is_isolated_from_visible_queue_and_promotes_cleanly` 在 `:1011` 允许“不活跃或首条为 queued”。本例可见首条本来就为 `queued`，不能约束前一项。`AGY/turn_dispatch.rs:2488–2517` 运行中引导可产生隐藏直发，`queue.rs:379–416` 不排斥已有普通待发项。`queue.rs:486` 只应过滤隐藏项，结果被 `conversation.rs:1322`、`sides.rs:1098、1136` 用于投影和优先事项。

- 只让队列中存在任意隐藏直发时返回不活跃。实际 `next_ready` 仍命中可见消息，状态仍为 `queued`，`has_active_queue` 由 `true` 变为 `false`，5 项队列及 2 项相关投影测试仍 **7/7**。应分别要求此时可见队列活跃、暂停可见项后隐藏直发不算活跃。未验证实际 UI 排序结果。

**194：合法预发布版本在与自己比较。** `AGY/local_store/tests.rs:2784、2884–2891` 两边都是 `parse_skill_semver("1.0.0-1")`，同时返回 `None` 也相等。原目录同时有正式版 `1.10.0`，即使预发布版没被发现仍选中正式版。

- 在 `AGY/local_store/extensions.rs:107–108` 暂时拒绝所有纯数字预发布标识，相关技能测试仍 **4/4**。只含 `1.0.0-1/SKILL.md` 的隔离目录经 `resolve_skill_entry_file:134–160` 从找到文件变为 `None`。应要求合法版本被实际选中，保留前导零拒绝、正式版和 stable 优先级检查。

**195：哈希总数不能证明每个依赖都有哈希。** `scripts/dup-tools.test.mjs:30–44` 比较整个锁文件的哈希数量和固定版本数量。`scripts/dup-tools/slopo-requirements.txt` 原有 84 个固定版本、2,123 个哈希。仅移除 `aiohappyeyeballs==2.7.1` 的全部两个哈希，仍有 2,121 个，原用例 **1/1**；再改错 `slopo` 版本，第 41 行才失败。应按依赖条目检查，保留版本检查。`scripts/dup-tools.mjs:424–426` 安装仍要求 `--require-hashes`，没有运行安装，也不据此认定安装安全措施失效。

### 局部漏报，其他测试已拦截

| 编号 | 原用例与反例 | 其他保护及建议 |
| --- | --- | --- |
| 196 | `分片/fixtures.mjs:33–38` 复制 `assets/harness/features/api.js:30–36` 的 `operationErrorState`。让真实分类器将 409 且 `outcomeUnknown: true` 错判为失败，`11-compaction-fork-scheduled.case.mjs:43–47、926–939` 仍通过。接入真实分类后，`会话/compaction.js:484` 从 `unknown` 且锁定变为 `idle` 且解锁，原断言失败。 | 1,322 项中 1 项失败：`05-goal-queue-compaction.case.mjs:1243` 的目标操作。沿用该分片 `:24–37` 加载真实分类器的方法，保留 502、409 和明确未提交的 503 对照。未证明会自动重发。 |
| 197 | `分片/11-compaction-fork-scheduled.case.mjs:38–47、2037–2066` 自行计算 `receiptResultState`。让 `assets/harness/features/api.js:38–40` 将 `unknown` 错判成 `failed`，原分支测试仍通过；改用真实分类器后 `会话/pending.js:287、342、372` 不再保留 `forkThread`，`assert.ok(c.pending)` 失败。 | 1,322 项中 2 项失败：`05-goal-queue-compaction.case.mjs:1224、3805` 的目标和问答。应保留恢复原回执、不重复创建、不误跳转断言。`08-reconnect-side-drafts.case.mjs:852` 有类似副本，104 项运行中该副本仅收到 6 次 completed 和 1 次 failed，未证明相同漏报，不另计。 |
| 198 | `分片/06-sidebar-prompt-queue-receipts.case.mjs:1150、1220、1254、1287` 通过过滤异常状态后比较空数组，或按实际长度裁剪期望。在 `assets/harness/features/sidebar/list.js:1602` 让选中空闲行返回空节点，三项均观测到某一步命中 0 行，却 **3/3**。只增加非空前提后正常 **3/3**，同一故障 **0/3**。 | 隐去执行中行时原第三项已能发现。隐去空闲行，扩大至 1,322 项后其他 7 项失败，含节点复用、菜单和优先事项。应在要求行存在的各个阶段先核实非空，再核对每行状态，不固定重复行数。 |

### 驳回的候选

| 编号 | 看似不合理的代码 | 反证 |
| --- | --- | --- |
| 199 | `分片/08-reconnect-side-drafts.case.mjs:1384–1406、3905` 模拟读取失败并设置 `threadReadFailed` | 让真实 `会话/session-reader.js:2004` 不置失败标记，重连轮询场景仍过，但 `scripts/session-model.test.mjs:768、813` 直接失败。保留分别检查读取器和轮询恢复的职责，不认定这项模拟造成未受保护的缺口。 |
| 200 | `分片/12-instances-ui-components.case.mjs:1959–1983` 两次调用同名格式化函数 | 实际是 `apps/elves-management/src/lib/format.ts:35` 和 `assets/harness/format.js:211` 两个实现。只把管理器的 999.5 进位点改成 1000，三项由 **3/3 → 2/3**，跨端检查精确报 `1000` 与 `1k` 不同。 |
| 201 | `scripts/harness-test-infra.test.mjs:1589` 的 `strictEqual(NaN, NaN)` | 这是测试断言工具的输入，外层对照原生函数和干净子进程。令 `scripts/harness-test-safety.mjs:1120` 包装器把两端 NaN 误判为不等，原测试 **1/1 → 0/1**，`:1539` 报包装器 false、原生 true。保留语义对照。 |

### 复现口径

- Node `v22.23.4`。190 在副本离线安装锁定依赖，使用 `.github/workflows/main-tests.yml:86` 的 `node --test --test-concurrency=8` 文件清单并加 `--test-reporter=tap`。两轮 4 个套件，零跳过、零取消；含套件的 1,858 个 TAP 名称排序后以换行连接，SHA-256 前 16 位均为 `6900f14539a3e6da`。107 个 MJS 与归档逐字节相同，Harness 资源只差上述一行。
- 196–198 使用 `node --test --test-concurrency=8 --test-reporter=tap "scripts/harness-ui-state/*.case.mjs" scripts/session-model.test.mjs scripts/conversation-pane.test.mjs scripts/harness-core-primitives.test.mjs scripts/cross-device-recovery-audit.test.mjs`，`NODE_PATH` 指向同一管理器依赖目录。基线及三个独立故障分别通过 **1,322、1,321、1,320、1,315** 项，均无跳过或取消，同一清单摘要 `023ac3b42dd53f56`。196、197 另以同一对用例做交叉对照：真实分类器正常 **2/2**，分别注入故障各只失败对应一项。
- Rust 用 `cargo test --offline --locked -j 8 --config profile.test.debug=0 -p elves-harness --lib --no-run`，指定独立临时 `--target-dir`。原版定向 10 项通过，加入目录选择和 WSL 输出探针后无故障 **12/12**。Python 用 `wsl.exe -d wsl-elves-us -u elves-test --exec python3 -I -B scripts/agy-discovery.test.py`，仅测试夹具。Android 用 JDK `17.0.20.1`、SDK 35 的 `android.jar` 编译并运行 `HeifImagePolicyTest`，没有构建 APK。
- 以上为故障注入时的测试表现。按现行功能和其他测试保护范围复核后的实施取舍见 202。

## 202：六项测试维护实施

2026-12-15，Windows x64，基线 `59909c95b`。只改已有测试与共享夹具。下表的故障均在 `git archive` 副本叠加本次测试改动后注入，不是现行产品故障。

| 对应编号 | 修改与保留边界 | 验证结果 |
| --- | --- | --- |
| 186 | `13-context-menu-live-store.case.mjs` 保留轮询原位复用检查，核对确认框中的最新设备名、撤销路径、`deviceId` 和调用次数。 | 正常通过；分别改错字段、设备 ID、路径、重复调用、使用旧名称，5 种错误均被识别。 |
| 187 | `fixtures.mjs` 的 `cleanupStack` 按逆序完成全部清理，单错保留原异常，多错汇总。03 在挂载前提供支持事件的视口；20 的定时任务页面交给登记的清理栈释放。 | 同步、异步两种模式分别注入单错及多错，共 4 次 `hookFailed`；均继续执行其余回调，后续用例正常。原先两处卸载错误不再出现。 |
| 188 | `harness-test-infra.test.mjs` 和 `harness-undeclared-names.test.mjs` 共用临时自引用包，入口缺失，不能向宿主借用 TypeScript。保留抛错、非零退出和禁止输出成功的校验。 | 默认环境 **2/2**；将 `NODE_PATH` 指向管理器 `node_modules` 后由 **0/2 → 2/2**。独立检查解析报 `MODULE_NOT_FOUND`，测试后删除临时包。 |
| 190 | `20-theme-session-isolation-mobile.case.mjs` 移除手写的回执归属判断，直接加载真实 `receipt-context.js`。保留切回原项目、首轮失败已创建、停留其他项目不抢焦点三条断言。 | 重放 190 的选择令牌故障，原来整套全绿，现在仅慢回执用例失败，实际未进入新会话。另行忽略项目归属，也能识别错误跳转。 |
| 191 | `scripts/agy-discovery.test.py` 在原 ID、错误数检查外，按无序多重集合核对各副本的 ID、标题、原始时间，不复制 Rust 取新规则。 | 原 5 个子场景通过；时间字段改名时 3 个有数据的场景失败；只漏较新副本时 ID 集合不变，仅跨库场景指出缺少 `app-b` 11:00 的记录。 |
| 192 | `HeifImagePolicyTest.java` 按产品规范独立校验 25,000,000 像素上限，保留尺寸、比例及小图原分辨率检查。 | HEIF **7/7**；只把生产常量放宽到 40MP 后，原先漏报的 8160×6120 输入在上限断言处失败。 |

验收：Node `v22.23.4` 按 `.github/workflows/main-tests.yml:86` 执行 `node --test --test-concurrency=8 --test-reporter=tap`，正常 **1,854/1,854**，190 故障版 **1,853/1,854**，两版零跳过、零取消，含套件的名称摘要均为 `6900f14539a3e6da`。`wsl.exe -d wsl-elves-us -u elves-test --exec python3 -I -B scripts/agy-discovery.test.py` 通过；JDK 17、SDK 35 下 `gradlew.bat --offline --no-daemon :app:runJvmTests --continue --no-build-cache --rerun-tasks` **40/40**。管理器 `format:changed`、`format:check`、`check` 通过，`node scripts/check-arch-ratchets.mjs` **22/22**。

185、189、193–195 不在本次实施范围；196–198 有其他测试拦截，不单独改；199–201 保留。无新增依赖，不保留故障注入代码，未构建安装包或 APK。

## 203–223：从现行功能反查 P5 测试

基线 `main@ca1b8250bca413e6d6b311a7bed96c5931749671`，2026-12-15。以下为审计和归档副本试验，不是实施记录。P1 至 P5 是**测试所保护的风险**，不是此前维护工作的 P0、P1、P2 批次。分级单位是具体场景、断言或专属夹具，同一文件可以跨级。

| 等级 | 实际判断 | 本轮例子 |
| --- | --- | --- |
| P1 | 失守可能丢数据、串授权、误执行或误恢复 | 旧档升级、跨会话请求归属、迟到快照不能覆盖新状态 |
| P2 | 正常使用的主流程会失败 | 发送、排队、菜单操作、分支、设置保存 |
| P3 | 只在特定环境或状态切换下才能发现的独立缺陷 | 父链被淘汰后的中断识别、宽转窄、从首页进入网页后停止 |
| P4 | 低风险但有独立结果，不能只因简单就删除 | 可用列宽、聚焦、目录展开后保持同一节点 |
| P5 | 现行行为没有新增保护，或仅要求无人使用的旧实现保持某种写法 | 未加载的模拟路径、旧入口空调用、共享纯函数的重复输入及断言。必须反证后才能计入 |

### 范围与证据

- 从 `git archive ca1b8250b` 导出完整树。按 `.github/workflows/main-tests.yml:68–114`、`pr-build.yml` 及 `android-jvm-tests.yml:28` 核入口。扫描 `scripts/` 下 107 个 MJS 和管理端 `manager-fixture.jsx`，用 TypeScript 解析直接及具名回调；检查 395 个 Rust 源文件，用仓内 `tokenizeRust`、`measureRustFunctions` 定位带测试属性的函数；另清点 4 个 Python 文件 130 个测试方法、Android 3 个 JVM 类 40 个方法。手工验收、真实凭据和外部实例不因未进自动清单就判废弃。
- 脚本抽取 1,770 个注册调用，Rust 抽取 2,212 个函数候选。以断言表达式包含关系初筛，脚本 77 对、Rust 49 对；其中 17 对是父用例包含子用例。另有 190 对部分相似，329 个脚本辅助函数按标识符初筛仅在单个测试体中有外部引用。这些是检索线索，包含动态展开、嵌套、同名变量及不同输入，**不是删除数量或已穷尽审查的场景数**。
- 先查现行入口和业务约束，再让独立复核者寻找差异；主会话用相同触发条件在原版和候选版制造错误。只把没有独立产品保护的部分计入；原版独有的报错也要区分是用户能遇到的故障，还是仅有旧符号、空调用或无使用者的转导出变化。没有以两版都通过作为唯一理由。
- 下表中 `分片/` 为 `scripts/harness-ui-state/`，两位数字表示该目录中对应编号的唯一 `.case.mjs`；未带目录的 `.test.mjs` 在 `scripts/`，`前端/` 为 `assets/harness/`，`设置/` 为其中的 `features/settings/`，`后端/` 为 `crates/elves-harness/src/`。所有行号以基线为准。

### 逐项裁决

| 编号 | 涉及代码 | 删除原因或候选理由 | A 的证据 | B 的对抗结果 | 最终裁决 | 预计删除行数 | 验收方式 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 203 | `分片/modules.mjs:39–2530` 的 30 个无实体路径及关联配置、局部容器，逐文件见下 | 旧测试准备仍创建模拟对象，但受测代码从未导入这些路径 | 230 个短名中 30 个没有对应资源。原版在完整清单中登记 548 次，实际解析和加载均为 0；其他同名业务从不同模块进入 | B 指出 `definition(name)` 仍是有效技术依赖。单删 `draftState` 注册，`20:3388` 经 `createSendingIsolationHarness → mockModules → definition` 报 `未定义的测试模块: draftState`。只可连同关联配置整体退出 | 确认删除 | 126 | 注册表 33 行、调用侧与专属状态 93 行。保留正常路径和动态图片缩放。主动导入正对照与跨会话发送、跨后端置顶反证见下 |
| 204 | `分片/modules.mjs` 36 个有实体的模块工厂中，66 个错误位置的字段，逐项见下 | 模拟了真实模块不提供的接口；有的已不存在，有的由别处导出 | 真实 ESM 导出、具名导入和默认工厂分别核对。63 个整行，另 3 个字段在两处同行 | B 从命名空间访问、局部替身、同名状态和实际调用反查。`restoreDraft`、`restoreSmallInputRecoveries` 等仍有真实使用者；只删错位字段。保留 `closeHistory` 和所有正确路径 | 确认删除 | 63 | 两版主动核对正确导出未少；保留 `05:3053,3214` 草稿恢复、`16:1107` 媒体调度、`02:794` 消息元数据等用例，完整测试无新增失败 |
| 205 | `skills-settings.test.mjs:10,22,25–26,31–33,40–54`，Skills 表头纯函数用例及专用导入 | 旧页面独自计算表头时的测试仍在，两页已改从同一处计算 | `mcp-settings.test.mjs:41–66` 对同一函数、同一 `LOCAL_3/MULTI_5`、同一分组辅助函数做了全部判断，还覆盖本机分组和额外发行版 | B 找到单独的 `SKILL_ICON_ONLY_THRESHOLD` 转导出；只破坏它确实只有原 Skills 测试失败。但已没有页面读该别名，不能因此删除两个页面各自的挂载测试 | 确认删除 | 22 | 只退出这一条和 7 行导入，含分隔空行。阈值、窄屏、两种列宽、分组和图标 6 种错误均仍被拦截 |
| 206 | `分片/16:23,1453,1482–1487,1493,1512–1517,1522,1552`，`priority-sort.test.mjs:2018`，`分片/01:1867` | 通知已从设置页移出，旧模块只收到 `null`，额外搭建一套设置控件和缓存 | `1b21ae536` 后 `前端/features/conversation/events.js:304–320` 直接处理后台静默、手动失败和标题刷新；`设置/conversation-naming.js:32` 不是这条路径 | B 指出 `01` 仍通过 `features/appearance/dialog.js:78` 导入 `mountConversationNaming`。整项去掉会改变隔离，改为仅去掉旧方法；保留 `modules.mjs:1915` 的默认挂载替身 | 部分删除 | 17 | 保留 `16:1535–1589` 真实事件，删除旧调用、专属依赖及 `1522` 两个词元；`01` 保留空覆盖。后台误提示、手动漏提示都能拦截 |
| 207 | `goal-completed-event.test.mjs:2,5,151`，`harness-core-primitives.test.mjs:3472–3473`，`quote-references.test.mjs:127` | 仓库路径、局部连接和只读标记、拆行结果都没有读取者 | 目标事件已不读源码；分支门禁用的是 `stateMod.setConnected/setSession`；引用正文直接使用 `md` | B 发现两条路径导入仍被 `rootDir` 使用。复查 `57d3880f2` 已删除最后的 `readFile(path.join(rootDir,...))`，故应把三行作为一条链退出，不能只删导入 | 确认删除 | 6 | 保留真实状态写入、目标耗时及正文还原检查；三文件包含在前端两版清单中 |
| 208 | `分片/01:285–286,2008`、`分片/13:1848–1849`，旧命名及侧栏选择器，包含 013、014 和 104 的 CSS 部分 | 只断言没有旧 CSS 字面量 | 实际命名设置控件和静默通知受 `01:225–235,280–284,1836`、`16:1444` 保护；现行子代理栏尺寸由 `13:1842–1845` 检查 | B 指出解析规则与整段文本检查不完全相同。主会话只插入无人匹配的旧规则，原 1/4、候选 4/4；另加可见控件或把 36px 改为 20px，两版均失败 | 部分删除 | 5 | 保留 108 的旧说明和 DOM 负向断言、只读与手机整页行为、正式资源检查。退出的是 4 条 CSS 断言和一处专属读取 |
| 209 | `workspace-tabs.test.mjs:4,15–17,22`、`分片/08:5`，旧项 091 | 只剩未读的局部导入 | `realFormat` 和现行 DOM、菜单替身不使用这些绑定 | B 核对顶层副作用；`format.js` 仍直接加载，`modules.mjs` 仍加载图标、DOM 与菜单工具。不能去掉模块的其余绑定 | 确认删除 | 4 | 只删 4 个整行和两处 `stub` 名字，保留侧栏交互及重连 |
| 210 | `conversation-pane-dom.test.mjs:1726–1727,1733–1734`，旧项 010 | 仅探测两面板是否暴露旧 `handleEscape` 属性 | 当前由 `前端/features/composer/session-menu-controller.js:413–428` 注册菜单，`core/overlay-coordinator.js:144–166` 处理 Esc | B 指出这是唯一拦截该属性的断言。只加无调用的空方法，原版失败、候选 9/9；实际让侧边 Esc 不收起，两版同在 `:1445` 的 PC 子场景失败 | 部分删除 | 4 | 保留 `:1732,1735–1740` 的登记、租约、真实按键及面板保持。仅旧符号缺席不再受保护，不禁止其他设置页合法同名方法 |
| 211 | `harness-core-primitives.test.mjs:780,789–790`，`resolveEffectiveSessionSendMode` | 复制了空闲和压缩时的 3 个相同输入结果 | `send-preferences.test.mjs:81,96–99` 已检查同一生产函数，输入字段和值一致 | B 找到 `:781` 默认后端与显式 Codex 的区别、`:791` 精确原因及后续 AGY 被动运行差异。不能删整个测试 | 部分删除 | 3 | 只改空闲返回、压缩时是否排队或受限，保留组均失败；只改变含“压缩”的原因文本时仍由 core 报错 |
| 212 | `skills-settings.test.mjs:20,176` 的 `nativePngIconData` 正例 | 与 `mcp-settings.test.mjs:193–197` 传入同一 PNG，直接调用 `前端/format.js:114` | `62427ebdf` 已让两处直连同一函数，MCP 还验证拒绝非法输入 | B 反查真实 Skills 页仍分别验证桌面与移动端图标、菜单及空态。省略直断言后，合法 PNG 被拒仍被两页检出 | 部分删除 | 1 | 只去掉该正例和一处导入名，保留 `:175,213,231–232` 的值和实际渲染检查 |
| 213 | `skills-settings.test.mjs:439–451` 对比 `mcp-settings.test.mjs:450–461` | 全开、全关的批量目标看似相同 | `设置/extension-matrix-model.js:71–74` 共用筛选函数及相同实例启用状态 | B 核实当前只读启用映射，但两种实体结构不同。主会话让有名称且全开的 Skill 在批量关闭时漏首个目标，仍有 3 项，菜单仍可用；原 2/3、整段省略 3/3 | 驳回删除 | 0 | 恢复后 `:449` 再次报实际 3、应为 4。保留完整数量及两页各自发出的目标列表 |
| 214 | `mcp-settings.test.mjs:463–483` 对比 `skills-settings.test.mjs:604–703` | 都有跨实例并发和 `snapshotSeq` 判断 | Skills 还测同实例串行、独占及批量等待，看似包含 MCP | B 确认任务键和回调不同。主会话将 `extension-matrix-model.js:83` 错改为字符串比较，`5/4` 仍正常，`10/9` 却接受迟到数据。原 2/3、整段省略 3/3 | 驳回删除 | 0 | 恢复后 `:482` 再次拦截。保留不同环境实例、跨位数、真实页面并发和旧服务回退 |
| 215 | `workspace-tabs.test.mjs:1883–1901` 对比 `:1661–1710` | 7 次显隐及释放断言的字面形式都在长用例中出现 | 前者有停靠区开关和宽转窄，后者有文件切换、草稿和主会话切换 | B 指出触发事件不同。`前端/session-tools/reader-layout.js:374` 仅桌面时通知隐藏，只有前者报错 | 驳回删除 | 0 | 两版均 1/2，检查窄屏后 `pane.visible` 必须为 `false` |
| 216 | `分片/11:1221–1272` 对比 `:2084–2204` 以及 `harness-core-primitives.test.mjs:3471` | 测试标题仍称只有 Codex，且断言同为 `threadForkAllowed()` | 老场景仍覆盖临时、关联、只读、Claude；后两组针对 ACP 能力及执行中门禁 | B 指出 `forkAvailable` 的测试替换了能力函数。去掉 `前端/features/session/capabilities.js:228` 的临时会话限制，只旧场景失败 | 驳回删除 | 0 | 对照两个分支能力场景均为 1/2，不用标题代替实际输入 |
| 217 | `conversation-pane.test.mjs:2278` 的 `.queued-delete` 缺席 | 看起来只是旧按钮名称 | `前端/features/queue/queue.js:724–770,806–809` 的现行更多菜单包含删除项，不限制额外按钮 | B 指出菜单可与独立按钮同时出现。保留菜单并额外放回有删除动作的旧按钮，原 0/1，移除此行 1/1 | 驳回删除 | 0 | 保留负向检查：旧按钮数量应为 0，实际变为 1；与 208 的无匹配样式不同 |
| 218 | `分片/13:1087–1172,1447` 的 `verifySessionFilesInPlaceReuse` 对比 `19:2439` | 同一文件树挂载入口 | `前端/session-files.js:1010` 分到根目录 `open()` 和 `openFile("skills/demo")` 预览 | B 确认前者在版本变化但内容不变时检查节点复用，后者测目录钻取。禁用 `:1657` 的节点复用，只有前者报错 | 驳回删除 | 0 | 两版均 1/2，保留节点身份、未卸载与预览路径两组断言 |
| 219 | `分片/03:1274` 对比 `file-mentions.test.mjs:1477` | 文件菜单外观相同 | 前者走 `前端/features/sidebar/actions.js:518`，后者走 `features/local-files.js:830` 的正文引用入口 | B 核对工作区变更文件和正文目录的权限差异。让 `:916` 允许目录按文件打开，只有正文用例失败；屏蔽工作区菜单，反过来只有 7 种环境用例失败 | 驳回删除 | 0 | 两版分别为 7/8 和 1/8，保留 03 专用窗口夹具和正文目录检查 |
| 220 | `后端/codex/store.rs:962–973` 的 `obsolete_task_archive_is_cleaned_after_install_without_a_runtime_compatibility_reader` 对比 `:928–960` | 旧存档迁移后结果断言相同 | 一个输入是损坏的独立 `remote-harness-task-records.json`，另一个是 `remote-harness-state.json` 中的内联字段 | B 核实 `storage.rs:366–374` 的旧档检测。只移除 `storage_upgrade.rs:1171` 对独立文件的处理，`:969` 报旧文件仍存在，内联测试通过 | 驳回删除 | 0 | Rust 定向 2/2 → 1/2。仍需验证升级完成后可启动，禁止恢复旧主档运行时读写 |
| 221 | `scripts/claude-shared-history.test.py:855,876`，`SharedQueueHistoryTests` 的 SDK 中断识别 | 都用 `sdk_stop_rows()` | 完整父链和 `ROW_LINK_LIMIT=1` 淘汰父链不同 | B 核实完整链另测同文真人输入、附件与待确认记录。取消 `后端/claude_shared.py:139` 的同提示关联回退，仅淘汰场景在 `:892` 缺少 `nativeSdkInterruption` | 驳回删除 | 0 | WSL 隔离日志 2/2 → 1/2，不启动 Claude |
| 222 | `apps/elves-android/app/src/test/java/com/junxin367/elves/BrowserStateMachineTest.java:217,331` | 都在 `PageStarted` 后停止 | 前者已有已提交页面 A；后者从首页进入 B，需消费清历史标志 | B 确认后者还检查迟到的页面状态。令对应 `src/main/java/com/junxin367/elves/BrowserNavigationState.java:500` 不返回清历史指令，前者通过，后者 `:338` 失败 | 驳回删除 | 0 | JVM 三套原 28+7+5 通过；故障版导航套件失败，其余两套通过。不是 Android 真机验证 |
| 223 | `分片/modules.mjs:2383` 的 `imageZoom`，`13:1928`、`16:29` 等 | 16 次登记，没有加载这一路替身 | 真实 `前端/ui/image-zoom.js` 存在，与 203 不同 | `前端/workspace-preview.js:276` 根据预览状态动态导入；未证明所有延迟回调和图像载入路径都无需隔离 | 证据不足 | 0 | 当前不删；只有实际触发缩放模块加载并比对生命周期后才能另判 |

### 203 的关联范围

`分片/modules.mjs:2532–2573` 的 `definition → mockModules.add → createStub` 生成路径映射，随后 `scripts/harness-esm-loader.mjs:399–410` 存入 `mockBucket`；只有解析和加载实际命中 `:190–193,225–230` 才会按 `:299–321` 生成虚拟 ESM。**没有真实文件不等于虚拟模块不可用。** 原版正对照主动导入 30 个路径，30 次解析和加载均能记录；候选版不再提供这些虚拟路径。实际完整清单中，原版 548 次登记、0 次解析命中、0 次加载，候选版 0 次登记。下列数字是源码行数，不是调用次数。

| 位置 | 仅移除的短名、局部构造或整行范围 | 净减 |
| --- | --- | ---: |
| `分片/20` | 新建位置 `1030,1037–1039`；`createSendingIsolationHarness:2389` 的 `draftsMap`、`submittedDrafts` 和 `draftState` 覆盖 `2390–2391,2594–2615`；拖动、侧栏及已读 `3767,4126,4133–4140,4232`。`3051,4124` 只去 `promptPm,draftState` | 39 |
| `分片/modules.mjs` | `347 panel`、`433 draftState`、`523 metricsView`、`655 options`、`763 promptPm`、`926 slashCommands`、`1045–1046 mainPaneCallbacks/messages`、`1156 transcriptCache`、`1197 fileActions`、`1386 preview`、`1388–1389 questions/renderer`、`1408 navigation`、`1513 quotesActions`、`1615 connectionIndicator`、`1716–1719 fastMode`、`1720 fileBrowser`、`1751 sessionNavigation`、`1916 settingsDialog`、`2126–2127 mobileDrawer/readState`、`2129 searchState`、`2131 sidebar`、`2142 workspaceLayout`、`2160 fileViewer`、`2430 overlayManager`、`2519 workspacePreviewLink`、`2524 bootstrap`、`2528 sidebarDeletion` | 33 |
| `分片/06` | `createMessageImageRefreshHarness:2622`、`createIndependentPromptOptimizationHarness:3133,3187–3193,3201`、`createQueuedReceiptHarness:5249–5259`。`3124,5208` 只去 `fastMode,settingsDialog,panel`，保留数组及其他覆盖 | 21 |
| `workspace-tabs.test.mjs` | `createBehaviorAppLoader` 的调用处 `6421–6428` 只给旧 `sidebarDeletion` 的 `extraMocks`；`mountDesktopShellPushFixture:8277` 的 `bootstrap`，保留 `changesPages` | 9 |
| `分片/08` | `sideCreationNavigationHarness:1862,1918–1922`、`initialPageHarness:3032`、持久侧边关闭 `4225`；`4485,4632` 只去 `readState` | 8 |
| `分片/03` | 手机侧栏 `2037–2038,2046,2072–2073`；`openWorkspaceWindowFixture:1209` 只去 `fileBrowser` | 5 |
| `分片/13` | `createSidebarHarness:515,570`、`createLiveSelectionHarness:4306–4307,4383`；`716,1822` 只去 `readState` | 5 |
| `分片/02` | `SESSION_COMPOSER_PLAIN_MODULES:195`、单会话重同步 `1439`、Claude 历史同步 `3865` 的 `promptPm` | 3 |
| `分片/07`、`分片/11`、`conversation-pane.test.mjs` | 网络恢复 `07:4995` 的 `connectionIndicator`；分支回执 `11:1644` 的 `panel`；孤立事件 `:1948` 的 `sidebar`。各 1 行 | 3 |

`4595d2ad3` 将 `20` 的 VM 用例改为 ESM 时已经有模拟草稿状态；`244c9fc9b` 收成短名。这个例子证明测试迁移时保留了无效准备，不证明每个虚拟路径曾经是生产文件。保留 `前端/features/composer/drafts.js:33–86` 的真实草稿集合、会话发送与 `core/stores.js` 上的 `transcriptCache`，也保留真正的 `features/approvals.js:213`、`features/session/related-state.js:63`、`features/sidebar/list.js:226`、`features/sidebar/thread-deletion.js:59`。不做同名全局删除。

### 204 的关联范围

按单个注册路径核对默认工厂与**同一模块**的实际导出。首次静态筛查 78 个不匹配键，排除 203 中已有的 11 个字段，再用 `分片/module-fixture.mjs:115–132` 的真实 ESM 探测排除 `modules.mjs:2518` 的 `prosemirrorEsm.closeHistory`。剩下 36 个模块 66 个键，以下行号都在 `分片/modules.mjs`。保留所有实际存在的模块、加载器和默认补全逻辑。

例如 `前端/features/composer/drafts.js:339` 真正导出 `restoreSmallInputRecoveries`，`draft-restore.js:488` 真正导出 `restoreDraft`，`modules.mjs:485,424` 的正确替身都保留。`composer.js:43,46` 从 `send-state.js:75` 获得 `clearPendingFeedbackTimer`；`features/conversation/user-message-nav.js:17` 读取 `ui/tooltip.js:425` 的 `HOVER_POPUP_DELAY_MS`，不是 `registerTooltip`。生产状态对象上的同名属性、单用例自己构造的协作对象和第三方模块不在范围内。

| 类别 | 默认工厂与范围 |
| --- | --- |
| 输入、模型、草稿 | `backgroundTasks:73`、`composerComposer:401`、`draftRestore:430`、`drafts:501`、`modelCatalog:571–575`、`optionsState:649`、`composerPermissions:661–662`、`promptEditor:707,725–729,733–734`、`promptOptimizationState:755–759`、`scheduledState:841` 仅 `maxScheduledAtMs`、`skillCatalog:898` |
| 回执、目标和渲染 | `receiptContext:1082`、`receiptRegistry:1096`、`goalComposer:1218`、`goalState:1272`、`media:1353`、`messageEdit:1383`、`userContent:1405`、`queuedEdit:1439–1442`、`sentDisplay:1460`、`render:1549–1550` |
| 会话、设置和平台 | `connectionState:1676–1677`、`related:1825,1833–1834`、`sidePanel:1847`、`threadCache:1886,1900–1902`、`sharedState:1943–1944`、`shellState:1980`、`shell:1986` 仅 `installSessionWindowTitleSync,applyWorkspaceWindowMode`、`sidebarActions:1999`、`deletionState:2016`、`listState:2072`、`threadDeletion:2136`、`platform:2228`、`pwa:2237–2239`、`sessionStatus:2262`、`tooltip:2513` |

### 证据与复现

**前端整体验收。** Windows、Node `v22.23.4`，以 `.github/workflows/main-tests.yml:86` 为文件清单，执行 `node --test --test-concurrency=8 --test-reporter=tap`，不与 `harness-ui-state.test.mjs` 聚合入口双跑。正常原版和加载跟踪原版各 **1,854/1,854**；仅省略 203、204、207–211 时 **1,854/1,854**；仅省略 205–212 的 62 行时 **1,853/1,853**；最终 251 行候选版带跟踪及不带跟踪各 **1,853/1,853**，均为 4 个套件、无取消或跳过。含套件的排序名称 SHA-256 前 16 位从 `6900f14539a3e6da` 到 `6b57c22cdfd642e2`，按名称和重数逐项比对仅少 205，无新增或改名。

跟踪两版各有 46 份进程记录。`mockModules` 的登记次数 50,650 → 50,091，加载器的替身加载次数 46,369 → 46,358。差异来自 203 的 548 次无效登记及 206 的 11 次设置页相关替身加载；除了 16 分片，按测试文件和路径对比其他替身加载次数不变。`scripts/arch-ratchets-r30.mjs:322` 的 `measureFrontendTestInlineMocks` 在两版输出：内联 31 → 31，直接重度覆盖 228 → 228，加载器重度覆盖 304 → 300；未调整门槛。以上不是吞吐量或耗时结论。

**故障核对。** 让 `前端/features/composer/session-send-controller.js:2055` 发送空线程 ID，`20:2853` 在两版都报错；将 `features/sidebar/actions.js:414` 误绑到当前后端，主会话 Codex 离线但另一实例在线的 `20:4119` 在两版都失败。主动探测 `drafts.restoreSmallInputRecoveries`、`draftRestore.restoreDraft`、`promptEditor.getPromptPmView`、`modelCatalog.modelContextKey` 在两版均为函数；66 个错误位置字段从有到无，所查工厂中其余与真实导出对应的键缺失数仍为 0。

**205、212：为什么只退一条完整用例。** `7818e0653` 先有 MCP 测试；`fa8ffbc63` 把矩阵计算抽成共享模型并新增 Skills 测试。`84f1b22de^` 的 Skills 页面还从 `skills-header-model.js` 导入表头函数；`84f1b22de` 起两页使用公共外壳。现行 `设置/skills-settings.js:22,38` 和 `mcp-settings.js:18,54` 分别传入自身配置，`extension-settings-shell.js:37–48,179–194,653,775,790` 直接读共享模型，见 `docs/product-standards/core/product-behavior.md:524–525`。

通过真实 ESM 对比，两套 header 模块有 11 个同名函数与共享模型是同一函数对象。将 `extension-matrix-model.js:7,13,17,19,34,42` 分别改为阈值 3、忽略窄宽、纯图标 60px、长名 104px、自定义发行版错误图标、合并不同发行版，两版均失败。反向只把 Skills 转导出常量从 4 指到 680，两文件原 18/19、候选 18/18：失去的是无人使用的别名检查，不是页面检查。三份设置测试正常版 21/21、最终版 20/20。Git 可确认需求迭代后未退掉等价检查，不能证明是谁或是否由 AI 编写。

**206、208、210：确认有损失的检查内容。** `16` 中只删除与旧函数相关的默认设置导入、控件、配置和缓存，不动真实事件输入。让旧函数对 `null` 直接解引用，原 0/1、候选 1/1；把 `events.js:307` 改成后台也弹提示或手动失败不提示，两版分别 0/1。`01:1867` 整行省略会少一次设置模块替身加载，只删方法后仍加载。禁止把设置页面、失败条 DOM 或实际事件判断一并划掉。本轮不删生产导出。

对 `conversation-pane-dom` 选择包含 `真实 index.html 端到端验收` 的父测试，并核实 PC 子测试实际运行；只匹配子标题时的文件占位结果不计。让模型菜单收到 Esc 后不收起，在真实无头 Chromium 和本地模拟服务中，两版均 7/9，失败是同一个 PC 子场景及其父测试，实际等待 `.model-settings` 隐藏超时。仅添加未调用的 `handleEscape` 或未命中 DOM 的旧 CSS 选择器，候选版不再报警。这是有意去除内部写法检查，非所有故障逐字等价。

**跨语言反证。** 在隔离副本执行 `cargo test --offline --locked -q -j 6 --target-dir ../p5-target --config profile.test.debug=0 -p elves-harness --lib -- legacy_task_records_are_retired obsolete_task_archive_is_cleaned --test-threads=1`；`wsl.exe -d wsl-elves-us -u elves-test --exec python3 -I -B scripts/claude-shared-history.test.py` 限定上述两个 `SharedQueueHistoryTests` 方法；JDK 17、SDK 35 下在 Android 工程执行 `gradlew.bat --offline --no-daemon :app:runJvmTests --continue --no-build-cache`。只在副本注入反例，未运行发布、安装、付费实例或线上数据操作。原 193–194 的断言问题不等于业务场景可删，不并入本轮。

## 224：P5 测试清理实施与验收

2026-12-15，Windows x64、Node `v22.23.4`，基线 `main@ca1b8250bca413e6d6b311a7bed96c5931749671`。实施 203、204、205、207、209 和 206、208、210、211、212 的可删部分。213–222 的独立行为检查及 223 的图片缩放替身保留。未修改产品、依赖、工作流或架构门槛。

| 实际范围（相对基线，不含台账） | 文件 | 删除行 | 新增行 | 净减行 |
| --- | ---: | ---: | ---: | ---: |
| `scripts/harness-ui-state/modules.mjs`：30 个无实体路径的短名和 36 个模块中 66 个错位字段 | 1 | 101 | 2 | 99 |
| `scripts/harness-ui-state/*.case.mjs`：配套配置、无读取者的状态、旧通知调用和旧 CSS 检查 | 10 | 129 | 14 | 115 |
| `scripts/*.test.mjs`：重复表头用例、等价断言、旧属性检查及无效准备 | 8 | 55 | 3 | 52 |
| 合计 | **19** | **285** | **19** | **266** |

`git diff --numstat -- scripts` 的新增侧是缩短后的数组、导入、解构和模拟配置，以及两条同步修正的注释，没有新增测试或接替逻辑。与试删的 251 行相比，Biome 将 `13-context-menu-live-store.case.mjs` 的依赖数组和 `modules.mjs` 的 `scheduledState` 分别多收起 11 行和 3 行，`goal-completed-event.test.mjs` 少 1 个空行。差额 15 行不代表另发现 15 行失效逻辑。

**测试名单。** 修改 18 个既有测试文件及 1 个共享夹具，整删 205 的 Skills 表头纯规则用例 1 条，新增 0 条，未整删文件。按 `.github/workflows/main-tests.yml:86` 和 `pr-build.yml:140` 的相同清单运行 `node --test --test-concurrency=8 --test-reporter=tap`。`git archive` 原版 **1,854/1,854**，清理后工作区 **1,853/1,853**，各 4 个套件，失败、取消、跳过均为 0。按名称及重复次数核对，仅少 205；含套件的排序名称 SHA-256 前 16 位为 `6900f14539a3e6da` → `6b57c22cdfd642e2`。

**故障复测。** 将正式清理后的 19 个文件复制到归档副本，先跑正常对照，再逐一注入和还原 13 种故障，全部由保留测试检出。下表分数为通过数 / 所选测试数，故障版失败符合预期。

| 关联编号 | 在副本注入的故障 | 正常对照与故障结果 |
| --- | --- | --- |
| 203、204 | 发送时将线程 ID 清空；以主面板连接状态阻止在线的另一后端置顶 | 分片 20 各 1/1 → 0/1，分别报 `thread-a` 变空、置顶请求 1 次变 0 次 |
| 205、212 | 图标阈值 4 改 3；拒绝合法 PNG | MCP 表头 1/1 → 0/1；MCP 和 Skills 图标 2/2 → 0/2 |
| 206、208 | 后台命名失败误提示；手动失败漏提示；命名设置多出一行控件；只读子代理栏 36px 改 20px | 分片 16、01、13 的对应场景分别 1/1 → 0/1 |
| 210 | 侧边模型菜单消费 Esc 却不关闭 | 真实浏览器 9/9 → 7/9，PC 子场景等待侧边 `.model-settings` 隐藏超时，父测试随之失败；手机子场景仍通过 |
| 211 | 空闲误排队；压缩时误引导；压缩时漏报受限；仅改错受限原因 | 每次 2/2 → 1/2，前三种由 `send-preferences` 检出，最后一种仅由保留的 `harness-core-primitives` 检出 |

`npm --prefix apps/elves-management run format:changed`、`format:check`（341 个文件）、`check`（256 项资源、238 个 JS 文件及类型检查）通过。`node scripts/check-arch-ratchets.mjs` 全检 **22/22**，内联模拟 31、`mockModules` 重度覆盖 228、`moduleLoader` 重度覆盖 304 → 300。未将试验脚本、注入故障或防旧写法回流的测试纳入项目。
