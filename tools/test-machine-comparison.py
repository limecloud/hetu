#!/usr/bin/env python3
"""离线验收对照编排、计数与真实 Core 回执。"""
import argparse
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import patch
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
    if mode == "domain-method":
        assert path == "actions"
        assert "expected_preview_sha256" not in task and "management_ref" not in task
        assert task.get("domain_method", DOMAIN_METHOD) == DOMAIN_METHOD
    if mode == "change-tools" and path == "actions":
        source = Path(os.environ["HETU_TEST_COMPARISON_MARKERS"]) / "evaluate-machine-task.py"
        source.write_text("raise RuntimeError('changed after launch')\n")
    session = uuid4().hex

    def emit(value):
        print(json.dumps(value), flush=True)

    emit({"type": "system", "subtype": "init", "session_id": session, "tools": [tool],
          "mcp_servers": [{"name": name, "status": "connected", "source": "test"}]})
    if mode == "interrupt":
        marker = Path(os.environ["HETU_TEST_COMPARISON_MARKERS"])
        (marker / "started").write_text(session)
        deadline = time.monotonic() + 15
        while not (marker / "release").exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        return 2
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
            if path == "actions" and (mode != "domain-method" or "domain_method" in task):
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
    generation = {}
    if mode == "normal" and args.model == "fixture-old":
        generation = ({"generation_end": "done", "invalid_model_outputs": 0} if calls else
                      {"generation_end": "invalid_output", "invalid_model_outputs": 3})
    emit({"type": "result", "subtype": "success", "session_id": session, "is_error": False,
          "total_cost_usd": 0.03 if path == "transform" else 0.02,
          "usage": {"input_tokens": 14 if "domain_method" in task else 10, "output_tokens": 5}, **generation})
    return 0


DOMAIN_METHOD = "先分辨情节中承担相同作用的物品。保留仅作场景陈设的同名物品。\n"


