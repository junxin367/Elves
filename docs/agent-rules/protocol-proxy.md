# 协议代理和模型配置约束

> 本文件从根目录 [AGENTS.md](../../AGENTS.md) 拆出，约束力与 AGENTS.md 相同。修改协议代理（`crates/elves-core/` 的网关、协议转换、WebSocket 与上下文压缩）、代理管理器（`apps/elves-management/`、`apps/elves-manager/`）或实例 API 设置（思考深度、上下文大小）前，先读完本文件。

本地协议代理（默认回环端口 `45221`）定位为**纯 API 聚合与自动协议网关**（参考 Magpie 架构），必须遵守以下设计边界：

- **配置主权彻底解耦**：本地代理与独立代理管理器（`elves-manager.exe`）**不得覆写或修改任何 CLI 配置文件**（包括 `~/.codex/config.toml`、`auth.json`、`elves-model-catalog.json` 及 Claude `settings.json`）；各会话实例的 API 地址、Key 与模型目录统一由「设置 → 会话实例 → API 设置」独立维护。
- **总开关与独立启停**：用户通过代理管理器的启用开关与“随 Elves 启动”策略控制本地代理生命周期；局域网代理开关仅放行局域网私网段访问模型代理端点。
- **多协议统一入站**：端口 `45221` 同时接收 OpenAI `/v1/responses`、`/v1/chat/completions`、Anthropic `/v1/messages`（含 `/v1/messages/count_tokens`）与 `/v1/models`（及无 `/v1` 别名），以及 `/v1/responses` WebSocket，使 Codex 与 Claude 实例均可直接指向同一本地聚合网关。
- **无模型列表、无逐模型显式协议表**：代理侧只维护极简上游渠道（名称、Base URL、API Key、启停、权重、可选 User-Agent 及一键协议探测结果）与聚合路由组（Failover / 会话粘性轮询 / 请求轮询 / 权重轮询）；按单一地址自动派生各协议基址（OpenAI `.../v1`、Anthropic 根路径、Gemini `.../v1beta`），后台静默缓存上游 `/v1/models` 辅助聚合选路，失败或模型不存在时在 Failover 路径自动顺延。
- **统一 IR + 同协议透传 / 异协议翻译 + `unfit` 运行时降级**：入站与上游目标协议一致时直接零损耗透传；Claude 模型在支持 Anthropic Messages 的上游上优先走 `/v1/messages` 以保留 `cache_control` 与原生 `thinking`；异协议通过统一中间表示（IR）自动互转（`Responses ↔ Chat Completions ↔ Anthropic Messages`，并支持 Gemini 出站）。上游返回 `WrongEndpoint`、`APIRefused` 或 `NoChannel` 时按 `(上游, 模型, 协议)` 记入内存 `unfit` 表，在首字节发出前于同一次请求内无感切下一可用协议重试；`429` 限流错误原样透传给原生客户端，不私自冷却拦截。
- **Magpie 风格双段解耦 WebSocket**：
  - 下游接入 `/v1/responses` WS，单连接缓存最近 2 轮输入输出补全 `previous_response_id`（缺失返回 `previous_response_not_found`），每帧 `response.create` 重放进统一核心网关管线并将 SSE 实时写回 WS 帧，天然兼容聚合、Failover 与跨协议翻译；
  - 上游出站到 Responses 协议流式请求时，传输层自动优先走按会话复用的上游 WS 连接池（上限 32 条、空闲 10 分钟 / 建连 55 分钟回收）并自动比对生成 `previous_response_id` 增量发送，保留 GPT WS 低延迟优势；具备不支持冷却（中转站 6h / 临时故障 10m）、假增量识别（24h 改全量）、1009 过长帧阈值自愈（10m 走 HTTP）、旧连接失效换新重试及应用层 Ping/Pong 死链探测（30s 安静发 Ping、20s 无 Pong 断链）。
- **本地自定义上下文压缩**：本地代理支持按需开启自定义上下文压缩（默认关闭），覆盖传统 Codex 压缩及非 GPT/跨协议 Remote Compaction V2 降级摘要（原生 GPT Remote Compaction V2 保持直通）；支持自定义压缩提示词覆盖（留空走内置默认提示词）、按 `20,000–64,000 token` 补回最近一轮原始记录、摘要格式严格校验与单次重试，以及按模型家族（GPT / Claude / 其他）和缓存策略（`cacheMiss` / `default`）选择独立压缩模型（上游报错自动回退原会话模型、响应模型名还原）。
- **已移除的代理旧功能**：代理侧不再提供子代理配置（`multi_agent_v2` / 并发数）、官方账号登录/混用 API Key、MCP/Skills/Plugins 上下文裁剪、逐模型协议表及模型测速。独立管理器保留三页结构（渠道管理、本地代理、上下文压缩）。
- **思考深度与上下文默认值保留在实例侧**：GPT 类最高 `xhigh`（支持 Ultra 时另按实例开关控制），Claude 类最高 `max`，Gemini 4 Neon/Hydrogen 支持 `xhigh`，常见模型上下文大小表继续供实例 API 设置页自动补填（未命中默认 `1000000`，不覆盖手动值）。
