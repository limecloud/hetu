#!/usr/bin/env python3
"""交互记录真实Agent的CLI／stdio MCP选路；本工具不规划或自动执行创作步骤。"""
import argparse
import hashlib
import json
import os
import select
import subprocess
import sys
import threading
import time
from pathlib import Path
from uuid import uuid4

from machine_comparison_results import (
    COMPARISON_PREVIEW, COMPARISON_PUBLIC_READS, STATE_ACTION, VIDEO_CALCULATE, VIDEO_CANDIDATE, VIDEO_CAPABILITIES,
    child_object, comparison_actions, comparison_read_request, comparison_refusal, summarize_fixed_comparison,
)


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


COMPARISON_TOOL = "hetu_call_action"
VIDEO_READ_STATE = "comparison.read_state"
VIDEO_READ_EDIT_SCHEMA = "comparison.read_put_edit"
VIDEO_TRIAL = "comparison.calculate"
VIDEO_PREPARE = "comparison.prepare_candidate"


def video_template_actions(actions):
    aliases = {VIDEO_READ_STATE, VIDEO_READ_EDIT_SCHEMA, VIDEO_PREPARE}
    if VIDEO_CALCULATE in actions:
        aliases.add(VIDEO_TRIAL)
    return aliases


def comparison_requests(actions, video):
    supports_source = VIDEO_CALCULATE in actions
    def reply(message):
        print(encoded(message).decode(), flush=True)

    for line in sys.stdin:
        try:
            request = json.loads(line)
        except ValueError:
            reply({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Invalid JSON"}})
            continue
        if not isinstance(request, dict) or "id" not in request:
            continue
        response = {"jsonrpc": "2.0", "id": request["id"]}
        method = request.get("method")
        params = request.get("params")
        if method == "initialize":
            response["result"] = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
                                  "serverInfo": {"name": "hetu-comparison", "version": "1"}}
        elif method == "ping":
            response["result"] = {}
        elif method == "tools/list":
            guidance = "状态回包含 trial_request 时，复制这个请求，只填 trial_fill 指定的字段。"
            scope_guidance = "读取状态或试算时，从任务原样复制 work_ref 和 baseline，服务会附上当前作品授权。"
            video_guidance = ""
            if video:
                guidance = ""
                scope_guidance = "读取状态时，从任务原样复制 work_ref 和 baseline，服务会附上当前作品授权。"
                video_guidance = (
                    '先调用 {"action":"comparison.read_state","input":{}}。'
                    '再调用 {"action":"comparison.read_put_edit","input":{}} 读取实际 Schema。'
                    "也可原样调用任务中的 read_request、plugin_read_request。"
                    "目录回包带 put_edit_read_request 时，原样调用以取得完整动作 Schema。"
                )
                if supports_source:
                    video_guidance += (
                        '用 {"action":"comparison.calculate","input":{},"source":"自行编写的 Rhai 源码"} 试算。'
                        'source 是单独的工具参数，input 可另含 parameters 对象。从 state.plugin_objects 计算完整的插件 arguments。'
                        '成功后调用 {"action":"comparison.prepare_candidate","input":{}}。'
                        "使用完整请求时，把自行编写的 Rhai 源码填入 input.method.source，调用 trial_request。"
                        "试算成功后，原样调用计算回包中的 candidate_request 准备候选。"
                    )
                else:
                    video_guidance += (
                        "用 comparison.prepare_candidate 提交自己编写的 input.edit 对象。"
                        "调用插件能力回包中的 candidate_request，保留固定字段，"
                        "按当前 Schema 填写 input.arguments.edit 对象。"
                    )
                video_guidance += "操作键由服务提供。"
            properties = {"action": {"type": "string", "enum": sorted(
                              actions | video_template_actions(actions) if video else actions)},
                          "input": {"type": "object"},
                          "view": {"type": "object", "description":
                                   "原结果投影，使用 result_path、offset、limit、max_bytes 或 expected_result_sha256。"}}
            if supports_source:
                properties["source"] = {"type": "string", "description": "comparison.calculate 的完整 Rhai 源码。"}
            response["result"] = {"tools": [{
                "name": COMPARISON_TOOL,
                "description": (
                    '查询确切动作 Schema 的例子为 {"action":"hetu.collaboration.inspect",'
                    '"input":{"action":"hetu.work_changes.state","include_schema":true,"limit":1}}。'
                    "用 data.actions 中的 input_schema 调用目标动作。若回包含 action_summary，沿其中的 input_schema_result_path 续读。"
                    "读取 method_resource 时，使用其中的 action 和 input。"
                    "如果任务带 read_request，可直接用该请求读取固定状态。"
                    + guidance + scope_guidance
                    + "首次调用省略 view。续读时重复原动作与原输入，按回包 read 指引在工具顶层传 view。"
                    + video_guidance
                ),
                "inputSchema": {"type": "object", "additionalProperties": False,
                                "properties": properties,
                                "required": ["action", "input"]},
                "annotations": {"readOnlyHint": not video},
            }]}
        elif method == "tools/call":
            arguments = params.get("arguments") if isinstance(params, dict) else None
            if (isinstance(arguments, dict) and params.get("name") == COMPARISON_TOOL
                    and isinstance(arguments.get("action"), str) and isinstance(arguments.get("input"), dict)
                    and ("view" not in arguments or isinstance(arguments["view"], dict))
                    and ("source" not in arguments or (supports_source and arguments["action"] == VIDEO_TRIAL
                                                       and isinstance(arguments["source"], str)))):
                yield request["id"], {key: arguments[key] for key in ("action", "input", "view", "source") if key in arguments}
                continue
            response["error"] = {"code": -32602, "message": "Invalid tool call"}
        else:
            response["error"] = {"code": -32601, "message": "Method not found"}
        reply(response)


def public_comparison_result(value):
    if isinstance(value, dict):
        return {key: public_comparison_result(item) for key, item in value.items()
                if key != "management_ref" or not isinstance(item, dict) or "grant_id" not in item}
    if isinstance(value, list):
        return [public_comparison_result(item) for item in value]
    return value


def attach_video_schema_request(result, fixed):
    if result.get("status") != "succeeded":
        return
    data = child_object(result, "data")
    index = child_object(data, "action_index").get("put_edit")
    response = child_object(data, "response")
    digest = response.get("source_result_sha256")
    if type(index) is int and index >= 0 and isinstance(digest, str):
        data["put_edit_read_request"] = {
            **comparison_read_request(fixed, VIDEO_CAPABILITIES),
            "view": {"result_path": f"/actions/{index}", "expected_result_sha256": digest},
        }


def attach_trial_request(data, action):
    trial = child_object(data, "trial")
    selected = next((item for item in trial.get("actions", []) if item["action"] == action), None)
    if selected is not None:
        data["trial_request"] = {"action": action, "input": {**trial["fixed_input"], **selected["input_patch"]}}
        data["trial_fill"] = selected["fill"]


def video_candidate_request(fixed, arguments):
    return {"action": VIDEO_CANDIDATE, "input": {
        **fixed["plugin"], "capabilities_sha256": fixed["capabilities_sha256"],
        "action": "put_edit", "prepare_work_change": True, "arguments": arguments,
    }}


def expand_video_template(command, fixed, path, trial_request, candidate_request):
    action, value = command["action"], command["input"]
    if "view" in command:
        return None, "comparison_template_input_invalid"
    if "source" in command:
        if "source" in value:
            return None, "comparison_template_input_invalid"
        value = {**value, "source": command["source"]}
    if action in {VIDEO_READ_STATE, VIDEO_READ_EDIT_SCHEMA} and not value:
        request = comparison_read_request(fixed, STATE_ACTION if action == VIDEO_READ_STATE else VIDEO_CAPABILITIES)
        if action == VIDEO_READ_EDIT_SCHEMA:
            request = {**request, "input": {**request["input"], "action_id": "put_edit"}}
        return request, None
    if action == VIDEO_TRIAL and set(value) <= {"source", "parameters"} and isinstance(value.get("source"), str):
        parameters = value.get("parameters", {})
        if value["source"].strip() and isinstance(parameters, dict):
            if trial_request is None:
                return None, "comparison_template_unavailable"
            trial_input = trial_request["input"]
            return {**trial_request, "input": {**trial_input, "parameters": parameters,
                    "method": {**trial_input["method"], "source": value["source"]}}}, None
    if action == VIDEO_PREPARE:
        if (path == "transform" and not value) or (path == "actions" and set(value) == {"edit"}
                                                   and isinstance(value["edit"], dict)):
            if candidate_request is None:
                return None, "comparison_template_unavailable"
            if path == "transform":
                return candidate_request, None
            return video_candidate_request(fixed, {**candidate_request["input"]["arguments"], "edit": value["edit"]}), None
    return None, "comparison_template_input_invalid"


class Process(subprocess.Popen):
    """CPython POSIX wait路径保留wait4统计；不把采样器的CPU算入被测进程。"""
    usage = None

    def _try_wait(self, flags):
        if not hasattr(os, "wait4"):
            return super()._try_wait(flags)
        try:
            pid, status, usage = os.wait4(self.pid, flags)
            if pid:
                self.usage = usage
            return pid, status
        except ChildProcessError:
            return self.pid, 0


class Monitor:
    def __init__(self, pid):
        self.pid, self.samples, self.stopped = pid, [], threading.Event()
        self.thread = threading.Thread(target=self.sample, daemon=True)
        self.thread.start()

    def sample(self):
        while not self.stopped.is_set():
            try:
                rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,rss=,time="], timeout=5).decode().splitlines()
                processes = {}
                for row in rows:
                    pid, parent, rss, cpu = row.split()
                    components = cpu.replace("-", ":").split(":")
                    seconds = sum(float(v) * (60 ** i) for i, v in enumerate(reversed(components)))
                    processes[int(pid)] = (int(parent), int(rss) * 1024, seconds)
                family = {self.pid}
                while True:
                    found = {pid for pid, (parent, _, _) in processes.items() if parent in family}
                    if found <= family:
                        break
                    family |= found
                live = [processes[pid] for pid in family if pid in processes]
                if live:
                    self.samples.append({"at": time.monotonic(), "rss_bytes": sum(p[1] for p in live),
                                         "cpu_seconds": sum(p[2] for p in live), "pids": sorted(family & processes.keys())})
            except (ValueError, OSError, subprocess.SubprocessError):
                pass
            self.stopped.wait(.1)

    def metrics(self, start=0):
        samples = [row for row in self.samples if row["at"] >= start]
        return {"sample_interval_ms": 100, "sample_count": len(samples),
                "sampled_family_peak_rss_bytes": max((r["rss_bytes"] for r in samples), default=None),
                "observed_pids": sorted({pid for row in samples for pid in row["pids"]}),
                "limit": "sampling_may_miss_short_processes_and_peaks"}

    def close(self):
        self.stopped.set()
        self.thread.join(timeout=6)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", required=True, type=Path)
    parser.add_argument("--mcp", required=True, type=Path)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--collaboration-dir", type=Path)
    parser.add_argument("--case", choices=["novel", "drama", "video"], required=True)
    parser.add_argument("--goal", required=True)
    parser.add_argument("--comparison-input", type=Path)
    parser.add_argument("--comparison-input-sha256")
    parser.add_argument("--comparison-path", choices=COMPARISON_PREVIEW)
    parser.add_argument("--comparison-stdio", action="store_true", help="以 MCP 服务供独立会话执行本次对照")
    parser.add_argument("--model-label", help="调用方提供的模型标签，与供应商回执分别取证")
    parser.add_argument("--mcp-sha256")
    args = parser.parse_args()
    if bool(args.comparison_input) != bool(args.comparison_path):
        parser.error("对照需要同时指定 --comparison-input 与 --comparison-path")
    fixed_bytes = args.comparison_input.read_bytes() if args.comparison_input else None
    if args.comparison_input_sha256 is not None and (fixed_bytes is None
            or hashlib.sha256(fixed_bytes).hexdigest() != args.comparison_input_sha256):
        parser.error("样本字节与原对照计划不符。")
    fixed = json.loads(fixed_bytes) if fixed_bytes is not None else None
    video = isinstance(fixed, dict) and fixed.get("comparison_kind") == "video_cut"
    if args.comparison_input and (
        not isinstance(fixed, dict) or not isinstance(fixed.get("work_ref"), dict)
        or fixed["work_ref"].get("kind") != args.case
        or not isinstance(fixed.get("baseline"), dict)
        or type(fixed.get("call_limit")) is not int or fixed["call_limit"] < 1
        or fixed.get("surface") not in {"cli", "mcp"}
    ):
        parser.error("对照输入必须包含有效的作品、基线、调用预算及入口")
    if video:
        if args.case != "video" or not args.comparison_stdio or not all(
            isinstance(fixed.get(key), dict) for key in ("expected_timeline", "plugin", "object")
        ) or fixed["plugin"].get("work_ref") != fixed["work_ref"] or not fixed.get("capabilities_sha256") or not fixed.get("original_edit_id"):
            parser.error("视听对照须使用准备工具生成的固定插件、工程和预期时间线")
    elif fixed is not None:
        expected = fixed.get("expected_preview_sha256")
        if not isinstance(expected, str) or len(expected) != 64 or any(value not in "0123456789abcdef" for value in expected):
            parser.error("文稿对照须包含有效的预期预览摘要")
    if args.comparison_stdio and (
        fixed is None or fixed["surface"] != "mcp" or not isinstance(fixed.get("management_ref"), dict)
        or fixed.get("goal") != args.goal
    ):
        parser.error("stdio 对照须使用固定 MCP 样本的作品授权及任务原文")
    connection = (args.collaboration_dir or args.root / "connection").absolute()
    args.root.mkdir(parents=True, exist_ok=True, mode=0o700)
    # PTY默认规范模式会截断长JSON请求；仅调整本工具的隔离终端。
    if not args.comparison_stdio and sys.stdin.isatty() and os.name == "posix":
        import termios
        attributes=termios.tcgetattr(sys.stdin)
        attributes[3] &= ~(termios.ICANON | termios.ECHO)
        termios.tcsetattr(sys.stdin,termios.TCSANOW,attributes)
    report = {"case": args.case, "goal": args.goal, "selection_owner": "current_external_agent",
              "automatic_workflow": False, "os_caches": "uncontrolled", "events": [], "assertions": [],
              "platform": sys.platform, "ambient_load_average_at_start": os.getloadavg() if hasattr(os, "getloadavg") else None,
              "token_observations": [], "limits": ["no_provider_token_breakdown", "no_quality_or_author_acceptance_inference"]}
    previous=args.root/"evaluation.json"
    if previous.exists() and not args.comparison_stdio:
        if fixed is not None or "comparison" in json.loads(previous.read_text()):
            parser.error("每次对照使用独立的记录目录")
        report=json.loads(previous.read_text())
    if fixed is not None:
        report["comparison"] = {
            "path": args.comparison_path,
            "model_label": args.model_label,
            "input_sha256": hashlib.sha256(encoded(fixed)).hexdigest(),
            "goal_sha256": hashlib.sha256(args.goal.encode()).hexdigest(),
            "work_ref": fixed["work_ref"], "baseline": fixed["baseline"],
            "call_limit": fixed["call_limit"], "surface": fixed["surface"],
        }
        if args.comparison_stdio:
            report["comparison"]["client_transport"] = "stdio"
            report["comparison"]["complete"] = False
    actions = comparison_actions(args.comparison_path, video)
    template_actions = video_template_actions(actions) if video and args.comparison_stdio else set()
    evaluation_env = os.environ.copy()
    if video:
        fixture_root = args.comparison_input.resolve().parent
        evaluation_env["HETU_PLUGIN_STATE_DIR"] = str(fixture_root / "profile")
        evaluation_env["HETU_LOCAL_SETTINGS_DIR"] = str(fixture_root / "settings")
        run_id = uuid4().hex
        report["comparison"]["comparison_kind"] = "video_cut"
        report["comparison"]["plugin"] = fixed["plugin"]
    mcp = monitor = None
    number = 0
    started = time.monotonic()
    client_start = os.environ.get("HETU_COMPARISON_CLIENT_START") if args.comparison_stdio else None
    if client_start is not None:
        launch_time = float(client_start)
        if 0 < launch_time <= started:
            started = launch_time
            report["comparison"]["latency_origin"] = "client_launch"
    prior_elapsed_ms=report.get("elapsed_ms",0)

    def save():
        report["elapsed_ms"] = prior_elapsed_ms+round((time.monotonic() - started) * 1000)
        if fixed is not None:
            report["comparison"].update(summarize_fixed_comparison(report["events"], fixed, args.comparison_path))
        temporary = args.root / "evaluation.tmp"
        temporary.write_bytes(encoded(report))
        temporary.replace(args.root / "evaluation.json")

    recording = False
    candidate_request = None
    trial_request = None
    verified_video_capabilities = False

    def reserve_comparison():
        nonlocal recording
        try:
            with previous.open("xb") as stream:
                stream.write(encoded(report))
        except FileExistsError:
            parser.error("每次对照使用独立的记录目录")
        recording = True

    if fixed is not None and not args.comparison_stdio:
        reserve_comparison()

    def rpc(method, params):
        nonlocal number
        number += 1
        mcp.stdin.write(encoded({"jsonrpc": "2.0", "id": number, "method": method, "params": params}) + b"\n")
        mcp.stdin.flush()
        deadline = time.monotonic() + 60
        while True:
            if not select.select([mcp.stdout], [], [], max(0, deadline-time.monotonic()))[0]:
                raise TimeoutError("MCP未返回；保留原输入与原键")
            line = mcp.stdout.readline()
            if not line:
                raise RuntimeError("MCP提前退出")
            result = json.loads(line)
            if result.get("id") == number:
                return result

    def close_mcp():
        nonlocal mcp, monitor
        if mcp is None:
            return
        mcp.stdin.close()
        try:
            mcp.wait(timeout=10)
        except subprocess.TimeoutExpired:
            mcp.kill()
            mcp.wait(timeout=5)
        monitor.close()
        usage = mcp.usage
        report.setdefault("mcp_processes", []).append({"exit_code": mcp.returncode, **monitor.metrics(),
            "binary_sha256":getattr(mcp,"binary_sha256",None),
            "wait4_cpu_seconds": usage.ru_utime + usage.ru_stime if usage else None,
            "cpu_scope": "process_and_reaped_descendants_whole_session"})
        mcp = monitor = None

    if args.comparison_stdio:
        requests = comparison_requests(actions, video)
    else:
        print(json.dumps({"ready": True, "commands": ["call", "assert", "tokens", "restart", "finish"]}), flush=True)
        requests = ((None, json.loads(line)) for line in sys.stdin)
    try:
        for request_id, command in requests:
            if args.comparison_stdio and not recording:
                # 宿主可另起进程发现工具，收到实际业务调用才占用本次记录目录。
                reserve_comparison()
            kind = command.get("command", "call")
            if kind == "tokens":
                report["token_observations"].append(command)
                save()
                print('{"recorded":true}', flush=True)
                continue
            if kind == "assert":
                value = report["events"][command["event"]]["result"]
                for segment in command["path"].strip("/").split("/"):
                    if segment:
                        value = value[int(segment)] if isinstance(value, list) else value[segment]
                passed = value == command["equals"]
                report["assertions"].append({**command, "passed": passed, "actual": value})
                save()
                print(json.dumps({"passed": passed, "actual": value}, ensure_ascii=False), flush=True)
                continue
            if kind in ("restart", "finish"):
                close_mcp()
                if kind == "finish":
                    report["conclusion"] = command.get("conclusion")
                    report["first_action"] = report["events"][0]["action"] if report["events"] else None
                    report["observed_error_count"] = sum("error" in event["result"] for event in report["events"])
                    report["assertions_passed"] = bool(report["assertions"]) and all(row["passed"] for row in report["assertions"])
                    observations=report["token_observations"]
                    report["goal_accounted_token_delta"]=observations[-1]["tokens_used"]-observations[0]["tokens_used"] if len(observations)>=2 else None
                    report["provider_input_output_tokens"]=None
                    save()
                    print(json.dumps({"finished": True, "report": str(args.root/"evaluation.json")}), flush=True)
                    break
                print('{"restarted":true}', flush=True)
                continue
            template_request = None
            template_error = None
            if command["action"] in template_actions:
                template_request = command
                expanded, template_error = expand_video_template(command, fixed, args.comparison_path,
                    trial_request if verified_video_capabilities else None, candidate_request)
                if expanded is not None:
                    command = expanded
            action, value = command["action"], command.get("input", {})
            surface = command.get("surface", "mcp")
            at = time.monotonic()
            provenance = None
            operation_key = None
            refused = comparison_refusal(action, value, surface, fixed, actions, len(report["events"]),
                                          command.get("view")) if fixed is not None else None
            if template_error and refused == "comparison_tool_unavailable":
                refused = template_error
            if not refused and video and action == VIDEO_CANDIDATE and report.get("pending_operation"):
                refused = "hetu.outcome_unknown"
            if refused:
                result = {"status": "blocked", "error": {"code": refused}}
                if refused == "comparison_template_input_invalid":
                    result["error"]["message"] = "请按工具说明提供 input。固定参数由记录器绑定。"
                if refused == "comparison_template_unavailable":
                    if action == VIDEO_TRIAL and trial_request is None:
                        prerequisite = VIDEO_READ_STATE
                    elif not verified_video_capabilities:
                        prerequisite = VIDEO_READ_EDIT_SCHEMA
                    else:
                        prerequisite = VIDEO_TRIAL if args.comparison_path == "transform" else VIDEO_READ_EDIT_SCHEMA
                    result["error"]["message"] = f"请先成功执行 {prerequisite}，取得本轮固定请求。"
                if args.comparison_stdio and refused == "comparison_baseline_mismatch":
                    result["error"]["message"] = "输入与本任务的固定引用不符。请使用给出的只读请求核对。"
                    result["error"]["resolution"] = comparison_read_request(fixed, action)
                if (video and action == VIDEO_CANDIDATE
                        and refused in {"comparison_tool_unavailable", "comparison_baseline_mismatch"}
                        and not report.get("pending_operation")
                        and value.get("action", value.get("action_id")) == "put_edit"):
                    if args.comparison_path == "actions" and candidate_request is not None:
                        result["error"].update({
                            "message": "请使用 candidate_request 的完整结构，在 input.arguments.edit 填写剪辑。",
                            "candidate_request": candidate_request,
                        })
                    elif args.comparison_path == "actions":
                        result["error"]["message"] = "请先核对任务中固定的插件能力。"
                        result["error"]["resolution"] = comparison_read_request(fixed, VIDEO_CAPABILITIES)
                    else:
                        result["error"]["message"] = "请按固定状态回包的 trial_request 填写 input.method.source 并试算，再按计算回包准备候选。"
                        result["error"]["resolution"] = comparison_read_request(fixed)
                        if trial_request is not None:
                            result["error"]["trial_request"] = trial_request
                if refused == "hetu.outcome_unknown":
                    result["error"]["message"] = "本轮候选结果未知，请由验收方沿原键查询插件回执。"
                    result["error"]["operation_key"] = report["pending_operation"]["operation_key"]
                binary_sha256, metrics, temperature = None, {}, None
            elif surface == "cli":
                binary_sha256=hashlib.sha256(args.cli.read_bytes()).hexdigest()
                process = Process([str(args.cli), "--client", "codex", "--collaboration-dir", str(connection),
                                   "call", action, "--input", "-"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                observation = Monitor(process.pid)
                try:
                    output, error = process.communicate(encoded(value), timeout=60)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.communicate(timeout=5)
                    raise
                finally:
                    observation.close()
                result = json.loads(output)
                metrics = observation.metrics()
                metrics.update(wait4_cpu_seconds=process.usage.ru_utime+process.usage.ru_stime if process.usage else None,
                               exit_code=process.returncode, stderr_bytes=len(error))
                temperature = "fresh_process_os_cache_uncontrolled"
            else:
                fresh = mcp is None
                if fresh:
                    binary_sha256 = hashlib.sha256(args.mcp.read_bytes()).hexdigest()
                    if args.mcp_sha256 is not None and binary_sha256 != args.mcp_sha256:
                        parser.error("MCP 二进制与原对照计划不符。")
                    mcp = Process([str(args.mcp), "--client", "codex", "--collaboration-dir", str(connection)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0,
                                  env=evaluation_env)
                    mcp.binary_sha256=binary_sha256
                    monitor = Monitor(mcp.pid)
                    rpc("initialize", {"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"agent-evaluation","version":"1"}})
                    mcp.stdin.write(encoded({"jsonrpc":"2.0","method":"notifications/initialized"})+b"\n")
                sent = dict(value)
                if args.comparison_stdio and action not in COMPARISON_PUBLIC_READS:
                    sent["management_ref"] = fixed["management_ref"]
                if video and action == VIDEO_CANDIDATE:
                    operation_key = f"comparison-{run_id}-{len(report['events'])}"
                    sent["arguments"] = {**value["arguments"], "operation_key": operation_key}
                    report["pending_operation"] = {"operation_key": operation_key, "input": value}
                    save()
                if video and action == VIDEO_CALCULATE:
                    candidate_request = None
                arguments = {"action": action, "input": sent}
                if "view" in command:
                    arguments["view"] = command["view"]
                raw = rpc("tools/call", {"name":"hetu_call_action","arguments":arguments})
                result = raw.get("result", {}).get("structuredContent", raw)
                if args.comparison_stdio:
                    result = public_comparison_result(result)
                    if result.get("status") == "succeeded":
                        data = child_object(result, "data")
                        if action == STATE_ACTION and (not video or args.comparison_path == "transform"):
                            attach_trial_request(data, VIDEO_CALCULATE if video else COMPARISON_PREVIEW[args.comparison_path])
                            if video and "trial_request" in data:
                                trial_request = data["trial_request"]
                        if video and action == VIDEO_CAPABILITIES and "view" not in command:
                            template = data.pop("candidate_request", None)
                            attach_video_schema_request(result, fixed)
                            if value.get("action_id", "put_edit") == "put_edit":
                                verified_video_capabilities = data.get("capabilities_sha256") == fixed["capabilities_sha256"]
                                if args.comparison_path == "actions" or not verified_video_capabilities:
                                    candidate_request = None
                                if (args.comparison_path == "actions" and verified_video_capabilities
                                        and (template is None or template == video_candidate_request(fixed, {}))):
                                    candidate_request = video_candidate_request(fixed, fixed["object"])
                                    data["candidate_request"] = candidate_request
                        if video and action == VIDEO_CALCULATE and verified_video_capabilities:
                            output = child_object(data, "output")
                            if isinstance(output.get("edit"), dict) and all(output.get(key) == expected
                                    for key, expected in fixed["object"].items()):
                                candidate_request = video_candidate_request(fixed, output)
                                data["candidate_request"] = candidate_request
                provenance = raw.get("result", {}).get("_meta", {}).get("provenance")
                if operation_key:
                    plugin_reply = result.get("status") == "succeeded"
                    receipt = child_object(child_object(result, "data"), "result") if plugin_reply else result
                    settled_statuses = {"succeeded", "blocked", "failed"} if plugin_reply else {"blocked"}
                    error = child_object(receipt, "error")
                    if (receipt.get("status") in settled_statuses
                            and error.get("code") != "hetu.outcome_unknown"
                            and child_object(error, "resolution").get("kind") != "recover"):
                        report.pop("pending_operation")
                metrics = monitor.metrics(at)
                metrics["transport_bytes"] = len(encoded(raw))
                temperature = "fresh_mcp_including_initialize" if fresh else "warm_mcp_process"
                binary_sha256=getattr(mcp,"binary_sha256",None)
            event = {"surface":surface,"action":action,"input":value,"result":result,
                     "binary_sha256":binary_sha256,
                     "decision":command.get("decision"),"temperature":temperature,
                     "elapsed_ms":round((time.monotonic()-at)*1000),"resources":metrics,
                     "mcp_provenance":provenance,
                     "result_sha256":hashlib.sha256(encoded(result)).hexdigest()}
            if "view" in command:
                event["view"] = command["view"]
            if template_request is not None:
                event["template_request"] = template_request
            if fixed is not None:
                event.update(forwarded=refused is None, elapsed_since_start_ms=round((time.monotonic()-started)*1000))
            if operation_key:
                event["operation_key"] = operation_key
            report["events"].append(event)
            (args.root/f"step-{len(report['events'])-1:03}.json").write_bytes(encoded(event))
            save()
            if args.comparison_stdio:
                plugin_status = child_object(child_object(result, "data"), "result").get("status") if video else None
                wrapped = {"structuredContent": result, "content": [{"type": "text", "text": encoded(result).decode()}],
                           "isError": result.get("status") != "succeeded" or plugin_status not in (None, "succeeded")}
                print(encoded({"jsonrpc": "2.0", "id": request_id, "result": wrapped}).decode(), flush=True)
                continue
            display=result
            if "display_path" in command and "error" not in result:
                for segment in command["display_path"].strip("/").split("/"):
                    if segment:
                        display=display[int(segment)] if isinstance(display,list) else display[segment]
            print(json.dumps({"event":len(report["events"])-1,"status":result.get("status"),"result":display,"resources":metrics},ensure_ascii=False),flush=True)
        if args.comparison_stdio:
            report["comparison"]["complete"] = True
    finally:
        close_mcp()
        if not args.comparison_stdio or recording:
            save()


if __name__ == "__main__":
    main()
