"""Offline regressions: all model, process and HTTP calls are replaced."""
import io
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import roundtable_bridge as bridge
import antigravity_mcp_server as agy
import chatgpt_mcp_server as gpt


class BridgeTests(unittest.TestCase):
    def call_codex(self, events, code=0):
        output = "\n".join(json.dumps(e) for e in events)
        proc = subprocess.CompletedProcess([], code, output, "")
        with patch.object(bridge, "find_codex_exe", return_value="mock-codex"), \
             patch.object(bridge, "resolve_chatgpt_project_cwd", return_value=("", "")), \
             patch.object(bridge.subprocess, "run", return_value=proc):
            return bridge.call_chatgpt_discuss("Discuss this")

    @staticmethod
    def message(text="Progress only"):
        return {"type": "item.completed", "item": {"type": "agent_message", "text": text}}

    def test_failed_turn_with_text_is_not_success(self):
        res = self.call_codex([self.message(), {"type": "turn.failed", "error": {"message": "failed"}}], 1)
        self.assertFalse(res["ok"])
        self.assertEqual(res["reply"], "")
        self.assertEqual(res["partial_reply"], "Progress only")

    def test_missing_completion_is_not_success(self):
        self.assertFalse(self.call_codex([self.message()])["ok"])

    def test_nonzero_exit_overrides_completed_event(self):
        self.assertFalse(self.call_codex([self.message(), {"type": "turn.completed"}], 1)["ok"])

    def test_completed_turn_with_text_succeeds(self):
        res = self.call_codex([self.message("Final answer"), {"type": "turn.completed"}])
        self.assertTrue(res["ok"])
        self.assertEqual(res["reply"], "Final answer")

    def test_completed_without_text_is_failure(self):
        self.assertFalse(self.call_codex([{"type": "turn.completed"}])["ok"])

    def test_top_level_error_overrides_completed(self):
        res = self.call_codex([self.message(), {"type": "error", "message": "transport failed"}, {"type": "turn.completed"}])
        self.assertFalse(res["ok"])
        self.assertIn("transport failed", res["error"])

    def test_timeout_preserves_thread_and_partial_output(self):
        output = "\n".join(json.dumps(e) for e in [
            {"type": "thread.started", "thread_id": "recoverable-thread"}, self.message(),
        ]).encode()
        with patch.object(bridge, "find_codex_exe", return_value="mock-codex"), \
             patch.object(bridge, "resolve_chatgpt_project_cwd", return_value=("", "")), \
             patch.object(bridge.subprocess, "run", side_effect=subprocess.TimeoutExpired("mock", 1, output=output)):
            res = bridge.call_chatgpt_discuss("Discuss", timeout_sec=1)
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "timed_out")
        self.assertEqual(res["thread_id"], "recoverable-thread")
        self.assertEqual(res["partial_reply"], "Progress only")
        self.assertEqual(res["reply"], "")

    def test_invalid_explicit_project_never_starts_codex(self):
        with patch.object(bridge, "find_codex_exe", return_value="mock-codex"), \
             patch.object(bridge, "resolve_chatgpt_project_cwd", return_value=("", "")), \
             patch.object(bridge.subprocess, "run") as run:
            res = bridge.call_chatgpt_discuss("Discuss", project="missing-project")
        self.assertFalse(res["ok"])
        self.assertEqual(run.call_count, 0)

    def test_gemini_followup_omits_model_instead_of_forcing_pro(self):
        result = {"ok": True, "reply": "Done", "conversation_id": "mock-cid"}
        response = io.BytesIO(json.dumps(result).encode())
        with patch.object(bridge, "_load_sidecar_runtime", return_value={"url": "http://127.0.0.1:1"}), \
             patch.dict(bridge.os.environ, {"ROUNDTABLE_PEER_CALL": "0"}), \
             patch.object(bridge.urllib.request, "urlopen", return_value=response) as call:
            bridge.call_antigravity_discuss("Continue", conversation_id="mock-cid")
        payload = json.loads(call.call_args.args[0].data)
        self.assertEqual(payload["model"], "")

    def test_both_mcp_endpoints_report_error_and_preserve_partial(self):
        failure = {"ok": False, "status": "timed_out", "error": "Timed out", "reply": "", "partial_reply": "Incomplete", "conversation_id": "cid", "thread_id": "tid"}
        for server, name in [(agy, "antigravity_discuss"), (gpt, "chatgpt_discuss")]:
            with self.subTest(name=name), patch.object(bridge, "call_" + name, return_value=failure):
                result = server._handle_rpc({"id": 1, "method": "tools/call", "params": {"name": name, "arguments": {"prompt": "x"}}})["result"]
            self.assertTrue(result["isError"])
            self.assertEqual(result["structuredContent"]["partial_reply"], "Incomplete")
            self.assertIn("Incomplete", result["content"][0]["text"])

    def test_both_mcp_endpoints_preserve_success(self):
        success = {"ok": True, "status": "succeeded", "reply": "Complete", "conversation_id": "cid", "thread_id": "tid", "elapsed_sec": 1}
        for server, name in [(agy, "antigravity_discuss"), (gpt, "chatgpt_discuss")]:
            with self.subTest(name=name), patch.object(bridge, "call_" + name, return_value=success):
                result = server._handle_rpc({"id": 1, "method": "tools/call", "params": {"name": name, "arguments": {"prompt": "x"}}})["result"]
            self.assertFalse(result["isError"])
            self.assertEqual(result["structuredContent"]["reply"], "Complete")

    def test_antigravity_model_and_thinking_specs(self):
        cases = [
            ("Gemini 4 Carbon", "low", "gemini-4-carbon-low", "Gemini 4 Carbon (Low)"),
            ("Gemini 4 Argon", "medium", "gemini-4-argon-medium", "Gemini 4 Argon (Medium)"),
            ("Gemini3.8 Flash", "high", "gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"),
            ("Opus 5.5", "low", "claude-opus-5-5-low", "Opus 5.5 (Low)"),
            ("", "", "gemini-4-carbon-high", "Gemini 4 Carbon (High)"),
        ]
        for model, thinking, expected_id, expected_label in cases:
            spec = bridge.resolve_antigravity_model_spec(model, thinking, is_followup=False)
            self.assertTrue(spec["ok"], spec)
            self.assertEqual(spec["model_id"], expected_id)
            self.assertEqual(spec["display_label"], expected_label)

        self.assertFalse(bridge.resolve_antigravity_model_spec("bad-model", "", False)["ok"])
        self.assertFalse(bridge.resolve_antigravity_model_spec("Opus 5.5", "extreme", False)["ok"])
        self.assertFalse(bridge.resolve_antigravity_model_spec("Opus 5.5", "", True)["ok"])

    def test_chatgpt_discuss_passes_model_and_thinking_level(self):
        output = "\n".join(json.dumps(e) for e in [self.message("OK"), {"type": "turn.completed"}])
        proc = subprocess.CompletedProcess([], 0, output, "")
        with patch.object(bridge, "find_codex_exe", return_value="mock-codex"), \
             patch.object(bridge, "resolve_chatgpt_project_cwd", return_value=("", "")), \
             patch.object(bridge.subprocess, "run", return_value=proc) as run:
            res = bridge.call_chatgpt_discuss("Discuss", model="gpt-6.1-sol", thinking_level="low")
        self.assertTrue(res["ok"])
        cmd = run.call_args.args[0]
        self.assertIn("-m", cmd)
        self.assertIn("gpt-6.1-sol", cmd)
        self.assertIn("-c", cmd)
        self.assertIn('model_reasoning_effort="low"', cmd)

        with patch.object(bridge, "find_codex_exe", return_value="mock-codex"), \
             patch.object(bridge.subprocess, "run") as run2:
            bad = bridge.call_chatgpt_discuss("Discuss", thinking_level="invalid_effort")
        self.assertFalse(bad["ok"])
        self.assertEqual(run2.call_count, 0)

    def test_chatgpt_discuss_archives_in_dedicated_roundtable_dir_and_mounts_target_project(self):
        import tempfile

        output = "\n".join(json.dumps(e) for e in [self.message("OK"), {"type": "turn.completed"}])
        proc = subprocess.CompletedProcess([], 0, output, "")
        with tempfile.TemporaryDirectory() as target_proj_dir:
            with patch.object(bridge, "find_codex_exe", return_value="mock-codex"), \
                 patch.object(bridge, "resolve_chatgpt_project_cwd", return_value=(target_proj_dir, "target-proj")), \
                 patch.object(bridge.subprocess, "run", return_value=proc) as run:
                res = bridge.call_chatgpt_discuss("Check repo", project="target-proj")
            self.assertTrue(res["ok"])
            cmd = run.call_args.args[0]
            c_idx = cmd.index("-C")
            self.assertTrue(cmd[c_idx + 1].endswith("ai-roundtable"), cmd)
            add_idx = cmd.index("--add-dir")
            self.assertEqual(cmd[add_idx + 1], target_proj_dir)

    def test_antigravity_mcp_opus_output_has_no_gemini_label(self):
        opus_success = {
            "ok": True,
            "status": "succeeded",
            "reply": "Opus analysis result",
            "conversation_id": "opus-cid",
            "model_requested": "claude-opus-5-5-medium",
            "elapsed_sec": 2.1,
        }
        with patch.object(bridge, "call_antigravity_discuss", return_value=opus_success):
            result = agy._handle_rpc({
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "antigravity_discuss",
                    "arguments": {"prompt": "check", "model": "Opus 5.5", "thinking_level": "medium"},
                },
            })["result"]
        self.assertFalse(result["isError"])
        txt = result["content"][0]["text"]
        self.assertIn("Antigravity · Opus 5.5 (Medium)", txt)
        self.assertNotIn("Gemini", txt)

    def test_both_mcp_servers_expose_and_query_gemini_web_history(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmpdir:
            sample = {
                "id": "gweb_test999",
                "chatId": "test999",
                "title": "强化学习奖励塑形讨论",
                "url": "https://gemini.google.com/app/test999",
                "modelHint": "2.5 Pro",
                "createdAt": "2026-11-13T16:00:00+08:00",
                "updatedAt": "2026-11-13T16:05:00+08:00",
                "messageCount": 2,
                "firstUserMessage": "请问势能奖励塑形为什么不改变最优策略？",
                "messages": [
                    {"index": 1, "role": "user", "text": "请问势能奖励塑形为什么不改变最优策略？"},
                    {"index": 2, "role": "gemini", "text": "根据 Ng et al. 1999 定理，势函数差分在贝尔曼方程中相互抵消。"},
                ],
            }
            (Path(tmpdir) / "gweb_test999.json").write_text(
                json.dumps(sample, ensure_ascii=False), encoding="utf-8"
            )
            with patch.dict("os.environ", {"GEMINI_WEB_HISTORY_DIR": tmpdir}):
                for srv in (gpt, agy):
                    tools = [
                        t["name"]
                        for t in srv._handle_rpc({"id": 1, "method": "tools/list"})["result"]["tools"]
                    ]
                    self.assertIn("gemini_web_list_conversations", tools)
                    self.assertIn("gemini_web_search_history", tools)
                    self.assertIn("gemini_web_get_conversation", tools)

                    listed = srv._handle_rpc({
                        "id": 2,
                        "method": "tools/call",
                        "params": {"name": "gemini_web_list_conversations", "arguments": {}},
                    })["result"]["content"][0]["text"]
                    self.assertIn("强化学习奖励塑形讨论", listed)
                    self.assertIn("gweb_test999", listed)

                    searched = srv._handle_rpc({
                        "id": 3,
                        "method": "tools/call",
                        "params": {"name": "gemini_web_search_history", "arguments": {"query": "贝尔曼方程"}},
                    })["result"]["content"][0]["text"]
                    self.assertIn("gweb_test999", searched)

                    detail = srv._handle_rpc({
                        "id": 4,
                        "method": "tools/call",
                        "params": {"name": "gemini_web_get_conversation", "arguments": {"gemini_id": "gweb_test999"}},
                    })["result"]["content"][0]["text"]
                    self.assertIn("Ng et al. 1999", detail)


if __name__ == "__main__":
    unittest.main()
