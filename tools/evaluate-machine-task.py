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


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


COMPARISON_PREVIEW = {
    "actions": "hetu.work_changes.preview",
    "transform": "hetu.work_changes.transform",
}
COMPARISON_PUBLIC_READS = {"hetu.collaboration.inspect", "hetu.methods.read"}
COMPARISON_READS = COMPARISON_PUBLIC_READS | {"hetu.work_changes.state"}
COMPARISON_TOOL = "hetu_call_action"
VIDEO_CAPABILITIES = "hetu.plugins.capabilities"
VIDEO_CANDIDATE = "hetu.plugins.invoke"
VIDEO_CALCULATE = "hetu.work_changes.calculate"


def comparison_requests(actions, video):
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
            response["result"] = {"tools": [{
                "name": COMPARISON_TOOL,
                "description": "使用 hetu.collaboration.inspect 发现动作合同，沿 method_resource 读取随包规则。状态和试算请提供固定的 work_ref 与 baseline，服务会附上当前作品授权。续读使用原动作、原输入及回包给出的 view。"
                + (" 使用实际插件能力发现 put_edit 的 Schema。准备候选时填写固定插件参数及剪辑，operation_key 由服务提供。使用 calculate 时可以输出完整的 put_edit 参数，供采用后复验。" if video else ""),
                "inputSchema": {"type": "object", "additionalProperties": False,
                                "properties": {"action": {"enum": sorted(actions)},
                                               "input": {"type": "object"}, "view": {"type": "object"}},
                                "required": ["action", "input"]},
                "annotations": {"readOnlyHint": not video},
            }]}
        elif method == "tools/call":
            arguments = params.get("arguments") if isinstance(params, dict) else None
            if (isinstance(arguments, dict) and params.get("name") == COMPARISON_TOOL
                    and isinstance(arguments.get("action"), str) and isinstance(arguments.get("input"), dict)
                    and ("view" not in arguments or isinstance(arguments["view"], dict))):
                yield request["id"], {key: arguments[key] for key in ("action", "input", "view") if key in arguments}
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


def comparison_refusal(action, value, surface, fixed, actions, calls, view):
    if calls >= fixed["call_limit"]:
        return "comparison_call_limit"
    if surface != fixed["surface"] or action not in actions:
        return "comparison_tool_unavailable"
    if action in COMPARISON_PUBLIC_READS:
        return None
    if action in {VIDEO_CAPABILITIES, VIDEO_CANDIDATE}:
        if any(value.get(key) != expected for key, expected in fixed["plugin"].items()):
            return "comparison_baseline_mismatch"
        if action == VIDEO_CANDIDATE:
            if value.get("action") != "put_edit" or view is not None or value.get("prepare_work_change") is not True:
                return "comparison_tool_unavailable"
            arguments = value.get("arguments")
            if not isinstance(arguments, dict) or any(arguments.get(key) != expected
                   for key, expected in fixed["object"].items()):
                return "comparison_baseline_mismatch"
            if value.get("capabilities_sha256") != fixed["capabilities_sha256"]:
                return "comparison_baseline_mismatch"
        return None
    if value.get("work_ref") != fixed["work_ref"] or value.get("baseline") != fixed["baseline"]:
        return "comparison_baseline_mismatch"
    return None


def summarize_comparison(events, preview, expected):
    previews = []
    for number, event in enumerate(events):
        result = event["result"]
        if event["action"] != preview or result.get("status") != "succeeded":
            continue
        digest = result.get("data", {}).get("preview", {}).get("preview_sha256")
        if isinstance(digest, str):
            previews.append({"event": number, "preview_sha256": digest,
                             "elapsed_ms": event["elapsed_since_start_ms"]})
    return {
        "first_legal_preview": previews[0] if previews else None,
        "first_matching_preview": next((row for row in previews if row["preview_sha256"] == expected), None),
        "attempted_calls": len(events),
        "forwarded_calls": sum(event["forwarded"] for event in events),
        "rejection_codes": [event["result"]["error"]["code"] for event in events
                            if isinstance(event["result"].get("error"), dict) and "code" in event["result"]["error"]],
        "provider_cost": None,
        "author_decision": None,
    }


def video_timeline(edit):
    clip_fields = ("take_id", "track", "source_start", "source_end", "source_time_base",
                   "output_start", "output_end", "output_time_base", "speed_num", "speed_den")
    return {**{key: edit.get(key) for key in ("time_base", "duration", "archived", "render_source_index")},
            "caption_tracks": edit.get("caption_tracks", []),
            "clips": [{**{key: clip.get(key) for key in clip_fields},
                       "brightness_percent": clip.get("brightness_percent", 100)} for clip in edit["clips"]]}


