#!/usr/bin/env python3
"""离线验收对照编排、计数与真实 Core 回执。"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest
from uuid import uuid4


RUNNER = Path(__file__).with_name("run-machine-comparison.py")
ROOT = RUNNER.resolve().parent.parent


def load_runner():
    spec = importlib.util.spec_from_file_location("machine_comparison", RUNNER)
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    return runner


def fixture_client(argv):
    if argv == ["--version"]:
        print("fixture 1")
        return 0
    parser = argparse.ArgumentParser()
    parser.add_argument("--mcp-config", type=json.loads, required=True)
    parser.add_argument("--model", required=True)
    args, _ = parser.parse_known_args(argv)
    task = json.load(sys.stdin)
    name, server = next(iter(args.mcp_config["mcpServers"].items()))
    tool = f"mcp__{name}__hetu_call_action"
    path = server["args"][server["args"].index("--comparison-path") + 1]
    mode = os.environ.get("HETU_TEST_COMPARISON_MODE", "normal")
    session = uuid4().hex

    def emit(value):
        print(json.dumps(value), flush=True)

    emit({"type": "system", "subtype": "init", "session_id": session, "tools": [tool],
          "mcp_servers": [{"name": name, "status": "connected", "source": "test"}]})
    calls = []
    if mode == "partial" and path == "actions":
        emit({"type": "result", "subtype": "error", "session_id": session, "is_error": True})
        return 2
    if mode == "partial" or path == "actions" or args.model == "fixture-new":
        with subprocess.Popen([server["command"], *server["args"]], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True) as process:
            def call(action, body):
                number = len(calls) + 1
                calls.append({"type": "tool_use", "name": tool, "id": str(number)})
                params = {"name": "hetu_call_action", "arguments": {"action": action, "input": body}}
                process.stdin.write(json.dumps({"jsonrpc": "2.0", "id": number, "method": "tools/call", "params": params}) + "\n")
                process.stdin.flush()
                reply = json.loads(process.stdout.readline())["result"]["structuredContent"]
                assert reply["status"] == "succeeded", reply.get("error", {})
                return reply["data"]

            scope = {key: task[key] for key in ("work_ref", "baseline")}
            state = call("hetu.work_changes.state", scope)
            if path == "actions":
                anchor, quote = "回港信物是", "青铜钥匙"
                changes = []
                for document in state["state"]["documents"]:
                    position = document["content"].find(anchor + quote)
                    if position != -1:
                        start = len((document["content"][:position] + anchor).encode())
                        changes.append({"document_ref": document["document_ref"], "patches": [{
                            "byte_start": start, "byte_end": start + len(quote.encode()),
                            "quote": quote, "replacement": "银色船铃",
                        }]})
                call("hetu.work_changes.preview", {**scope, "documents": changes})
            if mode == "partial":
                process.kill()
            process.stdin.close()
            process.wait(timeout=15)

    emit({"type": "assistant", "message": {"model": args.model, "content": calls}})
    emit({"type": "result", "subtype": "success", "session_id": session, "is_error": False,
          "total_cost_usd": 0.03 if path == "transform" else 0.02,
          "usage": {"input_tokens": 10, "output_tokens": 5}})
    return 0


class ComparisonTests(unittest.TestCase):
    def run_series(self, directory, client, case, connection, mode, *args):
        paths = ["--claude", client, "--case-file", case, "--collaboration-dir", connection,
                 "--cli", ROOT / "target/debug/hetu", "--mcp", ROOT / "target/debug/hetu-mcp",
                 "--root", directory, "--budget-usd", "0.1", "--timeout", "30"]
        result = subprocess.run([sys.executable, RUNNER, *paths, *args], capture_output=True, timeout=150,
                                env={**os.environ, "HETU_TEST_COMPARISON_MODE": mode})
        self.assertTrue((directory / "series.json").is_file(), result.stderr.decode())
        return result, json.loads((directory / "series.json").read_bytes())

    def test_real_stdio_evidence_and_paired_runs(self):
        with tempfile.TemporaryDirectory(prefix="hetu-comparison-test-") as temporary:
            directory = Path(temporary)
            connection = directory / "connection"
            case = directory / "case.json"
            fixture = ROOT / "target/debug/examples/baseline_fixture"
            with case.open("wb") as stream:
                subprocess.run([fixture, directory / "work", connection, "--transform-comparison"],
                               stdout=stream, check=True, timeout=30)
            client = directory / "fixture-client"
            client.write_text(f"#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(Path(__file__).resolve()))} fixture-client \"$@\"\n")
            client.chmod(0o700)
            output, series = self.run_series(directory / "normal", client, case, connection, "normal",
                "--model", "fixture-old", "--model", "fixture-new", "--repetitions", "2")
            self.assertEqual(output.returncode, 0, series["runs"])
            self.assertEqual(series["planned_runs"], 8)
            self.assertTrue(series["independent_sessions_verified"])
            self.assertTrue(series["model_comparison_verified"])
            self.assertEqual([run["requested_model"] for run in series["runs"]],
                             ["fixture-old"] * 2 + ["fixture-new"] * 4 + ["fixture-old"] * 2)
            summary = series["comparison_summary"]
            self.assertEqual([row["eligible_runs"] for row in summary["cohorts"]], [2, 2, 2, 2])
            self.assertEqual([row["outcomes"] for row in summary["cohorts"]],
                             [{"matching_result": 2}, {"no_tool_call": 2}, {"matching_result": 2}, {"no_matching_result": 2}])
            within = summary["within_model"][0]
            self.assertEqual(within["left_only_matching"], 2)
            self.assertIsNone(within["median_right_minus_left"]["first_matching_ms"])
            self.assertAlmostEqual(within["median_right_minus_left"]["client_cost_usd"], 0.01)
            self.assertEqual(within["median_right_minus_left"]["tool_call_count"], -2)
            self.assertEqual(summary["between_models"][0]["both_matching"], 2)

            output, series = self.run_series(directory / "partial", client, case, connection, "partial",
                "--model", "fixture-new")
            self.assertEqual(output.returncode, 2)
            self.assertEqual([run["outcome"] for run in series["runs"]], ["client_failed", "unknown"])
            self.assertIn("evaluation_unverified", series["runs"][1]["issues"])
            self.assertEqual(series["comparison_summary"]["within_model"][0]["eligible_pairs"], 0)

    def test_missing_repetitions_duplicate_sessions_and_model_alias(self):
        runner = load_runner()
        runs = [{"requested_model": model, "path": path, "eligible": True, "repetition": 1,
                 "session_verified": True, "session_id": session, "actual_models": ["same-model"],
                 "outcome": "no_tool_call", "elapsed_ms": 3, "tool_call_count": 0, "client_cost_usd": 0}
                for model, path, session in [("one", "actions", "a"), ("one", "transform", "a"),
                                            ("two", "actions", "b"), ("two", "transform", "c")]]
        series = {"planned_runs": 8, "runs": runs}
        runner.summarize_series(series, ["one", "two"], 2)
        self.assertFalse(series["model_comparison_verified"])
        self.assertFalse(series["independent_sessions_verified"])
        summary = series["comparison_summary"]
        self.assertEqual([row["eligible_pairs"] for row in summary["within_model"]], [0, 1])
        self.assertEqual([row["eligible_pairs"] for row in summary["between_models"]], [0, 0])
        self.assertEqual([row["unobserved_runs"] for row in summary["cohorts"]], [1, 1, 1, 1])

    def test_reads_the_same_report_when_recorder_outlives_client(self):
        runner = load_runner()
        with tempfile.TemporaryDirectory(prefix="hetu-comparison-close-") as directory:
            report = Path(directory) / "evaluation.json"
            report.write_text('{"comparison":{"complete":false}}')
            writer = """
import sys
import time
from pathlib import Path

report = Path(sys.argv[1])
time.sleep(0.2)
temporary = report.with_suffix('.tmp')
temporary.write_text('{"comparison":{"complete":true}}')
temporary.replace(report)
"""
            with subprocess.Popen([sys.executable, "-c", writer, report], start_new_session=True) as process:
                raw, value = runner.read_evaluation(report, process.pid, True)
                self.assertEqual(value, {"comparison": {"complete": True}})
                self.assertEqual(raw, report.read_bytes())
                self.assertEqual(process.wait(timeout=5), 0)


if __name__ == "__main__":
    if sys.argv[1:2] == ["fixture-client"]:
        sys.exit(fixture_client(sys.argv[2:]))
    unittest.main()
