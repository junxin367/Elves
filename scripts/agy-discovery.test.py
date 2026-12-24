"""Antigravity WSL 会话发现脚本（`crates/elves-harness/src/antigravity/wsl_discover.py`）的回归测试。

用户要求（AGY-002 / 2026-12-23）：CLI、桌面 App、IDE 三个产品目录的顶层主会话都要被发现，且统一排除子智能体、
隐藏 run_workflow 工作会话、/swarm worker、无头调用、Battle 分支与跨库非主副本。本机 Rust 与 WSL Python
两套实现读同一份夹具 `scripts/fixtures/agy-discovery/cases.json`，对同一目录必须发现相同的会话集合；
修改任一实现的归属或准入规则时同步另一套并更新夹具。依赖 POSIX 路径语义，只能在 Linux 运行（CI 使用 ubuntu 任务）。

运行：`python3 -I -B scripts/agy-discovery.test.py`
"""
import contextlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "crates/elves-harness/src/antigravity/wsl_discover.py"
FIXTURE = REPO / "scripts/fixtures/agy-discovery/cases.json"


def unpack_fixture_row(row):
    if isinstance(row, list):
        sid, title, steps, lmt, app_dir = row
        return sid, title, steps, lmt, app_dir, "", 0, 0, None, True
    raw_hex = row.get("rawSummaryHex")
    raw_blob = bytes.fromhex(raw_hex) if raw_hex else None
    return (
        row["id"],
        row.get("title", ""),
        row.get("steps", 0),
        row["lastModifiedTime"],
        row.get("appDataDir", ""),
        row.get("parentConversationId", ""),
        row.get("nestingDepth", 0),
        row.get("killed", 0),
        raw_blob,
        row.get("expectEmitted", True),
    )


@unittest.skipUnless(os.name == "posix", "WSL 发现脚本在 Linux 验证")
class SharedFixtureTests(unittest.TestCase):
    def build(self, root, case):
        for product, spec in case["products"].items():
            (root / product).mkdir(parents=True, exist_ok=True)
            db_path = root / product / "conversation_summaries.db"
            if spec.get("corrupt"):
                db_path.write_bytes(b"not-a-sqlite-file")
                continue
            with contextlib.closing(sqlite3.connect(db_path)) as db:
                db.execute("""CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
                    preview TEXT NOT NULL DEFAULT '', step_count INTEGER NOT NULL DEFAULT 0,
                    last_modified_time DATETIME NOT NULL, workspace_uris TEXT NOT NULL DEFAULT '',
                    parent_conversation_id TEXT NOT NULL DEFAULT '', nesting_depth INTEGER NOT NULL DEFAULT 0,
                    killed NUMERIC NOT NULL DEFAULT 0, app_data_dir TEXT NOT NULL DEFAULT '',
                    raw_summary BLOB)""")
                for raw_row in spec["rows"]:
                    sid, title, steps, lmt, app_dir, parent_id, depth, killed, raw_blob, _ = unpack_fixture_row(raw_row)
                    db.execute(
                        "INSERT INTO conversation_summaries VALUES (?,?,'',?,?,'',?,?,?,?,?)",
                        (sid, title, steps, lmt, parent_id, depth, killed, app_dir, raw_blob),
                    )
                db.commit()
        for relative in case["files"]:
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"")
        for relative, content in case.get("textFiles", {}).items():
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")

    def test_wsl_discovery_matches_shared_fixture(self):
        spec = json.loads(FIXTURE.read_text(encoding="utf-8"))
        scratch = REPO / "temp"
        scratch.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="agy-discovery-", dir=scratch) as temp:
            for case in spec["cases"]:
                with self.subTest(case=case["name"]):
                    home = Path(temp).resolve() / case["name"]
                    root = home / ".gemini"
                    root.mkdir(parents=True)
                    self.build(root, case)
                    done = subprocess.run([sys.executable, "-I", "-B", str(SCRIPT)], capture_output=True,
                                          text=True, timeout=30, env={"HOME": str(home), "PATH": os.environ.get("PATH", "")})
                    self.assertEqual(done.returncode, 0, done.stderr)
                    output = json.loads(done.stdout)
                    self.assertEqual(sorted({item["sessionId"] for item in output["sessions"]}), case["expect"]["ids"])
                    # WSL 需原样交给 Rust 各有效可见副本的标题和更新时间，不在测试中另写一套取新逻辑。
                    expected_rows = []
                    for product in case["products"].values():
                        for raw_row in product.get("rows", []):
                            sid, title, _, modified, *_, expect_emitted = unpack_fixture_row(raw_row)
                            if expect_emitted and sid in case["expect"]["ids"]:
                                expected_rows.append((sid, title, modified))
                    self.assertCountEqual(
                        [(item["sessionId"], item.get("title"), item.get("lastModifiedTime")) for item in output["sessions"]],
                        expected_rows,
                        "会话副本的 sessionId、title 和 lastModifiedTime 必须一一对应",
                    )
                    self.assertEqual(len(output["errors"]), case["expect"]["errors"], output["errors"])


if __name__ == "__main__":
    unittest.main()
