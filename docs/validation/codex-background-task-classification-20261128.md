# Codex 普通命令误收为后台任务

产品规则见[后台任务展示](../product-standards/core/product-behavior.md#后台任务展示)。

## 问题与证据

用户在手机“任务记录”中看到了普通的 `git status`、`git diff`、`git commit` 和 `git add`。
其中 2026-11-28 21:31:34（Asia/Shanghai）的 `git status` 与 `git show` 调用，
原生 `exec_command` 回执为 `0.5223 seconds`、`Process exited with code 0`，
直接结束，没有返回继续运行的会话；Elves 却保存了一条耗时 `522ms` 的已完成后台任务。

旧链路在收到命令开始事件时查询 `thread/backgroundTerminals/list`，
将列表中的进程标记为已确认后台任务，命令结束后保存结果。
该接口也会返回仍在前台等待的普通命令，因此进程身份只能证明命令存在，不能证明已转后台。
当前使用的独立 Codex 引擎 `0.167.0-alpha.4.1` 公开协议没有提供足以区分这两种情况的字段；
不能用执行时长、轮次结束或输出轮询替代原生转后台证据。

## 本次处理

- 移除 Codex 终端列表到产品后台任务的采集和持久化链路。
- Codex 后台任务列表、记录和详情返回明确的不支持状态与原因。
  任务记录页引导用户查看会话正文的工具记录，不显示伪造的空闲或成功状态。
- 旧版 `taskRecords` 保留存档原样，但不再展示或补查；没有删除用户原生会话历史。
- 拒绝旧页面持有的后台任务停止 token，不查询或终止终端，也不使用整轮中断替代。
- 页面收到明确不支持后清除旧任务、输出和停止按钮，并停止轮询；
  切换会话或连接后重新核对能力。
- 普通命令的正文展示和 `observe_open_commands` 执行保活继续工作。
  Claude 原生后台任务、AGY 已核实历史记录沿用各自实现。

## 验证

- `harness-ui-state.test.mjs` 与 `workspace-tabs.test.mjs` 完整回归：800 项通过、零失败。
  后台任务定向子集 8 项通过，包含在完整回归内，不重复计数。
- Harness 资源检查：当前工作区 160 个资源、153 个 JS 文件通过。
- `cargo test -p elves-harness --lib --profile release-fast background_task -- --test-threads=1`：
  编译通过，9 项测试通过，包含 Codex 旧记录隔离、停止拒绝、存档保留及原生请求未派发的协议回归。
- 同一 Rust 测试程序的 `claude::sdk::background::tests::`：6 项通过。
- 同一测试程序的 `background_terminals_are_tracked_until_their_command_completes` 和
  `shutdown_plan_never_blocks_and_reports_each_effect`：各 1 项通过。
  Rust 四组去重后合计 16 项通过、零失败。
- 本次涉及文件的 `git diff --check -- <相关路径>` 通过。
  最后全工作区检查另报 `conversation_naming.rs` 行尾空白，该文件属于其他并行任务，未修改。

本次没有推送、安装或生成安装包，没有操作真实会话的执行状态或清理真实存档。
修复需更新 Harness 服务及网页资源后生效；当前安装版本不会因修改源码自动变化。
Codex 真正后台任务的展示仍须等待可靠的原生区分证据，不能将本次处理描述为已实现该能力。

自动审批拒绝清理本次 `temp/codex-background-classification-20261128/` 目录，
仅返回 `blocked by policy`；生成的协议文件和前端测试日志暂留本机，不纳入提交。
