"""Claude 设置更新脚本（WSL 内执行）的回归样例：只读写临时目录里的 settings.json，不连接或启动 Claude。

用户要求（2026-12-06）：会话实例「显示模型」里同一个模型只出现一次。保存 API 设置时，默认模型
（顶层 model、env.ANTHROPIC_MODEL / ANTHROPIC_DEFAULT_MODEL）必须与 modelPicker 里同一模型的精确 id
（含 `[1m]` 后缀）一致，否则 Claude CLI 会把不一致的那个当作额外的 Custom 模型再返回一行。
本文件与 Rust 端 `update_claude_api_config_text` 的同名用例保持同样的场景。"""
import json
from pathlib import Path
import tempfile
import unittest


source = Path(__file__).resolve().parents[1] / "crates/elves-harness/src/claude_config_file.py"
namespace = {"__name__": "claude_config_file_test"}
exec(compile(source.read_text(encoding="utf-8"), str(source), "exec"), namespace)
update, read_file, revision = namespace["update"], namespace["read_file"], namespace["revision"]


def api_settings(sol_exact, fallback):
    return {"apiSettings": {
        "url": "https://relay.example.com", "key": "sk-new", "authMode": "auth_token",
        "roles": {"sonnet": {"model": sol_exact, "name": "gpt 6.1 sol"}},
        "pickerOptions": [{"model": sol_exact, "label": "gpt 6.1 sol"}, {"model": "gpt-6-astra[1m]"}],
        "availableModels": ["gpt-6.1-sol", "gpt-6-astra"],
        "fallbackModel": fallback,
    }}


class ApiSettingsDefaultModelTests(unittest.TestCase):
    def save(self, directory, document, changes):
        path = Path(directory) / ".claude" / "settings.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(document), encoding="utf-8")
        text, info = read_file(path)
        update(path, changes, revision(text, info))
        return json.loads(path.read_text(encoding="utf-8"))

    def test_bare_default_model_is_aligned_to_the_picker_id(self):
        before = {
            "model": "gpt-6.1-sol",
            "availableModels": ["gpt-6.1-sol", "gpt-6-astra"],
            "env": {"ANTHROPIC_MODEL": "gpt-6.1-sol", "ANTHROPIC_DEFAULT_MODEL": "GPT-6.1-SOL",
                    "CLAUDE_CODE_SUBAGENT_MODEL": "gpt-6.1-sol"},
        }
        with tempfile.TemporaryDirectory() as directory:
            after = self.save(directory, before, api_settings("gpt-6.1-sol[1m]", "gpt-6.1-sol[1m]"))
        self.assertEqual(after["model"], "gpt-6.1-sol[1m]")
        self.assertEqual(after["env"]["ANTHROPIC_MODEL"], "gpt-6.1-sol[1m]")
        self.assertEqual(after["env"]["ANTHROPIC_DEFAULT_MODEL"], "gpt-6.1-sol[1m]")
        # 不属于 Elves 管理的子代理模型保持用户原值。
        self.assertEqual(after["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "gpt-6.1-sol")

    def test_default_model_follows_the_picker_when_1m_is_turned_off(self):
        before = {"model": "gpt-6.1-sol[1m]", "availableModels": ["gpt-6.1-sol"],
                  "env": {"ANTHROPIC_MODEL": "gpt-6.1-sol[1m]"}}
        with tempfile.TemporaryDirectory() as directory:
            after = self.save(directory, before, api_settings("gpt-6.1-sol", "gpt-6.1-sol"))
        self.assertEqual(after["model"], "gpt-6.1-sol")
        self.assertEqual(after["env"]["ANTHROPIC_MODEL"], "gpt-6.1-sol")

    def test_stale_default_outside_the_whitelist_uses_the_exact_fallback(self):
        before = {"model": "legacy-removed", "env": {"ANTHROPIC_MODEL": "legacy-removed"}}
        with tempfile.TemporaryDirectory() as directory:
            after = self.save(directory, before, api_settings("gpt-6.1-sol[1m]", "gpt-6.1-sol[1m]"))
        self.assertEqual(after["model"], "gpt-6.1-sol[1m]")
        self.assertEqual(after["env"]["ANTHROPIC_MODEL"], "gpt-6.1-sol[1m]")

    def test_default_model_that_already_matches_or_is_another_model_is_untouched(self):
        before = {"model": "gpt-6-astra[1m]", "availableModels": ["gpt-6.1-sol", "gpt-6-astra"]}
        with tempfile.TemporaryDirectory() as directory:
            after = self.save(directory, before, api_settings("gpt-6.1-sol[1m]", "gpt-6.1-sol[1m]"))
        self.assertEqual(after["model"], "gpt-6-astra[1m]")


if __name__ == "__main__":
    unittest.main()
