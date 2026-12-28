---
name: claude-cli-model-catalog-extra-custom-row
description: Claude CLI initialize.models 追加 Custom 裸行的触发条件、[1m] 合并与 catalog_epoch 契约，以及免密钥 initialize 隔离探针
metadata:
  node_type: memory
  type: reference
---

Claude CLI `initialize` 返回的 `models` 列表在顶层 `model`（或 `ANTHROPIC_MODEL`）与 `modelPicker` 选项**字面不完全一致**（如仅差 `[1m]` 后缀）时，会自动额外追加一条 `description: "Custom model"` 的裸 ID 行：

- **现行代码契约**：写入侧（`instance_settings_api.rs` 与 WSL `claude_config_file.py`）保存 API 设置时将 `model`/`ANTHROPIC_MODEL`/`ANTHROPIC_DEFAULT_MODEL` 对齐为 picker 精确 ID；读取侧仅在 **API 模式 + 已保存 `apiModels`** 下合并仅差 `[1m]` 的同名项并记入 `equivalentModels`（账号登录模式下 `sonnet` 与 `sonnet[1m]` 为独立选项，不得合并）；API 设置保存时递增 `catalog_epoch` 使旧 `sdk_catalogs` 探测结果失效。
- **免密钥 `initialize` 隔离探针（不碰实例 `~/.claude`）**：脚本经 `stdin` 传给 `/mnt/c/Windows/System32/wsl.exe -d wsl-elves-us -u elves-test --exec /usr/bin/python3 -I -u -`；读取实例 `settings.json` 剥离 `ANTHROPIC_AUTH_TOKEN`/`API_KEY`/`BASE_URL` 后写入 `tempfile.mkdtemp()` 作为 `CLAUDE_CONFIG_DIR`（补 `.claude.json` 的 `hasCompletedOnboarding: true`），以 `ANTHROPIC_API_KEY=sk-dummy DISABLE_AUTOUPDATER=1` 启动 `~/.local/bin/claude --print --input-format stream-json --output-format stream-json --verbose --session-id <uuid>`，写入单行 `{"type":"control_request","request_id":"p1","request":{"subtype":"initialize"}}` 即可在数秒内从 `control_response` 取得原生 `response.models`，收尾 `rmtree` 临时目录。

相关：[[claude-sdk-transport-live-testing]]、[[wsl-windows-toolchain-paths]]
