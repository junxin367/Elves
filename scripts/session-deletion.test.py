"""WSL 原生会话删除器（`crates/elves-harness/src/session_deletion/native_delete.py`）的回归测试。

用户要求本机（Rust）与 WSL（Python）两套删除实现对同一目录给出相同的计划与拒绝结果：
共享夹具 `scripts/fixtures/session-deletion/*.json` 同时被本文件和 Rust 测试读取，
修改任一实现的计划规则时必须同步另一套并更新夹具。该测试依赖 `fcntl` 与 `/proc`，只能在 Linux 运行（CI 使用 ubuntu 任务）。

运行：`python3 -I -B scripts/session-deletion.test.py`
"""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


REPO = Path(__file__).resolve().parents[1]
HELPER_DIR = REPO / "crates/elves-harness/src/session_deletion"
FIXTURES = REPO / "scripts/fixtures/session-deletion"


@unittest.skipUnless(os.name == "posix", "WSL 原生删除器在 Linux 验证")
class PermanentNativeDeletionTests(unittest.TestCase):
    def setUp(self):
        helper = HELPER_DIR / "native_delete.py"
        self.helper = {"__name__": "native_delete_test"}
        exec(compile(helper.read_text(encoding="utf-8"), str(helper), "exec"), self.helper)
        scratch = REPO / "temp"
        scratch.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="native-delete-", dir=scratch)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.sid = "a1111111-1111-4111-8111-111111111111"
        self.other = "b2222222-2222-4222-8222-222222222222"

    def agy_replica_fixture(self, suffix=""):
        import sqlite3
        root = self.root / suffix if suffix else self.root
        owner = root / "antigravity"
        mirror = root / "antigravity-cli"
        (owner / "conversations").mkdir(parents=True)
        mirror.mkdir(parents=True)
        child = "c3333333-3333-4333-8333-333333333333"
        with contextlib.closing(sqlite3.connect(owner / "conversation_summaries.db")) as db:
            db.execute("""CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,not_fully_idle INTEGER,
                status TEXT,step_count INTEGER,app_data_dir TEXT)""")
            for sid, parent in [(self.sid, ""), (child, self.sid), (self.other, "")]:
                db.execute("INSERT INTO conversation_summaries VALUES (?,?,0,'CASCADE_RUN_STATUS_IDLE',2,'antigravity')",
                           (sid, parent))
                with contextlib.closing(sqlite3.connect(owner / "conversations" / (sid + ".db"))) as native:
                    native.execute("CREATE TABLE body (message TEXT)")
                    native.execute("INSERT INTO body VALUES ('isolated history')")
                    native.commit()
            db.commit()
        (mirror / "conversation_summaries.db").write_bytes((owner / "conversation_summaries.db").read_bytes())
        return root, child

    def test_agy_replica_indexes_use_owner_and_preserve_unrelated_rows(self):
        import sqlite3
        root, child = self.agy_replica_fixture()
        replica_path = root / "antigravity-cli/conversation_summaries.db"
        with contextlib.closing(sqlite3.connect(replica_path)) as db:
            db.execute("UPDATE conversation_summaries SET status='',step_count=102")
            db.execute("UPDATE conversation_summaries SET parent_conversation_id=?,not_fully_idle=1 WHERE conversation_id=?",
                       ("d4444444-4444-4444-8444-444444444444", self.other))
            db.commit()
            before = db.execute("SELECT parent_conversation_id,step_count FROM conversation_summaries WHERE conversation_id=?", (self.other,)).fetchone()
        plan = self.helper["prepare"]("antigravity", root, self.sid)
        self.assertEqual(plan["ids"], [self.sid, child])
        self.assertEqual(plan["busyIds"], [])
        progress = {"changed": False}
        self.helper["execute"](root, plan, progress)
        self.assertTrue(self.helper["verify"](root, plan))
        with contextlib.closing(sqlite3.connect(replica_path)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM conversation_summaries").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT parent_conversation_id,step_count FROM conversation_summaries WHERE conversation_id=?", (self.other,)).fetchone(), before)
        self.assertTrue((root / "antigravity/conversations" / (self.other + ".db")).exists())

    def test_agy_replica_indexes_keep_relation_ownership_and_activity_guards(self):
        import sqlite3
        for case in ("parent", "missing-owner", "multiple-owners", "owner-source", "mirror-busy", "mirror-status", "owner-unknown"):
            with self.subTest(case=case):
                root, child = self.agy_replica_fixture(case)
                with contextlib.closing(sqlite3.connect(root / "antigravity/conversation_summaries.db")) as owner, \
                        contextlib.closing(sqlite3.connect(root / "antigravity-cli/conversation_summaries.db")) as replica:
                    if case == "parent":
                        replica.execute("UPDATE conversation_summaries SET parent_conversation_id='' WHERE conversation_id=?", (child,))
                    elif case == "missing-owner":
                        owner.execute("DELETE FROM conversation_summaries WHERE conversation_id=?", (self.sid,))
                    elif case == "multiple-owners":
                        path = root / "antigravity-cli/conversations"
                        path.mkdir()
                        (path / (self.sid + ".db")).write_bytes(b"ambiguous")
                    elif case == "owner-source":
                        owner.execute("UPDATE conversation_summaries SET app_data_dir='antigravity-cli' WHERE conversation_id=?", (self.sid,))
                    elif case == "mirror-busy":
                        replica.execute("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?", (child,))
                    elif case == "mirror-status":
                        replica.execute("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING' WHERE conversation_id=?", (child,))
                    elif case == "owner-unknown":
                        owner.execute("UPDATE conversation_summaries SET status='' WHERE conversation_id=?", (child,))
                    owner.commit()
                    replica.commit()
                with self.assertRaises(ValueError):
                    self.helper["prepare"]("antigravity", root, self.sid)
                if case in ("mirror-busy", "mirror-status", "owner-unknown"):
                    discovered = self.helper["prepare"]("antigravity", root, self.sid, False)
                    self.assertEqual(discovered["busyIds"], [child])
                self.assertTrue((root / "antigravity/conversations" / (self.sid + ".db")).exists())

    def test_agy_replica_activity_is_rechecked_before_mutation(self):
        import sqlite3
        root, child = self.agy_replica_fixture()
        replica_path = root / "antigravity-cli/conversation_summaries.db"
        with contextlib.closing(sqlite3.connect(replica_path)) as db:
            db.execute("UPDATE conversation_summaries SET status='',step_count=99")
            db.commit()
        plan = self.helper["prepare"]("antigravity", root, self.sid)
        with contextlib.closing(sqlite3.connect(replica_path)) as db:
            db.execute("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?", (child,))
            db.commit()
        progress = {"changed": False}
        with self.assertRaises(ValueError):
            self.helper["execute"](root, plan, progress)
        self.assertFalse(progress["changed"])
        self.assertTrue((root / "antigravity/conversations" / (self.sid + ".db")).exists())

    def claude_fixture(self):
        project = self.root / "projects" / "test-project"
        project.mkdir(parents=True)
        for sid in (self.sid, self.other):
            (project / (sid + ".jsonl")).write_text(json.dumps({
                "type": "user", "sessionId": sid, "uuid": sid,
                "cwd": "/home/example/project", "message": {"role": "user", "content": "fixture"},
            }) + "\n")
        subagents = project / self.sid / "subagents"
        subagents.mkdir(parents=True)
        (subagents / "agent-child.jsonl").write_text("child transcript")
        (project / "sessions-index.json").write_text(json.dumps({
            "version": 1, "entries": [{"sessionId": self.sid}, {"sessionId": self.other, "keep": True}],
        }))
        (self.root / "history.jsonl").write_text(
            json.dumps({"sessionId": self.sid, "display": "delete"}) + "\n"
            + json.dumps({"sessionId": self.other, "display": "keep"}) + "\n")
        (self.root / "workspace").mkdir()
        (self.root / "workspace" / "keep.txt").write_text("project")
        return project

    def test_claude_exact_history_subagents_and_indexes_removed(self):
        project = self.claude_fixture()
        control = (project / (self.other + ".jsonl")).read_bytes()
        plan = self.helper["prepare"]("claude", self.root, self.sid)
        progress = {"changed": False}
        self.helper["execute"](self.root, plan, progress)
        self.assertTrue(progress["changed"])
        self.assertTrue(self.helper["verify"](self.root, plan))
        self.assertFalse((project / self.sid).exists())
        self.assertEqual((project / (self.other + ".jsonl")).read_bytes(), control)
        self.assertEqual((self.root / "workspace" / "keep.txt").read_text(), "project")
        self.assertEqual(json.loads((project / "sessions-index.json").read_text())["entries"],
                         [{"sessionId": self.other, "keep": True}])
        self.assertEqual(json.loads((self.root / "history.jsonl").read_text())["sessionId"], self.other)

    def test_claude_changed_file_and_owner_block_before_mutation(self):
        project = self.claude_fixture()
        plan = self.helper["prepare"]("claude", self.root, self.sid)
        (project / (self.sid + ".jsonl")).write_text("concurrent write")
        progress = {"changed": False}
        with self.assertRaisesRegex(ValueError, "已变化"):
            self.helper["execute"](self.root, plan, progress)
        self.assertFalse(progress["changed"])
        plan = self.helper["prepare"]("claude", self.root, self.sid)
        (self.root / "sessions").mkdir()
        (self.root / "sessions" / (str(os.getpid()) + ".json")).write_text(
            json.dumps({"sessionId": self.sid, "pid": os.getpid()}))
        with self.assertRaisesRegex(RuntimeError, "仍被原生进程持有"):
            self.helper["execute"](self.root, plan, progress)
        self.assertFalse(progress["changed"])
        self.assertTrue((project / (self.sid + ".jsonl")).exists())

    def test_claude_malformed_shared_index_does_not_delete_history(self):
        project = self.claude_fixture()
        (self.root / "history.jsonl").write_text("{broken")
        with self.assertRaises(ValueError):
            self.helper["prepare"]("claude", self.root, self.sid)
        self.assertTrue((project / (self.sid + ".jsonl")).exists())

    def test_partial_cleanup_returns_unknown_and_optimized_python_keeps_guards(self):
        project = self.claude_fixture()
        plan = self.helper["prepare"]("claude", self.root, self.sid)
        original = self.helper["atomic"]
        writes = []
        def fail_second(path, content, expected):
            writes.append(path)
            if len(writes) == 2:
                raise OSError("injected second-index write failure")
            return original(path, content, expected)
        self.helper["atomic"] = fail_second
        request = json.dumps({"backend": "claude", "action": "delete", "plan": plan})
        output = io.StringIO()
        with patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": str(self.root)}), \
                patch("sys.stdin", io.StringIO(request)), contextlib.redirect_stdout(output):
            self.helper["main"]()
        result = json.loads(output.getvalue())
        self.assertFalse(result["ok"])
        self.assertTrue(result["changed"])
        self.assertFalse(self.helper["verify"](self.root, plan))
        self.assertTrue((project / (self.sid + ".jsonl")).exists())
        helper = HELPER_DIR / "native_delete.py"
        env = dict(os.environ, CLAUDE_CONFIG_DIR=str(self.root))
        invalid = subprocess.run([sys.executable, "-O", str(helper)], input=json.dumps({
            "backend": "claude", "action": "prepare", "nativeId": "../outside",
        }), env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(invalid.returncode, 0)
        self.assertFalse(json.loads(invalid.stdout)["ok"])
        self.assertFalse(json.loads(invalid.stdout)["changed"])

    def test_agy_wsl_database_locks_and_descendants(self):
        import sqlite3
        data = self.root / "antigravity-cli"
        (data / "conversations").mkdir(parents=True)
        db = sqlite3.connect(data / "conversation_summaries.db")
        db.execute("""CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,not_fully_idle INTEGER,
            status TEXT,step_count INTEGER,app_data_dir TEXT)""")
        for sid, parent in [(self.sid, ""), (self.other, self.sid)]:
            db.execute("INSERT INTO conversation_summaries VALUES (?,?,0,'CASCADE_RUN_STATUS_IDLE',2,'antigravity-cli')",
                       (sid, parent))
            native = sqlite3.connect(data / "conversations" / (sid + ".db"))
            native.execute("CREATE TABLE body (message TEXT)")
            native.execute("INSERT INTO body VALUES ('native transcript')")
            native.commit()
            native.close()
        db.commit()
        db.close()
        malformed = sqlite3.connect(data / "conversation_summaries.db")
        malformed.execute("UPDATE conversation_summaries SET not_fully_idle=NULL WHERE conversation_id=?", (self.other,))
        malformed.commit()
        with self.assertRaisesRegex(ValueError, "状态字段无效"):
            self.helper["prepare"]("antigravity", self.root, self.sid)
        malformed.execute("UPDATE conversation_summaries SET not_fully_idle=0", ())
        malformed.commit()
        malformed.close()
        plan = self.helper["prepare"]("antigravity", self.root, self.sid)
        self.assertEqual(plan["ids"], [self.sid, self.other])
        held = sqlite3.connect(data / "conversations" / (self.other + ".db"))
        held.execute("BEGIN EXCLUSIVE")
        progress = {"changed": False}
        with self.assertRaises(sqlite3.OperationalError):
            self.helper["execute"](self.root, plan, progress)
        self.assertFalse(progress["changed"])
        held.close()
        # BEGIN EXCLUSIVE 本身没有改写原生会话，释放占用后原计划仍可执行。
        self.helper["execute"](self.root, plan, progress)
        self.assertTrue(self.helper["verify"](self.root, plan))

    def test_agy_wsl_residue_only_session_can_be_deleted(self):
        # AGY-001：摘要行与对话文件都已缺失、只剩 brain/注释的会话必须能永久删除；
        # 与 Rust 实现 resolve_scope 保持同一规则。
        import sqlite3
        data = self.root / "antigravity-cli"
        (data / "conversations").mkdir(parents=True)
        (data / "annotations").mkdir()
        with contextlib.closing(sqlite3.connect(data / "conversation_summaries.db")) as db:
            db.execute("""CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,not_fully_idle INTEGER,
                status TEXT,step_count INTEGER,app_data_dir TEXT)""")
            db.execute("INSERT INTO conversation_summaries VALUES (?,?,0,'CASCADE_RUN_STATUS_IDLE',2,'antigravity-cli')",
                       (self.other, ""))
            db.commit()
        (data / "conversations" / (self.other + ".db")).write_bytes(b"db")
        (data / "brain" / self.other).mkdir(parents=True)
        (data / "brain" / self.other / "keep.txt").write_text("unrelated")
        (data / "brain" / self.sid / ".system_generated/logs").mkdir(parents=True)
        (data / "brain" / self.sid / ".system_generated/logs/transcript.jsonl").write_text("{}\n")
        (data / "annotations" / (self.sid + ".pbtxt")).write_text("a")

        discovered = self.helper["prepare"]("antigravity", self.root, self.sid, False)
        self.assertEqual(discovered["ids"], [self.sid])
        self.assertEqual(discovered["busyIds"], [])
        plan = self.helper["prepare"]("antigravity", self.root, self.sid)
        self.assertEqual(plan["ids"], [self.sid])
        self.assertIn("antigravity-cli/brain/" + self.sid, plan["brainTrees"])
        self.assertIn("antigravity-cli/annotations/" + self.sid + ".pbtxt", plan["files"])
        progress = {"changed": False}
        self.helper["execute"](self.root, plan, progress)
        self.assertTrue(self.helper["verify"](self.root, plan))
        self.assertFalse((data / "brain" / self.sid).exists())
        self.assertFalse((data / "annotations" / (self.sid + ".pbtxt")).exists())
        # 范围外的会话不受影响。
        self.assertTrue((data / "brain" / self.other / "keep.txt").exists())
        self.assertTrue((data / "conversations" / (self.other + ".db")).exists())
        with contextlib.closing(sqlite3.connect(data / "conversation_summaries.db")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM conversation_summaries").fetchone()[0], 1)

        # 仍有对话文件却没有摘要行：无法确认是否在运行，保持拒绝。
        (data / "conversations" / (self.sid + ".db")).write_bytes(b"db")
        with self.assertRaisesRegex(ValueError, "缺少原生会话索引"):
            self.helper["prepare"]("antigravity", self.root, self.sid)
        (data / "conversations" / (self.sid + ".db")).unlink()

        # presence 锁被占用时视为忙碌，不得删除。
        (data / "brain" / self.sid).mkdir()
        (data / "presence").mkdir()
        lock_path = data / "presence" / (self.sid + ".lock")
        with lock_path.open("wb") as held:
            import fcntl
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.helper["prepare"]("antigravity", self.root, self.sid, False)["busyIds"], [self.sid])
            with self.assertRaisesRegex(ValueError, "仍在执行或状态未知"):
                self.helper["prepare"]("antigravity", self.root, self.sid)
        self.assertTrue((data / "brain" / self.sid).exists())

        # 一个摘要库都读不到时无法断言“索引缺失”，同样拒绝。
        bare = self.root / "bare"
        (bare / "antigravity-cli/brain" / self.sid).mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, "缺少原生会话索引"):
            self.helper["prepare"]("antigravity", bare, self.sid)
        self.assertTrue((bare / "antigravity-cli/brain" / self.sid).exists())

    def test_agy_wsl_tolerates_concurrent_shared_index_and_ghost_summary_writeback(self):
        import sqlite3
        root, child = self.agy_replica_fixture("concurrent-idx")
        owner = root / "antigravity"
        (owner / "cache").mkdir(parents=True, exist_ok=True)
        def proto_entry(cid):
            cid_b = cid.encode()
            val = bytes([10, len(cid_b)]) + cid_b + bytes([18, 2, 8, 7])
            return bytes([10, len(val)]) + val
        proto_path = owner / "jetbox_summaries_proto.pb"
        meta_path = owner / "cache/conversation_metadata.json"
        proto_path.write_bytes(proto_entry(self.sid) + proto_entry(child))
        meta_path.write_text(json.dumps({"version": 7, "conversations": {
            self.sid: {"summary": {"ID": self.sid}},
            child: {"summary": {"ID": child}},
        }}), encoding="utf-8")

        plan = self.helper["prepare"]("antigravity", root, self.sid)
        # 模拟 prepare 到 execute 期间其他活跃 agy 进程并发向共享索引写入无关会话。
        proto_path.write_bytes(proto_path.read_bytes() + proto_entry(self.other))
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        meta["conversations"][self.other] = {"summary": {"ID": self.other, "Title": "并发会话"}}
        meta_path.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")

        progress = {"changed": False}
        self.helper["execute"](root, plan, progress)
        self.assertTrue(progress["changed"])
        self.assertTrue(self.helper["verify"](root, plan))
        self.assertEqual(proto_path.read_bytes(), proto_entry(self.other))
        meta_after = json.loads(meta_path.read_text(encoding="utf-8"))
        self.assertEqual(list(meta_after["conversations"].keys()), [self.other])

        # 模拟旧 agy 进程事后把幽灵摘要写回 conversation_summaries.db 与 proto：
        # 实体路径已清空时 verify 仍须通过；实体路径残留时仍须返回 False。
        with contextlib.closing(sqlite3.connect(owner / "conversation_summaries.db")) as db:
            db.execute("INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,0,'CASCADE_RUN_STATUS_IDLE',2,'antigravity')",
                       (self.sid, ""))
            db.commit()
        proto_path.write_bytes(proto_entry(self.other) + proto_entry(self.sid))
        self.assertTrue(self.helper["verify"](root, plan))
        (owner / "conversations" / (child + ".db")).write_bytes(b"leftover")
        self.assertFalse(self.helper["verify"](root, plan))
        self.assertEqual(self.helper["verify_remaining"](root, plan), f"antigravity/conversations/{child}.db")