def child_object(parent, key):
    value = parent.get(key)
    return value if isinstance(value, dict) else {}


def summarize_video_comparison(events, fixed):
    valid = []
    diagnostics = []
    calculations = []
    for number, event in enumerate(events):
        result = event["result"]
        plugin_result = child_object(child_object(result, "data"), "result")
        error = result.get("error") or plugin_result.get("error")
        if isinstance(error, dict):
            phase = child_object(error, "transform_diagnostic").get("phase")
            if not phase:
                phase = "dispatch" if not event["forwarded"] else "plugin" if plugin_result else "mcp"
            diagnostics.append({"event": number, "action": event["action"], "code": error.get("code"),
                                "phase": phase})
        if event["action"] == VIDEO_CALCULATE and result.get("status") == "succeeded":
            data = child_object(result, "data")
            if isinstance(data.get("output"), dict) and child_object(data, "execution").get("result_sha256"):
                calculations.append((number, data["output"]))
        if event["action"] != VIDEO_CANDIDATE or result.get("status") != "succeeded":
            continue
        candidate = child_object(plugin_result, "data").get("candidate_ref")
        if plugin_result.get("status") != "succeeded" or not isinstance(candidate, dict):
            continue
        edit = event["input"]["arguments"]["edit"]
        arguments = {key: value for key, value in event["input"]["arguments"].items() if key != "operation_key"}
        # 由插件验证 edit 的 Schema。新剪辑可使用任意标题及合法片段 ID。
        meets_goal = edit["id"] != fixed["original_edit_id"] and video_timeline(edit) == fixed["expected_timeline"]
        valid.append({"event": number, "candidate_ref": candidate, "meets_goal": meets_goal,
                      "calculation_events": [index for index, output in calculations if output == arguments],
                      "elapsed_ms": event["elapsed_since_start_ms"]})
    return {"first_legal_candidate": valid[0] if valid else None,
            "first_matching_candidate": next((row for row in valid if row["meets_goal"]), None),
            "attempted_calls": len(events),
            "forwarded_calls": sum(event["forwarded"] for event in events),
            "diagnostics": diagnostics, "provider_cost": None, "author_decision": None}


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
    parser.add_argument("--comparison-path", choices=COMPARISON_PREVIEW)
    parser.add_argument("--comparison-stdio", action="store_true", help="以 MCP 服务供独立会话执行本次对照")
    parser.add_argument("--model-label", help="调用方提供的模型标签，与供应商回执分别取证")
    args = parser.parse_args()
    if bool(args.comparison_input) != bool(args.comparison_path):
        parser.error("对照需要同时指定 --comparison-input 与 --comparison-path")
    fixed = json.loads(args.comparison_input.read_bytes()) if args.comparison_input else None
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
    preview = COMPARISON_PREVIEW.get(args.comparison_path)
    actions = COMPARISON_READS | {preview}
    evaluation_env = os.environ.copy()
    if video:
        actions = COMPARISON_READS | {VIDEO_CAPABILITIES, VIDEO_CANDIDATE}
        if args.comparison_path == "transform":
            actions.add(VIDEO_CALCULATE)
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
            comparison = summarize_video_comparison(report["events"], fixed) if video else (
                summarize_comparison(report["events"], preview, fixed["expected_preview_sha256"]))
            report["comparison"].update(comparison)
        temporary = args.root / "evaluation.tmp"
        temporary.write_bytes(encoded(report))
        temporary.replace(args.root / "evaluation.json")

    recording = False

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
            action, value = command["action"], command.get("input", {})
            surface = command.get("surface", "mcp")
            at = time.monotonic()
            provenance = None
            operation_key = None
            refused = comparison_refusal(action, value, surface, fixed, actions, len(report["events"]),
                                          command.get("view")) if fixed is not None else None
            if refused:
                result = {"status": "blocked", "error": {"code": refused}}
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
                    binary_sha256=hashlib.sha256(args.mcp.read_bytes()).hexdigest()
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
                arguments = {"action": action, "input": sent}
                if "view" in command:
                    arguments["view"] = command["view"]
                raw = rpc("tools/call", {"name":"hetu_call_action","arguments":arguments})
                result = raw.get("result", {}).get("structuredContent", raw)
                if args.comparison_stdio:
                    result = public_comparison_result(result)
                provenance = raw.get("result", {}).get("_meta", {}).get("provenance")
                if operation_key and "result" in raw:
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
