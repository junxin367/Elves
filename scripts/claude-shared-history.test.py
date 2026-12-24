"""Claude Agent SDK 历史读取器的回归样例：只读取临时日志和进程登记，不连接或启动 Claude。

用户要求改用 Claude Agent SDK 对接后，旧 daemon 后台任务与终端画面识别的测试随旧代码一并删除；
执行状态、审批、问答和消息回执由 Rust 对端的 stream-json 连接提供，对应测试在 claude_sdk/ 内。"""
import json
import contextlib
import io
import os
from pathlib import Path
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import MagicMock, patch


source = Path(__file__).resolve().parents[1] / "crates/elves-harness/src/claude_shared.py"
namespace = {"__name__": "claude_shared_history_test"}
exec(compile(source.read_text(encoding="utf-8"), str(source), "exec"), namespace)
SdkReader = namespace["SdkReader"]

NativeDiscovery = namespace["NativeDiscovery"]
trust_namespace = {
    "subprocess": namespace["subprocess"],
    "os": namespace["os"],
    "time": namespace["time"],
    "inspect": namespace["trust_inspect"],
    "confirm": namespace["trust_confirm"],
    "config_path": namespace["trust_config_path"],
}


class SharedQueueHistoryTests(unittest.TestCase):


    dialog_text = ("Switch model?\nYour next response will be slower and use more tokens\n"
                   "This conversation is cached for the current model. Switching to Opus 5.5 means "
                   "the full history gets re-read.\n❯ 1. Yes, switch to Opus 5.5\n  2. No, go back\n")

    def waiting_dialog(self):
        native = SdkReader("unused", "test-session")
        native.initialized = True
        native.model = "sonnet"
        native.messages = [{"type": "system", "subtype": "turn_duration", "uuid": "old-done"}]
        native.setting_catalog = [{"value": "opus", "displayName": "Opus 5.5"},
                                  {"value": "sonnet", "displayName": "Sonnet 5.5"}]
        native.actual_settings = {"model": "sonnet"}
        native.job = {"short": "saved-job", "sessionId": "test-session", "state": "done", "tempo": "idle",
                      "sessionStatus": "waiting", "sessionStatusAtMs": 2000, "needs": "dialog open"}
        native.lookup = lambda: native.job
        native.read_messages = lambda: None
        native.context_configuration = lambda: {}
        native.screen.feed(self.dialog_text)
        return native


    def test_native_setting_result_roundtrips_through_history_and_reconnection(self):
        rows = [
            {"type": "assistant", "uuid": "previous", "timestamp": 1000, "message": {"model": "sonnet"}},
            {"type": "user", "uuid": "command", "timestamp": 2000, "entrypoint": "cli", "message": {
                "content": "<command-name>/model</command-name><command-message>model</command-message><command-args>opus</command-args>"}},
            {"type": "user", "uuid": "result", "timestamp": 2000, "entrypoint": "cli", "parentUuid": "command",
             "message": {"content": "<local-command-stdout>Set model to `Opus 5.5` and saved as your default for new sessions</local-command-stdout>"}},
        ]
        native = self.read(rows)
        self.assertEqual(native.settings_projection()["model"], "opus")
        self.assertEqual(native.setting_changes["model"]["state"], "applied")
        resumed = SdkReader("unused", "test-session")
        resumed.restore_settings(native.control_projection())
        self.assertEqual(resumed.settings_projection(), native.settings_projection())
        quote = {**rows[-1], "uuid": "quoted", "promptSource": "typed", "origin": {"kind": "human"}}
        rows.append(quote)
        self.assertEqual(self.read(rows).settings_projection()["model"], "opus")


    def test_goal_statistics_use_only_native_numbers_and_reset_on_replacement(self):
        start = {"type": "attachment", "uuid": "goal", "timestamp": 1000,
                 "attachment": {"type": "goal_status", "condition": "目标", "met": False, "sentinel": True}}
        verdict = {"type": "attachment", "uuid": "verdict", "timestamp": 30000,
                   "attachment": {"type": "goal_status", "condition": "目标", "met": True,
                                  "tokens": 134, "durationMs": 28290, "iterations": 1}}
        native = self.read([start, verdict])
        self.assertEqual((native.goal["tokensUsed"], native.goal["timeUsedSeconds"], native.goal["iterations"]),
                         (134, 28.29, 1))
        native.observe_control_record({**start, "uuid": "replacement"})
        self.assertNotIn("tokensUsed", native.goal)
        native.observe_control_record({**verdict, "attachment": {**verdict["attachment"],
            "tokens": True, "durationMs": -1, "iterations": 9007199254740992}})
        self.assertNotIn("tokensUsed", native.goal)
        self.assertNotIn("timeUsedSeconds", native.goal)
        self.assertNotIn("iterations", native.goal)


    def test_compaction_model_never_uses_current_session_selection(self):
        native = self.native_active()
        native.model = "current-session-model"
        native.observe_control_record({"type": "system", "subtype": "compact_boundary",
            "uuid": "without-model", "timestamp": 3000, "compactMetadata": {"trigger": "manual"}})
        self.assertNotIn("compactionModel", native.compaction_events["without-model"])
        native.observe_control_record({"type": "system", "subtype": "compact_boundary",
            "uuid": "explicit-model", "timestamp": 4000,
            "compactMetadata": {"trigger": "manual", "model": "explicit-compression-model"}})
        self.assertEqual(native.compaction_events["explicit-model"]["compactionModel"], "explicit-compression-model")
        native.observe_control_record({"type": "system", "subtype": "compact_boundary",
            "uuid": "invalid-model", "timestamp": 5000,
            "compactMetadata": {"trigger": "manual", "compactionModel": "bad\nmodel"}})
        self.assertNotIn("compactionModel", native.compaction_events["invalid-model"])

    def test_compaction_model_uses_bound_command_or_native_parent_and_preserves_measured_time(self):
        reader = self.native_active()
        command = {"id":"op", "name":"compact", "state":"pending", "issuedAt":100,
                   "compactionModel":"chosen", "compactionModelSource":"specified"}
        reader.native_commands = [command]
        with patch.object(time, "time", return_value=1), patch.object(time, "monotonic", side_effect=[1.0, 1.125]):
            reader.sdk_compacting(True)
            self.assertEqual(reader.compaction_events["op"]["compactionModelSource"], "specified")
            reader.observe_control_record({"type":"system","uuid":"auto","subtype":"compact_boundary","timestamp":1100,
                                          "compactMetadata":{"trigger":"automatic"}})
            self.assertEqual(command["state"], "running")
            reader.sdk_compacting(False)
            reader.observe_control_record({"type":"system","uuid":"manual","subtype":"compact_boundary","timestamp":3000,
                                          "compactMetadata":{"trigger":"manual","model":"actual"}})
        event = reader.compaction_events["op"]
        self.assertEqual((event["compactionModel"],event["compactionModelSource"]), ("actual","native"))
        self.assertEqual((event["durationMs"],event["compactionDurationSource"],event["recordedAtMs"]), (125,"observed",3000))
        reply = {"type":"assistant","uuid":"parent","timestamp":4000,"message":{"model":"then-model"}}
        boundary = {"type":"system","uuid":"next","subtype":"compact_boundary","timestamp":5000,
                    "parentUuid":"parent","compactMetadata":{"trigger":"auto"}}
        reader.observe_control_record(reply)
        reader.observe_control_record(boundary)
        self.assertEqual(reader.compaction_events["next"]["compactionModelSource"], "inferred")
        self.assertNotIn("durationMs", reader.compaction_events["next"])
        reader.observe_control_record(reply)
        reader.observe_control_record({**boundary, "uuid":"fork", "parentUuid":"other"})
        self.assertNotIn("compactionModel", reader.compaction_events["fork"])
        reader.observe_control_record(reply)
        reader.observe_control_record({"type":"user","uuid":"switch","message":{"content":"<command-name>/model</command-name>"}})
        reader.observe_control_record({**boundary, "uuid":"after-switch"})
        self.assertNotIn("compactionModel", reader.compaction_events["after-switch"])
        reader.compaction_events["resumed"]={"id":"resumed","status":"unknown","source":"automatic","startedAtMs":100}
        reader.compaction_event_id="resumed"
        reader.sdk_compacting(True)
        reader.record_compaction_event("resumed","completed",at=5000)
        self.assertNotIn("durationMs",reader.compaction_events["resumed"])
        self.assertNotIn("compactionModel",reader.compaction_events["resumed"])


    def test_native_goal_records_distinguish_clear_from_evaluated_completion(self):
        def goal(identity, at, met=False, sentinel=True):
            return {"type": "attachment", "uuid": identity, "timestamp": at,
                    "version": "2.1.322", "attachment": {"type": "goal_status",
                    "condition": "完成验收", "met": met, "sentinel": sentinel}}
        native = self.read([goal("start", 1000), goal("clear", 2000, True)])
        self.assertIsNone(native.goal, "clear 的 met=true sentinel 不能显示目标已完成")
        self.assertEqual(native.goal_revision, "clear")
        native = self.read([goal("start", 1000), goal("verdict", 2000, True, False),
                            goal("end", 2001, True)])
        self.assertEqual(native.goal["status"], "completed")
        self.assertEqual(native.goal["nativeId"], "start")
        self.assertTrue(native.native_capabilities["goal"])

    def test_compaction_start_is_a_small_frame_before_polling_or_serializing_history(self):
        reader = SdkReader("unused", "test-session")
        reader.messages = [{"type":"assistant","uuid":"last","message":{"content":"x"*1_700_000}}]
        reader.native_commands = [{"name":"compact","state":"pending","id":"request"}]
        frames = []
        with patch.dict(namespace, {"emit": lambda frame: frames.append(json.dumps(frame))}), \
                patch.object(reader, "poll", side_effect=lambda **_: frames.append("poll")):
            reader.sdk_signal({"compacting": True})
            reader.sdk_signal({"compacting": True})
            reader.sdk_signal({"compacting": False})
        self.assertLess(len(frames[0]), 1024)
        self.assertEqual(frames[1:], ["poll"] * 3)
        start = json.loads(frames[0])
        self.assertEqual((start["type"], start["native_id"], start["event"]["afterUuid"], start["event"]["id"]),
                         ("shared_compaction_started", "test-session", "last", "request"))
        self.assertEqual(reader.compaction_events["request"]["status"], "inProgress", "退出运行不是成功完成")

    def test_compaction_without_success_only_holds_messages_for_a_manual_command(self):
        # 自动压缩没压成时任务照常往下走，不能再挡住引导和排队的消息；手动压缩没有结果时要等用户核对。
        for manual, failure, status, state in ((False, "too_few_groups", "completed", "idle"),
                                               (False, "API Error: 400", "failed", "idle"),
                                               (False, None, "unknown", "idle"),
                                               (True, None, "unknown", "unknown")):
            with self.subTest(manual=manual, failure=failure):
                reader = self.native_active()
                if manual:
                    reader.native_commands = [{"id": "op", "name": "compact", "state": "pending", "issuedAt": 1}]
                with contextlib.redirect_stdout(io.StringIO()):
                    reader.sdk_signal({"compacting": True})
                running = json.loads(json.dumps(reader.control_projection()))
                reader.sdk_signal({"compacting": False})
                if failure:
                    reader.sdk_signal({"compact_failed": failure})
                else:
                    reader.compaction_ended_at -= 6  # 没给结果时等 5 秒才下结论
                reader.expire_compaction()
                self.assertEqual(reader.compaction["state"], state)
                self.assertEqual(reader.compaction_events[reader.compaction_event_id]["status"], status)
                # 压缩途中重启：接回后按同样的规则处理。
                restored = self.native_active()
                restored.context_configuration = lambda: {}
                restored.initialize({"catalog": {}, "native_control": running})
                self.assertEqual(restored.compaction["state"], state)

    def test_native_control_records_preserve_real_quotes_and_clean_command_output(self):
        command = {"type": "user", "uuid": "command", "entrypoint": "cli",
                   "message": {"content": "<command-name>/goal</command-name><command-message>goal</command-message><command-args>完成验收</command-args>"}}
        native = self.read([command, {"type": "user", "uuid": "output", "parentUuid": "command",
                            "turnOrigin": "human", "message": {"content": "<local-command-stdout>Goal set: 完成验收</local-command-stdout>"}},
                            {**command, "uuid": "quote", "origin": {"kind": "human"}, "promptSource": "typed"}])
        self.assertEqual(native.messages[0]["nativeControlCommand"]["value"], "完成验收")
        self.assertTrue(namespace["real_user"](native.messages[0]))
        self.assertFalse(namespace["real_user"](native.messages[1]))
        self.assertNotIn("nativeControlCommand", native.messages[2])
        self.assertTrue(namespace["real_user"](native.messages[2]))

    def test_compaction_boundary_survives_and_only_finishes_a_newer_native_operation(self):
        native = self.read([{"type": "user", "uuid": "u", "message": {"content": "问题"}}])
        native.native_commands = [{"id": "request", "name": "compact", "argument": "",
                                   "state": "pending", "issuedAt": 2000, "baseline": "old"}]
        native.compaction = {"state": "pending", "itemId": "request"}
        old = {"type": "system", "subtype": "compact_boundary", "uuid": "old", "timestamp": 1000}
        native.observe_control_record(old)
        self.assertEqual(native.native_commands[0]["state"], "pending")
        self.assertEqual(native.compaction["state"], "pending", "旧边界不能清掉正在等待的新请求")
        native.observe_control_record({**old, "uuid": "new", "timestamp": 3000})
        self.assertEqual(native.native_commands[0]["state"], "completed")
        self.assertEqual(native.compaction, {"state": "idle", "itemId": "new"})
        reader = self.read([old])
        self.assertEqual(reader.messages[0]["subtype"], "compact_boundary")


    def test_completed_native_job_clears_stale_working_and_permission_states(self):
        native = SdkReader("unused", "test-session")
        native.initialized = True
        native.read_messages = lambda: None
        native.context_configuration = lambda: {}
        native.messages = [{"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "old-tool", "name": "Write", "input": {}}]}}]
        for tempo in ["active", "blocked"]:
            native.lookup = lambda: {"short": "saved-job", "sessionId": "test-session",
                                     "state": "done", "tempo": tempo, "needs": "permission"}
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                native.poll(force=True)
            frame = json.loads(output.getvalue())
            self.assertEqual(frame["native_status"]["tempo"], "idle")
            self.assertEqual(frame["requests"], {})


    def test_large_snapshots_are_spaced_by_their_cost_and_small_ones_are_not(self):
        # 用户要求缩短操作等待：含全部历史的快照越大，相邻两份之间隔得越久；变化不丢，间隔结束后补发最新状态。
        native = SdkReader("unused", "test-session")
        native.initialized = True
        native.read_messages = lambda: None
        native.context_configuration = lambda: {}
        clock = [100.0]
        cost = [0.001]
        emitted = []

        def fake_emit(frame):
            emitted.append(frame["pending"][0]["id"])
            clock[0] += cost[0]

        def change(label):
            native.pending = [{"id": label}]
            native.poll()

        with patch.object(time, "monotonic", lambda: clock[0]), patch.dict(namespace, {"emit": fake_emit}):
            change("small-1")
            change("small-2")
            self.assertEqual(emitted, ["small-1", "small-2"], "小会话每次变化都发出，不限制")
            cost[0] = 0.5
            change("big-1")
            change("big-2")
            self.assertEqual(emitted[-1], "big-1", "间隔内的变化先不发")
            clock[0] += 3.9
            native.poll()
            self.assertEqual(emitted[-1], "big-1", "0.5 秒的快照要隔 4 秒")
            clock[0] += 0.2
            native.poll()
            self.assertEqual(emitted[-1], "big-2", "间隔结束后补发最新状态，变化没有丢")
            count = len(emitted)
            native.poll()
            self.assertEqual(len(emitted), count, "没有新变化不重复发")
            change("big-3")
            native.poll(force=True)
            self.assertEqual(emitted[-1], "big-3", "回执等需要立即可见的发送不受限")
            cost[0] = 100.0
            change("huge")
            clock[0] += 1
            native.poll(force=True)
            native.pending = [{"id": "after-huge"}]
            clock[0] += native.SNAPSHOT_MAX_INTERVAL - 0.1
            native.poll()
            self.assertNotEqual(emitted[-1], "after-huge", "间隔上限之内仍在限制")
            clock[0] += 0.2
            native.poll()
            self.assertEqual(emitted[-1], "after-huge", "间隔最多 5 秒")

    def test_shared_sync_only_resends_the_snapshot_when_something_changed(self):
        # 用户要求缩短发送前的等待：发送前同步只要求读到最新原生记录，没有变化时不重发整份历史
        # （实测 8290 条消息的会话快照约 22 MiB），有变化（含被限频压住的变化）照常立即发出。
        native = SdkReader("unused", "test-session")
        native.initialized = True
        native.read_messages = lambda: None
        native.context_configuration = lambda: {}
        emitted = []
        with patch.dict(namespace, {"emit": lambda frame: emitted.append(frame["pending"])}):
            native.poll()
            self.assertEqual(len(emitted), 1, "首个快照照常发出")
            for _ in range(3):
                self.assertEqual(native.control({"subtype": "shared_sync"}), {})
            self.assertEqual(len(emitted), 1, "没有变化时不重发")
            native.pending = [{"id": "changed"}]
            native.control({"subtype": "shared_sync"})
            self.assertEqual(emitted[-1], [{"id": "changed"}])
            self.assertEqual(len(emitted), 2, "有变化时发出最新状态")
            native.control({"subtype": "shared_sync"})
            self.assertEqual(len(emitted), 2, "发出之后再同步又不重复")
            native.poll(force=True)
            self.assertEqual(len(emitted), 3, "回执、命令结果等其他强制发出的语义不变")

    def test_history_replacement_with_same_length_reloads_native_records(self):
        native = self.read([{"type": "user", "uuid": "user-one", "message": {"content": "first"}}])
        original_size = native.log_path.stat().st_size
        replacement = native.log_path.with_suffix(".replacement")
        replacement.write_text(json.dumps(
            {"type": "user", "uuid": "user-two", "message": {"content": "other"}}) + "\n", encoding="utf-8")
        self.assertEqual(replacement.stat().st_size, original_size)
        replacement.replace(native.log_path)
        native.read_messages()
        self.assertEqual([row["uuid"] for row in native.messages], ["user-two"])
        with native.log_path.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({"type": "assistant", "uuid": "reply",
                                      "message": {"content": [{"type": "text", "text": "new"}]}}) + "\n")
        native.read_messages()
        self.assertEqual([row["uuid"] for row in native.messages], ["user-two", "reply"])
        native.read_messages()
        self.assertEqual(len(native.messages), 2)

    def test_invalid_metadata_does_not_prevent_later_history_from_loading(self):
        native = self.read([
            None, ["auxiliary"], {"type": "user", "uuid": "diagnostic", "message": None},
            {"type": "user", "uuid": "valid", "timestamp": "invalid-time", "message": {"content": "问题"}},
            {"type": "assistant", "uuid": "answer", "timestamp": 1794416642798,
             "message": {"content": [{"type": "text", "text": "回复"}]}},
        ])
        self.assertEqual([row["uuid"] for row in native.messages], ["valid", "answer"])
        self.assertEqual(native.messages[0]["timestampMs"], 0)
        self.assertEqual(native.messages[1]["timestampMs"], 1794416642798)

    def native_active(self):
        native = SdkReader("unused", "test-session")
        native.messages = [{"type": "user", "uuid": "active-user", "message": {"content": "正在处理"}}]
        native.read_messages = lambda: None
        native.poll = lambda **kwargs: None
        native.lookup = lambda: {"short": "saved-job", "sessionId": "test-session",
                                 "tempo": "active"}
        return native


    # 真实 CLI 2.1.325（本地模拟 API + 并行 MCP / 读取 / 搜索）的工具分组行；末尾展开提示可有可无。
    # 过去式来自 CLI 源码，尚未在真实画面观察到。
    TOOL_GROUP_LINES = (
        "Calling playwright 3 times…",
        "Calling fake 3 times… (ctrl+o to expand)",
        "Reading 2 files… (ctrl+o to expand)",
        "Searching for 1 pattern, reading 2 files, calling fake, other 3 times… (ctrl+o to expand)",
        "Called fake 3 times (ctrl+o to expand)",
        "Searched for 1 pattern, read 2 files, called fake, other 3 times",
        "Listing 2 directories…",
    )


    def test_native_skill_wrapper_confirms_the_original_slash_input_once(self):
        text = ("<command-message>simplify</command-message>\n"
                "<command-name>/simplify</command-name>\n<command-args>probe</command-args>")
        user = {"type": "user", "uuid": "skill-user", "entrypoint": "sdk-cli", "promptId": "skill-prompt",
                "message": {"content": text}}
        native = self.read([user], pending_text="/simplify probe")
        self.assertEqual(native.messages[0]["message"]["content"], "/simplify probe")
        self.assertEqual(native.clients, {"skill-user": "web-client"})
        self.assertEqual(native.pending, [])
        native.read_messages()
        self.assertEqual(native.messages[0]["message"]["content"], "/simplify probe")
        spaced = self.read([user], pending_text="/simplify   probe")
        self.assertEqual(spaced.messages[0]["message"]["content"], "/simplify probe")
        self.assertEqual(spaced.clients, {"skill-user": "web-client"})
        self.assertEqual(spaced.pending, [])
        companion = {"type": "user", "uuid": "skill-body", "parentUuid": "skill-user",
                     "promptId": "skill-prompt", "isMeta": True, "turnCompanion": True,
                     "message": {"content": [{"type": "text", "text": "Native skill body"}]}}
        reopened = self.read([user, companion])
        self.assertEqual(reopened.messages[0]["message"]["content"], "/simplify probe",
                         "重读原生日志也按同一展开关系恢复显示，不依赖网页临时缓存")
        self.assertFalse(namespace["real_user"](reopened.messages[1]))

    def test_native_skill_wrapper_does_not_rewrite_literal_quotes_or_unrelated_companions(self):
        text = ("<command-message>simplify</command-message>\n"
                "<command-name>/simplify</command-name>\n<command-args>probe</command-args>")
        user = {"type": "user", "uuid": "quoted-user", "entrypoint": "sdk-cli", "promptId": "quote-prompt",
                "message": {"content": text}}
        quote = self.read([user], pending_text=text)
        self.assertEqual(quote.messages[0]["message"]["content"], text)
        self.assertEqual(quote.clients, {"quoted-user": "web-client"})
        self.assertIsNone(quote.messages[0].get("nativeSkillCommand"))
        unrelated = {"type": "user", "uuid": "other-body", "parentUuid": "other-user",
                     "promptId": "quote-prompt", "isMeta": True, "turnCompanion": True,
                     "message": {"content": "Unrelated metadata"}}
        native = self.read([user, unrelated])
        self.assertEqual(native.messages[0]["message"]["content"], text)
        self.assertEqual(native.clients, {})


    def test_preview_basis_changes_for_real_text_not_tool_metadata_or_synthetic_placeholders(self):
        native = self.native_active()
        basis = native.preview_context()[1]
        native.messages.append({"type": "assistant", "uuid": "tool-row", "message": {
            "id": "tool-call", "content": [{"type": "tool_use", "id": "tool", "name": "Read", "input": {}}]}})
        self.assertEqual(native.preview_context()[1], basis)
        native.messages.append({"type": "assistant", "uuid": "placeholder", "isApiErrorMessage": False,
                                "message": {"id": "placeholder", "model": "<synthetic>",
                                            "content": [{"type": "text", "text": "No response requested."}]}})
        self.assertEqual(native.preview_context()[1], basis)
        native.messages.append({"type": "assistant", "uuid": "real-text", "message": {
            "id": "real-text", "model": "real-model",
            "content": [{"type": "text", "text": "No response requested."}]}})
        self.assertNotEqual(native.preview_context()[1], basis, "真实正文不能按同名文本隐藏")


    def read(self, rows, after=0, job_id="", pending_text="待接收消息"):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        log = Path(folder.name) / "native.jsonl"
        log.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows),
                       encoding="utf-8")
        native = SdkReader("unused", "test-session")
        native.log_path = log
        native.pending = [{"clientUserMessageId": "web-client", "_nativeText": pending_text,
                           "_after": after}]
        native.read_messages()
        return native

    def test_parallel_tool_results_stay_on_the_current_branch(self):
        # 2.1.323 实测：并行 TaskCreate 的两条结果分别挂在各自的 tool_use 行下，只有后一条在当前链上。
        def use(uuid, parent, tool):
            return {"type": "assistant", "uuid": uuid, "parentUuid": parent,
                    "message": {"content": [{"type": "tool_use", "id": tool, "name": "TaskCreate", "input": {}}]}}

        def result(uuid, parent, tool):
            return {"type": "user", "uuid": uuid, "parentUuid": parent,
                    "message": {"content": [{"type": "tool_result", "tool_use_id": tool, "content": "ok"}]}}

        native = self.read([
            {"type": "user", "uuid": "u0", "message": {"content": "创建任务"}},
            use("a1", "u0", "t1"), use("a2", "a1", "t2"),
            result("r1", "a1", "t1"), result("r2", "a2", "t2"),
            {"type": "assistant", "uuid": "a3", "parentUuid": "r2", "message": {"content": [{"type": "text", "text": "完成"}]}},
            # 被回退的旧分支：同样挂在当前链上的提示之后，但答复的调用不在当前分支。
            use("old-a", "u0", "t-old"), result("old-r", "old-a", "t-old"),
            {"type": "user", "uuid": "u1", "parentUuid": "a3", "message": {"content": "继续"}},
        ], pending_text="无关")
        self.assertEqual([row["uuid"] for row in native.messages], ["u0", "a1", "a2", "r1", "r2", "a3", "u1"])

    def test_main_reply_end_preserves_its_real_input_through_filtered_rows_and_replay(self):
        def final(uuid, parent, reason="end_turn"):
            return {"type": "assistant", "uuid": uuid, "parentUuid": parent,
                    "message": {"id": uuid, "model": "real", "stop_reason": reason,
                                "content": [{"type": "text", "text": "完成"}]}}

        def compaction(trigger, previous):
            return [{"type": "system", "subtype": "compact_boundary", "uuid": trigger, "parentUuid": None,
                     "logicalParentUuid": previous, "compactMetadata": {"trigger": trigger}},
                    {"type": "user", "uuid": f"{trigger}-summary", "parentUuid": trigger, "isCompactSummary": True,
                     "message": {"content": "内部摘要"}}]

        user = {"type": "user", "uuid": "u", "message": {"content": "问题"}}
        rows = [user, {"type": "attachment", "uuid": "hidden", "parentUuid": "u",
                       "attachment": {"type": "deferred_tools_delta"}}, final("a", "hidden"),
                {**user, "uuid": "other", "parentUuid": "a"}, final("b", "other", "stop_sequence"),
                # 执行中先引导一条，又在执行到一半时自动压缩：之后的回复记在引导名下。
                {**user, "uuid": "long", "parentUuid": "b"},
                {"type": "attachment", "uuid": "steer", "parentUuid": "long",
                 "attachment": {"type": "queued_command", "commandMode": "prompt", "hostsOwnTurn": True, "prompt": "引导"}},
                *compaction("auto", "steer"), final("c", "auto-summary"),
                # 手动压缩之后没有新输入，这时的回复不能算到之前的输入上。
                *compaction("manual", "c"), final("d", "manual-summary"),
                final("unlinked", "missing"), {**final("side", "u"), "isSidechain": True}]
        reader = self.read(rows)
        for native in (reader, self.read(rows)):
            projected = {row["uuid"]: row for row in native.messages}
            self.assertEqual(projected["a"]["nativeReplyTo"], "u")
            self.assertEqual(projected["b"]["nativeReplyTo"], "other")
            self.assertEqual(projected["b"]["message"]["stop_reason"], "stop_sequence")
            self.assertEqual(projected["c"]["nativeReplyTo"], "steer")
            self.assertNotIn("nativeReplyTo", projected["d"])
            self.assertNotIn("nativeReplyTo", projected["unlinked"])
            self.assertNotIn("side", projected)
        # 文件被替换后不能沿用旧分支的归属；相同 UUID 的父节点在新文件中缺失。
        reader.log_path.write_text(json.dumps(final("a", "hidden")) + "\n", encoding="utf-8")
        reader.read_messages()
        self.assertNotIn("nativeReplyTo", reader.messages[0])

    def test_tool_results_forward_only_render_metadata_for_their_single_call(self):
        patch_rows = [{"oldStart": 1, "oldLines": 1, "newStart": 1, "newLines": 1, "lines": ["-旧", "+新"]}]
        native = self.read([
            {"type": "user", "uuid": "u", "message": {"content": "改文件"}},
            {"type": "assistant", "uuid": "a", "parentUuid": "u", "message": {"id": "m", "content": [
                {"type": "tool_use", "id": "e1", "name": "Edit", "input": {"file_path": "/w/a"}},
                {"type": "tool_use", "id": "b1", "name": "Bash",
                 "input": {"command": "sleep 9", "run_in_background": True}}]}},
            {"type": "user", "uuid": "r1", "parentUuid": "a", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "e1", "content": "ok"}]},
             "toolUseResult": {"filePath": "/w/a", "oldString": "旧", "newString": "新",
                               "originalFile": "旧\n" * 1000, "structuredPatch": patch_rows, "userModified": False}},
            {"type": "user", "uuid": "r2", "parentUuid": "r1", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "b1", "content": "running"}]},
             "toolUseResult": {"stdout": "x" * 1000, "stderr": "", "interrupted": False, "backgroundTaskId": "bg1"}},
            {"type": "user", "uuid": "r3", "parentUuid": "r2", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": "a"},
                {"type": "tool_result", "tool_use_id": "t2", "content": "b"}]},
             "toolUseResult": {"backgroundTaskId": "ambiguous"}},
        ])
        rows = {row["uuid"]: row for row in native.messages}
        self.assertEqual(rows["r1"]["nativeToolResult"], {"toolUseId": "e1", "filePath": "/w/a",
                                                          "fileChange": "update", "structuredPatch": patch_rows})
        self.assertEqual(rows["r2"]["nativeToolResult"], {"toolUseId": "b1", "backgroundTaskId": "bg1"})
        self.assertNotIn("nativeToolResult", rows["r3"], "多个结果共用元数据时归属不明，不能转发")
        self.assertFalse(any("toolUseResult" in row for row in native.messages), "原始 originalFile/stdout 不随历史下发")
        tool_result = namespace["native_tool_result"]
        single = {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "w"}]}}
        oversized = [{"oldStart": 0, "oldLines": 0, "newStart": 1, "newLines": 1,
                      "lines": ["+" + "x" * namespace["NATIVE_PATCH_LIMIT"]]}]
        self.assertEqual(tool_result({**single, "toolUseResult": {"filePath": "/w/b", "type": "update",
                                                                   "structuredPatch": oversized}}),
                         {"toolUseId": "w", "filePath": "/w/b", "fileChange": "update"})
        self.assertEqual(tool_result({**single, "toolUseResult": {"task": {"id": 7, "subject": "任务"}}}),
                         {"toolUseId": "w", "createdTaskId": "7"})
        self.assertEqual(tool_result({**single, "toolUseResult": {"success": False, "taskId": "1"}}),
                         {"toolUseId": "w", "success": False})
        self.assertIsNone(tool_result({**single, "toolUseResult": {"structuredPatch": [{"oldStart": True}],
                                                                    "filePath": 3}}))

    def test_question_answers_forward_reply_text_and_only_own_upload_images(self):
        # 2026-11-15 实测：提问等待时从网页输入框发出的文字和截图被原生记为 AskUserQuestion 第一题的回答，
        # 网页须在正文看到这段回复；截图只认本用户上传目录内的直接文件，其余“@”行按原文保留。
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        uploads = root / "remote-attachments" / "web-client"
        other = root / "remote-attachments" / "other-client"
        uploads.mkdir(parents=True)
        other.mkdir()
        (uploads / "0.jpg").write_bytes(b"\xff\xd8\xff")
        (other / "0.png").write_bytes(b"other")
        outside = root / "secret.png"
        outside.write_bytes(b"secret")
        (uploads / "1.png").symlink_to(outside)
        questions = [{"question": "需求 b 怎么做？", "header": "需求 b", "options": [{"label": "完整分层"}]},
                     {"question": "需求 a 现在提交吗？", "header": "需求 a", "options": [{"label": "现在提交"}]},
                     {"question": "保留测试吗？", "header": "测试", "options": [{"label": "保留"}]}]
        kept = [f"@{uploads / '1.png'}", f"@{other / '0.png'}", f"@{outside}"]
        answer = "\n".join(["按截图处理", f"@{uploads / '0.jpg'}", *kept, f"@{uploads / '0.jpg'}"])
        rows = [
            {"type": "user", "uuid": "u", "message": {"content": "开始"}},
            {"type": "assistant", "uuid": "a", "parentUuid": "u", "message": {"id": "m", "content": [
                {"type": "tool_use", "id": "q1", "name": "AskUserQuestion", "input": {"questions": questions}}]}},
            {"type": "user", "uuid": "r", "parentUuid": "a", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "q1", "content": "The user answered: ..."}]},
             "toolUseResult": {"questions": questions, "answers": {questions[0]["question"]: answer,
                                                                    questions[2]["question"]: "保留"}}},
        ]
        log = root / "native.jsonl"
        log.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")
        native = SdkReader("unused", "test-session")
        native.root, native.log_path = root, log
        native.read_messages()
        result = next(row for row in native.messages if row["uuid"] == "r")["nativeToolResult"]
        jpeg = "data:image/jpeg;base64," + namespace["base64"].b64encode(b"\xff\xd8\xff").decode()
        self.assertEqual(result, {"toolUseId": "q1", "questionAnswers": [
            {"question": questions[0]["question"], "answer": "\n".join(["按截图处理", *kept]),
             "images": [{"url": jpeg}]},
            {"question": questions[1]["question"], "answer": None, "images": []},
            {"question": questions[2]["question"], "answer": "保留", "images": []}]})
        # 子代理只读视图没有配置目录：不读取任何图片，回答原文完整保留。
        bare = namespace["native_tool_result"](rows[2])["questionAnswers"][0]
        self.assertEqual((bare["answer"], bare["images"]), (answer, []))
        self.assertIsNone(namespace["native_tool_result"]({**rows[2], "toolUseResult": {"questions": "坏数据",
                                                                                        "answers": {}}}))

    def test_task_notifications_start_auto_turns_and_are_never_user_messages(self):
        origin = {"kind": "task-notification", "producer": "session-task"}
        monitor = {"type": "user", "uuid": "n1", "parentUuid": "d1", "origin": origin, "message": {"content": (
            "<task-notification>\n<task-id>bzb25w5se</task-id>\n<summary>Monitor event: \"等待测试\"</summary>\n"
            "<event>EXIT=0 &amp; 完成</event>\n</task-notification>")}}
        command = {"type": "user", "uuid": "n2", "parentUuid": "d2", "origin": origin, "message": {"content": [
            {"type": "text", "text": "<task-notification><task-id>bg1</task-id><tool-use-id>toolu_1</tool-use-id>"
                                     "<status>completed</status><summary>Background command \"make\" completed "
                                     "(exit code 0)</summary></task-notification>"}]}}
        quoted = {"type": "user", "uuid": "q", "message": {"content": monitor["message"]["content"]}}
        parse, real_user = namespace["native_task_notification"], namespace["real_user"]
        self.assertEqual(parse(monitor), {"taskId": "bzb25w5se", "summary": "Monitor event: \"等待测试\"",
                                          "event": "EXIT=0 & 完成"})
        self.assertEqual(parse(command), {"taskId": "bg1", "summary": "Background command \"make\" completed (exit code 0)",
                                          "status": "completed", "toolUseId": "toolu_1"})
        raw = "  Exit code 2\r\n" + "原始错误 " * 150 + "\t"
        failure = {**command, "shouldQuery": False, "message": {"content":
            "<task-notification><task-id>bg1</task-id><status>failed</status><summary>"
            + raw + "</summary></task-notification>"}}
        self.assertEqual(parse(failure)["summary"], raw)
        self.assertTrue(parse(failure)["statusOnly"])
        self.assertIsNone(parse(quoted), "用户引用相同 XML 仍是普通正文")
        self.assertFalse(real_user(monitor), "没有状态的监控事件也不能当作可编辑的用户消息")
        self.assertTrue(real_user(quoted))
        finished = namespace["native_turn_finished"]
        done = [{"type": "user", "uuid": "u", "message": {"content": "跑测试"}},
                {"type": "system", "uuid": "d1", "subtype": "turn_duration"}]
        self.assertTrue(finished(done))
        self.assertFalse(finished(done + [monitor]), "通知开启的新一轮尚未结束")

        native = self.read([*done, monitor], pending_text="不相关")
        row = native.messages[-1]
        self.assertEqual(row["nativeTaskNotification"]["taskId"], "bzb25w5se")
        self.assertFalse(row["nativeEditable"])
        self.assertIsNone(native.preview_context(), "自动续跑轮次无法在终端定位回复区，不做实时预览")
        self.assertEqual(native.clients, {}, "通知不能确认网页待发送消息")

    def test_scheduled_task_prompt_is_an_auto_turn_not_a_user_message(self):
        # 2.1.323 实测：system/scheduled_task_fire 之后紧跟以它为父节点、没有 origin 的 user 提示。
        native = self.read([
            {"type": "user", "uuid": "u0", "message": {"content": "创建定时任务"}},
            {"type": "assistant", "uuid": "a0", "parentUuid": "u0", "message": {"content": [{"type": "text", "text": "已创建"}]}},
            {"type": "system", "uuid": "d0", "parentUuid": "a0", "subtype": "turn_duration"},
            {"type": "system", "uuid": "f1", "parentUuid": "d0", "subtype": "scheduled_task_fire",
             "content": "Running scheduled task (Nov 14 12:27am)"},
            {"type": "user", "uuid": "p1", "parentUuid": "f1", "message": {"content": "只回复“定时触发成功”。"}},
            {"type": "assistant", "uuid": "a1", "parentUuid": "p1", "message": {"content": [{"type": "text", "text": "定时触发成功"}]}},
            {"type": "user", "uuid": "p2", "parentUuid": "a1", "message": {"content": "只回复“定时触发成功”。"}},
        ], pending_text="无关")
        rows = {row["uuid"]: row for row in native.messages}
        self.assertEqual(rows["p1"]["nativeTaskNotification"], {"taskId": "scheduled", "kind": "schedule",
                                                                "summary": "只回复“定时触发成功”。",
                                                                "event": "Running scheduled task (Nov 14 12:27am)"})
        self.assertFalse(rows["p1"]["nativeEditable"], "定时任务提示不能作为可编辑的用户消息")
        self.assertNotIn("nativeTaskNotification", rows["p2"], "用户手动输入相同文字仍是用户消息")
        self.assertTrue(rows["p2"]["nativeEditable"])

    def test_local_commands_and_system_notices_become_events_not_user_messages(self):
        command_text = ("<command-name>/resume</command-name>\n            <command-message>resume</command-message>\n"
                        "            <command-args></command-args>")
        rows = [
            {"type": "user", "uuid": "d", "message": {"content": "开始"}},
            {"type": "user", "uuid": "c0", "parentUuid": "d", "isMeta": True, "entrypoint": "cli", "promptId": "p1",
             "message": {"content": "<local-command-caveat>Caveat: run directly</local-command-caveat>"}},
            {"type": "user", "uuid": "c1", "parentUuid": "c0", "entrypoint": "cli", "promptId": "p1",
             "message": {"content": command_text}},
            {"type": "user", "uuid": "c2", "parentUuid": "c1", "entrypoint": "cli", "promptId": "p1",
             "message": {"content": "<local-command-stdout>\x1b[2m已在后台运行\x1b[22m</local-command-stdout>"}},
            {"type": "user", "uuid": "q", "parentUuid": "c2", "entrypoint": "cli", "promptId": "p2",
             "message": {"content": command_text}},
            {"type": "system", "uuid": "s1", "parentUuid": "q", "subtype": "local_command", "level": "info",
             "content": "<command-name>/skills</command-name>\n<command-message>skills</command-message>\n"
                        "<command-args></command-args>"},
            {"type": "system", "uuid": "s2", "parentUuid": "s1", "subtype": "local_command", "level": "info",
             "content": "<local-command-stdout>No changes</local-command-stdout>",
             "commandRun": {"command": "skills", "args": ""}},
            {"type": "system", "uuid": "s3", "parentUuid": "s2", "subtype": "local_command",
             "content": "<command-name>/model</command-name>\n<command-message>model</command-message>\n"
                        "<command-args>opus</command-args>"},
            {"type": "system", "uuid": "s4", "parentUuid": "s3", "subtype": "away_summary",
             "content": "正在修复渲染。 (disable recaps in /config)"},
            {"type": "system", "uuid": "s5", "parentUuid": "s4", "subtype": "stop_hook_summary", "hookErrors": [],
             "preventedContinuation": False, "stopReason": ""},
            {"type": "system", "uuid": "s6", "parentUuid": "s5", "subtype": "stop_hook_summary",
             "hookErrors": ["exit 2"], "preventedContinuation": True, "stopReason": "测试未通过"},
        ]
        native = self.read(rows, pending_text="无关")
        rows = {row["uuid"]: row for row in native.messages}
        self.assertEqual(rows["c1"]["nativeLocalCommand"], {"name": "/resume", "args": ""})
        self.assertFalse(rows["c1"]["nativeEditable"], "终端本地命令不能作为可编辑的用户消息")
        self.assertEqual(rows["c2"]["nativeLocalOutput"], {"commandId": "c1", "stream": "stdout", "text": "已在后台运行"})
        self.assertFalse(rows["c2"]["nativeEditable"])
        self.assertNotIn("nativeLocalCommand", rows["q"], "没有原生 caveat 的同样标签按用户正文处理")
        self.assertTrue(rows["q"]["nativeEditable"])
        self.assertEqual(rows["s1"]["nativeLocalCommand"]["name"], "/skills")
        self.assertEqual(rows["s2"]["nativeLocalOutput"]["text"], "No changes")
        # system/local_command 不是用户行的设置记录，保留命令事件但不允许作为用户消息编辑。
        self.assertEqual(rows["s3"]["nativeLocalCommand"], {"name": "/model", "args": "opus"})
        self.assertNotIn("nativeSettingCommand", rows["s3"])
        self.assertFalse(rows["s3"]["nativeEditable"])
        self.assertEqual(rows["s4"]["nativeSystemNotice"], {"kind": "awaySummary", "text": "正在修复渲染。"})
        self.assertNotIn("s5", rows, "无输出、未阻止的 Stop Hook 汇总不展示")
        self.assertEqual(rows["s6"]["nativeSystemNotice"],
                         {"kind": "stopHook", "prevented": True, "reason": "测试未通过", "errors": ["exit 2"]})


    def test_sdk_local_commands_are_hidden_or_events_but_typed_lookalikes_survive(self):
        # 用户反馈：经 SDK 执行的 /model、/compact 记录（entrypoint=sdk-cli，2.1.330 实测）直接显示成带标签的用户气泡。
        # 这类记录由 CLI 自己写入，没有网页提示才有的 promptSource / turnOrigin / permissionMode。
        caveat = "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>"
        model = ("<command-name>/model</command-name>\n<command-message>model</command-message>\n"
                 "<command-args>haiku</command-args>")
        compact = ("<command-name>/compact</command-name>\n<command-message>compact</command-message>\n"
                   "<command-args></command-args>")
        context = ("<command-name>/context</command-name>\n<command-message>context</command-message>\n"
                   "<command-args></command-args>")
        typed = {"entrypoint": "sdk-cli", "promptSource": "sdk", "turnOrigin": "sdk", "permissionMode": "default"}

        def record(uuid, parent, content, **extra):
            return {"type": "user", "uuid": uuid, "parentUuid": parent, "entrypoint": "sdk-cli",
                    "promptId": "prompt-" + uuid[0], "message": {"role": "user", "content": content}, **extra}

        rows = [
            {"type": "user", "uuid": "u0", "message": {"content": "开始"}, **typed},
            record("m0", "u0", caveat, isMeta=True), record("m1", "m0", model),
            record("m2", "m1", "<local-command-stdout>Set model to `haiku (claude-haiku-5-5)`</local-command-stdout>"),
            record("c0", "m2", caveat, isMeta=True), record("c1", "c0", compact, turnAttributionKey="c1"),
            record("c2", "c1", "<local-command-stdout>Compacted </local-command-stdout>"),
            record("x0", "c2", caveat, isMeta=True), record("x1", "x0", context, turnAttributionKey="x1"),
            # 2.1.330 实测：/context 等命令的输出行是 system/local_command，不是 user 行。
            {"type": "system", "uuid": "x2", "parentUuid": "x1", "subtype": "local_command", "entrypoint": "sdk-cli",
             "content": "<local-command-stdout>## Context Usage\n**Model:** haiku\n</local-command-stdout>"},
            # 用户在网页里手写或引用同样的标签：带 SDK 提示属性，必须保留为用户消息。
            {"type": "user", "uuid": "quote", "parentUuid": "x2", "message": {"content": model}, **typed},
        ]
        native = self.read(rows, pending_text=model)
        by_id = {row["uuid"]: row for row in native.messages}
        real_user = namespace["real_user"]
        # /model：命令行和输出行都是控制记录，不是用户消息；模型变更由后续请求的实际模型生成提示行。
        self.assertEqual(by_id["m1"]["nativeSettingCommand"], {"name": "model", "value": "haiku"})
        self.assertEqual(by_id["m2"]["nativeSettingOutput"]["commandId"], "m1")
        self.assertFalse(by_id["m1"]["nativeEditable"] or by_id["m2"]["nativeEditable"])
        # /compact：命令行和输出行都不显示，压缩状态行来自 compact_boundary。
        self.assertEqual(by_id["c1"]["nativeControlCommand"], {"name": "compact", "value": ""})
        self.assertEqual(by_id["c2"]["nativeControlOutput"], {"name": "compact", "value": ""})
        self.assertFalse(by_id["c1"]["nativeEditable"] or by_id["c2"]["nativeEditable"])
        # 其他本地命令：事件行（标记为经 SDK 执行），输出并入同一事件。
        self.assertEqual(by_id["x1"]["nativeLocalCommand"], {"name": "/context", "args": "", "via": "sdk"})
        self.assertEqual(by_id["x2"]["nativeLocalOutput"],
                         {"commandId": "x1", "stream": "stdout", "text": "## Context Usage\n**Model:** haiku"})
        self.assertFalse(by_id["x1"]["nativeEditable"])
        # caveat 元数据不是用户消息。
        for identity in ("m0", "c0", "x0"):
            self.assertFalse(by_id[identity]["nativeEditable"], identity)
        # 手写或引用同样标签的用户消息保持原样，并确认网页待发送消息。
        for key in ("nativeSettingCommand", "nativeControlCommand", "nativeLocalCommand"):
            self.assertNotIn(key, by_id["quote"])
        self.assertTrue(by_id["quote"]["nativeEditable"])
        self.assertEqual(native.clients, {"quote": "web-client"})
        # 会话列表标题等只读原始行的位置没有父链：命令行/输出行同样不算用户消息，用户提示仍算。
        self.assertFalse(real_user(rows[2]))
        self.assertFalse(real_user(rows[3]))
        self.assertFalse(real_user(rows[5]))
        self.assertFalse(real_user(rows[6]))
        self.assertTrue(real_user(rows[-1]))
        # 终端（cli）记录的核对规则不变：没有 caveat 的同样标签仍按用户正文处理（见另一个用例）。
        lone = self.read([record("q1", None, context)], pending_text="无关")
        self.assertEqual(lone.messages[0]["nativeLocalCommand"]["via"], "sdk")

    def test_sdk_custom_commands_show_the_typed_command_and_system_form_outputs_stay_hidden(self):
        # 2.1.330 实测（SDK）：自定义命令/技能的命令行沿用发送帧的 UUID，带 turnOrigin=sdk；展开后的提示是
        # isMeta + turnCompanion 的伴随记录。手打 /model、/effort、/compact 的输出（含失败提示）写成
        # system/local_command，没有 promptId；这类记录和终端旧格式一样不单独展示，也不能露出标签原文。
        hello = ("<command-message>hello</command-message>\n<command-name>/hello</command-name>\n"
                 "<command-args>world</command-args>")
        effort = ("<command-name>/effort</command-name>\n<command-message>effort</command-message>\n"
                  "<command-args>bogus</command-args>")
        rows = [
            {"type": "user", "uuid": "k1", "parentUuid": None, "entrypoint": "sdk-cli", "promptId": "pk",
             "turnOrigin": "sdk", "turnAttributionKey": "k1", "message": {"role": "user", "content": hello}},
            {"type": "user", "uuid": "k2", "parentUuid": "k1", "entrypoint": "sdk-cli", "promptId": "pk",
             "isMeta": True, "turnCompanion": True,
             "message": {"role": "user", "content": "Reply with exactly: HELLO-FROM-COMMAND world"}},
            {"type": "assistant", "uuid": "k3", "parentUuid": "k2", "message": {"content": [{"type": "text", "text": "HELLO-FROM-COMMAND world"}]}},
            {"type": "user", "uuid": "e0", "parentUuid": "k3", "entrypoint": "sdk-cli", "promptId": "pe", "isMeta": True,
             "message": {"role": "user", "content": "<local-command-caveat>Caveat: run directly</local-command-caveat>"}},
            {"type": "user", "uuid": "e1", "parentUuid": "e0", "entrypoint": "sdk-cli", "promptId": "pe",
             "turnAttributionKey": "e1", "message": {"role": "user", "content": effort}},
            {"type": "system", "uuid": "e2", "parentUuid": "e1", "subtype": "local_command", "level": "info",
             "entrypoint": "sdk-cli", "content": "<local-command-stdout>Unknown option: bogus. Options: low, medium, high</local-command-stdout>"},
            # 用户在网页里手写同样的标签：SDK 提示带 promptSource 等属性，且没有伴随记录，保持原文。
            {"type": "user", "uuid": "q1", "parentUuid": "e2", "entrypoint": "sdk-cli", "promptId": "pq",
             "promptSource": "sdk", "turnOrigin": "sdk", "permissionMode": "default",
             "message": {"role": "user", "content": hello}},
        ]
        native = self.read(rows, pending_text="无关")
        by_id = {row["uuid"]: row for row in native.messages}
        self.assertEqual(by_id["k1"]["message"]["content"], "/hello world", "自定义命令显示为用户输入的命令，不显示标签")
        self.assertEqual(by_id["k1"]["nativeSkillCommand"], {"name": "hello", "accepted": True})
        self.assertTrue(by_id["k2"]["isMeta"], "展开后的提示是伴随记录，保持隐藏属性")
        self.assertEqual(by_id["e1"]["nativeSettingCommand"], {"name": "effort", "value": "bogus"})
        self.assertFalse(by_id["e1"]["nativeEditable"])
        self.assertNotIn("e2", by_id, "没有归属到事件行的 system 输出不进入历史")
        self.assertEqual(by_id["q1"]["message"]["content"], hello, "用户手写的同样标签保持原文")
        self.assertFalse(by_id["q1"].get("nativeSkillCommand", {}).get("accepted"))
        self.assertTrue(by_id["q1"]["nativeEditable"])
        self.assertNotIn("effort", native.setting_changes, "只有命令行、没有可核对的回显时，不改变设置状态")

    def test_web_typed_local_command_is_confirmed_by_the_native_command_record(self):
        # 2.1.330 实测：网页写入的斜杠命令（/context、/model、/effort、/compact、/goal、自定义命令），
        # 原生命令行沿用发送帧的 UUID。命令行虽不再算用户消息，仍须按 UUID 确认待确认意图，不能残留。
        sent = "6f1d9a55-0f4e-4d52-8a54-3f8f0b8c0001"
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        log = Path(folder.name) / "native.jsonl"
        rows = [
            {"type": "user", "uuid": "c0", "parentUuid": None, "entrypoint": "sdk-cli", "promptId": "p1", "isMeta": True,
             "message": {"role": "user", "content": "<local-command-caveat>Caveat: run directly</local-command-caveat>"}},
            {"type": "user", "uuid": sent, "parentUuid": "c0", "entrypoint": "sdk-cli", "promptId": "p1",
             "turnAttributionKey": sent, "message": {"role": "user", "content": (
                 "<command-name>/context</command-name>\n<command-message>context</command-message>\n"
                 "<command-args></command-args>")}},
            {"type": "system", "uuid": "c2", "parentUuid": sent, "subtype": "local_command", "entrypoint": "sdk-cli",
             "content": "<local-command-stdout>## Context Usage</local-command-stdout>"},
        ]
        log.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        native = SdkReader("unused", "test-session")
        native.log_path = log
        native.pending = [{"id": "web-client", "clientUserMessageId": "web-client", "text": "/context",
                           "content": [{"type": "text", "text": "/context"}], "_nativeText": "/context",
                           "_nativeUuid": sent, "_after": 0, "_afterOffset": 0, "deliveryConfirmed": True}]
        native.read_messages()
        self.assertEqual(native.pending, [])
        self.assertEqual(native.clients, {sent: "web-client"})
        self.assertEqual({row["uuid"]: row for row in native.messages}[sent]["nativeLocalCommand"],
                         {"name": "/context", "args": "", "via": "sdk"})

    def test_native_interruption_does_not_hide_human_quotes_or_unmarked_identical_text(self):
        marker = "[Request interrupted by user]"
        for content, metadata, text in [
            (marker, {}, marker),
            ([{"type": "text", "text": marker}], {}, marker),
            ([{"type": "text", "text": "请解释 " + marker}], {"interruptedMessageId": "response-id"}, "请解释 " + marker),
        ]:
            with self.subTest(content=content):
                native = self.read([{"type": "user", "uuid": "literal", **metadata,
                                     "message": {"content": content}}], pending_text=text)
                self.assertTrue(namespace["real_user"](native.messages[0]))
                self.assertEqual(native.clients, {"literal": "web-client"})
                self.assertEqual(native.pending, [])

    def test_native_interruption_requires_a_real_response_reference_and_single_text_control(self):
        marker = {"type": "text", "text": "[Request interrupted by user]"}
        for reference, content in [("", [marker]), ("response", [marker, {"type": "image"}]),
                                   ("response", "引用 [Request interrupted by user]")]:
            self.assertFalse(namespace["native_interruption"](
                {"type": "user", "interruptedMessageId": reference, "message": {"content": content}}))
        for message in (None, "API diagnostics"):
            self.assertFalse(namespace["native_interruption"]({"type": "api-request-blob", "message": message}))

    def tool_interruption_rows(self):
        return [
            {"type": "user", "uuid": "question", "message": {"content": "原问题"}},
            {"type": "assistant", "uuid": "tool-call", "parentUuid": "question",
             "message": {"id": "tool-response", "content": [
                 {"type": "tool_use", "id": "denied-tool", "name": "Bash", "input": {}}]}},
            {"type": "user", "uuid": "denial", "parentUuid": "tool-call", "promptId": "native-stop",
             "toolDenialKind": "user-rejected", "sourceToolAssistantUUID": "tool-call",
             "message": {"content": [{"type": "tool_result", "tool_use_id": "denied-tool",
                                      "is_error": True, "content": "原生拒绝结果"}]}},
            {"type": "user", "uuid": "tool-control", "parentUuid": "denial", "promptId": "native-stop",
             "entrypoint": "cli", "message": {"role": "user", "content": [
                 {"type": "text", "text": "[Request interrupted by user for tool use]"}]}},
        ]

    def sdk_stop_rows(self):
        # 用户本机真实会话（Claude Code 2.1.330，sdk-cli）里“停止”后的记录形态：提示 → 思考 → Bash 调用 → 工具结果 →
        # 三条附件 → 中断标记，标记的父节点是最后一条附件；附件不进入历史。
        web = {"entrypoint": "sdk-cli", "permissionMode": "default", "promptSource": "web", "turnOrigin": "sdk",
               "turnAttributionKey": "key"}
        return [
            {"type": "user", "uuid": "u-prompt", "parentUuid": None, "promptId": "p-stop", **web,
             "message": {"role": "user", "content": [{"type": "text", "text": "继续"}]}},
            {"type": "attachment", "uuid": "att-0", "parentUuid": "u-prompt", "entrypoint": "sdk-cli",
             "attachment": {"type": "environment"}},
            {"type": "assistant", "uuid": "a-think", "parentUuid": "att-0", "entrypoint": "sdk-cli",
             "message": {"id": "msg_1", "role": "assistant", "content": [{"type": "thinking", "thinking": "想一下"}]}},
            {"type": "assistant", "uuid": "a-tool", "parentUuid": "a-think", "entrypoint": "sdk-cli",
             "message": {"id": "msg_1", "role": "assistant", "content": [
                 {"type": "tool_use", "id": "tool-1", "name": "Bash", "input": {"command": "echo hi"}}]}},
            {"type": "user", "uuid": "u-result", "parentUuid": "a-tool", "promptId": "p-stop", "entrypoint": "sdk-cli",
             "sourceToolAssistantUUID": "a-tool",
             "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tool-1", "content": "hi"}]}},
            {"type": "attachment", "uuid": "att-1", "parentUuid": "u-result", "entrypoint": "sdk-cli",
             "attachment": {"type": "prompt_snapshot"}},
            {"type": "attachment", "uuid": "att-2", "parentUuid": "att-1", "entrypoint": "sdk-cli",
             "attachment": {"type": "deferred_tools_delta"}},
            {"type": "attachment", "uuid": "att-3", "parentUuid": "att-2", "entrypoint": "sdk-cli",
             "attachment": {"type": "mcp_instructions_delta"}},
            {"type": "user", "uuid": "u-marker", "parentUuid": "att-3", "promptId": "p-stop", "entrypoint": "sdk-cli",
             "userType": "external", "dataFlowOn": True,
             "message": {"role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}]}},
        ]

    def test_sdk_stop_with_attachments_between_the_tool_result_and_the_marker_is_not_a_user_message(self):
        marker = "[Request interrupted by user]"
        rows = self.sdk_stop_rows()
        native = self.read(rows, pending_text=marker)
        control = native.messages[-1]
        self.assertEqual(control["uuid"], "u-marker")
        self.assertEqual(control["nativeSdkInterruption"], {"responseId": "u-result", "source": "sdk-interrupt"})
        self.assertFalse(namespace["real_user"](control), "停止标记不能成为用户气泡")
        self.assertFalse(control["nativeEditable"])
        self.assertTrue(namespace["native_turn_finished"](native.messages))
        self.assertFalse(any(row["uuid"].startswith("att-") for row in native.messages), "附件仍不进入历史")
        self.assertEqual(native.clients, {})
        self.assertEqual(len(native.pending), 1, "标记不能消耗用户待确认的同文消息")
        # 用户自己发送同样文字：新提示带真人输入属性、有自己的 promptId，仍是普通用户消息。
        typed = {"type": "user", "uuid": "u-typed", "parentUuid": "u-marker", "promptId": "p-new", "entrypoint": "sdk-cli",
                 "permissionMode": "default", "promptSource": "web", "turnOrigin": "sdk",
                 "message": {"role": "user", "content": [{"type": "text", "text": marker}]}}
        with_typed = self.read(rows + [typed], pending_text=marker)
        self.assertTrue(namespace["real_user"](with_typed.messages[-1]))
        self.assertEqual(with_typed.clients, {"u-typed": "web-client"})

    def test_stop_marker_survives_the_link_limit_for_attachments_that_were_already_evicted(self):
        # 父子关系只保留最近 ROW_LINK_LIMIT 条；超出后链找不到了，标记仍按 promptId 归到该提示，不会露成气泡。
        rows = self.sdk_stop_rows()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        log = Path(folder.name) / "native.jsonl"
        log.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")
        native = SdkReader("unused", "test-session")
        native.log_path = log
        original = namespace["ROW_LINK_LIMIT"]
        namespace["ROW_LINK_LIMIT"] = 1
        try:
            native.read_messages()
        finally:
            namespace["ROW_LINK_LIMIT"] = original
        control = native.messages[-1]
        self.assertEqual(control["nativeSdkInterruption"]["source"], "sdk-interrupt")
        self.assertFalse(namespace["real_user"](control))

    def test_native_tool_interruption_uses_denial_ancestry_without_rewriting_history_or_consuming_input(self):
        marker = "[Request interrupted by user for tool use]"
        rows = self.tool_interruption_rows()
        native = self.read(rows, pending_text=marker)
        control = native.messages[-1]
        self.assertEqual(control["nativeToolInterruption"], {
            "responseId": "tool-response", "toolUseId": "denied-tool", "toolResultId": "denial"})
        self.assertNotIn("interruptedMessageId", control, "不能伪造原生未提供的字段")
        self.assertFalse(namespace["real_user"](control))
        self.assertFalse(control["nativeEditable"])
        self.assertTrue(namespace["native_turn_finished"](native.messages))
        self.assertEqual(native.clients, {})
        self.assertEqual(len(native.pending), 1)
        self.assertEqual(native.log_path.read_text(encoding="utf-8"),
                         "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows))
        quoted = {"type": "user", "uuid": "literal", "parentUuid": "tool-control", "promptId": "human-input",
                  "entrypoint": "cli", "message": {"content": [{"type": "text", "text": marker}]}}
        with_quote = self.read(rows + [quoted], pending_text=marker)
        self.assertTrue(namespace["real_user"](with_quote.messages[-1]))
        self.assertEqual(with_quote.clients, {"literal": "web-client"})

    def test_native_tool_interruption_preserves_identical_text_without_the_complete_native_denial_chain(self):
        changes = [
            (3, "promptId", "different-input"),
            (3, "entrypoint", "other"),
            (3, "parentUuid", "tool-call"),
            (2, "toolDenialKind", "hook-denied"),
            (2, "sourceToolAssistantUUID", "missing-call"),
            (2, "promptId", None),
        ]
        for index, field, value in changes:
            with self.subTest(field=field, value=value):
                rows = self.tool_interruption_rows()
                rows[index][field] = value
                native = self.read(rows)
                self.assertTrue(namespace["real_user"](native.messages[-1]))
                self.assertNotIn("nativeToolInterruption", native.messages[-1])
        for field, value in (("is_error", False), ("tool_use_id", "different-tool")):
            rows = self.tool_interruption_rows()
            rows[2]["message"]["content"][0][field] = value
            native = self.read(rows)
            self.assertTrue(namespace["real_user"](native.messages[-1]))
            self.assertNotIn("nativeToolInterruption", native.messages[-1])

    def queued(self, **changes):
        return {"type": "attachment", "uuid": "absorbed-user",
                "timestamp": "2026-11-11T07:03:46Z", "renderedRole": "system",
                "attachment": {"type": "queued_command", "commandMode": "prompt",
                               "prompt": "待接收消息", "humanTurn": True,
                               "origin": {"kind": "human"}, **changes}}

    def test_absorbed_prompt_clears_queue_and_keeps_identity_without_matching_older_identical_text(self):
        native = self.read([
            {"type": "user", "uuid": "older-user", "message": {"content": "待接收消息"}},
            self.queued(),
        ], after=1)
        self.assertEqual(native.pending, [])
        self.assertEqual(native.clients, {"absorbed-user": "web-client"})
        self.assertEqual(native.messages[1]["type"], "user")
        self.assertEqual(native.messages[1]["message"]["content"], "待接收消息")
        native.read_messages()
        self.assertEqual(len(native.messages), 2)
        self.assertEqual(native.clients, {"absorbed-user": "web-client"})

    def test_internal_or_shell_attachments_do_not_confirm_a_user_message(self):
        for change in [{"origin": {"kind": "agent"}}, {"humanTurn": False},
                       {"commandMode": "bash"}]:
            with self.subTest(change=change):
                native = self.read([self.queued(**change)])
                self.assertEqual(len(native.pending), 1)
                self.assertEqual(native.messages, [])

    SENT_UUID = "11111111-2222-4333-8444-555555555555"

    def queued_hosted(self, **changes):
        # Claude Code 2.1.332 实测形态：中途引导被吸收时 prompt 是内容块数组，
        # 不再有 humanTurn / origin，改用 hostsOwnTurn；网页发送帧的 UUID 只保留在 source_uuid 里，行自身 uuid 是新的。
        return {"type": "attachment", "uuid": "absorbed-user", "parentUuid": "tool-result",
                "timestamp": "2026-11-25T14:20:47.602Z", "renderedRole": "system",
                "attachment": {"type": "queued_command", "commandMode": "prompt",
                               "prompt": [{"type": "text", "text": "待接收消息"}],
                               "source_uuid": self.SENT_UUID, "delivery_id": "delivery-1",
                               "rowSource": "local", "hostsOwnTurn": True, **changes}}

    def hosted_rows(self, absorbed):
        return [
            {"type": "user", "uuid": "first", "message": {"content": "开始"}},
            {"type": "assistant", "uuid": "tool-call", "parentUuid": "first", "message": {"content": [
                {"type": "tool_use", "id": "tool-1", "name": "Bash", "input": {"command": "sleep 300"}}]}},
            {"type": "user", "uuid": "tool-result", "parentUuid": "tool-call", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "tool-1", "content": "done"}]}},
            absorbed,
            {"type": "assistant", "uuid": "reply", "parentUuid": "absorbed-user",
             "message": {"content": [{"type": "text", "text": "收到"}]}},
        ]

    def test_cli_2_1_332_guidance_keeps_the_place_where_the_cli_injected_it(self):
        # 用户要求引导消息停在发送时执行到的位置；2.1.332 的记录形态曾被整行丢弃，
        # 网页只剩本地回执，整轮结束后被排到末尾，排队残留也一直清不掉。
        native = self.read(self.hosted_rows(self.queued_hosted()))
        self.assertEqual([row["uuid"] for row in native.messages],
                         ["first", "tool-call", "tool-result", "absorbed-user", "reply"])
        absorbed = native.messages[3]
        self.assertEqual(absorbed["type"], "user")
        self.assertEqual(absorbed["message"]["content"], [{"type": "text", "text": "待接收消息"}])
        self.assertFalse(absorbed["nativeEditable"], "吸收在工具轮次中的引导不是原生回退点")
        self.assertTrue(namespace["real_user"](absorbed))
        self.assertEqual(native.pending, [])
        self.assertEqual(native.clients, {"absorbed-user": "web-client"})
        native.read_messages()
        self.assertEqual(len(native.messages), 5)
        self.assertEqual(native.clients, {"absorbed-user": "web-client"})

    def test_absorbed_guidance_is_confirmed_by_the_sent_uuid_even_when_the_text_differs(self):
        # 对端按发送帧 UUID 登记待确认消息；原生行 uuid 是新生成的，只能靠 source_uuid 精确关联，
        # 不依赖正文逐字相同（Skill 展开、命令改写后正文会变）。
        old_shape = {"type": "attachment", "uuid": "absorbed-user", "parentUuid": "tool-result",
                     "timestamp": "2026-11-11T07:03:46Z", "attachment": {
                         "type": "queued_command", "commandMode": "prompt", "prompt": "展开后的正文",
                         "humanTurn": True, "origin": {"kind": "human"},
                         "source_uuid": self.SENT_UUID, "delivery_id": "delivery-1"}}
        new_shape = self.queued_hosted(prompt=[{"type": "text", "text": "展开后的正文"}])
        for label, absorbed in (("旧形态", old_shape), ("新形态", new_shape)):
            with self.subTest(label):
                folder = tempfile.TemporaryDirectory()
                self.addCleanup(folder.cleanup)
                log = Path(folder.name) / "native.jsonl"
                log.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n"
                                       for row in self.hosted_rows(absorbed)), encoding="utf-8")
                native = SdkReader("unused", "test-session")
                native.log_path = log
                native.pending = [{"id": "web-client", "clientUserMessageId": "web-client", "text": "展开前的正文",
                                   "content": [{"type": "text", "text": "展开前的正文"}],
                                   "_nativeText": "展开前的正文", "_nativeUuid": self.SENT_UUID,
                                   "_after": 0, "_afterOffset": 0, "deliveryConfirmed": True}]
                native.read_messages()
                self.assertEqual(native.pending, [])
                self.assertEqual(native.clients, {"absorbed-user": "web-client"})

    def test_hosted_queue_records_that_are_not_human_prompts_stay_hidden(self):
        # 与旧形态同样保守：任务通知、其他来源、shell 模式、没有可显示内容或缺少人工标记的记录都不能充当用户消息。
        text = {"type": "text", "text": "待接收消息"}
        for change in [{"commandMode": "task-notification"}, {"commandMode": "bash"},
                       {"origin": {"kind": "task-notification"}}, {"origin": {"kind": "agent"}},
                       {"hostsOwnTurn": False}, {"hostsOwnTurn": None}, {"humanTurn": False},
                       {"humanTurn": True, "hostsOwnTurn": None},
                       {"prompt": []}, {"prompt": [{"type": "text", "text": "  "}]},
                       {"prompt": [{"type": "tool_use", "id": "x", "name": "Bash", "input": {}}]},
                       {"prompt": None}, {"prompt": [text, "非对象"]}]:
            with self.subTest(change=change):
                native = self.read([self.queued_hosted(**change)])
                self.assertEqual(len(native.pending), 1)
                self.assertEqual(native.messages, [])


    def test_setting_commands_and_paired_outputs_are_control_records_but_typed_quotes_survive(self):
        command = ("<command-name>/effort</command-name>\n"
                   "<command-message>effort</command-message>\n"
                   "<command-args>xhigh</command-args>")
        output = "<local-command-stdout>Set effort level to xhigh</local-command-stdout>"
        native = self.read([
            {"type": "user", "uuid": "command", "entrypoint": "cli",
             "message": {"role": "user", "content": command}},
            {"type": "user", "uuid": "output", "parentUuid": "command", "entrypoint": "cli",
             "message": {"role": "user", "content": output}},
            {"type": "user", "uuid": "orphan-output", "parentUuid": "unrelated", "entrypoint": "cli",
             "message": {"role": "user", "content": output}},
            {"type": "user", "uuid": "quote", "entrypoint": "cli", "origin": {"kind": "human"},
             "promptSource": "typed", "turnOrigin": "human",
             "message": {"role": "user", "content": command}},
        ], pending_text=command)
        self.assertEqual(native.messages[0]["nativeSettingCommand"], {"name": "effort", "value": "xhigh"})
        self.assertEqual(native.messages[1]["nativeSettingOutput"]["commandId"], "command")
        self.assertFalse(namespace["real_user"](native.messages[0]))
        self.assertFalse(namespace["real_user"](native.messages[1]))
        self.assertNotIn("nativeSettingOutput", native.messages[2], "孤立回显不按标签文本猜测来源")
        self.assertNotIn("nativeSettingCommand", native.messages[3], "保留真实用户的同文引用")
        self.assertEqual(native.clients, {"quote": "web-client"}, "控制命令不能确认用户的待发送消息")
        self.assertEqual(native.pending, [])
        literal = self.read([{"type": "user", "uuid": "quoted-code", "entrypoint": "cli",
                             "message": {"content": "```xml\n" + command + "\n```"}}],
                            pending_text="```xml\n" + command + "\n```")
        self.assertEqual(literal.clients, {"quoted-code": "web-client"})

    def test_image_attachments_still_use_existing_image_projection(self):
        native = self.read([{"type": "attachment", "uuid": "image",
                            "attachment": {"type": "file", "filename": "/test/0.png",
                                           "content": {"type": "image", "file": {
                                               "type": "image/png", "base64": "AQID"}}}}])
        self.assertEqual(native.messages[0]["type"], "attachment")
        self.assertEqual(native.messages[0]["message"]["content"],
                         [{"type": "image", "url": "data:image/png;base64,AQID"}])
        self.assertEqual(len(native.pending), 1)

    def test_eight_accepted_web_images_survive_partial_native_attachments_and_reconnect(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        uploads = root / "remote-attachments" / "web-client"
        uploads.mkdir(parents=True)
        images = []
        for index in range(8):
            data = bytes([index + 1, 2, 3])
            (uploads / f"{index}.png").write_bytes(data)
            images.append({"type": "image", "source": {"type": "base64", "media_type": "image/png",
                "data": namespace["base64"].b64encode(data).decode()}})
        prompt = "八张图片" + "".join(f"\n@{uploads / f'{index}.png'}" for index in range(8))
        rows = [{"type": "user", "uuid": "native-user", "message": {"content": prompt}},
                {"type": "attachment", "uuid": "only-last-image", "attachment": {
                    "type": "file", "filename": str(uploads / "7.png"), "content": {
                        "type": "image", "file": {"type": "image/png", "base64": images[-1]["source"]["data"]}}}}]
        log = root / "native.jsonl"
        log.write_text("".join(json.dumps(row) + "\n" for row in rows))
        native = SdkReader("unused", "test-session")
        native.root, native.log_path = root, log
        native.pending = [{"clientUserMessageId": "web-client", "_nativeText": prompt, "_after": 0,
                           "content": [{"type": "text", "text": "八张图片"}, *images]}]
        native.read_messages()
        self.assertEqual(len(native.messages[0]["web_images"]), 8)
        self.assertEqual(len(native.messages[0]["remote_upload_paths"]), 8)
        self.assertEqual(native.pending, [])
        restored = SdkReader("unused", "test-session")
        restored.root, restored.log_path = root, log
        restored.control({"subtype": "initialize", "catalog": {}, "clients": native.clients})
        restored.read_messages()
        self.assertEqual(restored.messages[0]["web_images"], native.messages[0]["web_images"])
        restored.read_messages()
        self.assertEqual(len(restored.messages), 2)

    def test_quote_and_question_sent_in_two_blocks_still_match_the_sent_text(self):
        # 引用单独成段发给 CLI（见 claude_sdk/peer.rs 的 message_blocks），登记的原文是一整段；
        # 两段必须用换行拼回原文，否则送达核对会漏认，图片也还原不出来。
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        upload = root / "remote-attachments" / "web-client" / "0.png"
        upload.parent.mkdir(parents=True)
        upload.write_bytes(b"png")
        blocks = [{"type": "text", "text": "> [AI] 看 @docs/a.md"},
                  {"type": "text", "text": f"\n什么意思\n@{upload}"}]
        for row in ({"type": "user", "uuid": "native-user", "message": {"content": blocks}},
                    self.queued_hosted(prompt=blocks, source_uuid="")):
            with self.subTest(type=row["type"]):
                native = SdkReader("unused", "test-session")
                native.root, native.log_path = root, root / f"{row['type']}.jsonl"
                native.log_path.write_text(json.dumps(row) + "\n")
                native.pending = [{"clientUserMessageId": "web-client", "_after": 0, "content": [],
                                   "_nativeText": f"> [AI] 看 @docs/a.md\n\n什么意思\n@{upload}"}]
                native.read_messages()
                self.assertEqual(native.pending, [])
                self.assertEqual(native.clients, {row["uuid"]: "web-client"})
                self.assertEqual(native.messages[0]["remote_upload_paths"], [str(upload)])

    def test_native_usage_and_cache_iterations_are_not_dropped_by_the_bridge(self):
        usage = {"input_tokens": 100, "cache_read_input_tokens": 1000,
                 "cache_creation_input_tokens": 200, "output_tokens": 50,
                 "iterations": [{"type": "message", "input_tokens": 30}]}
        native = self.read([{"type": "assistant", "uuid": "reply-uuid", "isUnmetered": False,
                            "requestedModel": "native-model", "effort": "xhigh",
                            "message": {"role": "assistant", "id": "reply", "model": "native-model",
                                        "content": [{"type": "text", "text": "回复"}], "usage": usage}}])
        self.assertEqual(native.messages[0]["message"]["usage"], usage)
        self.assertFalse(native.messages[0]["isUnmetered"])
        self.assertEqual(native.messages[0]["requestedModel"], "native-model")
        self.assertEqual(native.messages[0]["effort"], "xhigh")

    def test_context_configuration_keeps_compaction_separate_and_bound_to_the_usage_model(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        native = SdkReader("unused", "test-session")
        native.root = Path(folder.name)
        settings = native.root / "settings.json"
        key = "CLAUDE_CODE_MAX_CONTEXT_TOKENS"
        data = {"env": {key: "600000", "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "700000",
                        "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE": "95", "ANTHROPIC_AUTH_TOKEN": "not-for-export"},
                "autoCompactWindow": 800000, "modelSettings": {"gpt-6.1-sol": {"autoCompactWindow": 900000}}}
        native.model = "gpt-6.1-sol"
        native.read_messages = lambda: None
        native.lookup = lambda: None
        with patch.dict(namespace["os"].environ, {key: "400000"}, clear=True):
            settings.write_text(json.dumps(data))
            catalog = native.control({"subtype": "initialize", "model": native.model, "catalog": {}})
            context = catalog["contextConfiguration"]
            self.assertEqual(context["maxContextTokens"], 600000)
            self.assertEqual(context["compaction"]["windowTokens"], 700000)
            self.assertEqual(context["compaction"]["triggerPercent"], 95)
            self.assertEqual(context["source"], {"kind": "configuration", "key": key,
                                               "scope": "user-settings.env", "model": "gpt-6.1-sol"})
            self.assertNotIn("not-for-export", json.dumps(context))
            with contextlib.redirect_stdout(io.StringIO()) as output:
                native.poll(force=True)
            self.assertEqual(json.loads(output.getvalue())["context_configuration"], context)
            native.messages.append({"type": "assistant", "message": {"model": "other-model", "usage": {"input_tokens": 1}}})
            self.assertEqual(native.context_configuration()["model"], "other-model")
            native.messages.append({"type": "assistant", "isApiErrorMessage": True,
                                    "message": {"model": "error-model", "usage": {"input_tokens": 0}}})
            self.assertEqual(native.context_configuration()["model"], "other-model")
            for invalid in ("0", "-1", "600k", "bad", "9007199254740992", True, 600000):
                data["env"][key] = invalid
                settings.write_text(json.dumps(data))
                self.assertNotIn("maxContextTokens", native.context_configuration(),
                                 f"非法容量不能用于显示：{invalid}")
            del data["env"][key]
            settings.write_text(json.dumps(data))
            self.assertEqual(native.context_configuration()["maxContextTokens"], 400000)
            namespace["os"].environ.pop(key)
            context = native.context_configuration()
            self.assertNotIn("maxContextTokens", context)
            self.assertNotIn("native", context, "压缩配置不能冒充原生容量")
            self.assertEqual(context["compaction"]["windowTokens"], 700000)

    def test_native_statusline_context_is_sanitized_model_bound_and_cleared_on_log_replacement(self):
        usage = {"input_tokens": 100, "cache_read_input_tokens": 1000,
                 "cache_creation_input_tokens": 200, "output_tokens": 50}
        native = self.read([
            {"type": "assistant", "uuid": "reply", "message": {"model": "native-model", "usage": usage}},
            {"session_id": "test-session", "model": {"id": "native-model"},
             "context_window": {"context_window_size": 1000000, "used_percentage": 0.13,
                                "current_usage": usage, "private": "must-not-export"}}
        ])
        context = native.context_configuration()["native"]
        self.assertEqual(context["context_window_size"], 1000000)
        self.assertEqual(context["used_percentage"], 0.13)
        self.assertNotIn("private", json.dumps(context))
        self.assertNotIn("output_tokens", context["current_usage"])
        native.observe_native_context({"session_id": "another-session", "model": "native-model",
                                      "context_window": {"context_window_size": 600000}})
        self.assertEqual(native.native_context, context)
        native.messages.append({"type": "assistant", "message": {"model": "new-model", "usage": usage}})
        self.assertNotIn("native", native.context_configuration())
        native.log_path.write_text("", encoding="utf-8")
        native.read_messages()
        self.assertEqual(native.native_context, {})


class NativeSubagentHistoryTests(unittest.TestCase):
    """原生子代理协议的回归：使用真实格式的合成记录，不启动模型或读取用户日志。"""
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.native = "00000000-0000-4000-8000-000000000001"
        self.agent = "agent_fixture"
        self.parent = self.root / "projects" / "project" / f"{self.native}.jsonl"
        self.children = self.parent.with_suffix("") / "subagents"
        self.children.mkdir(parents=True)
        self.child = self.children / f"agent-{self.agent}.jsonl"
        self.meta = self.child.with_suffix(".meta.json")
        self.index = namespace["NativeSubagents"](self.root, self.native)
        self.user = {"type": "user", "uuid": "human", "sessionId": self.native, "timestamp": 1000,
                     "cwd": "/fixture", "message": {"role": "user", "content": "检查文件"}}
        self.spawn = {"type": "assistant", "uuid": "spawn", "sessionId": self.native, "timestamp": 1100,
                      "message": {"role": "assistant", "content": [{"type": "tool_use", "id": "spawn-call",
                      "name": "Agent", "input": {"description": "读取文件", "subagent_type": "fork", "prompt": "读取测试文件"}}]}}
        self.accepted = {"type": "user", "uuid": "accepted", "sessionId": self.native, "timestamp": 1200,
                         "toolUseResult": {"agentId": self.agent, "status": "async_launched", "resolvedModel": "test-gpt"},
                         "message": {"content": [{"type": "tool_result", "tool_use_id": "spawn-call", "content": "已启动"}]}}
        self.write(self.parent, [self.user, self.spawn, self.accepted])
        self.meta.write_text(json.dumps({"isFork": True, "toolUseId": "spawn-call", "finished": False}), encoding="utf-8")
        self.write(self.child, [{**self.spawn, "isSidechain": True, "agentId": self.agent},
                   {**self.accepted, "isSidechain": True, "agentId": self.agent},
                   {"type": "assistant", "uuid": "read", "timestamp": 1300, "sessionId": self.native,
                    "agentId": self.agent, "isSidechain": True, "message": {"role": "assistant",
                    "id": "read-message", "model": "test-gpt", "content": [{"type": "tool_use",
                    "id": "read-call", "name": "Read", "input": {"file_path": "/fixture/input.txt"}}]}}])

    @staticmethod
    def write(path, rows, append=False):
        with path.open("a" if append else "w", encoding="utf-8") as stream:
            for row in rows:
                stream.write(json.dumps(row) + "\n")

    def notification(self, status="completed"):
        return {"type": "user", "uuid": "notice", "sessionId": self.native, "timestamp": 1800,
                "origin": {"kind": "task-notification", "producer": "session-task"},
                "message": {"content": f"<task-notification><task-id>{self.agent}</task-id>"
                    f"<tool-use-id>spawn-call</tool-use-id><status>{status}</status>"
                    "<usage><subagent_tokens>42</subagent_tokens><tool_uses>1</tool_uses>"
                    "<duration_ms>500</duration_ms></usage></task-notification>"}}

    def test_active_then_completed_fork_keeps_its_id_task_and_own_tools_only(self):
        active = self.index.collect()[0]
        self.assertEqual(active["status"], "active", "async_launched 不代表已完成")
        self.write(self.child, [{"type": "assistant", "uuid": "answer", "timestamp": 1600,
            "sessionId": self.native, "agentId": self.agent, "isSidechain": True,
            "message": {"role": "assistant", "id": "final-message", "model": "test-gpt",
                        "content": [{"type": "text", "text": "FILE_OK"}], "stop_reason": "end_turn"}}], append=True)
        self.meta.write_text(json.dumps({"isFork": True, "toolUseId": "spawn-call", "finished": True}), encoding="utf-8")
        self.write(self.parent, [self.notification()], append=True)
        completed = self.index.collect(self.agent, True)[0]
        self.assertEqual(completed["nativeId"], active["nativeId"])
        self.assertEqual(completed["status"], "completed")
        self.assertEqual(completed["totalToolUseCount"], 1)
        self.assertEqual(completed["totalTokens"], 42)
        self.assertEqual(completed["messages"][0]["message"]["content"], "读取测试文件")
        tools = [part["name"] for row in completed["messages"]
                 for part in row.get("message", {}).get("content", []) if isinstance(part, dict) and part.get("type") == "tool_use"]
        self.assertEqual(tools, ["Read"], "继承的启动 Agent 调用不能重复显示成子代理执行")
        self.assertEqual(self.index.collect(self.agent, True), [completed], "重读不得重复正文或切换原生身份")

    def test_partial_append_is_not_consumed_and_same_id_recovers_after_reader_restart(self):
        first = self.index.collect(self.agent, True)[0]
        row = {"type": "assistant", "uuid": "partial", "timestamp": 1700, "agentId": self.agent,
               "sessionId": self.native, "message": {"content": [{"type": "text", "text": "完成"}]}}
        encoded = json.dumps(row)
        with self.child.open("a", encoding="utf-8") as stream:
            stream.write(encoded[:20])
        self.assertEqual(self.index.collect(self.agent, True)[0]["messages"], first["messages"])
        with self.child.open("a", encoding="utf-8") as stream:
            stream.write(encoded[20:] + "\n")
        updated = self.index.collect(self.agent, True)[0]
        self.assertEqual(updated["messages"][-1]["uuid"], "partial")
        reopened = namespace["NativeSubagents"](self.root, self.native)
        self.assertEqual(reopened.collect(self.agent, True), [updated])

    def test_notification_is_control_but_human_quote_and_other_parent_id_cannot_be_misclassified(self):
        row = self.notification("failed")
        self.assertFalse(namespace["real_user"](row))
        self.assertTrue(namespace["real_user"]({**row, "origin": {"kind": "human"}}))
        self.assertIsNone(namespace["native_agent_notification"]({**row, "origin": {"kind": "human"}}))
        for identity in ("../agent_fixture", "", "x" * 65):
            with self.assertRaisesRegex(RuntimeError, "ID 无效"):
                self.index.collect(identity)
        with self.assertRaises(namespace["NativeError"]):
            self.index.collect("another-agent")
        another = namespace["NativeSubagents"](self.root, "00000000-0000-4000-8000-000000000002")
        with self.assertRaisesRegex(RuntimeError, "主会话记录"):
            another.collect(self.agent)

    def test_resume_acknowledgement_invalidates_old_completion_before_new_child_records_arrive(self):
        self.meta.write_text(json.dumps({"isFork": True, "toolUseId": "spawn-call", "finished": True}), encoding="utf-8")
        self.write(self.parent, [self.notification()], append=True)
        self.assertEqual(self.index.collect()[0]["status"], "completed")
        self.write(self.parent, [{"type": "user", "uuid": "resumed", "sessionId": self.native,
            "timestamp": 2000, "toolUseResult": {"success": True, "resumedAgentId": self.agent},
            "message": {"content": [{"type": "tool_result", "tool_use_id": "send-call", "content": "Resuming agent"}]}}], append=True)
        active = self.index.collect()[0]
        self.assertEqual(active["status"], "active")
        self.assertIsNone(active["outcome"])
        self.assertNotIn("totalDurationMs", active, "不能把上次已完成的耗时当成本次执行时间")
        self.assertEqual(active["startedAtMs"], 2000)
        self.meta.write_text(json.dumps({"isFork": True, "toolUseId": "spawn-call"}), encoding="utf-8")
        self.assertEqual(self.index.collect()[0]["status"], "active", "原生删除 finished 字段仍表示此次续跑中")
        self.write(self.parent, [{**self.notification(), "uuid": "again", "timestamp": 2400}], append=True)
        self.assertEqual(self.index.collect()[0]["status"], "completed")
        self.assertEqual(len(self.index.collect()), 1, "续聊继续使用同一原生 ID")

    def test_nested_fork_recovers_its_task_from_native_bootstrap_after_parent_call_is_compacted(self):
        self.write(self.parent, [self.user])
        detail = self.index.collect(self.agent, True)[0]
        self.assertEqual(detail["messages"][0]["message"]["content"], "读取测试文件")
        self.assertEqual(detail["name"], "读取文件")
        self.assertEqual(detail["messages"][1]["message"]["content"][0]["name"], "Read")

    def test_coordinator_input_is_visible_only_in_the_read_only_child_projection(self):
        row = {"type": "user", "uuid": "coordinator", "sessionId": self.native, "agentId": self.agent,
               "timestamp": 2000, "isMeta": True, "origin": {"kind": "coordinator"},
               "message": {"content": "继续读取"}}
        self.write(self.child, [row], append=True)
        projected = self.index.collect(self.agent, True)[0]["messages"][-1]
        self.assertFalse(projected["isMeta"])
        self.assertTrue(projected["nativeSubagentInput"])
        self.assertEqual(projected["message"]["content"], "继续读取")
        self.assertTrue(json.loads(self.child.read_text().splitlines()[-1])["isMeta"], "原生日志不能被改写")
        self.assertFalse(namespace["real_user"](row), "该投影不能改变主会话的真实用户准入规则")

    def test_a_symlink_cannot_redirect_subagent_reads_into_another_parent_session(self):
        native = "00000000-0000-4000-8000-000000000002"
        other = self.parent.with_name(native + ".jsonl")
        self.write(other, [{**self.user, "sessionId": native}])
        other.with_suffix("").mkdir()
        (other.with_suffix("") / "subagents").symlink_to(self.children, target_is_directory=True)
        reader = namespace["NativeSubagents"](self.root, native)
        with self.assertRaisesRegex(RuntimeError, "不属于当前会话"):
            reader.collect(self.agent)

    def test_unavailable_child_transcript_cannot_be_reported_as_an_empty_success(self):
        self.assertTrue(self.index.collect(self.agent, True)[0]["messages"])
        self.child.unlink()
        with self.assertRaisesRegex(RuntimeError, "暂不可读取"):
            self.index.collect(self.agent, True)


class ProjectTrustTests(unittest.TestCase):
    def fixture(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        project = root / "project"
        project.mkdir()
        config = root / ".claude.json"
        config.write_text(json.dumps({"oauthAccount": {"accountUuid": "preserved-account"},
                                      "projects": {"other-project": {"hasTrustDialogAccepted": True}},
                                      "nativeSetting": {"keep": True}}), encoding="utf-8")
        return project, config

    def test_check_is_read_only_and_confirmation_preserves_other_native_configuration(self):
        project, config = self.fixture()
        original = config.read_bytes()
        with patch.object(trust_namespace["subprocess"], "run") as run:
            run.return_value.returncode = 128
            checked = trust_namespace["inspect"](str(project), file=config)
            self.assertFalse(checked["trusted"])
            self.assertEqual(config.read_bytes(), original, "检查不修改原生配置")
            result = trust_namespace["confirm"](str(project), str(project.resolve()), file=config)
            self.assertTrue(result["trusted"])
            saved = json.loads(config.read_text())
            old = json.loads(original)
            self.assertEqual(saved.pop("projects")[str(project.resolve())], {"hasTrustDialogAccepted": True})
            self.assertEqual(saved, {k: v for k, v in old.items() if k != "projects"})
            self.assertEqual(json.loads(config.read_text())["projects"]["other-project"],
                             old["projects"]["other-project"])
            before_repeat = config.read_bytes()
            self.assertTrue(trust_namespace["confirm"](str(project), str(project.resolve()), file=config)["trusted"])
            self.assertEqual(config.read_bytes(), before_repeat, "相同目录确认幂等，不重复改写配置")
            self.assertFalse(Path(str(config) + ".lock").exists())

    def test_changed_path_and_broad_directory_are_rejected_before_writing(self):
        project, config = self.fixture()
        original = config.read_bytes()
        with patch.object(trust_namespace["subprocess"], "run") as run:
            run.return_value.returncode = 128
            with self.assertRaisesRegex(ValueError, "目录已变化"):
                trust_namespace["confirm"](str(project), str(project / "different"), file=config)
            with self.assertRaisesRegex(ValueError, "具体项目目录"):
                trust_namespace["confirm"]("/", "/", file=config)
        self.assertEqual(config.read_bytes(), original)
        self.assertFalse(Path(str(config) + ".lock").exists())
        with patch.dict(trust_namespace["os"].environ, {"CLAUDE_CONFIG_DIR": "relative-config"}):
            with self.assertRaisesRegex(ValueError, "绝对路径"):
                trust_namespace["config_path"]()

    def test_trusted_symlink_configuration_can_be_read_but_is_not_replaced(self):
        project, config = self.fixture()
        value = json.loads(config.read_text())
        value["projects"][str(project.resolve())] = {"hasTrustDialogAccepted": True}
        config.write_text(json.dumps(value))
        link = config.parent / "linked-config"
        link.symlink_to(config)
        with patch.object(trust_namespace["subprocess"], "run") as run:
            run.return_value.returncode = 128
            self.assertTrue(trust_namespace["inspect"](str(project), file=link)["trusted"])
            with self.assertRaisesRegex(RuntimeError, "符号链接"):
                trust_namespace["confirm"](str(project), str(project.resolve()), file=link)
        self.assertTrue(link.is_symlink())
        self.assertEqual(json.loads(config.read_text()), value)

    def test_foreign_native_lock_and_invalid_json_are_not_overwritten(self):
        project, config = self.fixture()
        original = config.read_bytes()
        lock = Path(str(config) + ".lock")
        lock.mkdir()
        with patch.object(trust_namespace["subprocess"], "run") as run, \
                patch.object(trust_namespace["time"], "monotonic", side_effect=[0, 6]):
            run.return_value.returncode = 128
            with self.assertRaisesRegex(RuntimeError, "正在更新配置"):
                trust_namespace["confirm"](str(project), str(project.resolve()), file=config)
        self.assertTrue(lock.exists(), "不能删除原生 CLI 的锁")
        self.assertEqual(config.read_bytes(), original)
        lock.rmdir()
        config.write_text("{broken", encoding="utf-8")
        with patch.object(trust_namespace["subprocess"], "run") as run:
            run.return_value.returncode = 128
            with self.assertRaises(ValueError):
                trust_namespace["confirm"](str(project), str(project.resolve()), file=config)
        self.assertEqual(config.read_text(), "{broken")
        self.assertFalse(lock.exists())

    def test_git_boundary_and_managed_workspace_require_the_exact_confirmed_path(self):
        project, config = self.fixture()
        child = project / "child"
        child.mkdir()
        with patch.object(trust_namespace["subprocess"], "run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = (str(project.resolve()) + "\n").encode()
            checked = trust_namespace["inspect"](str(child), file=config)
            self.assertEqual(checked["trustPath"], str(project.resolve()))
            with self.assertRaises(ValueError):
                trust_namespace["confirm"](str(child), str(child.resolve()), file=config)
            self.assertTrue(trust_namespace["confirm"](str(child), checked["trustPath"], file=config)["trusted"])
            managed = project.parent / "managed"
            run.return_value.returncode = 128
            checked = trust_namespace["inspect"](str(managed), managed=True, file=config)
            self.assertFalse(managed.exists(), "未确认的无项目目录不提前创建")
            self.assertTrue(trust_namespace["confirm"](str(managed), checked["trustPath"],
                                                       managed=True, file=config)["trusted"])
            self.assertTrue(managed.is_dir())

    def test_fast_reader_project_trust_caches_by_config_stat_and_invalidates_on_external_revoke(self):
        project, config = self.fixture()
        with patch.dict(namespace["os"].environ, {"CLAUDE_CONFIG_DIR": str(config.parent)}), \
                patch.object(namespace["subprocess"], "run") as run:
            run.return_value.returncode = 128
            discovery = NativeDiscovery(root=config.parent)
            initial = discovery.control({"subtype": "project_trust", "cwd": str(project), "managed": False})
            self.assertFalse(initial["trusted"])
            self.assertEqual(run.call_count, 1)

            confirmed = discovery.control({
                "subtype": "project_trust",
                "cwd": str(project),
                "managed": False,
                "confirm": True,
                "expectedPath": initial["trustPath"],
            })
            self.assertTrue(confirmed["trusted"])
            self.assertEqual(run.call_count, 2)

            # 已信任目录且 .claude.json 指纹未变时：快通道直接命中内存指纹缓存，不再派生 git rev-parse 子进程。
            cached_hit = discovery.control({"subtype": "project_trust", "cwd": str(project), "managed": False})
            self.assertTrue(cached_hit["trusted"])
            self.assertEqual(run.call_count, 2)

            # 用户在外部修改 .claude.json 撤销信任后：文件指纹变化立即击穿缓存并如实返回 untrusted。
            updated = json.loads(config.read_text(encoding="utf-8"))
            updated["projects"][initial["trustPath"]]["hasTrustDialogAccepted"] = False
            config.write_text(json.dumps(updated, indent=2) + "\n", encoding="utf-8")
            after_revoke = discovery.control({"subtype": "project_trust", "cwd": str(project), "managed": False})
            self.assertFalse(after_revoke["trusted"])
            self.assertEqual(run.call_count, 3)


usage_source = source.with_name("claude_usage_stats.py")
usage_namespace = {"__name__": "claude_usage_stats_test"}
exec(compile(usage_source.read_text(encoding="utf-8"), str(usage_source), "exec"), usage_namespace)


class LocalUsageLedgerTests(unittest.TestCase):
    """数值账本的长期回归；全部输入与价格为合成数据，不读取真实 Claude 日志。"""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name) / "projects"
        self.root.mkdir()
        self.log = self.root / "session.jsonl"
        self.cache = Path(self.directory.name) / "usage.sqlite"
        self.now = int(usage_namespace["time"].time() * 1000)
        self.request = {"nowMs": self.now, "windows": [
            {"key": "fiveHour", "durationMs": 18000000, "resetsAt": self.now + 9000000},
            {"key": "sevenDay", "durationMs": 604800000, "resetsAt": self.now + 302400000}],
            "prices": {"test-model": {"input_cost_per_token": 0.000001,
                "output_cost_per_token": 0.000005, "cache_read_input_token_cost": 0.0000001,
                "cache_creation_input_token_cost": 0.00000125,
                "cache_creation_input_token_cost_above_1hr": 0.000002,
                "provider_specific_entry": {"fast": 2, "us": 1.1}}}}

    def row(self, identity="msg_one", at=None, **usage):
        return {"type": "assistant", "uuid": identity + "-line", "timestamp": at or self.now - 1000,
                "message": {"id": identity, "model": "test-model", "usage": {
                    "input_tokens": 100, "output_tokens": 10, **usage}}}

    def write(self, *rows, append=False, path=None):
        with (path or self.log).open("a" if append else "w", encoding="utf-8") as stream:
            for row in rows:
                stream.write(json.dumps(row) + "\n")

    def collect(self):
        return usage_namespace["collect"](self.request, root=self.root, cache_path=self.cache)

    def test_deleted_session_and_reopened_ledger_keep_recorded_consumption(self):
        self.write(self.row())
        original = self.collect()
        self.log.unlink()
        self.assertEqual(self.collect(), original, "删除日志后消费不回落")
        fresh = {"__name__": "usage_reopened"}
        exec(compile(usage_source.read_text(encoding="utf-8"), str(usage_source), "exec"), fresh)
        self.assertEqual(fresh["collect"](self.request, root=self.root, cache_path=self.cache), original)
        database = usage_namespace["sqlite3"].connect(self.cache)
        try:
            rows = database.execute("SELECT data FROM events").fetchall()
            self.assertNotIn("message", rows[0][0], "账本不保存对话正文")
        finally:
            database.close()

    def test_streaming_fork_and_subagent_replays_are_counted_once(self):
        initial = self.row(output_tokens=1)
        final = self.row(output_tokens=20, speed="fast")
        self.write(initial, final, initial)
        subagent = self.root / "subagents"
        subagent.mkdir()
        self.write(final, self.row("msg_child", output_tokens=30), path=subagent / "agent.jsonl")
        result = self.collect()["fiveHour"]
        self.assertEqual(result["usedTokens"], 250)
        self.assertAlmostEqual(result["usedCostUsd"], (100e-6 + 20 * 5e-6) * 2 + 100e-6 + 30 * 5e-6)
        self.assertEqual(self.collect()["fiveHour"], result)

    def test_appends_truncation_and_replacement_preserve_previous_requests(self):
        self.write(self.row())
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 110)
        self.write(self.row("msg_two"), append=True)
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 220)
        self.write(self.row("msg_three"))
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 330)
        replacement = self.log.with_suffix(".replacement")
        self.write(self.row("msg_four"), path=replacement)
        replacement.replace(self.log)
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 440)

    def test_compaction_iterations_replace_outer_usage_and_include_cache_ttl(self):
        self.write(self.row(input_tokens=999999, iterations=[
            {"type": "compaction", "input_tokens": 200, "output_tokens": 20},
            {"type": "message", "input_tokens": 100, "output_tokens": 10,
             "cache_read_input_tokens": 300, "cache_creation_input_tokens": 80,
             "cache_creation": {"ephemeral_1h_input_tokens": 50}}]))
        result = self.collect()["fiveHour"]
        self.assertEqual(result["usedTokens"], 710)
        self.assertAlmostEqual(result["usedCostUsd"], 300e-6 + 30 * 5e-6 + 300e-7 + 30 * 1.25e-6 + 50 * 2e-6)
        self.assertNotIn("forecastTokens", result, "账本不再按经过时间推算额度")
        self.assertNotIn("forecastCostUsd", result)

    def test_unknown_prices_do_not_hide_tokens_or_invent_cost(self):
        self.write(self.row())
        self.request["prices"] = {}
        result = self.collect()["fiveHour"]
        self.assertEqual(result["usedTokens"], 110)
        self.assertIsNone(result["usedCostUsd"])

    def test_window_boundaries_and_replay_timestamp_do_not_move_spend(self):
        start = self.now - 9000000
        self.write(self.row("msg_old", at=start - 1), self.row("msg_edge", at=start),
                   self.row("msg_future", at=self.now + 1000))
        result = self.collect()
        self.assertEqual(result["fiveHour"]["usedTokens"], 110)
        self.assertEqual(result["sevenDay"]["usedTokens"], 220)
        self.write(self.row("msg_old"), append=True)
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 110)
        self.request["nowMs"] += 8 * 86400000
        self.request["windows"] = [{"key": "fiveHour", "durationMs": 18000000,
                                   "resetsAt": self.request["nowMs"] + 9000000}]
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 0)

    def test_partial_line_is_unknown_until_complete_without_double_counting(self):
        row = json.dumps(self.row())
        self.log.write_text(row[:80], encoding="utf-8")
        self.assertIsNone(self.collect()["fiveHour"]["usedTokens"])
        with self.log.open("a", encoding="utf-8") as stream:
            stream.write(row[80:] + "\n")
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 110)

    def test_scan_budget_resumes_incrementally_and_unreadable_directory_is_not_zero(self):
        self.write(self.row(), self.row("msg_two"))
        with patch.object(usage_namespace["time"], "monotonic", side_effect=[0, 0, 0, 13]):
            self.assertIsNone(self.collect()["fiveHour"]["usedTokens"])
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 220)
        def denied_walk(root, **options):
            options["onerror"](PermissionError("fixture"))
            return []
        with patch.object(usage_namespace["os"], "walk", side_effect=denied_walk):
            self.assertIsNone(self.collect()["fiveHour"]["usedTokens"])
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 220)

    def test_invalid_usage_can_be_repaired_and_never_becomes_fake_zero(self):
        incomplete = self.row()
        incomplete["message"]["usage"] = {}
        self.write(incomplete)
        self.assertIsNone(self.collect()["fiveHour"]["usedTokens"])
        self.write(self.row(), append=True)
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 110)
        self.write(self.row(output_tokens=-1), self.row("msg_bad", output_tokens=True))
        self.assertIsNone(self.collect()["fiveHour"]["usedTokens"])
        self.write(self.row("msg_bad"))
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 220)

    def test_synthetic_errors_and_nonassistant_rows_are_not_billed(self):
        synthetic = self.row("msg_synthetic")
        synthetic["message"]["model"] = "<synthetic>"
        api_error = self.row("msg_error")
        api_error["isApiErrorMessage"] = True
        self.write(synthetic, api_error, {"type": "user", "message": "assistant"},
                   ["assistant"], self.row())
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 110)

    def test_malformed_line_stays_unknown_until_rewrite_repairs_it(self):
        self.log.write_text('{"type":"assistant",broken\n', encoding="utf-8")
        self.assertIsNone(self.collect()["fiveHour"]["usedTokens"])
        self.write(self.row())
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 110)

    def test_large_numbers_and_unrecognized_tiers_remain_safe(self):
        self.assertFalse(usage_namespace["number"](10 ** 1000))
        self.write(self.row(service_tier={"invalid": True}))
        result = self.collect()["fiveHour"]
        self.assertEqual(result["usedTokens"], 110)
        self.assertIsNone(result["usedCostUsd"])

    def test_prices_update_without_rescanning_or_changing_tokens(self):
        self.write(self.row())
        original = self.collect()["fiveHour"]
        self.request["prices"]["test-model"]["input_cost_per_token"] *= 2
        with patch.dict(usage_namespace, {"read_events": MagicMock(side_effect=AssertionError("无需重新读正文"))}):
            result = self.collect()["fiveHour"]
        self.assertEqual(result["usedTokens"], original["usedTokens"])
        self.assertAlmostEqual(result["usedCostUsd"], original["usedCostUsd"] + 100e-6)

    def test_table_driven_long_context_tier_fast_and_geo_prices(self):
        row = self.row(input_tokens=150000, service_tier="priority", inference_geo="us")
        self.write(row)
        self.request["prices"]["test-model"].update({
            "input_cost_per_token_above_100k_tokens_priority": 0.000004,
            "output_cost_per_token_above_100k_tokens_priority": 0.00002})
        self.assertAlmostEqual(self.collect()["fiveHour"]["usedCostUsd"], (150000 * 4e-6 + 10 * 2e-5) * 1.1)

    def test_only_valid_windows_are_exported_and_parallel_ledger_updates_are_serialized(self):
        self.write(self.row())
        self.collect()
        database = usage_namespace["sqlite3"].connect(self.cache)
        try:
            database.execute("BEGIN IMMEDIATE")
            with self.assertRaises(usage_namespace["sqlite3"].OperationalError):
                self.collect()
            database.rollback()
        finally:
            database.close()
        self.assertEqual(self.collect()["fiveHour"]["usedTokens"], 110)
        self.request["windows"] = [{"key": "expired", "durationMs": 18000000, "resetsAt": self.now - 1}]
        self.assertEqual(self.collect(), {})

    def test_token_001_advisor_null_cache_unmetered_nonstandard_id_geo_and_historical_bad_line(self):
        self.request["prices"] = {
            "claude-sonnet-5-5": {
                "input_cost_per_token": 3e-6,
                "output_cost_per_token": 1.5e-5,
                "cache_read_input_token_cost": 3e-7,
                "cache_creation_input_token_cost": 3.75e-6,
                "input_cost_per_token_priority": 6e-6,
                "output_cost_per_token_priority": 3e-5,
                "regional_processing_uplift_multiplier_us": 1.1,
            }
        }
        # 7 小时前的损坏日志文件（在 7d 窗口内、早于 5h 窗口起点）：不得污染 5h，同时诚实标 7d 未知。
        old_bad = self.root / "old-bad.jsonl"
        old_bad.write_text('{"type":"assistant", corrupted\n', encoding="utf-8")
        old_sec = (self.now - 25_000_000) / 1000.0
        os.utime(old_bad, (old_sec, old_sec))

        rows = [
            {
                "type": "assistant", "uuid": "u-unmetered", "timestamp": self.now - 5000, "isUnmetered": True,
                "message": {"id": "req-unmetered", "model": "claude-sonnet-5-5",
                            "usage": {"input_tokens": 9999, "output_tokens": 999}},
            },
            # 非标准 message.id 分块流式行：按字段取 max（100+25=125）并套用 fast + us 区域加成
            {
                "type": "assistant", "uuid": "u-split-1", "timestamp": self.now - 4000,
                "message": {"id": "custom-req-42", "model": "anthropic.claude-sonnet-5-5-v1:0",
                            "usage": {"input_tokens": 100, "output_tokens": 5, "service_tier": "fast", "inference_geo": "us"}},
            },
            {
                "type": "assistant", "uuid": "u-split-2", "timestamp": self.now - 3000,
                "message": {"id": "custom-req-42", "model": "anthropic.claude-sonnet-5-5-v1:0",
                            "usage": {"input_tokens": 0, "output_tokens": 25, "cache_read_input_tokens": None,
                                      "cache_creation_input_tokens": None, "service_tier": "fast", "inference_geo": "us"}},
            },
            # advisor_message / fallback_message 纳入；未知辅助类型忽略
            {
                "type": "assistant", "uuid": "u-iter", "timestamp": self.now - 2000,
                "message": {"id": "req-iter", "model": "claude-sonnet-5-5",
                            "usage": {"input_tokens": 999999, "output_tokens": 999, "iterations": [
                                {"type": "advisor_message", "input_tokens": 50, "output_tokens": 10},
                                {"type": "fallback_message", "input_tokens": 40, "output_tokens": 5, "cache_read_input_tokens": 20},
                                {"type": "unknown_aux", "input_tokens": 777, "output_tokens": 77},
                            ]}},
            },
        ]
        self.write(*rows)
        out = self.collect()
        self.assertEqual(out["fiveHour"]["usedTokens"], 250)
        expected_cost = ((100 * 6e-6 + 25 * 3e-5) * 1.1
                         + (50 * 3e-6 + 10 * 1.5e-5)
                         + (40 * 3e-6 + 5 * 1.5e-5 + 20 * 3e-7))
        self.assertAlmostEqual(out["fiveHour"]["usedCostUsd"], expected_cost, places=12)
        self.assertIsNone(out["sevenDay"]["usedTokens"])
        self.assertIsNone(out["sevenDay"]["usedCostUsd"])

    def test_token_001_parse_time_accepts_pre_py311_fractional_seconds_and_lowercase_z(self):
        parse_time = usage_namespace["timestamp"]
        base = parse_time("2026-12-06T01:02:03Z")
        self.assertIsNotNone(base)
        self.assertEqual(parse_time("2026-12-06T01:02:03z"), base)
        self.assertEqual(parse_time("2026-12-06T01:02:03.5z"), base + 500)
        self.assertEqual(parse_time("2026-12-06T01:02:03.12345Z"), base + 123)
        self.assertEqual(parse_time("2026-12-06T01:02:03.123456789+00:00"), base + 123)

    def test_token_001_price_candidates_align_with_models_dev_claude_4_0_and_kimi(self):
        candidates = usage_namespace["_price_candidates"]
        self.assertIn("anthropic/claude-sonnet-4-0", candidates("claude-sonnet-4-20250514"))
        self.assertIn("anthropic/claude-sonnet-4-0", candidates("claude-sonnet-4[1m]"))
        self.assertIn("anthropic/claude-opus-4-0", candidates("us.anthropic.claude-opus-4-20250514-v1:0"))
        self.assertIn("anthropic/claude-sonnet-4-0", candidates("us.anthropic.claude-sonnet-4-20250514-v1:0[1m]"))
        self.assertIn("anthropic/claude-opus-4-0", candidates("global.anthropic.claude-opus-4-20250514-v1:0[1m]"))
        self.assertIn("anthropic/claude-sonnet-4-0", candidates("us.anthropic.claude-sonnet-4-20250514-v1:0-thinking"))
        self.assertIn("claude-sonnet-4", candidates("claude-sonnet-4-0-20250514"))
        self.assertIn("anthropic/claude-3-5-sonnet", candidates("claude-sonnet-3-5"))
        self.assertIn("moonshot/kimi-k3", candidates("k3"))

        # 删除窗口内的损坏文件后，SQLite 账本仍应保留其 bad_at 避免窗口伪“痊愈”。
        bad = self.root / "deleted-bad.jsonl"
        bad.write_text('{"type":"assistant", broken\n', encoding="utf-8")
        self.write(self.row())
        first = self.collect()
        self.assertIsNone(first["fiveHour"]["usedTokens"])
        bad.unlink()
        after_delete = self.collect()
        self.assertIsNone(after_delete["fiveHour"]["usedTokens"])