@unittest.skipUnless(os.name == "posix", "WSL 原生删除器在 Linux 验证")
class SharedFixtureTests(unittest.TestCase):
    """与 Rust 测试读同一份夹具，保证本机与 WSL 两套实现对同一目录给出相同的计划。"""

    def setUp(self):
        helper = HELPER_DIR / "native_delete.py"
        self.helper = {"__name__": "native_delete_fixture_test"}
        exec(compile(helper.read_text(encoding="utf-8"), str(helper), "exec"), self.helper)
        scratch = REPO / "temp"
        scratch.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="native-delete-fixture-", dir=scratch)
        self.addCleanup(self.temp.cleanup)

    @staticmethod
    def sub(text, ids):
        # 不用 str.format：夹具里的 JSON 内容含花括号。
        for key, value in ids.items():
            text = text.replace("{" + key + "}", value)
        return text

    def build(self, root, case, ids):
        import sqlite3
        sub = lambda text: self.sub(text, ids)
        root.mkdir()
        for product, rows in case["summaries"].items():
            (root / product).mkdir(exist_ok=True)
            with contextlib.closing(sqlite3.connect(root / product / "conversation_summaries.db")) as db:
                db.execute("""CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,not_fully_idle INTEGER,
                    status TEXT,step_count INTEGER,app_data_dir TEXT)""")
                for row in rows:
                    db.execute("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?)", (
                        ids[row["id"]], ids[row["parent"]] if row["parent"] else "", row["busy"],
                        row["status"], row["steps"], row["source"]))
                db.commit()
        for item in case["files"]:
            relative, content = (item, "x") if isinstance(item, str) else (item["path"], item["content"])
            path = root / sub(relative)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(sub(content).encode())

    def test_agy_prepare_matches_shared_fixture(self):
        spec = json.loads((FIXTURES / "agy-prepare-cases.json").read_text(encoding="utf-8"))
        ids = spec["ids"]
        sub = lambda text: self.sub(text, ids)
        for case in spec["cases"]:
            with self.subTest(case=case["name"]):
                root = Path(self.temp.name).resolve() / case["name"]
                self.build(root, case, ids)
                extras = [ids[key] for key in case.get("extra", [])]
                expect = case["expect"]
                if expect["ok"]:
                    plan = self.helper["prepare"]("antigravity", root, ids[case["target"]], True, extras)
                    self.assertEqual(plan["ids"], [ids[key] for key in expect["ids"]])
                    self.assertEqual(sorted(plan["files"]), sorted(sub(item) for item in expect["files"]))
                    self.assertEqual(sorted(plan.get("brainTrees", {})), sorted(sub(item) for item in expect["brainTrees"]))
                else:
                    with self.assertRaises(ValueError) as caught:
                        self.helper["prepare"]("antigravity", root, ids[case["target"]], True, extras)
                    self.assertIn(expect["message"], str(caught.exception))

    def test_claude_prepare_matches_shared_fixture(self):
        spec = json.loads((FIXTURES / "claude-prepare-cases.json").read_text(encoding="utf-8"))
        ids = spec["ids"]
        sub = lambda text: self.sub(text, ids)
        for case in spec["cases"]:
            with self.subTest(case=case["name"]):
                root = Path(self.temp.name).resolve() / ("claude-" + case["name"])
                self.build(root, {"summaries": {}, "files": case["files"]}, ids)
                expect = case["expect"]
                if expect["ok"]:
                    plan = self.helper["prepare"]("claude", root, ids[case["target"]])
                    self.assertEqual(plan["ids"], [ids[key] for key in expect["ids"]])
                    self.assertEqual(sorted(plan["files"]), sorted(sub(item) for item in expect["files"]))
                    self.assertEqual(sorted(item["path"] for item in plan["indexes"]),
                                     sorted(sub(item) for item in expect["indexes"]))
                else:
                    with self.assertRaises(ValueError) as caught:
                        self.helper["prepare"]("claude", root, ids[case["target"]])
                    self.assertIn(expect["message"], str(caught.exception))

    def test_agy_delete_handles_readonly_brain_dirs_and_rejects_symlinks_without_following(self):
        import contextlib, sqlite3
        # 使用原生 Linux 临时目录（避免 WSL /mnt/e DrvFS 忽略 POSIX 权限位），真实校验 0o555 只读目录与 O_NOFOLLOW。
        with tempfile.TemporaryDirectory(prefix="agy-ro-test-") as td:
            base = Path(td).resolve()
            root = base / "agy-ro-dir"
            sid = "11111111-1111-4111-8111-111111111111"
            conv_dir = root / "antigravity-cli" / "conversations"
            precompact_dir = root / "antigravity-cli" / "conversations_precompact"
            nested_dir = root / "antigravity-cli" / "brain" / sid / "readonly_sub"
            conv_dir.mkdir(parents=True)
            precompact_dir.mkdir(parents=True)
            nested_dir.mkdir(parents=True)
            with contextlib.closing(sqlite3.connect(root / "antigravity-cli" / "conversation_summaries.db")) as db:
                db.execute(
                    "CREATE TABLE conversation_summaries ("
                    "conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, "
                    "not_fully_idle INTEGER, status TEXT, step_count INTEGER, app_data_dir TEXT)"
                )
                db.execute(
                    "INSERT INTO conversation_summaries VALUES (?, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 'antigravity-cli')",
                    (sid,),
                )
                db.commit()
            with contextlib.closing(sqlite3.connect(conv_dir / f"{sid}.db")) as native:
                native.execute("CREATE TABLE body (message TEXT)")
                native.execute("INSERT INTO body VALUES ('ro-dir-test')")
                native.commit()
            (precompact_dir / f"{sid}.db").write_bytes((conv_dir / f"{sid}.db").read_bytes())
            ro_file = nested_dir / "artifact.md"
            ro_file.write_bytes(b"# ro")
            os.chmod(ro_file, 0o444)
            os.chmod(nested_dir, 0o555)
            try:
                self.assertEqual(os.stat(nested_dir).st_mode & 0o777, 0o555)
                plan = self.helper["prepare"]("antigravity", root, sid)
                progress = {"changed": False}
                self.helper["execute"](root, plan, progress)
                self.assertTrue(self.helper["verify"](root, plan))
                self.assertFalse((root / "antigravity-cli" / "brain" / sid).exists())
                self.assertFalse((precompact_dir / f"{sid}.db").exists())
            finally:
                if nested_dir.exists():
                    os.chmod(nested_dir, 0o755)
                if ro_file.exists():
                    os.chmod(ro_file, 0o644)

            outside = base / "outside-victim"
            outside.mkdir()
            (outside / "keep.txt").write_text("safe", encoding="utf-8")
            os.chmod(outside, 0o555)
            link_dir = base / "link-dir"
            link_dir.symlink_to(outside, target_is_directory=True)
            try:
                with self.assertRaises(ValueError):
                    self.helper["remove_tree_no_follow"](link_dir)
                self.assertEqual(os.stat(outside).st_mode & 0o777, 0o555)
                self.assertTrue((outside / "keep.txt").exists())
            finally:
                os.chmod(outside, 0o755)


if __name__ == "__main__":
    unittest.main()