class ComparisonTests(unittest.TestCase):
    def test_recovers_only_the_exact_first_read_request(self):
        spec = importlib.util.spec_from_file_location("mlx_comparison", ROOT / "tools/mlx-comparison-client.py")
        client = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(client)
        tokenizer = SimpleNamespace(tool_call_start="<tool_call>", tool_call_end="</tool_call>")
        tools = [{"function": {"name": "hetu_call_action"}}]
        request = {"action": "hetu.work_changes.state", "input": {"work_ref": {"kind": "video"},
                   "baseline": {"sha256": "a" * 64}}}
        wrapper = json.dumps({"name": "hetu_call_action", "arguments": request})
        native = f"<tool_call>{wrapper[:-1]}</tool_call>"
        plain = json.dumps(request)[:-1]
        self.assertEqual(client.recover_read_request(native, tokenizer, tools, request), request)
        self.assertEqual(client.recover_read_request(plain, tokenizer, [], request), request)
        for raw in (plain[:-1], plain.replace("a" * 64, "b" * 64), plain.replace(".state", ".preview"),
                    native + native, native.removesuffix("</tool_call>"), native.replace("hetu_call_action", "other_tool")):
            with self.subTest(raw=raw):
                self.assertIsNone(client.recover_read_request(raw, tokenizer, tools, request))

    def test_local_client_accepts_one_native_tool_call(self):
        spec = importlib.util.spec_from_file_location("mlx_comparison", ROOT / "tools/mlx-comparison-client.py")
        client = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(client)
        tokenizer = SimpleNamespace(think_end="</think>", tool_call_start="<tool_call>",
                                    tool_call_end="</tool_call>", tool_parser=lambda body, _: json.loads(body))
        tools = [{"function": {"name": "hetu_call_action"}}]
        arguments = {"action": "hetu.collaboration.inspect", "input": {"action": "hetu.work_changes.state"}}
        payload = json.dumps({"name": "hetu_call_action", "arguments": arguments})
        call = f"<tool_call>{payload}</tool_call>"
        self.assertEqual(client.parse_answer(call, tokenizer, tools), arguments)
        self.assertEqual(client.parse_answer(json.dumps(arguments), tokenizer, []), arguments)
        for invalid, reason in [
            (call + call, "一次只能发出一个工具调用"),
            (call.replace("hetu_call_action", "other_tool"), "工具名与目录不符"),
            (call.removesuffix("</tool_call>"), "工具调用缺少结束标记"),
            (f"<tool_call>{payload[:-1]}</tool_call>", r"工具参数 JSON 第 1 行第 \d+ 列"),
            ('{"action":"read","input":[]}', "工具参数须包含字符串 action 和对象 input"),
        ]:
            with self.subTest(reason=reason), self.assertRaisesRegex(ValueError, reason):
                client.parse_answer(invalid, tokenizer, tools)
        literal = {"action": "trial", "input": {"source": 'let marker = "</think>";'}}
        self.assertEqual(client.parse_answer(json.dumps(literal), tokenizer, []), literal)
        call = "<tool_call>" + json.dumps({"name": "hetu_call_action", "arguments": literal}) + "</tool_call>"
        self.assertEqual(client.parse_answer("先检查原引用</think> " + call, tokenizer, tools), literal)
        literal["input"]["source"] = "<tool_call>是稿件原文。"
        self.assertEqual(client.parse_answer(json.dumps(literal), tokenizer, tools), literal)

        arguments = {"action": "hetu.work_changes.calculate", "input": literal["input"]}
        xml = ("<function=hetu_call_action>\n<parameter=action>\nhetu.work_changes.calculate\n</parameter>\n"
               f"<parameter=input>\n{json.dumps(literal['input'], ensure_ascii=False)}\n</parameter>\n</function>")

        def parse_xml_tool(body, _):
            self.assertEqual(body, xml)
            return {"name": "hetu_call_action", "arguments": arguments}

        tokenizer.tool_parser = parse_xml_tool
        self.assertEqual(client.parse_answer(f"<tool_call>\n{xml}\n \n</tool_call>", tokenizer, tools), arguments)
        with self.assertRaisesRegex(client.OutputError, "工具调用缺少结束标记"):
            client.parse_answer(f"<tool_call>\n{xml}", tokenizer, tools)
        source = 'let clip = "原画面";\n#{clip: clip}'
        trial = {"action": "comparison.calculate", "input": {}, "source": source}
        xml_trial = ("<function=hetu_call_action>\n<parameter=action>\ncomparison.calculate\n</parameter>\n"
                     "<parameter=input>\n{}\n</parameter>\n"
                     f"<parameter=source>\n{source}\n</parameter>\n</function>")
        def parse_xml_trial(body, _):
            self.assertEqual(body, xml_trial)
            return {"name": "hetu_call_action", "arguments": trial}
        tokenizer.tool_parser = parse_xml_trial
        raw = f"<tool_call>\n{xml_trial}\n</tool_call>"
        self.assertEqual(client.parse_answer(raw, tokenizer, tools, supports_source=True), trial)
        self.assertEqual(client.parse_answer(json.dumps(trial), tokenizer, [], supports_source=True), trial)
        with self.assertRaises(client.OutputError):
            client.parse_answer(raw, tokenizer, tools)

    def test_local_video_native_tools_keep_route_and_replay_source(self):
        spec = importlib.util.spec_from_file_location("mlx_comparison", ROOT / "tools/mlx-comparison-client.py")
        client = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(client)
        tokenizer = SimpleNamespace(think_end="</think>", tool_call_start="<tool_call>",
                                    tool_call_end="</tool_call>", tool_parser=lambda body, _: json.loads(body))
        read_actions = ["comparison.read_state", "comparison.read_put_edit", "comparison.prepare_candidate"]
        source = 'let clip = "原镜头";\n#{clip: clip}'

        def parse(catalog, name, arguments):
            body = json.dumps({"name": name, "arguments": arguments})
            return client.parse_answer(f"<tool_call>{body}</tool_call>", tokenizer, catalog, supports_source=True)

        for transform in (False, True):
            properties = {"action": {"enum": read_actions.copy()}, "input": {"type": "object"}}
            if transform:
                properties["action"]["enum"].append("comparison.calculate")
                properties["source"] = {"type": "string"}
            schema = {"name": "hetu_call_action", "inputSchema": {"properties": properties}}
            catalog = client.native_tool_catalog(schema)
            names = [item["function"]["name"] for item in catalog]
            self.assertEqual(names, ["read_video_state", "read_edit_schema"]
                             + (["calculate_video_edit"] if transform else []) + ["prepare_video_candidate"])
            self.assertEqual(parse(catalog, "read_video_state", {}), {"action": "comparison.read_state", "input": {}})
            for name, bad in (("read_edit_schema", {"action_id": "other"}), ("undeclared_tool", {}),
                              ("prepare_video_candidate", {"edit": {}} if transform else {})):
                with self.assertRaises(client.OutputError):
                    parse(catalog, name, bad)
            if transform:
                arguments = {"source": source, "parameters": {"cut": 400}}
                answer = parse(catalog, "calculate_video_edit", arguments)
                self.assertEqual(answer, {"action": "comparison.calculate", "input": {"parameters": {"cut": 400}},
                                          "source": source})
                with self.assertRaises(client.OutputError):
                    parse(catalog, "calculate_video_edit", {"source": {}})
            else:
                arguments = {"edit": {"id": "new"}}
                answer = parse(catalog, "prepare_video_candidate", arguments)
                self.assertEqual(answer, {"action": "comparison.prepare_candidate", "input": arguments})
            messages = client.chat_messages("按状态试算。", {}, schema, [(answer, '{"status":"succeeded"}')], catalog, None)
            expected_name = "calculate_video_edit" if transform else "prepare_video_candidate"
            self.assertEqual(messages[-2]["tool_calls"][0]["function"], {"name": expected_name, "arguments": arguments})
            self.assertEqual(messages[-1]["content"], '{"status":"succeeded"}')

    def test_local_client_recovers_malformed_native_call_through_stdio(self):
        spec = importlib.util.spec_from_file_location("mlx_comparison", ROOT / "tools/mlx-comparison-client.py")
        client = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(client)
        prompts = []

        def apply_chat_template(messages, **options):
            prompts.append((deepcopy(messages), options["tools"]))
            return [1]

        tokenizer = SimpleNamespace(has_tool_calling=True, think_end="</think>", tool_call_start="<tool_call>",
                                    tool_call_end="</tool_call>", tool_parser=lambda body, _: json.loads(body),
                                    apply_chat_template=apply_chat_template)
        with tempfile.TemporaryDirectory(prefix="hetu-model-retry-") as temporary:
            directory = Path(temporary)
            connection = directory / "connection"
            case = directory / "case.json"
            with case.open("wb") as stream:
                subprocess.run([ROOT / "target/debug/examples/baseline_fixture", directory / "work",
                                connection, "--transform-comparison"], stdout=stream, check=True, timeout=30)
            fixed = json.loads(case.read_bytes())
            request = {"action": "hetu.work_changes.state",
                       "input": {key: fixed[key] for key in ("work_ref", "baseline")}}
            followup = {"action": "hetu.collaboration.inspect", "input": {"action": "hetu.work_changes.preview"}}
            native = json.dumps({"name": "hetu_call_action", "arguments": request})
            valid_followup = json.dumps({"name": "hetu_call_action", "arguments": followup})
            invalid_shape = json.dumps({"name": "hetu_call_action", "arguments": {**request, "input": []}})
            malformed_native = f"<tool_call>{valid_followup[:-1]}</tool_call>"
            responses = iter([f"<tool_call>{invalid_shape}</tool_call>", f"<tool_call>{native[:-1]}</tool_call>",
                              malformed_native, f"<tool_call>{valid_followup}</tool_call>", '{"done":"已读回"}'])
            finish_reasons = iter(["stop", "stop", "length", "stop", "stop"])
            mlx = SimpleNamespace(load=lambda _: (object(), tokenizer), stream_generate=lambda *args, **kwargs: [
                SimpleNamespace(text=next(responses), prompt_tokens=10, generation_tokens=5,
                                finish_reason=next(finish_reasons))])
            record = directory / "record"
            recorder = [sys.executable, str(ROOT / "tools/evaluate-machine-task.py"),
                        "--cli", str(ROOT / "target/debug/hetu"), "--mcp", str(ROOT / "target/debug/hetu-mcp"),
                        "--collaboration-dir", str(connection), "--root", str(record), "--case", "novel",
                        "--goal", fixed["goal"], "--comparison-input", str(case), "--comparison-path", "actions",
                        "--comparison-stdio"]
            modules = {"mlx_lm": mlx, "mlx_lm.sample_utils": SimpleNamespace(make_sampler=lambda **kwargs: None)}
            output = io.StringIO()
            task = {"call_limit": fixed["call_limit"], "read_request": request}
            with (patch.dict(sys.modules, modules), patch.object(sys, "stdin", io.StringIO(json.dumps(task))),
                  patch.object(sys, "stdout", output)):
                client.run(SimpleNamespace(model="fixture", directory=directory, recorder=json.dumps(recorder),
                                           system_prompt="读取作品固定状态。"))
            self.assertTrue(prompts[0][1] and prompts[1][1] and prompts[2][1])
            shape_retry = prompts[1][0][-1]["content"]
            self.assertIn(client.rejected_output_excerpt(f"<tool_call>{invalid_shape}</tool_call>"), shape_retry)
            self.assertIn("继续使用当前原生工具格式", shape_retry)
            native_history = prompts[2][0]
            self.assertEqual(native_history[-1]["role"], "tool")
            returned = native_history[-1]["content"]
            self.assertEqual(json.loads(returned)["status"], "succeeded")
            retry_messages, retry_tools = prompts[3]
            self.assertIsNone(retry_tools)
            self.assertIn("hetu_call_action", retry_messages[0]["content"])
            self.assertEqual(json.loads(retry_messages[-2]["content"]), request)
            self.assertEqual(retry_messages[-1]["role"], "user")
            retry = retry_messages[-1]["content"]
            self.assertTrue(retry.startswith("工具回包：\n" + returned + "\n\n"))
            self.assertRegex(retry, r"工具参数 JSON 第 1 行第 \d+ 列")
            self.assertIn(client.rejected_output_excerpt(malformed_native), retry)
            self.assertNotIn("<tool_call>", retry)
            self.assertIn("直接输出一个普通 JSON 对象", retry)
            self.assertNotIn(client.rejected_output_excerpt(f"<tool_call>{invalid_shape}</tool_call>"), retry)
            self.assertIsNone(prompts[4][1])
            self.assertEqual(json.loads(prompts[4][0][-2]["content"]), followup)
            self.assertNotIn("上一条输出无法执行", prompts[4][0][-3]["content"])
            report = json.loads((record / "evaluation.json").read_bytes())
            self.assertTrue(report["comparison"]["complete"])
            self.assertEqual([(event["action"], event["input"], event["forwarded"], event["result"]["status"])
                              for event in report["events"]],
                             [(call["action"], call["input"], True, "succeeded") for call in (request, followup)])
            receipt = json.loads(output.getvalue().splitlines()[-1])
            self.assertEqual((receipt["generation_end"], receipt["invalid_model_outputs"]), ("done", 2))
            self.assertEqual(receipt["recovered_read_requests"], 1)
            messages = output.getvalue().splitlines()
            diagnostics = [{"turn": 1, "category": "invalid_request_shape", "length_limited": False},
                           {"turn": 3, "category": "invalid_tool_json", "length_limited": True}]
            runner = load_runner()
            partial = runner.read_client_stream(io.BytesIO("\n".join(messages[:-1]).encode()))
            self.assertEqual(partial["output_diagnostics"], diagnostics)
            self.assertFalse(partial["session_verified"])
            complete = runner.read_client_stream(io.BytesIO(output.getvalue().encode()))
            self.assertEqual(complete["output_diagnostics"], diagnostics)
            self.assertTrue(complete["session_verified"])
            long_excerpt = client.rejected_output_excerpt("开头" + "中" * 3000 + "</think>结尾")
            self.assertLess(len(long_excerpt), 1700)
            self.assertNotIn("</think>", long_excerpt)
            self.assertTrue(json.loads(long_excerpt).endswith("</think>结尾"))
            self.assertEqual(receipt["usage"], {"input_tokens": 50, "output_tokens": 25})

    def test_discovery_records_the_requested_result_view(self):
        with tempfile.TemporaryDirectory(prefix="hetu-discovery-test-") as temporary:
            directory = Path(temporary)
            case = directory / "case.json"
            connection = directory / "connection"
            with case.open("wb") as stream:
                subprocess.run([ROOT / "target/debug/examples/baseline_fixture", directory / "work",
                                connection, "--transform-comparison"], stdout=stream, check=True, timeout=30)
            fixed = json.loads(case.read_bytes())
            view = {"result_path": "/actions", "limit": 1}
            arguments = {"action": "hetu.collaboration.inspect", "input": {
                "action": "hetu.methods.read", "include_schema": True, "limit": 1}}
            state = {"action": "hetu.work_changes.state",
                     "input": {"work_ref": fixed["work_ref"], "baseline": fixed["baseline"]}}
            messages = [
                {"method": "tools/list", "params": {}},
                {"method": "tools/call", "params": {"name": "hetu_call_action", "arguments": arguments}},
                {"method": "tools/call", "params": {"name": "hetu_call_action", "arguments": {**arguments, "view": view}}},
                {"method": "tools/call", "params": {"name": "hetu_call_action", "arguments": {**state, "input": {}}}},
                {"method": "tools/call", "params": {"name": "hetu_call_action", "arguments": state}},
            ]
            requests = "".join(json.dumps({"jsonrpc": "2.0", "id": index, **request}) + "\n"
                               for index, request in enumerate(messages, start=1))
            root = directory / "record"
            mcp = ROOT / "target/debug/hetu-mcp"
            command = [sys.executable, ROOT / "tools/evaluate-machine-task.py",
                       "--cli", ROOT / "target/debug/hetu", "--mcp", mcp,
                       "--collaboration-dir", connection, "--root", root, "--case", "novel", "--goal", fixed["goal"],
                       "--comparison-input", case, "--comparison-path", "actions", "--comparison-stdio"]
            case_digest = hashlib.sha256(case.read_bytes()).hexdigest()
            with mcp.open("rb") as binary:
                mcp_digest = hashlib.file_digest(binary, "sha256").hexdigest()
            wrong_binary = subprocess.run([*command, "--mcp-sha256", "0" * 64], input=requests,
                                          text=True, capture_output=True, timeout=15)
            self.assertEqual(wrong_binary.returncode, 2)
            self.assertIn("MCP 二进制与原对照计划不符", wrong_binary.stderr)
            self.assertEqual(json.loads((root / "evaluation.json").read_bytes())["events"], [])
            root = directory / "verified"
            command[command.index("--root") + 1] = root
            with case.open("ab") as source:
                source.write(b"\n")
            changed_input = subprocess.run([*command, "--comparison-input-sha256", case_digest], input=requests,
                                           text=True, capture_output=True, timeout=15)
            self.assertEqual(changed_input.returncode, 2)
            self.assertIn("样本字节与原对照计划不符", changed_input.stderr)
            self.assertFalse(root.exists())
            process = subprocess.run([*command, "--mcp-sha256", mcp_digest,
                                      "--comparison-input-sha256", hashlib.sha256(case.read_bytes()).hexdigest()],
                input=requests, text=True, capture_output=True, check=True, timeout=30,
            )
            catalog, exact, projected, refused, recovered = (json.loads(line)["result"] for line in process.stdout.splitlines())
            self.assertIn('"include_schema":true', catalog["tools"][0]["description"])
            self.assertEqual(exact["structuredContent"]["data"]["actions"][0]["name"], "hetu.methods.read")
            self.assertEqual(projected["structuredContent"]["data"]["view"]["result_path"], "/actions")
            self.assertEqual(refused["structuredContent"]["error"]["resolution"], state)
            self.assertEqual(recovered["structuredContent"]["status"], "succeeded")
            first, second, failed, retried = json.loads((root / "evaluation.json").read_bytes())["events"]
            self.assertNotIn("view", first)
            self.assertEqual(second["view"], view)
            self.assertFalse(failed["forwarded"])
            self.assertTrue(retried["forwarded"])

    def test_running_series_keeps_the_planned_recorder_when_source_changes(self):
        with tempfile.TemporaryDirectory(prefix="hetu-fixed-comparison-tools-") as temporary:
            directory = Path(temporary)
            for name in ("evaluate-machine-task.py", "run-machine-comparison.py", "machine_comparison_results.py"):
                (directory / name).write_bytes((RUNNER.parent / name).read_bytes())
            original = hashlib.sha256((directory / "evaluate-machine-task.py").read_bytes()).hexdigest()
            connection = directory / "connection"
            case = directory / "case.json"
            with case.open("wb") as stream:
                subprocess.run([ROOT / "target/debug/examples/baseline_fixture", directory / "work", connection,
                                "--transform-comparison"], stdout=stream, check=True, timeout=30)
            client = directory / "fixture-client"
            client.write_text(f"#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(Path(__file__).resolve()))} fixture-client \"$@\"\n")
            client.chmod(0o700)
            root = directory / "series"
            process = subprocess.run([sys.executable, directory / RUNNER.name, "--claude", client,
                "--case-file", case, "--collaboration-dir", connection, "--cli", ROOT / "target/debug/hetu",
                "--mcp", ROOT / "target/debug/hetu-mcp", "--root", root, "--budget-usd", "0.1",
                "--timeout", "30", "--model", "fixture-new"], capture_output=True, timeout=60,
                env={**os.environ, "HETU_TEST_COMPARISON_MODE": "change-tools", "HETU_TEST_COMPARISON_MARKERS": temporary})
            self.assertEqual(process.returncode, 0, process.stderr)
            result = json.loads((root / "series.json").read_bytes())
            self.assertEqual(result["run_plan"]["comparison_tools"]["evaluate-machine-task.py"], original)
            self.assertEqual([row["eligible"] for row in result["runs"]], [True, True])
            self.assertNotEqual(hashlib.sha256((directory / "evaluate-machine-task.py").read_bytes()).hexdigest(), original)

    def test_unknown_plugin_candidate_keeps_original_key_and_blocks_further_writes(self):
        with tempfile.TemporaryDirectory(prefix="hetu-unknown-candidate-") as temporary:
            directory = Path(temporary)
            case = directory / "case.json"
            work = {"kind": "video", "workspace_id": "fixture-workspace", "object_id": "fixture-video"}
            plugin = {"work_ref": work, "plugin_id": "org.hetu.fixture", "package_sha256": "a" * 64}
            object_ref = {"object_id": "fixture-edit", "expected_revision": 1, "expected_sha256": "b" * 64}
            baseline = {"sha256": "c" * 64}
            fixed = {"goal": "隔离未知结果验收", "surface": "mcp", "comparison_kind": "video_cut",
                     "call_limit": 4, "work_ref": work, "baseline": baseline, "plugin": plugin,
                     "management_ref": {"grant_id": "fixture-grant"}, "object": object_ref,
                     "capabilities_sha256": "d" * 64, "original_edit_id": "original",
                     "expected_timeline": {"clips": []}}
            case.write_text(json.dumps(fixed, ensure_ascii=False))
            mcp = directory / "fixture-mcp"
            mcp.write_text(
                f"#!{sys.executable}\n"
                "import json, sys\n"
                "for line in sys.stdin:\n"
                "    request = json.loads(line)\n"
                "    if 'id' not in request:\n"
                "        continue\n"
                "    action = request.get('params', {}).get('arguments', {}).get('action')\n"
                "    if action == 'hetu.plugins.invoke':\n"
                "        result = {'status': 'unknown', 'error': {'code': 'hetu.outcome_unknown'}}\n"
                "    else:\n"
                "        result = {'status': 'succeeded', 'data': {}}\n"
                "    print(json.dumps({'id': request['id'], 'result': {'structuredContent': result}}), flush=True)\n"
            )
            mcp.chmod(0o700)
            candidate = {"action": "hetu.plugins.invoke", "input": {
                **plugin, "capabilities_sha256": fixed["capabilities_sha256"], "action": "put_edit",
                "prepare_work_change": True, "arguments": {**object_ref, "edit": {"id": "new"}},
            }}
            confused = {"action": candidate["action"], "input": {**plugin, "action_id": "put_edit"}}
            state = {"action": "hetu.work_changes.state", "input": {"work_ref": work, "baseline": baseline}}
            requests = "".join(json.dumps({"jsonrpc": "2.0", "id": index, "method": "tools/call",
                                           "params": {"name": "hetu_call_action", "arguments": request}}) + "\n"
                               for index, request in enumerate((confused, candidate, candidate, state), start=1))
            root = directory / "record"
            process = subprocess.run(
                [sys.executable, ROOT / "tools/evaluate-machine-task.py", "--cli", mcp, "--mcp", mcp,
                 "--root", root, "--case", "video", "--goal", fixed["goal"], "--comparison-input", case,
                 "--comparison-path", "actions", "--comparison-stdio"],
                input=requests, text=True, capture_output=True, check=True, timeout=15,
            )
            undiscovered, first, second, last = (json.loads(line)["result"]["structuredContent"] for line in process.stdout.splitlines())
            report = json.loads((root / "evaluation.json").read_bytes())
            original_key = report["events"][1]["operation_key"]
            self.assertEqual(undiscovered["error"]["code"], "comparison_tool_unavailable")
            self.assertEqual(undiscovered["error"]["resolution"], {"action": "hetu.plugins.capabilities", "input": plugin})
            self.assertNotIn("candidate_request", undiscovered["error"])
            self.assertEqual(first["error"]["code"], "hetu.outcome_unknown")
            self.assertEqual(second["error"]["operation_key"], original_key)
            self.assertEqual(last["status"], "succeeded")
            self.assertEqual(report["pending_operation"], {"operation_key": original_key, "input": candidate["input"]})
            self.assertEqual([event["forwarded"] for event in report["events"]], [False, True, False, True])
            self.assertIsNone(report["comparison"]["first_legal_candidate"])

    def test_video_series_stops_before_model_when_plugin_capabilities_changed(self):
        with tempfile.TemporaryDirectory(prefix="hetu-stale-capabilities-") as temporary:
            directory = Path(temporary)
            work = {"kind": "video", "workspace_id": "fixed", "object_id": "fixed"}
            fixed = {"work_ref": work, "goal": "固定剪辑", "surface": "mcp", "baseline": {},
                     "comparison_kind": "video_cut", "capabilities_sha256": "a" * 64,
                     "management_ref": {}, "plugin": {"work_ref": work}}
            case = directory / "case.json"
            case.write_text(json.dumps(fixed))
            cli = directory / "fixture-cli"
            cli.write_text(f"#!{sys.executable}\nimport json, sys\n"
                           "if sys.argv[sys.argv.index('call')+1] == 'hetu.collaboration.inspect':\n"
                           "    data = {'actions':[{'name':'hetu.plugins.capabilities','input_schema':{'properties':{'action_id':{}}}}]}\n"
                           "else:\n"
                           "    assert json.load(sys.stdin)['action_id'] == 'put_edit'\n"
                           "    data = {'capabilities_sha256':'b'*64}\n"
                           "print(json.dumps({'status':'succeeded','data':data}))\n")
            cli.chmod(0o700)
            client = directory / "unused-model-client"
            root = directory / "series"
            process = subprocess.run([sys.executable, RUNNER, "--cli", cli, "--mcp", cli,
                "--claude", client, "--case-file", case, "--collaboration-dir", directory,
                "--root", root, "--model", "fixture", "--budget-usd", "0.1"],
                text=True, capture_output=True, timeout=15)
            self.assertEqual(process.returncode, 2)
            self.assertIn("视听插件能力摘要与固定样本不符", process.stderr)
            self.assertFalse(root.exists())

    def test_series_resumes_unstarted_slots_after_launcher_is_killed(self):
        with tempfile.TemporaryDirectory(prefix="hetu-resume-test-") as temporary:
            directory = Path(temporary)
            case = directory / "case.json"
            connection = directory / "connection"
            root = directory / "series"
            with case.open("wb") as stream:
                subprocess.run([ROOT / "target/debug/examples/baseline_fixture", directory / "work",
                                connection, "--transform-comparison"], stdout=stream, check=True, timeout=30)
            client = directory / "fixture-client"
            client.write_text(f"#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(Path(__file__).resolve()))} fixture-client \"$@\"\n")
            client.chmod(0o700)
            command = [sys.executable, RUNNER, "--claude", client, "--case-file", case,
                       "--collaboration-dir", connection, "--cli", ROOT / "target/debug/hetu",
                       "--mcp", ROOT / "target/debug/hetu-mcp", "--root", root, "--budget-usd", "0.1",
                       "--timeout", "30", "--model", "fixture-new", "--repetitions", "2"]
            resume = [*command, "--resume"]
            running = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                env={**os.environ, "HETU_TEST_COMPARISON_MODE": "interrupt", "HETU_TEST_COMPARISON_MARKERS": temporary})
            try:
                deadline = time.monotonic() + 15
                while not (directory / "started").is_file() and running.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertTrue((directory / "started").is_file())
                running.kill()
                running.wait(timeout=5)
                busy = subprocess.run(resume, capture_output=True, timeout=5)
                self.assertIn("原系列仍在执行".encode(), busy.stderr)
                self.assertFalse((root / "01-transform").exists())
            finally:
                (directory / "release").touch()
                if running.poll() is None:
                    running.kill()
                    running.wait(timeout=5)
            deadline = time.monotonic() + 10
            with (root / ".series.lock").open("rb") as lock:
                while True:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        if time.monotonic() >= deadline:
                            raise
                        time.sleep(0.02)
            wrong_plan = subprocess.run([*resume, "--timeout", "31"], capture_output=True, timeout=5)
            self.assertIn("与原对照计划不符".encode(), wrong_plan.stderr)
            resumed = subprocess.run(resume, capture_output=True, timeout=90)
            self.assertEqual(resumed.returncode, 2, resumed.stderr)
            series_path = root / "series.json"
            series = json.loads(series_path.read_bytes())
            interrupted, *observed = series["runs"]
            self.assertEqual(interrupted["outcome"], "interrupted")
            self.assertFalse(interrupted["eligible"])
            self.assertIsNone(interrupted["client_cost_usd"])
            self.assertEqual([run["client_cost_usd"] for run in observed], [0.03, 0.03, 0.02])
            self.assertEqual(series["client_cost_summary"], {
                "planned_client_budget_usd": "0.4", "client_reported_cost_usd": "0.08",
                "runs_with_cost": 3, "started_without_cost": 1, "unstarted_runs": 0,
            })
            self.assertEqual(len({run["session_id"] for run in observed}), 3)
            self.assertEqual(series["comparison_summary"]["within_model"][0]["eligible_pairs"], 1)
            self.assertEqual(resumed.stderr, b"")

            # 模拟客户端已留存真实 MCP 回执，系列更新前的中断。
            last_report = root / observed[-1]["report"]
            last_bytes = last_report.read_bytes()
            last_report.rename(directory / "run-before-resume.json")
            series_path.write_text(json.dumps({**series, "runs": series["runs"][:-1]}))
            recovered = subprocess.run(resume, capture_output=True, timeout=10)
            self.assertEqual(recovered.returncode, 2, recovered.stderr)
            self.assertEqual(recovered.stderr, b"")
            self.assertEqual(last_report.read_bytes(), last_bytes)
            self.assertEqual(json.loads(series_path.read_bytes()), series)

            last_report.write_bytes(last_bytes + b"\n")
            inconsistent = subprocess.run(resume, capture_output=True, timeout=5)
            self.assertIn("与原运行报告不符".encode(), inconsistent.stderr)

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
            normal = directory / "normal"
            output, series = self.run_series(normal, client, case, connection, "normal",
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
            self.assertEqual(series["runs"][0]["generation_end"], "done")
            self.assertEqual(series["runs"][1]["generation_end"], "invalid_output")
            self.assertEqual(series["runs"][1]["invalid_model_outputs"], 3)
            self.assertNotIn("generation_end", series["runs"][2])
            within = summary["within_model"][0]
            self.assertEqual(within["left_only_matching"], 2)
            self.assertIsNone(within["median_right_minus_left"]["first_matching_ms"])
            self.assertAlmostEqual(within["median_right_minus_left"]["client_cost_usd"], 0.01)
            self.assertEqual(within["median_right_minus_left"]["tool_call_count"], -2)
            self.assertEqual(summary["between_models"][0]["both_matching"], 2)
            original_series = series
            runner = load_runner()
            run_file = normal / series["runs"][0]["report"]
            receipt = json.loads(run_file.read_bytes())
            report = json.loads((run_file.parent / "mcp" / "evaluation.json").read_bytes())
            fixed = json.loads(case.read_bytes())

            def verified(report):
                return runner.verified_evaluation(report, receipt["client"], "fixture-old", "actions", fixed, series)

            self.assertTrue(verified(report))
            missing_hit = deepcopy(report)
            missing_hit["comparison"]["first_matching_preview"] = None
            self.assertFalse(verified(missing_hit))
            wrong_action = deepcopy(report)
            wrong_action["comparison"]["first_matching_preview"].update(
                event=0, elapsed_ms=report["events"][0]["elapsed_since_start_ms"])
            self.assertFalse(verified(wrong_action))

            output, series = self.run_series(directory / "partial", client, case, connection, "partial",
                "--model", "fixture-new")
            self.assertEqual(output.returncode, 2)
            self.assertEqual([run["outcome"] for run in series["runs"]], ["client_failed", "unknown"])
            self.assertIn("evaluation_unverified", series["runs"][1]["issues"])
            self.assertEqual(series["comparison_summary"]["within_model"][0]["eligible_pairs"], 0)

            method = directory / "method.md"
            method.write_text(DOMAIN_METHOD, encoding="utf-8")
            output, series = self.run_series(directory / "methods", client, case, connection, "domain-method",
                "--model", "fixture-new", "--repetitions", "2", "--fixed-path", "actions", "--domain-method", method)
            self.assertEqual(output.returncode, 0, series["runs"])
            self.assertEqual(series["domain_method_sha256"], hashlib.sha256(method.read_bytes()).hexdigest())
            self.assertEqual(series["fixed_path"], "actions")
            self.assertEqual([run["path"] for run in series["runs"]], ["actions"] * 4)
            self.assertEqual([run["domain_method"] for run in series["runs"]],
                             ["omitted", "included", "included", "omitted"])
            expected_task = json.loads(case.read_bytes())
            task = {key: expected_task[key] for key in load_runner().PUBLIC_FIELDS if key in expected_task}
            task["read_request"] = {"action": "hetu.work_changes.state",
                                    "input": {key: task[key] for key in ("work_ref", "baseline")}}
            augmented = json.dumps({**task, "domain_method": DOMAIN_METHOD}, ensure_ascii=False, sort_keys=True).encode()
            with_method_sha = hashlib.sha256(augmented).hexdigest()
            baseline_sha = series["public_task_sha256"]
            self.assertNotEqual(baseline_sha, with_method_sha)
            self.assertEqual([run["prompt_sha256"] for run in series["runs"]],
                             [baseline_sha, with_method_sha, with_method_sha, baseline_sha])
            within = series["comparison_summary"]["within_model"][0]
            self.assertEqual((within["left_domain_method"], within["right_domain_method"]), ("omitted", "included"))
            self.assertEqual(within["eligible_pairs"], 2)
            self.assertEqual(within["right_only_matching"], 2)
            self.assertEqual(within["median_right_minus_left"]["tool_call_count"], 1)
            self.assertEqual(within["median_right_minus_left"]["input_tokens"], 4)
            self.assertEqual(within["median_right_minus_left"]["output_tokens"], 0)
            self.assertIsNone(within["median_right_minus_left"]["cache_read_input_tokens"])
            for run in series["runs"]:
                run_file = directory / "methods" / run["report"]
                record = json.loads(run_file.read_bytes())
                self.assertEqual(record["prompt_sha256"], run["prompt_sha256"])
                self.assertEqual(record["domain_method"], run["domain_method"])
                self.assertEqual(record["comparison"]["input_sha256"], series["evaluation_input_sha256"])

            cli = ROOT / "target/debug/hetu"
            options = ["--cli", cli, "--case-file", case, "--collaboration-dir", connection]

            def invoke(command, *arguments):
                return subprocess.run([sys.executable, RUNNER, command, *options, *arguments],
                                      capture_output=True, timeout=30)

            def core(action, values):
                args = {**values, "management_ref": expected_task["management_ref"]}
                result = subprocess.run([cli, "--client", "codex", "--collaboration-dir", connection,
                                         "call", action, "--input", "-", "--json"], input=json.dumps(args).encode(),
                                        capture_output=True, timeout=15)
                self.assertEqual(result.returncode, 0, result.stdout)
                return json.loads(result.stdout)["data"]

            def make_reference(index, filename):
                run_file = normal / original_series["runs"][index]["report"]
                run_report = json.loads(run_file.read_bytes())
                evaluation = run_file.parent / "mcp" / "evaluation.json"
                event = run_report["comparison"]["first_matching_preview"]["event"]
                reply = invoke("prepare-review", "--evaluation", evaluation, "--event", str(event))
                self.assertEqual(reply.returncode, 0, reply.stderr)
                reference = directory / filename
                reference.write_bytes(reply.stdout)
                return reference, evaluation, event, json.loads(reply.stdout)

            first_ref, first_evaluation, first_event, first = make_reference(0, "rejected.json")
            second_ref, _, _, second = make_reference(3, "applied.json")
            self.assertEqual(first["preview_sha256"], second["preview_sha256"])
            self.assertNotEqual(first["proposal_id"], second["proposal_id"])

            def decide(proposal, decision):
                ref = {key: proposal[key] for key in ("proposal_id", "proposal_sha256")}
                state = core("hetu.agent_operations.get", ref)
                core("hetu.agent_operations.record_decision", {**ref, "expected_state_revision": state["state_revision"],
                    "decision": decision, "authorization_note": "隔离样本中的审阅决定", "operation_key": "test-" + decision})
                return ref

            decide(first, "reject")
            executable = decide(second, "approve")
            arguments = ["--series", normal / "series.json", "--review", first_ref, "--review", second_ref]
            reviewed = invoke("review-series", *arguments)
            self.assertEqual(reviewed.returncode, 0, reviewed.stderr)
            outcomes = [row["review_outcome"] for row in json.loads(reviewed.stdout)["runs"]]
            self.assertEqual(outcomes, ["rejected", "no_review_reference", "no_review_reference",
                                       "approved_pending_execution", *["no_review_reference"] * 4])
            copied_series = normal / "copied-series.json"
            legacy = deepcopy(original_series)
            legacy["run_plan"].pop("include_client_generation")
            for row in legacy["runs"]:
                for field in runner.CLIENT_GENERATION_FIELDS:
                    row.pop(field, None)
            copied_series.write_text(json.dumps(legacy))
            legacy_reviewed = invoke("review-series", "--series", copied_series, "--review", first_ref)
            self.assertEqual(legacy_reviewed.returncode, 0, legacy_reviewed.stderr)
            tampered = deepcopy(original_series)
            tampered["runs"][1]["invalid_model_outputs"] = 0
            copied_series.write_text(json.dumps(tampered))
            self.assertEqual(invoke("review-series", "--series", copied_series, "--review", first_ref).returncode, 2)
            applied = core("hetu.agent_operations.execute", {**executable, "operation_key": "test-execute"})
            reviewed = invoke("review-series", *arguments)
            self.assertEqual(reviewed.returncode, 0, reviewed.stderr)
            report = json.loads(reviewed.stdout)
            self.assertEqual(report["runs"][3]["review"]["change_ref"], applied["result"]["change_ref"])
            self.assertEqual([row["review_outcomes"] for row in report["cohorts"]],
                             [{"rejected": 1, "no_review_reference": 1}, {"no_review_reference": 2},
                              {"applied_after_approval": 1, "no_review_reference": 1}, {"no_review_reference": 2}])
            self.assertNotIn("grant_id", reviewed.stdout.decode())

            work = expected_task["work_ref"]
            baseline = core("hetu.work_changes.baseline", {
                "work_ref": work, "selection": expected_task["baseline"]["selection"],
            })["baseline"]
            state = core("hetu.work_changes.state", {"work_ref": work, "baseline": baseline})["state"]
            selected = next(document for document in state["documents"] if "银色船铃" in document["content"])
            quote = "银色船铃".encode()
            offset = selected["content"].encode().index(quote)

            def revise(parent, key, replacement):
                change = {"work_ref": work, "baseline": baseline, "documents": [{
                    "document_ref": selected["document_ref"], "patches": [{
                        "byte_start": offset, "byte_end": offset + len(quote), "quote": quote.decode(),
                        "replacement": replacement,
                    }],
                }]}
                preview = core("hetu.work_changes.preview", change)["preview"]
                return core("hetu.agent_operations.prepare", {
                    "action": "hetu.work_changes.apply", "summary": "保留原返工链",
                    "revises": {**parent, "note": "准确的原作者意见只读自原管理方案"},
                    "operation_key": "prepare-" + key,
                    "input": {**change, "preview_sha256": preview["preview_sha256"], "operation_key": key},
                })

            ref_keys = ("proposal_id", "proposal_sha256")
            reference = lambda proposal: {key: proposal[key] for key in ref_keys}
            middle = revise(reference(first), "rework-first", "打磨过的船铃")
            last = revise(reference(middle), "rework-final", "修好的银铃")
            review_arguments = ["--evaluation", first_evaluation, "--event", str(first_event),
                                "--proposal-id", first["proposal_id"], "--proposal-sha256", first["proposal_sha256"]]
            middle_args = ["--rework-proposal", *reference(middle).values()]
            last_args = ["--rework-proposal", *reference(last).values()]
            waiting = invoke("read-decision", *review_arguments, *middle_args, *last_args)
            self.assertEqual(waiting.returncode, 0, waiting.stderr)
            waiting_report = json.loads(waiting.stdout)
            self.assertEqual(waiting_report["latest_review_outcome"], "pending")
            self.assertIsNone(waiting_report["review_chain_timing"]["initial_proposal_to_latest_decision_ms"])
            self.assertGreaterEqual(waiting_report["review_chain_timing"]["initial_proposal_to_latest_rework_ms"], 0)
            self.assertNotIn("准确的原作者意见", waiting.stdout.decode())
            for extra, message in [
                (last_args, "返工未指向"),
                (middle_args * 2, "同一方案只能"),
                (["--rework-proposal", *reference(second).values()], "返工未指向"),
                (["--rework-proposal", middle["proposal_id"], "0" * 64], "hetu.stale_evidence"),
            ]:
                refused = invoke("read-decision", *review_arguments, *extra)
                self.assertEqual(refused.returncode, 2, refused.stdout)
                self.assertIn(message, refused.stderr.decode())

            state = core("hetu.agent_operations.get", reference(last))
            core("hetu.agent_operations.record_decision", {**reference(last), "expected_state_revision": state["state_revision"],
                "decision": "approve", "authorization_note": "隔离样本的返工决定", "operation_key": "test-approve-last"})
            revised = core("hetu.agent_operations.execute", {**reference(last), "operation_key": "test-execute-last"})
            first_ref.write_text(json.dumps({**first, "rework_refs": [reference(middle), reference(last)]}))
            recovered = invoke("review-series", *arguments)
            self.assertEqual(recovered.returncode, 0, recovered.stderr)
            result = json.loads(recovered.stdout)
            first_run = result["runs"][0]
            self.assertEqual(first_run["review_outcome"], "rejected")
            self.assertEqual(first_run["latest_review_outcome"], "applied_after_approval")
            self.assertEqual(first_run["review"]["reworks"][-1]["change_ref"], revised["result"]["change_ref"])
            times = first_run["review"]["review_chain_timing"]
            self.assertGreaterEqual(times["initial_proposal_to_latest_decision_ms"],
                                    times["initial_proposal_to_latest_rework_ms"])
            self.assertEqual(result["cohorts"][0]["reworked_runs"], 1)
            self.assertEqual(result["cohorts"][0]["review_chain_timing"]["initial_proposal_to_latest_decision_ms"],
                             {"samples": 1, "median": times["initial_proposal_to_latest_decision_ms"]})

            duplicate = invoke("review-series", *arguments, "--review", first_ref)
            self.assertEqual(duplicate.returncode, 2)
            self.assertIn("每次运行只选择一份审阅成果", duplicate.stderr.decode())
            wrong_series = invoke("review-series", "--series", directory / "methods" / "series.json", "--review", first_ref)
            self.assertEqual(wrong_series.returncode, 2)
            self.assertIn("审阅引用不属于当前对照系列", wrong_series.stderr.decode())
            first_evaluation.write_bytes(first_evaluation.read_bytes() + b"\n")
            modified = invoke("review-series", *arguments)
            self.assertEqual(modified.returncode, 2)
            self.assertIn("评估报告字节与原运行摘要不符", modified.stderr.decode())

    def test_review_intervals_require_ordered_times_with_timezone(self):
        elapsed = load_runner().elapsed_between
        started = "2026-12-09T15:12:03.050+08:00"
        self.assertEqual(elapsed(started, "2026-12-09T07:12:03.250Z"), 200)
        self.assertEqual(elapsed(started, started), 0)
        for end in (None, "missing", "2026-12-09T07:12:04", "2026-12-09T07:12:03Z"):
            self.assertIsNone(elapsed(started, end))

    def test_video_summary_is_recomputed_from_original_candidate_events(self):
        runner = load_runner()
        work = {"kind": "video", "object_id": "fixed"}
        binding = {"work_ref": work, "package_sha256": "package", "plugin_id": "video"}
        time_base = {"num": 1, "den": 25}
        clip = {"take_id": "take", "track": "video", "source_start": 0, "source_end": 10,
                "source_time_base": time_base, "output_start": 0, "output_end": 10, "output_time_base": time_base,
                "speed_num": 1, "speed_den": 1}
        edit = {"id": "retake", "duration": 10, "time_base": time_base,
                "clips": [clip], "archived": False, "render_source_index": None}
        expected = {**{key: edit.get(key) for key in ("time_base", "duration", "archived", "render_source_index")},
                    "clips": [{**clip, "brightness_percent": 100}], "caption_tracks": []}
        fixed = {"comparison_kind": "video_cut", "work_ref": work, "plugin": binding, "baseline": {"sha256": "fixed"},
                 "goal": "固定时间线", "surface": "mcp", "original_edit_id": "original",
                 "object": {"object_id": "project", "expected_revision": 2, "expected_sha256": "project-digest"},
                 "capabilities_sha256": "capabilities", "call_limit": 3, "expected_timeline": expected}
        binaries = {"evaluation_input_sha256": "input", "mcp_sha256": "mcp"}
        events = []
        for index, saturation in enumerate((0, 100, None)):
            key = f"candidate-{index}"
            selected = ({**clip, "saturation_percent": saturation} if saturation is not None else
                        {**clip, "saturation_keyframes": [
                            {"retimed_source_tick": 0, "percent": 100, "interpolation": "linear"},
                            {"retimed_source_tick": 9, "percent": 0, "interpolation": "hold"},
                        ]})
            result = {"action": "hetu.plugins.invoke", "status": "succeeded", "data": {
                "package_sha256": binding["package_sha256"], "plugin_id": binding["plugin_id"],
                "capabilities_sha256": fixed["capabilities_sha256"],
                "invocation": {"action": "put_edit", "operation_key": key},
                "result": {"status": "succeeded", "data": {"candidate_ref": {"sha256": key}}},
            }}
            events.append({"surface": "mcp", "action": "hetu.plugins.invoke", "forwarded": True, "binary_sha256": "mcp",
                "input": {**binding, "capabilities_sha256": fixed["capabilities_sha256"], "prepare_work_change": True,
                          "action": "put_edit", "arguments": {**fixed["object"], "edit": {**edit, "clips": [selected]}}},
                "operation_key": key, "elapsed_since_start_ms": (index + 1) * 10,
                "result": result, "result_sha256": runner.result_sha256(result)})
        comparison = {key: fixed[key] for key in ("comparison_kind", "work_ref", "plugin", "baseline", "surface", "call_limit")}
        comparison.update(complete=True, client_transport="stdio", input_sha256="input", model_label="fixture",
                          path="actions", latency_origin="client_launch",
                          goal_sha256=hashlib.sha256(fixed["goal"].encode()).hexdigest())
        comparison.update(runner.summarize_fixed_comparison(events, fixed, "actions"))
        report = {"comparison": comparison, "events": events, "mcp_processes": [{"binary_sha256": "mcp", "exit_code": 0}]}

        def verified(value):
            return runner.verified_evaluation(value, {"tool_call_count": 3}, "fixture", "actions", fixed, binaries)

        self.assertTrue(verified(report))
        self.assertEqual(comparison["first_legal_candidate"]["event"], 0)
        self.assertEqual(comparison["first_matching_candidate"]["event"], 1)
        for field in ("brightness_range", "saturation_range"):
            with self.subTest(unexpected_filter_range=field):
                ranged = deepcopy(events)
                ranged[1]["input"]["arguments"]["edit"]["clips"][0][field] = {"start_tick": 2, "end_tick": 9}
                self.assertIsNone(runner.summarize_fixed_comparison(ranged, fixed, "actions")["first_matching_candidate"])
        for index in (0, 2):
            with self.subTest(claimed_match=index):
                edited = deepcopy(report)
                edited["comparison"]["first_matching_candidate"].update(
                    event=index, elapsed_ms=events[index]["elapsed_since_start_ms"],
                    candidate_ref=events[index]["result"]["data"]["result"]["data"]["candidate_ref"])
                self.assertFalse(verified(edited))
        out_of_order = deepcopy(report)
        out_of_order["events"][2]["elapsed_since_start_ms"] = 19
        self.assertFalse(verified(out_of_order))
        wrong_binding = deepcopy(report)
        wrong_binding["events"][2]["input"]["arguments"]["expected_revision"] = 1
        self.assertFalse(verified(wrong_binding))
        projected_candidate = deepcopy(report)
        projected_candidate["events"][2]["view"] = {"result_path": "/result", "limit": 1}
        self.assertFalse(verified(projected_candidate))
        wrong_receipt = deepcopy(report)
        result = wrong_receipt["events"][2]["result"]
        result["data"]["invocation"]["operation_key"] = "other-run"
        wrong_receipt["events"][2]["result_sha256"] = runner.result_sha256(result)
        self.assertFalse(verified(wrong_receipt))

        # 直接调用插件可能得到目标剪法，但需要原计算才能计入临时转换组。
        transform = runner.summarize_fixed_comparison(events, fixed, "transform")
        self.assertEqual(transform["first_legal_candidate"]["event"], 0)
        self.assertIsNone(transform["first_matching_candidate"])
        calculation = {"action": "hetu.work_changes.calculate", "forwarded": True,
                       "result": {"status": "succeeded", "data": {
            "output": events[1]["input"]["arguments"], "execution": {"result_sha256": "calculation"},
        }}}
        self.assertIsNone(runner.summarize_fixed_comparison([*events, calculation], fixed, "transform")
                          ["first_matching_candidate"])
        matching = runner.summarize_fixed_comparison([calculation, *events], fixed, "transform")["first_matching_candidate"]
        self.assertEqual((matching["event"], matching["calculation_events"]), (2, [0]))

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