class HistoryEditTests(unittest.TestCase):
    def read(self, rows):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / "session.jsonl"
        path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        native = SdkReader("unused", "00000000-0000-4000-8000-000000000001")
        native.log_path = path
        native.read_messages()
        return native

    def rows(self):
        return [
            {"type": "user", "uuid": "a", "parentUuid": None, "message": {"content": "问题A"}},
            {"type": "attachment", "uuid": "hidden-context", "parentUuid": "a",
             "attachment": {"type": "context"}},
            {"type": "assistant", "uuid": "aa", "parentUuid": "hidden-context",
             "message": {"id": "request-a", "model": "test-model", "content": [{"type": "text", "text": "回复A"}],
                         "usage": {"input_tokens": 100, "output_tokens": 10}}},
            {"type": "user", "uuid": "b", "parentUuid": "aa", "message": {"content": "很长的问题B"}},
            {"type": "assistant", "uuid": "bb", "parentUuid": "b",
             "message": {"id": "request-b", "model": "test-model", "content": [{"type": "text", "text": "回复B"}],
                         "usage": {"input_tokens": 200, "output_tokens": 20}}},
            {"type": "system", "uuid": "done", "parentUuid": "bb", "subtype": "turn_duration"},
        ]

    def test_native_rewind_selects_current_parent_chain_and_retains_numeric_usage_only(self):
        rows = self.rows() + [
            {"type": "user", "uuid": "replacement", "parentUuid": "aa", "message": {"content": "修改的问题B"}},
            {"type": "assistant", "uuid": "new-reply", "parentUuid": "replacement",
             "message": {"content": [{"type": "text", "text": "新回复"}]}}
        ]
        native = self.read(rows)
        self.assertEqual([row["uuid"] for row in native.messages], ["a", "aa", "replacement", "new-reply"])
        self.assertEqual(native.retired_usage[0]["message"], {
            "id": "request-b", "model": "test-model", "usage": {"input_tokens": 200, "output_tokens": 20}})
        native.read_messages()
        self.assertEqual([row["uuid"] for row in native.messages], ["a", "aa", "replacement", "new-reply"])
        self.assertTrue(all("content" not in row["message"] for row in native.retired_usage))


    def test_new_input_after_rewind_is_confirmed_by_append_offset_instead_of_old_index(self):
        native = self.read(self.rows())
        native.pending = [{"clientUserMessageId": "edited-client", "_nativeText": "修改后的问题B",
                           "_after": len(native.messages), "_afterOffset": native.log_offset}]
        with native.log_path.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({"type": "user", "uuid": "new-input", "parentUuid": "aa",
                                     "message": {"content": "修改后的问题B"}}) + "\n")
        native.read_messages()
        self.assertEqual([row["uuid"] for row in native.messages], ["a", "aa", "new-input"])
        self.assertEqual(native.clients["new-input"], "edited-client")
        self.assertEqual(native.pending, [])

    def test_editing_first_message_and_compaction_keep_distinct_history_semantics(self):
        native = self.read(self.rows() + [
            {"type": "user", "uuid": "new-root", "parentUuid": None, "message": {"content": "新起点"}},
            {"type": "system", "uuid": "compact", "parentUuid": None, "subtype": "compact_boundary"},
            {"type": "user", "uuid": "summary", "parentUuid": "compact", "isCompactSummary": True,
             "message": {"content": "内部摘要"}},
            {"type": "user", "uuid": "next", "parentUuid": "summary", "message": {"content": "继续"}},
        ])
        self.assertEqual([row["uuid"] for row in native.messages], ["new-root", "compact", "summary", "next"])
        self.assertFalse(next(row for row in native.messages if row["uuid"] == "summary")["nativeEditable"])
        self.assertEqual(len(native.retired_usage), 2)


    def test_structured_rewind_marker_cuts_branch_until_the_edited_message_arrives(self):
        marker = {"type": "last-prompt", "leafUuid": "aa", "explicit": True, "rewound": True, "cutUuid": "b"}
        native = self.read(self.rows() + [marker])
        self.assertEqual([row["uuid"] for row in native.messages], ["a", "aa"])
        self.assertEqual(native.history.current_head(), "aa")
        with native.log_path.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({"type": "user", "uuid": "edited", "parentUuid": "aa",
                                     "message": {"content": "修改后的问题B"}}) + "\n")
        native.read_messages()
        self.assertEqual([row["uuid"] for row in native.messages], ["a", "aa", "edited"])
        plain = self.read(self.rows() + [{"type": "last-prompt", "leafUuid": "done"},
                                         {"type": "last-prompt", "leafUuid": "aa", "explicit": True}])
        self.assertEqual([row["uuid"] for row in plain.messages], ["a", "aa", "b", "bb", "done"])

    def test_structured_rewind_uses_print_control_protocol_without_user_messages(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        cli = root / "claude"
        cli.write_text("\n".join([
            "#!/usr/bin/env python3",
            "import json, os, sys",
            "with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'calls.jsonl'), 'a') as log:",
            "    log.write(json.dumps({'argv': sys.argv[1:], 'cwd': os.getcwd()}) + '\\n')",
            "print(json.dumps({'type': 'system', 'subtype': 'noise'}), flush=True)",
            "for line in sys.stdin:",
            "    frame = json.loads(line)",
            "    request, identity = frame['request'], frame['request_id']",
            "    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'calls.jsonl'), 'a') as log:",
            "        log.write(json.dumps({'request': request}) + '\\n')",
            "    if request['subtype'] == 'initialize':",
            "        value = {'subtype': 'success', 'request_id': identity, 'response': {}}",
            "    elif request['target_message_uuid'] == 'unsupported':",
            "        value = {'subtype': 'error', 'request_id': identity, 'error': 'unknown subtype'}",
            "    elif request['last_seen_user_message_uuid'] != request['target_message_uuid']:",
            "        value = {'subtype': 'success', 'request_id': identity,",
            "                 'response': {'rewound': False, 'reason': 'unseen_later_turn'}}",
            "    else:",
            "        value = {'subtype': 'success', 'request_id': identity,",
            "                 'response': {'rewound': True, 'targetMessageUuid': request['target_message_uuid']}}",
            "    print(json.dumps({'type': 'control_response', 'response': value}), flush=True)",
        ]) + "\n", encoding="utf-8")
        cli.chmod(0o755)
        native = SdkReader(str(cli), "00000000-0000-4000-8000-000000000001")
        self.assertTrue(native.run_rewind("b", "b", str(root))["rewound"])
        self.assertTrue(native.delivery_started)
        with self.assertRaises(namespace["NativeError"]) as raised:
            native.run_rewind("b", "a", str(root))
        self.assertEqual(raised.exception.code, "ESTALE")
        self.assertFalse(native.delivery_started)
        with self.assertRaises(namespace["NativeError"]) as raised:
            native.run_rewind("unsupported", "unsupported", str(root))
        self.assertEqual(raised.exception.code, "EUNSUPPORTED")
        records = [json.loads(line) for line in (root / "calls.jsonl").read_text().splitlines()]
        launch = records[0]
        self.assertEqual(os.path.realpath(launch["cwd"]), os.path.realpath(root))
        self.assertEqual(launch["argv"][:6], ["-p", "--input-format", "stream-json", "--output-format",
                                              "stream-json", "--verbose"])
        self.assertEqual(launch["argv"][-2:], ["--resume", native.native_id])
        subtypes = [record["request"]["subtype"] for record in records if "request" in record]
        self.assertEqual(subtypes, ["initialize", "rewind_conversation"] * 3)

    def test_edit_preserves_and_deduplicates_all_original_images(self):
        native = self.read(self.rows())
        target = native.messages[0]
        target["web_images"] = [{"url": f"data:image/png;base64,{namespace['base64'].b64encode(bytes([i])).decode()}"}
                                for i in range(8)]
        target["message"]["content"] = [
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AA=="}}
        ]
        content = native.edit_content(target, "只修改文字")
        self.assertEqual(len(content), 9)
        self.assertEqual(content[0], {"type": "text", "text": "只修改文字"})
        target["web_images"] = [target["web_images"][0], target["web_images"][0]]
        self.assertEqual(len(native.edit_content(target, "重复添加的原图仍保留")), 3)

    def test_sdk_edit_lock_acquire_exempts_own_pid_and_rejects_external_holders(self):
        native = self.read(self.rows())
        lock_dir = tempfile.TemporaryDirectory()
        self.addCleanup(lock_dir.cleanup)
        native.lock_folder = Path(lock_dir.name)
        head = native.history.current_head()

        # 外部终端 PID 存在且与受控 PID 不同：必须拒绝且不泄漏锁。
        native.session_holders = lambda: [99999]
        with self.assertRaises(namespace["NativeError"]) as raised:
            native.sdk_edit_lock_acquire({"allowed_pid": 12345, "history_head": head})
        self.assertEqual(raised.exception.code, "ESESSIONOPEN")
        self.assertIsNone(native._held_edit_lock)

        # 仅自身受控 PID 持有会话：放行并持有跨进程 flock，二次并发加锁立即报 EBUSY。
        native.session_holders = lambda: [12345]
        self.assertEqual(
            native.sdk_edit_lock_acquire({"allowed_pid": 12345, "history_head": head}),
            {"locked": True},
        )
        self.assertIsNotNone(native._held_edit_lock)

        other = SdkReader("unused", native.native_id)
        other.lock_folder = native.lock_folder
        other.log_path = native.log_path
        other.read_messages()
        other.session_holders = lambda: [12345]
        with self.assertRaises(namespace["NativeError"]) as busy:
            other.sdk_edit_lock_acquire({"allowed_pid": 12345, "history_head": head})
        self.assertEqual(busy.exception.code, "EBUSY")

        # 回退确认后释放锁并应用 cut_before 裁剪兜底。
        self.assertEqual(
            native.sdk_edit_lock_release({"rewound": True, "target": "b"}),
            {"released": True},
        )
        self.assertIsNone(native._held_edit_lock)
        self.assertEqual([row["uuid"] for row in native.messages], ["a", "aa"])

        # 锁释放后，冷会话（allowed_pid=None）无外部持有者时可正常加锁并释放。
        other.session_holders = lambda: []
        self.assertEqual(
            other.sdk_edit_lock_acquire({"allowed_pid": None, "history_head": head}),
            {"locked": True},
        )
        self.assertEqual(other.sdk_edit_lock_release({"rewound": False}), {"released": True})


class SdkInterruptionTests(unittest.TestCase):
    """Claude Agent SDK 传输下 interrupt 产生的中断标记行（字段取自 CLI 2.1.329 的真实记录）。"""
    MARKER = "[Request interrupted by user]"

    def rows(self):
        return [
            {"type": "user", "uuid": "u1", "promptId": "p1", "message": {"content": [{"type": "text", "text": "SLOW"}]}},
            {"type": "assistant", "uuid": "a1", "parentUuid": "u1", "message": {"id": "msg_1", "content": [
                {"type": "text", "text": "slow-0"}]}},
        ]

    def marker(self, **overrides):
        row = {"type": "user", "uuid": "m1", "parentUuid": "a1", "promptId": "p1", "entrypoint": "sdk-cli",
               "userType": "external", "message": {"role": "user", "content": [{"type": "text", "text": self.MARKER}]}}
        row.update(overrides)
        return row

    def test_marker_written_by_an_sdk_interrupt_is_recognised_and_is_not_a_user_message(self):
        evidence = namespace["native_sdk_interruption"](self.marker(), self.rows())
        self.assertEqual(evidence["responseId"], "msg_1")
        row = {**self.marker(), "nativeSdkInterruption": evidence}
        self.assertTrue(namespace["native_interruption"](row))
        self.assertFalse(namespace["real_user"](row), "中断标记不能成为可编辑的用户消息")

    def test_marker_right_after_the_prompt_points_at_the_prompt_row(self):
        evidence = namespace["native_sdk_interruption"](self.marker(parentUuid="u1"), self.rows()[:1])
        self.assertEqual(evidence["responseId"], "u1")

    def test_the_same_words_typed_by_the_user_stay_an_ordinary_message(self):
        # 用户要求只认原生元数据：真人输入的新提示带 promptSource / turnOrigin / permissionMode，且有自己的 promptId。
        typed = self.marker(promptId="p2", promptSource="typed", turnOrigin="human", permissionMode="default")
        self.assertIsNone(namespace["native_sdk_interruption"](typed, self.rows()))
        self.assertIsNone(namespace["native_sdk_interruption"](self.marker(promptSource="typed"), self.rows()))
        self.assertTrue(namespace["real_user"](typed))

    def test_markers_without_the_native_evidence_are_not_recognised(self):
        recognise = namespace["native_sdk_interruption"]
        self.assertIsNone(recognise(self.marker(entrypoint="cli"), self.rows()), "终端传输沿用原有规则")
        self.assertIsNone(recognise(self.marker(entrypoint="other"), self.rows()), "入口不明的记录不认")
        self.assertIsNone(recognise(self.marker(promptId="unknown"), self.rows()))
        quoted = {"content": [{"type": "text", "text": "请解释 " + self.MARKER}]}
        self.assertIsNone(recognise(self.marker(message=quoted), self.rows()))

    def test_a_broken_parent_chain_still_belongs_to_the_prompt_it_shares_a_prompt_id_with(self):
        # 父节点链断了（被跳过的记录已超出保留上限等）不影响判定：promptId 已证明它属于该提示，
        # 被中断的位置取同一提示里最近的一行；没有共用 promptId 的仍不认（上一条用例）。
        evidence = namespace["native_sdk_interruption"](self.marker(parentUuid="missing"), self.rows())
        self.assertEqual(evidence, {"responseId": "u1", "source": "sdk-interrupt"})

    def test_marker_whose_parent_is_a_skipped_attachment_walks_up_to_the_real_message(self):
        # CLI 2.1.330：工具结果与中断标记之间写了 attachment，标记的父节点是附件，而附件不进入历史。
        recognise = namespace["native_sdk_interruption"]
        links = {"att-1": "a1", "att-2": "att-1"}
        evidence = recognise(self.marker(parentUuid="att-2"), self.rows(), links)
        self.assertEqual(evidence["responseId"], "msg_1", "穿过两条附件找到助手回复")
        # 没有父子关系记录时只能退到同一提示最近的一行，结果不同，说明上面确实是沿父链找到的。
        self.assertEqual(recognise(self.marker(parentUuid="att-2"), self.rows())["responseId"], "u1")

    def test_desktop_app_markers_are_recognised_and_other_hosts_are_not(self):
        recognise = namespace["native_sdk_interruption"]
        self.assertIsNotNone(recognise(self.marker(entrypoint="claude-desktop"), self.rows()))
        for entrypoint in ("claude-vscode", "mcp", "", None, 7):
            self.assertIsNone(recognise(self.marker(entrypoint=entrypoint), self.rows()), repr(entrypoint))


class SessionHoldersTests(unittest.TestCase):
    """别的进程持有原生会话时网页只读：只枚举 CLI 的进程登记，不抢占、不停止对方。"""

    NATIVE = "11111111-2222-4333-8444-555555555555"

    def register(self, root, pid, *, session=None, start=True, entrypoint="cli", kind="interactive"):
        directory = Path(root) / "sessions"
        directory.mkdir(parents=True, exist_ok=True)
        record = {"pid": pid, "sessionId": session or self.NATIVE, "entrypoint": entrypoint, "kind": kind}
        if start:
            record["procStart"] = namespace["native_process_start"](pid)
        (directory / f"{pid}.json").write_text(json.dumps(record), encoding="utf-8")

    def test_live_registered_process_holds_the_session_and_others_do_not(self):
        with tempfile.TemporaryDirectory() as root:
            self.register(root, os.getpid(), entrypoint="cli")
            holders = namespace["native_session_holders"](root, self.NATIVE)
            self.assertEqual(holders, [{"pid": os.getpid(), "entrypoint": "cli", "kind": "interactive",
                                        "started": namespace["native_process_start"](os.getpid()), "job": ""}])
            self.assertEqual(namespace["native_session_holders"](root, "99999999-2222-4333-8444-555555555555"), [])

    def test_stale_registration_never_counts_even_when_the_pid_is_reused(self):
        with tempfile.TemporaryDirectory() as root:
            # PID 仍存在但启动标识不同：旧登记属于已退出的进程，不能造成永久“已在另一个应用中打开”。
            self.register(root, os.getpid())
            record = Path(root) / "sessions" / f"{os.getpid()}.json"
            data = json.loads(record.read_text())
            data["procStart"] = "1"
            record.write_text(json.dumps(data), encoding="utf-8")
            self.assertEqual(namespace["native_session_holders"](root, self.NATIVE), [])
            # 进程已退出：登记残留也不算。
            dead = 4_194_000
            while Path(f"/proc/{dead}").exists():
                dead -= 1
            self.register(root, dead, start=False)
            self.assertEqual(namespace["native_session_holders"](root, self.NATIVE), [])
            # 损坏的登记文件按不存在处理，不抛错。
            (Path(root) / "sessions" / "broken.json").write_text("{", encoding="utf-8")
            self.assertEqual(namespace["native_session_holders"](root, self.NATIVE), [])

    def test_processes_started_by_this_program_are_not_external_holders(self):
        with tempfile.TemporaryDirectory() as root:
            host = Path(root) / "claude-sdk-host.py"
            # 宿主脚本启动一个子进程（相当于 CLI），子进程登记为该会话；它的父进程命令行里有宿主脚本路径。
            host.write_text(
                "import subprocess, sys, time\n"
                "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
                "print(child.pid, flush=True)\n"
                "time.sleep(30)\n", encoding="utf-8")
            process = subprocess.Popen([sys.executable, str(host), "--serve"], stdout=subprocess.PIPE, text=True)
            child = None
            try:
                child = int(process.stdout.readline())
                self.register(root, child, entrypoint="sdk-cli")
                self.assertEqual(len(namespace["native_session_holders"](root, self.NATIVE)), 1)
                self.assertEqual(namespace["native_session_holders"](root, self.NATIVE, [str(host)]), [])
                # 路径不完全相同的标记不能误伤：必须是命令行里的完整参数。
                self.assertEqual(len(namespace["native_session_holders"](root, self.NATIVE, [str(host) + "x", "claude"])), 1)
                self.assertEqual(len(namespace["native_session_holders"](root, self.NATIVE, [])), 1)
            finally:
                process.kill()
                process.wait()
                process.stdout.close()
                if child is not None:
                    with contextlib.suppress(ProcessLookupError):
                        os.kill(child, 9)

    def test_discovery_reports_holders_without_starting_anything(self):
        with tempfile.TemporaryDirectory() as root:
            self.register(root, os.getpid())
            discovery = NativeDiscovery(root)
            reply = discovery.control({"subtype": "holders", "native_id": self.NATIVE, "own": []})
            self.assertEqual([holder["pid"] for holder in reply["holders"]], [os.getpid()])
            with self.assertRaises(ValueError):
                discovery.control({"subtype": "holders", "native_id": "not-a-uuid"})
            with self.assertRaises(RuntimeError):
                discovery.control({"subtype": "holders", "native_id": self.NATIVE, "own": ["x"] * 9})

    def test_batch_occupancy_keeps_session_identity_and_refreshes_after_release(self):
        other = "99999999-2222-4333-8444-555555555555"
        with tempfile.TemporaryDirectory() as root:
            self.register(root, os.getpid())
            discovery = NativeDiscovery(root)
            request = {"subtype": "holders", "native_ids": [self.NATIVE, other], "own": []}
            self.assertEqual(discovery.control(request)["externalWriters"], {self.NATIVE: True, other: False})
            (Path(root) / "sessions" / f"{os.getpid()}.json").unlink()
            self.assertEqual(discovery.control(request)["externalWriters"], {self.NATIVE: False, other: False})
            for invalid in ["not-an-array", ["not-a-uuid"], [self.NATIVE] * 4097]:
                with self.assertRaises((ValueError, RuntimeError)):
                    discovery.control({**request, "native_ids": invalid})



class ReleaseHoldersTests(unittest.TestCase):
    """用户在会话里确认“关闭其他占用”后，结束登记为该会话且不属于本程序的 CLI 进程；全部用真实子进程验证。"""

    NATIVE = SessionHoldersTests.NATIVE

    def spawn(self, code="import time; time.sleep(60)", *, ready=False):
        """启动一个模拟 CLI 的长驻子进程；ready 为真时等它打印就绪行（例如已安装好信号处理）再返回。"""
        process = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE if ready else None, text=True)

        def cleanup():
            process.kill()
            process.wait()
            if process.stdout:
                process.stdout.close()
        self.addCleanup(cleanup)
        if ready:
            process.stdout.readline()
        return process

    def register(self, root, process, *, kind="interactive", entrypoint="cli", job=None, session=None):
        directory = Path(root) / "sessions"
        directory.mkdir(parents=True, exist_ok=True)
        record = {"pid": process.pid, "sessionId": session or self.NATIVE, "kind": kind, "entrypoint": entrypoint,
                  "procStart": namespace["native_process_start"](process.pid)}
        if job is not None:
            record["jobId"] = job
        (directory / f"{process.pid}.json").write_text(json.dumps(record), encoding="utf-8")

    def fake_cli(self, root, *, exit_code=0, kill_job_holder=True):
        """假的 claude：记录参数；收到 stop 时按登记结束对应后台任务的进程，模拟守护进程停止任务。"""
        script = Path(root) / "fake-claude.py"
        script.write_text(
            "import json, os, signal, sys\n"
            f"log = {str(Path(root) / 'cli-calls.json')!r}\n"
            "calls = json.load(open(log)) if os.path.exists(log) else []\n"
            "calls.append(sys.argv[1:]); json.dump(calls, open(log, 'w'))\n"
            f"if {kill_job_holder!r} and sys.argv[1:2] == ['stop']:\n"
            f"    for name in os.listdir({str(Path(root) / 'sessions')!r}):\n"
            f"        record = json.load(open(os.path.join({str(Path(root) / 'sessions')!r}, name)))\n"
            "        if record.get('jobId') == sys.argv[2]: os.kill(record['pid'], signal.SIGKILL)\n"
            f"sys.exit({exit_code})\n", encoding="utf-8")
        launcher = Path(root) / "fake-claude"
        launcher.write_text(f"#!/bin/sh\nexec {sys.executable} {script} \"$@\"\n", encoding="utf-8")
        launcher.chmod(0o755)
        return str(launcher), Path(root) / "cli-calls.json"

    def test_terminal_holder_is_terminated_and_reported(self):
        with tempfile.TemporaryDirectory() as root:
            process = self.spawn()
            self.register(root, process)
            result = namespace["release_native_holders"](root, self.NATIVE)
            self.assertEqual(result, {"released": [process.pid], "remaining": [], "stopFailed": []})
            self.assertEqual(process.wait(timeout=5), -15)
            self.assertEqual(namespace["native_session_holders"](root, self.NATIVE), [])

    def test_holder_ignoring_sigterm_is_killed_after_the_grace_period(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(namespace, {"RELEASE_TERM_WAIT": 0.3}):
            process = self.spawn("import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready', flush=True); time.sleep(60)",
                                 ready=True)
            self.register(root, process)
            result = namespace["release_native_holders"](root, self.NATIVE)
            self.assertEqual(result["released"], [process.pid])
            self.assertEqual(result["remaining"], [])
            self.assertEqual(process.wait(timeout=5), -9)

    def test_a_process_that_exited_but_is_not_yet_reaped_does_not_hold_the_session(self):
        with tempfile.TemporaryDirectory() as root:
            process = self.spawn()
            self.register(root, process)
            started = namespace["native_process_start"](process.pid)
            process.kill()  # 子进程已退出但父进程（本测试）还没回收：/proc 里仍有它，状态为 Z
            deadline = time.monotonic() + 3
            while not namespace["native_process_zombie"](process.pid) and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(namespace["native_process_zombie"](process.pid))
            self.assertEqual(namespace["native_session_holders"](root, self.NATIVE), [], "只剩进程表项，不再持有会话")
            self.assertFalse(namespace["native_holder_alive"]({"pid": process.pid, "started": started}))

    def test_only_this_sessions_foreign_holders_are_touched(self):
        with tempfile.TemporaryDirectory() as root:
            other_session = self.spawn()
            self.register(root, other_session, session="99999999-2222-4333-8444-555555555555")
            unregistered = self.spawn()
            stale = self.spawn()
            self.register(root, stale)
            record = Path(root) / "sessions" / f"{stale.pid}.json"
            data = json.loads(record.read_text())
            data["procStart"] = "1"  # 登记属于早已退出的进程，PID 现在是别的进程
            record.write_text(json.dumps(data), encoding="utf-8")
            result = namespace["release_native_holders"](root, self.NATIVE)
            self.assertEqual(result, {"released": [], "remaining": [], "stopFailed": []})
            for process in (other_session, unregistered, stale):
                self.assertIsNone(process.poll(), "不属于该会话的进程不能被结束")

    def test_programs_own_processes_are_never_released(self):
        with tempfile.TemporaryDirectory() as root:
            host = Path(root) / "claude-sdk-host.py"
            host.write_text(
                "import subprocess, sys, time\n"
                "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                "print(child.pid, flush=True)\n"
                "time.sleep(60)\n", encoding="utf-8")
            process = subprocess.Popen([sys.executable, str(host), "--serve"], stdout=subprocess.PIPE, text=True)
            child = int(process.stdout.readline())

            def cleanup():
                process.kill()
                process.wait()
                process.stdout.close()
                with contextlib.suppress(ProcessLookupError):
                    os.kill(child, signal.SIGKILL)
            self.addCleanup(cleanup)
            directory = Path(root) / "sessions"
            directory.mkdir()
            (directory / f"{child}.json").write_text(json.dumps(
                {"pid": child, "sessionId": self.NATIVE, "kind": "interactive", "entrypoint": "sdk-cli",
                 "procStart": namespace["native_process_start"](child)}), encoding="utf-8")
            result = namespace["release_native_holders"](root, self.NATIVE, [str(host)])
            self.assertEqual(result, {"released": [], "remaining": [], "stopFailed": []})
            self.assertTrue(Path(f"/proc/{child}").exists(), "Elves 自己宿主里的 CLI 不能被关闭")

    def test_process_whose_identity_changed_before_signalling_is_left_alone(self):
        with tempfile.TemporaryDirectory() as root:
            process = self.spawn()
            self.register(root, process)
            real = namespace["native_session_holders"]
            # 枚举之后 PID 被另一个进程复用：同一个 PID，启动标识不同，不能发信号。
            def reused(*args, **kwargs):
                return [{**holder, "started": "1"} for holder in real(*args, **kwargs)]
            with patch.dict(namespace, {"native_session_holders": reused, "RELEASE_TERM_WAIT": 0.2, "RELEASE_KILL_WAIT": 0.2}):
                result = namespace["release_native_holders"](root, self.NATIVE)
            self.assertIsNone(process.poll(), "启动标识不一致的进程不能被结束")
            self.assertEqual(result["released"], [])

    def test_background_job_is_stopped_with_claude_stop_so_the_daemon_cannot_respawn_it(self):
        with tempfile.TemporaryDirectory() as root:
            process = self.spawn()
            self.register(root, process, kind="bg", job="c729d632")
            cli, calls = self.fake_cli(root)
            result = namespace["release_native_holders"](root, self.NATIVE, [], cli)
            self.assertEqual(json.loads(calls.read_text()), [["stop", "c729d632"]])
            self.assertEqual(result, {"released": [process.pid], "remaining": [], "stopFailed": []})
            self.assertEqual(process.wait(timeout=5), -9, "进程由原生 stop 结束，而不是我们发信号")

    def test_a_failed_claude_stop_is_reported_but_the_process_is_still_terminated(self):
        with tempfile.TemporaryDirectory() as root:
            process = self.spawn()
            self.register(root, process, kind="bg", job="c729d632")
            cli, calls = self.fake_cli(root, exit_code=1, kill_job_holder=False)
            result = namespace["release_native_holders"](root, self.NATIVE, [], cli)
            self.assertEqual(result["stopFailed"], ["c729d632"])
            self.assertEqual(result["released"], [process.pid])
            self.assertEqual(process.wait(timeout=5), -15)

    def test_untrusted_job_ids_never_reach_the_command_line(self):
        with tempfile.TemporaryDirectory() as root:
            process = self.spawn()
            self.register(root, process, kind="bg", job="--help")
            cli, calls = self.fake_cli(root)
            result = namespace["release_native_holders"](root, self.NATIVE, [], cli)
            self.assertFalse(calls.exists(), "登记里的 jobId 不是 8 位十六进制时不能传给 claude stop")
            self.assertEqual(result["released"], [process.pid])

    def test_terminal_holders_do_not_wait_for_background_job_shutdown(self):
        with tempfile.TemporaryDirectory() as root:
            process = self.spawn()
            self.register(root, process)
            cli, calls = self.fake_cli(root)
            started = time.monotonic()
            namespace["release_native_holders"](root, self.NATIVE, [], cli)
            self.assertFalse(calls.exists(), "没有后台任务持有者时不调用 claude")
            self.assertLess(time.monotonic() - started, 3, "终端持有者收到 SIGTERM 后即可退出，不能先空等")
            self.assertEqual(process.wait(timeout=5), -15)

    def test_discovery_control_runs_the_release_with_its_cli_and_validates_input(self):
        with tempfile.TemporaryDirectory() as root:
            process = self.spawn()
            self.register(root, process)
            discovery = NativeDiscovery(root, "unused-cli")
            reply = discovery.control({"subtype": "release_holders", "native_id": self.NATIVE, "own": []})
            self.assertEqual(reply["released"], [process.pid])
            with self.assertRaises(ValueError):
                discovery.control({"subtype": "release_holders", "native_id": "not-a-uuid"})
            with self.assertRaises(RuntimeError):
                discovery.control({"subtype": "release_holders", "native_id": self.NATIVE, "own": ["x"] * 9})


class SdkHostConnectionTests(unittest.TestCase):
    """宿主对 Harness 连接的超时只能限制发送，读取必须保持阻塞。

    真实联调里，计划确认等待超过一分钟时宿主丢掉了 Harness 连接：网页显示会话空闲、审批请求消失，CLI 仍在等回答。"""

    def load_host(self):
        # 与其他样例一样直接执行源码，不经导入机制，避免在源码目录留下字节码缓存。
        path = Path(__file__).resolve().parents[1] / "crates/elves-harness/src/claude_sdk/host.py"
        scope = {"__name__": "claude_sdk_host_test"}
        exec(compile(path.read_text(encoding="utf-8"), str(path), "exec"), scope)
        return scope

    def test_background_start_time_survives_replay_and_completion_clears_cached_registry(self):
        scope = self.load_host()
        host = scope["Host"]("00000000-0000-4000-8000-000000000002", {})
        with patch("time.time", return_value=100):
            started = {"type": "system", "subtype": "task_started", "task_id": "a",
                       "task_type": "local_bash", "description": "等待结束"}
            host.observe(started)
        self.assertEqual(started["_elvesTaskStartedAtMs"], 100_000)
        with patch("time.time", return_value=200):
            repeated = {"type": "system", "subtype": "task_started", "task_id": "a"}
            host.observe(repeated)
        self.assertEqual(repeated["_elvesTaskStartedAtMs"], 100_000)
        host.observe({"type": "system", "subtype": "background_tasks_changed",
                      "tasks": [{"task_id": "a", "task_type": "local_bash"}]})
        host.observe({"type": "system", "subtype": "task_notification", "task_id": "a", "status": "running"})
        self.assertIn("a", host.started)
        host.observe({"type": "system", "subtype": "task_notification", "task_id": "a", "status": "completed"})
        self.assertNotIn("a", host.started)
        self.assertEqual(host.last["tasks"]["tasks"], [])

    def test_foreground_start_time_is_replayed_when_the_command_later_moves_to_background(self):
        scope = self.load_host()
        host = scope["Host"]("00000000-0000-4000-8000-000000000003", {})
        with patch("time.time", return_value=100):
            host.observe({"type": "system", "subtype": "task_started", "task_id": "a",
                          "task_type": "local_bash", "is_backgrounded": False})
        host.observe({"type": "system", "subtype": "background_tasks_changed", "tasks": []})
        self.assertNotIn("a", host.started)
        registry = {"type": "system", "subtype": "background_tasks_changed",
                    "tasks": [{"task_id": "a", "task_type": "local_bash", "description": "命令"}]}
        host.observe(registry)
        self.assertEqual(registry["tasks"][0]["_elvesTaskStartedAtMs"], 100_000)
        self.assertEqual(host.last["tasks"]["tasks"][0]["_elvesTaskStartedAtMs"], 100_000)
        host.observe({"type": "system", "subtype": "task_notification", "task_id": "a", "status": "completed"})
        self.assertNotIn("a", host.task_started_at)

    def test_host_first_tokens_records_main_message_start_ttft_and_filters_invalid_or_foreign(self):
        host_type = self.load_host()["Host"]
        session = "00000000-0000-4000-8000-000000000003"
        host = host_type(session, {"argv": ["claude", "--session-id", session]})
        start = lambda mid, ttft, **extra: {
            "type": "stream_event",
            "session_id": session,
            "ttft_ms": ttft,
            "event": {"type": "message_start", "message": {"id": mid}},
            **extra,
        }
        host.observe(start("msg-1", 405.4))
        self.assertEqual(host.first_tokens, {"msg-1": 405})
        self.assertEqual(
            host.last["first_tokens"],
            {"type": "host_first_tokens", "session_id": session,
             "messages": [{"message_id": "msg-1", "first_token_ms": 405}]},
        )
        # 重复 message_id 保留首次值，不覆写。
        host.observe(start("msg-1", 999))
        self.assertEqual(host.first_tokens["msg-1"], 405)
        # 第二笔请求按顺序追加。
        host.observe(start("msg-2", 612.6))
        self.assertEqual(
            host.last["first_tokens"]["messages"],
            [{"message_id": "msg-1", "first_token_ms": 405},
             {"message_id": "msg-2", "first_token_ms": 613}],
        )
        # 子代理、他会话、旧版缺 ttft_ms、非法值和非 message_start 事件均忽略。
        for bad in (
            start("sub", 100, parent_tool_use_id="toolu_sub"),
            start("other", 100, session_id="other"),
            {"type": "stream_event", "session_id": session,
             "event": {"type": "message_start", "message": {"id": "old-cli"}}},
            start("neg", -1),
            start("huge", 90_000_000),
            start("bool", True),
            {"type": "stream_event", "session_id": session, "ttft_ms": 100,
             "event": {"type": "content_block_delta", "delta": {"text": "x"}}},
        ):
            host.observe(bad)
        self.assertEqual(list(host.first_tokens.keys()), ["msg-1", "msg-2"])

    def test_request_clock_records_start_time_across_blocks_hooks_retries_and_reset(self):
        root = Path(__file__).resolve().parents[1]
        shared_path = root / "crates/elves-harness/src/claude_shared.py"
        scope = {"__name__": "claude_shared_clock_test"}
        exec(compile(shared_path.read_text(encoding="utf-8"), str(shared_path), "exec"), scope)
        iso = lambda ms: time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ms // 1000)) + f".{ms % 1000:03d}Z"
        base = 1_766_400_000_000
        rows = [
            {"type": "user", "uuid": "u1", "timestamp": iso(base + 1_000),
             "message": {"role": "user", "content": "hi"}},
            {"type": "attachment", "uuid": "a1", "timestamp": iso(base + 5_000),
             "attachment": {"type": "environment"}},
            {"type": "attachment", "uuid": "a2", "timestamp": iso(base + 2_000),
             "attachment": {"type": "prompt_snapshot"}},
            {"type": "attachment", "uuid": "a3", "timestamp": iso(base + 2_500),
             "attachment": {"type": "hook_additional_context"}},
            {"type": "attachment", "uuid": "a4", "timestamp": iso(base + 6_000),
             "attachment": {"type": "deferred_tools_record"}},
            {"type": "attachment", "uuid": "a5", "timestamp": iso(base + 500),
             "attachment": {"type": "queued_command", "commandMode": "prompt", "content": "steer"}},
            {"type": "assistant", "uuid": "m1a", "parentUuid": "u1", "timestamp": iso(base + 4_000),
             "message": {"id": "msg_1", "role": "assistant", "model": "claude-opus-5-6",
                         "content": [{"type": "thinking", "thinking": "..."}],
                         "usage": {"input_tokens": 10, "output_tokens": 20}}},
            {"type": "user", "uuid": "tr1", "parentUuid": "m1a", "timestamp": iso(base + 4_200),
             "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}},
            {"type": "assistant", "uuid": "m1b", "parentUuid": "tr1", "timestamp": iso(base + 4_500),
             "message": {"id": "msg_1", "role": "assistant", "model": "claude-opus-5-6",
                         "content": [{"type": "text", "text": "done"}],
                         "usage": {"input_tokens": 10, "output_tokens": 50}}},
            {"type": "system", "subtype": "api_error", "uuid": "e1", "timestamp": iso(base + 5_000), "retryInMs": 3_000},
            {"type": "assistant", "uuid": "m2", "parentUuid": "m1b", "timestamp": iso(base + 10_000),
             "message": {"id": "msg_2", "role": "assistant", "model": "claude-opus-5-6",
                         "content": [{"type": "text", "text": "after retry"}],
                         "usage": {"input_tokens": 10, "output_tokens": 30}}},
            {"type": "assistant", "uuid": "syn1", "parentUuid": "m2", "timestamp": iso(base + 11_000),
             "message": {"role": "assistant", "model": "<synthetic>", "content": [{"type": "text", "text": "err"}]}},
            {"type": "assistant", "uuid": "noid1", "parentUuid": "syn1", "timestamp": iso(base + 13_000),
             "message": {"role": "assistant", "model": "claude-opus-5-6",
                         "content": [{"type": "text", "text": "no id"}],
                         "usage": {"input_tokens": 5, "output_tokens": 10}}},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            project_dir = Path(tmp) / "projects" / "demo"
            project_dir.mkdir(parents=True)
            sid = "00000000-0000-4000-8000-000000000099"
            log = project_dir / f"{sid}.jsonl"
            log.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            with patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": tmp}, clear=False):
                session = scope["NativeSession"]("/bin/false", sid)
                session.read_messages()
                by_uuid = {r["uuid"]: r for r in session.messages}
                self.assertEqual(by_uuid["m1a"]["requestStartedAtMs"], base + 2_500)
                self.assertEqual(by_uuid["m1b"]["requestStartedAtMs"], base + 2_500)
                self.assertEqual(by_uuid["m2"]["requestStartedAtMs"], base + 8_000)
                self.assertNotIn("requestStartedAtMs", by_uuid["syn1"])
                self.assertEqual(by_uuid["noid1"]["requestStartedAtMs"], base + 11_000)
                # 文件重写后 RequestClock 必须同步重置，不沿用旧文件更晚的 ready_at。
                earlier = [
                    {"type": "user", "uuid": "u-new", "timestamp": iso(base + 100),
                     "message": {"role": "user", "content": "fresh"}},
                    {"type": "assistant", "uuid": "m-new", "parentUuid": "u-new", "timestamp": iso(base + 900),
                     "message": {"id": "msg_new", "role": "assistant", "model": "claude-opus-5-6",
                                 "content": [{"type": "text", "text": "ok"}],
                                 "usage": {"input_tokens": 1, "output_tokens": 2}}},
                ]
                log.write_text("\n".join(json.dumps(r) for r in earlier) + "\n", encoding="utf-8")
                session.read_messages()
                by_uuid2 = {r["uuid"]: r for r in session.messages}
                self.assertEqual(by_uuid2["m-new"]["requestStartedAtMs"], base + 100)

    def attach_cli(self, host, command, *, ready=False):
        cli = host.cli = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        # addCleanup 按逆序执行；断言中途失败也要先终止并回收子进程，再关管道。
        self.addCleanup(cli.stdout.close)
        self.addCleanup(cli.stdin.close)
        self.addCleanup(cli.wait)
        self.addCleanup(cli.kill)
        if ready:
            self.assertEqual(cli.stdout.readline().strip(), b"ready")
        server, client = socket.socketpair(socket.AF_UNIX)
        self.addCleanup(client.close)
        host.attach(server)
        reader = client.makefile("rb")
        self.addCleanup(reader.close)
        self.assertEqual(json.loads(reader.readline())["type"], "host_hello")
        return server, client, reader

    def test_connections_open_only_after_the_cli_has_started_or_failed(self):
        """宿主先启动完 CLI 再开放连接。曾经顺序相反：Harness 恰好在启动途中连上，收到没有原因的 host_exit，
        新建或恢复会话偶尔报“宿主没有响应”。"""
        for argv, expected, reason in ((["cat"], "host_hello", ""),
                                       (["/missing/claude"], "host_exit", "/missing/claude")):
            with self.subTest(expected=expected), tempfile.TemporaryDirectory() as root:
                path = str(Path(root) / "host.sock")
                scope = self.load_host()
                scope["socket_path"] = lambda _session, path=path: path
                host = scope["Host"]("00000000-0000-4000-8000-000000000004", {"argv": argv, "cwd": "/"})
                start_cli = host.start_cli
                host.start_cli = lambda start=start_cli: (time.sleep(0.3), start())  # 拖慢启动，保证连接先到
                runner = threading.Thread(target=host.run, daemon=True)
                runner.start()
                deadline = time.monotonic() + 5
                while True:
                    client = socket.socket(socket.AF_UNIX)
                    try:
                        client.connect(path)
                        break
                    except (FileNotFoundError, ConnectionRefusedError):
                        client.close()
                        self.assertLess(time.monotonic(), deadline, "宿主一直没有开放连接")
                        time.sleep(0.02)
                with client, client.makefile("rb") as reader:
                    frame = json.loads(reader.readline())
                host.detached_at = 0.0  # 不等宿主的空闲时限，立刻收尾
                runner.join(timeout=5)
                self.assertFalse(runner.is_alive())
                self.assertEqual(frame["type"], expected)
                self.assertIn(reason, frame.get("error", ""))

    def test_a_silent_harness_is_not_dropped_by_a_read_timeout(self):
        scope = self.load_host()
        scope["CLIENT_SEND_TIMEOUT"] = 0.3
        host = scope["Host"]("00000000-0000-4000-8000-000000000000", {})
        # cat 充当 CLI：写入的内容原样回显，足以证明连接在沉默之后仍然双向可用。
        server, client, _ = self.attach_cli(host, ["cat"])
        # 读取方向不能有超时；旧实现 settimeout(60) 会在 Harness 沉默 60 秒后丢掉连接。
        self.assertIsNone(server.gettimeout())
        sending = server.getsockopt(socket.SOL_SOCKET, socket.SO_SNDTIMEO, 16)
        seconds, micros = struct.unpack("ll", sending)
        self.assertAlmostEqual(seconds + micros / 1_000_000, 0.3, places=1)

        time.sleep(1.0)  # 超过发送超时数倍的沉默
        self.assertIs(host.client, server)
        client.sendall(b'{"type":"user","message":"still attached"}\n')
        self.assertIn(b"still attached", host.cli.stdout.readline())


    def test_host_kill_ends_a_cli_that_ignores_stdin_close_and_sigterm(self):
        """CLI 不响应停止请求（用户点停止没有任何回执）时，Harness 发 host_kill：宿主先 SIGTERM，再补 SIGKILL。

        只关闭标准输入或只发 SIGTERM 对这样的 CLI 无效；host_stop 的收尾时限是 30 秒，强制结束不能再等。"""
        scope = self.load_host()
        scope["STOP_TIMEOUT"] = 0.4  # 生产值 30 秒；缩短只为测试不空等
        scope["KILL_GRACE"] = 0.4
        host = scope["Host"]("00000000-0000-4000-8000-000000000000", {})
        stubborn = ("import signal, sys, time\n"
                    "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                    "print('ready', flush=True)\n"
                    "time.sleep(60)\n")
        _, client, reader = self.attach_cli(host, [sys.executable, "-c", stubborn], ready=True)
        supervisor = threading.Thread(target=host.supervise, daemon=True)
        supervisor.start()

        started = time.monotonic()
        client.sendall(b'{"type":"host_kill"}\n')
        # 先 SIGTERM（被忽略），KILL_GRACE 之后 SIGKILL；返回码 -9 说明确实是强制结束。
        self.assertEqual(host.cli.wait(timeout=5), -9)
        self.assertLess(time.monotonic() - started, 3, "强制结束不能等满 STOP_TIMEOUT")
        exit_frame = json.loads(reader.readline())
        self.assertEqual(exit_frame["type"], "host_exit", "宿主要把 CLI 退出报告给 Harness，对端据此确认已退出")
        supervisor.join(timeout=3)
        self.assertFalse(supervisor.is_alive())


    def test_host_stop_keeps_the_connection_until_the_cli_has_really_exited(self):
        """Harness 发 host_stop 后要一直保持连接，直到宿主报告 CLI 退出：编辑历史消息据此确认 CLI 真正退净，
        再让读取器核对持有者。带多个 MCP 服务的实例收尾要数秒，提前认定退出会被“仍在其他 CLI 中打开”拒绝。"""
        scope = self.load_host()
        host = scope["Host"]("00000000-0000-4000-8000-000000000001", {})
        # 标准输入关闭后再收尾 0.8 秒才退出的 CLI。
        slow = "import sys, time\nprint('ready', flush=True)\nsys.stdin.read()\ntime.sleep(0.8)\n"
        _, client, reader = self.attach_cli(host, [sys.executable, "-c", slow], ready=True)
        supervisor = threading.Thread(target=host.supervise, daemon=True)
        supervisor.start()

        started = time.monotonic()
        client.sendall(b'{"type":"host_stop"}\n')
        # 写端保持打开：CLI 收尾期间不会有任何退出报告。
        client.settimeout(0.4)
        with self.assertRaises(socket.timeout):
            client.recv(1)
        client.settimeout(None)
        exit_frame = json.loads(reader.readline())
        self.assertEqual(exit_frame["type"], "host_exit")
        self.assertEqual(exit_frame["code"], 0)
        self.assertGreaterEqual(time.monotonic() - started, 0.7, "CLI 退出之后才报告")
        supervisor.join(timeout=3)
        self.assertFalse(supervisor.is_alive())

    def test_parent_session_env_vars_are_stripped_while_keeping_effort_and_syncing_rust_list(self):
        """WSL 宿主与读取器启动原生 Claude CLI 时须剥离全部 13 个父会话变量，保留 CLAUDE_EFFORT 与显式配置，
        且与 Rust 单源常量 CLAUDE_PARENT_SESSION_ENV_VARS 保持完全一致。"""
        import re

        root = Path(__file__).resolve().parents[1]
        host_scope = self.load_host()
        host_vars = host_scope["CLAUDE_PARENT_SESSION_ENV_VARS"]

        shared_path = root / "crates/elves-harness/src/claude_shared.py"
        shared_scope = {"__name__": "claude_shared_env_test"}
        exec(compile(shared_path.read_text(encoding="utf-8"), str(shared_path), "exec"), shared_scope)
        shared_vars = shared_scope["CLAUDE_PARENT_SESSION_ENV_VARS"]

        claude_rs = (root / "crates/elves-harness/src/claude.rs").read_text(encoding="utf-8")
        match = re.search(r"CLAUDE_PARENT_SESSION_ENV_VARS:\s*&\[&str\]\s*=\s*&\[(.*?)\];", claude_rs, re.S)
        self.assertIsNotNone(match, "claude.rs 中应定义 CLAUDE_PARENT_SESSION_ENV_VARS")
        rust_vars = frozenset(re.findall(r'"([A-Z0-9_]+)"', match.group(1)))

        self.assertEqual(len(rust_vars), 13)
        self.assertNotIn("CLAUDE_EFFORT", rust_vars)
        self.assertEqual(host_vars, rust_vars)
        self.assertEqual(shared_vars, rust_vars)

        polluted = {key: f"parent-{key}" for key in rust_vars}
        polluted["ClaudeCode"] = "1"
        polluted["claude_code_entrypoint"] = "claude-desktop"
        polluted["CLAUDE_EFFORT"] = "high"
        polluted["KEEP_USER_VAR"] = "ok"

        for clean_fn in (host_scope["_clean_claude_env"], shared_scope["_clean_claude_env"]):
            cleaned = clean_fn(polluted)
            for key in rust_vars:
                self.assertNotIn(key, cleaned)
            self.assertNotIn("ClaudeCode", cleaned)
            self.assertNotIn("claude_code_entrypoint", cleaned)
            self.assertEqual(cleaned["CLAUDE_EFFORT"], "high")
            self.assertEqual(cleaned["KEEP_USER_VAR"], "ok")

        # 真实通过 Host.start_cli() 启动子进程，验证父会话变量不会透传且 CLAUDE_EFFORT 与显式 env 正常生效。
        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "observed.json"
            inspect_script = (
                "import json, os, pathlib, sys; "
                "pathlib.Path(sys.argv[1]).write_text(json.dumps({k: os.environ.get(k) for k in "
                "['CLAUDECODE','CLAUDE_CODE_SESSION_ID','CLAUDE_CODE_BRIDGE_SESSION_ID',"
                "'CLAUDE_CODE_ENTRYPOINT','CLAUDE_EFFORT','CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS']}), encoding='utf-8')"
            )
            with patch.dict(os.environ, polluted, clear=False):
                host = host_scope["Host"](
                    "00000000-0000-4000-8000-000000000009",
                    {
                        "argv": [sys.executable, "-c", inspect_script, str(out_path)],
                        "cwd": "/",
                        "env": {"CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS": "1"},
                    },
                )
                host.start_cli()
                try:
                    self.assertEqual(host.cli.wait(timeout=5), 0)
                finally:
                    host.kill()
                    for stream in (host.cli.stdout, host.cli.stderr):
                        if stream is not None:
                            stream.close()
            observed = json.loads(out_path.read_text(encoding="utf-8"))
        self.assertIsNone(observed["CLAUDECODE"])
        self.assertIsNone(observed["CLAUDE_CODE_SESSION_ID"])
        self.assertIsNone(observed["CLAUDE_CODE_BRIDGE_SESSION_ID"])
        self.assertIsNone(observed["CLAUDE_CODE_ENTRYPOINT"])
        self.assertEqual(observed["CLAUDE_EFFORT"], "high")
        self.assertEqual(observed["CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS"], "1")


if __name__ == "__main__":
    unittest.main()
