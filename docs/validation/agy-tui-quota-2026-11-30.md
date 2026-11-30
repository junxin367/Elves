# AGY 后台 TUI 额度监控验收

## 范围

产品规则维护在[Antigravity ACP 实例](../product-standards/core/product-behavior.md#antigravity-acp-实例)。本次把额度采集改为所属实例的官方 TUI `/usage` 与 `statusLine` JSON，并取消必须手动点击的限制。没有修改命名限制、队列重试或额度恢复后的自动续发行为。

当前可见页面每 60 秒读取；同一实例、账号的并发请求共用缓存和专用 TUI。Windows 使用 ConPTY，Linux/macOS 使用 PTY，WSL 保留指定发行版、用户、Home 与登录环境。连续 3 分钟无读取、账号或 CLI 配置变化及服务退出时回收监控。回调通过会话级 `--settings` 配置，不覆盖用户的状态栏设置。

WSL 回调目录由指定用户创建，读取和清理同样经该用户执行；不通过 Windows 的 WSL 文件共享借用发行版默认用户的访问身份。Windows 回调明确使用 UTF-8，并通过原子替换发布，避免读取半份 JSON。初始化期间可以尚无账号或额度字段；只有确认专用 TUI 为空闲空会话后才执行只读 `/usage`，发布时必须再次验证官方账号与额度。

采集只操作独立的空 TUI，发送固定 `/usage`；数值来自官方 JSON。终端输出仅用于确认命令面板完成及识别失败，不解析屏幕百分比。查询失败保留同一账号的完整旧记录及原采集时间，不回退到 `agy -p`。初始化中的 `authenticating` 不是退出登录证据。

## 已完成验证

- 本机官方 `agy 1.5.20`：专用 TUI 返回 Gemini 与 Claude/GPT 的四个额度桶，`conversation_id` 为空；连续查询成功。
- Windows 图形场景：临时 GUI 探针直接复用生产 `quota_tui.rs`，父进程没有控制台。以 10ms 间隔检查可见控制台窗口，启动和回调期间新增数为 0。一次最终源码验证的首查为 5.554 秒，同进程第二次查询为 0.796 秒；该结果仅为本机单次观察，不是性能保证。
- Linux：生产采集模块交叉编译为 `x86_64-unknown-linux-musl`，在 WSL Linux 中使用原生 PTY 和隔离 CLI 夹具执行。连续查询复用进程、账号范围改变后替换进程、关闭后进程退出均通过；该项没有调用真实账号或模型。
- WSL 指定用户隔离夹具：通过 `claude-us` / `junes` 的后台 TUI 及同用户回调读取，两次查询通过，图形探针无控制台，新增可见控制台窗口为 0。此项验证跨 Windows/WSL 的进程与文件访问路径，不代表真实账号已通过验收。
- 前端定向回归 21 项通过；全量 `scripts/harness-ui-state.test.mjs` 的 788 项通过。覆盖无需点击的周期查询、并发去重、后台停止、恢复前台补查、失败退避、换号隔离，以及 Claude 既有行为。
- `node scripts/check-harness-assets.mjs` 通过：163 个资源、156 个 JS 文件。工作区资源修订递增至 `2026113002`。
- 最终 `cargo test -p elves-harness --lib --profile release-fast antigravity:: -- --test-threads=4`：82 项通过、0 失败、2 项按原有规则忽略。覆盖真实 PTY 承载的隔离 CLI、初始化认证暂态、首次尚无额度、自动并发查询、同进程复用、换号、错误退避、原采集时间保持和无窗口命令入口。`cargo check -p elves-harness --profile release-fast` 通过。
- Windows 状态栏回调的独立 UTF-8 验证通过，中文 JSON 在无控制台进程中写入、替换和读取后保持一致。`git diff --check` 通过。

## 验收边界

WSL `claude-us`、用户 `junes` 的官方 CLI 同为 `1.5.20`，实际查询在 30 秒内未完成账号与额度确认。该启动路径已核对登录环境的 `America/Los_Angeles` 时区；没有借用宿主机账号、切换其他用户或改走其他接口。初始化未完成的具体原因尚未确认，不能把此项报告为真实 WSL 账号额度验收通过。

本机较早的真实查询通过，但后续复验停在官方 `authenticating` 状态，没有邮箱及额度；去掉 Windows 作业对象的对照仍相同，单次原有 `agy -p "/usage" --output-format json` 对照也在 20 秒超时。该对照仅用于诊断，没有接回产品作为兜底。具体认证或网络原因尚未确认，当前真实账号的最终验收为受阻。3 分钟真实空闲回收也未完成计时验收，不能用初始化失败后的清理代替。

全局窗口观察期间曾出现一个可见窗口增量；进一步检查时，可见控制台属于 2026-11-27 已启动的 `pwsh.exe`，后续探针增量为 0。未取得前一次窗口增量的完整归属证据，不把它认定为 AGY 创建，也不据此前成功宣称所有运行场景都已无闪窗验收。

用户已明确要求先交付代码、稍后验收。macOS 未做实机验证；其实现采用与 Linux 相同的 Unix PTY 分支。Windows 图形探针不是已安装 Elves 客户端的端到端验收。上述验证不包含安装包构建、安装或正式服务切换；后续代码提交不改变这些验收边界。

## 临时材料清理

探针进程已退出。单项删除 `temp/agy-quota-tui-20261130/sink-smoke.json.97948` 被自动审批审查拒绝，返回原因仅为 `blocked by policy`；未改用其他工具或命令绕过。临时探针、日志及其独立构建产物仍保留在 `temp/agy-quota-tui-20261130/` 和 `target/agy-quota-probe/`，已核对两处均受 Git 忽略，不属于交付代码。
