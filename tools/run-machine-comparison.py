#!/usr/bin/env python3
"""用独立 Claude Code 会话和固定河图样本运行两组对照。"""
import argparse
import hashlib
import json
import math
import os
from decimal import Decimal, InvalidOperation
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
from collections import Counter
from itertools import combinations
from statistics import median


SERVER = "hetu_comparison"
TOOL = f"mcp__{SERVER}__hetu_call_action"
PATHS = ("actions", "transform")
PUBLIC_FIELDS = (
    "goal", "work_ref", "baseline", "surface", "call_limit",
    "comparison_kind", "plugin", "object", "capabilities_sha256",
)
SYSTEM_PROMPT = (
    "按用户给出的固定任务准备候选。使用对照服务发现当前动作、读取业务状态并验证结果。"
    "可以根据真实工具结果修正。完成后概括结果，让使用者能够审阅。"
)
EFFORT = "medium"


class CoreError(ValueError):
    def __init__(self, action, code):
        super().__init__(f"{action} 失败，错误码 {code}。")
        self.code = code


def read_client_stream(stream):
    """只提取客户端元数据、实际工具和计费回执。"""
    stream.seek(0)
    digest = hashlib.sha256()
    initialized = []
    models = set()
    tool_calls = set()
    tool_ids = set()
    results = []
    errors = 0
    for line in stream:
        digest.update(line)
        try:
            event = json.loads(line)
        except (UnicodeDecodeError, ValueError):
            errors += 1
            continue
        if not isinstance(event, dict):
            errors += 1
            continue
        if event.get("type") == "system" and event.get("subtype") == "init":
            initialized.append(event)
        if event.get("type") == "assistant":
            message = event.get("message", {})
            if not isinstance(message, dict) or not isinstance(message.get("content", []), list):
                errors += 1
                continue
            if isinstance(message.get("model"), str) and message["model"] and not message["model"].startswith("<"):
                models.add(message["model"])
            for part in message.get("content", []):
                if not isinstance(part, dict) or part.get("type") != "tool_use":
                    continue
                if not isinstance(part.get("name"), str) or not isinstance(part.get("id"), str) or not part["id"]:
                    errors += 1
                    continue
                tool_calls.add(part["name"])
                tool_ids.add(part["id"])
        if event.get("type") == "result":
            results.append(event)
    launch = initialized[0] if len(initialized) == 1 else {}
    result = results[0] if len(results) == 1 else {}
    servers = launch.get("mcp_servers", [])
    server_rows = []
    if isinstance(servers, list):
        server_rows = [{key: row.get(key) for key in ("name", "status", "source")}
                       for row in servers if isinstance(row, dict)]
    tool_boundary = (
        launch.get("tools") == [TOOL]
        and isinstance(servers, list)
        and len(servers) == len(server_rows) == 1
        and server_rows[0]["name"] == SERVER and server_rows[0]["status"] == "connected"
        and tool_calls <= {TOOL}
    )
    session_id = launch.get("session_id")
    return {
        "stream_sha256": digest.hexdigest(),
        "parse_errors": errors,
        "tool_inventory": launch.get("tools"),
        "mcp_servers": server_rows,
        "tools_called": sorted(tool_calls),
        "tool_call_count": len(tool_ids),
        "tool_boundary_verified": tool_boundary,
        "client_reported_models": sorted(models),
        "client_result": {key: result.get(key) for key in (
            "session_id", "subtype", "is_error", "num_turns", "duration_api_ms",
            "total_cost_usd", "usage", "modelUsage",
        )},
        "session_verified": isinstance(session_id, str) and bool(session_id) and session_id == result.get("session_id"),
    }


def inspected_sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def result_sha256(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def save(path, value):
    temporary = path.with_suffix(".tmp")
    with open(temporary, "x", encoding="utf-8", opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    temporary.replace(path)


def verified_evaluation(report, evidence, model, path, task, expected):
    comparison = report.get("comparison", {})
    events = report.get("events", [])
    if (not isinstance(comparison, dict) or comparison.get("complete") is not True
            or comparison.get("client_transport") != "stdio"
            or comparison.get("input_sha256") != expected["evaluation_input_sha256"]
            or comparison.get("model_label") != model or comparison.get("path") != path
            or comparison.get("latency_origin") != "client_launch"
            or any(comparison.get(key) != task[key] for key in ("work_ref", "baseline", "call_limit", "surface"))
            or comparison.get("plugin") != task.get("plugin")
            or comparison.get("goal_sha256") != hashlib.sha256(task["goal"].encode()).hexdigest()
            or report.get("pending_operation") is not None
            or not isinstance(events, list) or not events or len(events) != comparison.get("attempted_calls")
            or len(events) != evidence["tool_call_count"]):
        return False
    binaries = expected["mcp_sha256"]
    for event in events:
        if (not isinstance(event, dict) or event.get("surface") != "mcp" or type(event.get("forwarded")) is not bool
                or not isinstance(event.get("result"), dict)
                or event.get("binary_sha256") != (binaries if event["forwarded"] else None)
                or event.get("result_sha256") != result_sha256(event["result"])):
            return False
    for key in ("first_legal_preview", "first_matching_preview", "first_legal_candidate", "first_matching_candidate"):
        timing = comparison.get(key)
        if timing is None:
            continue
        index = timing.get("event") if isinstance(timing, dict) else None
        if type(index) is not int or not 0 <= index < len(events):
            return False
        row = events[index]
        elapsed = timing.get("elapsed_ms")
        if (row["forwarded"] is not True or row["result"].get("status") != "succeeded"
                or type(elapsed) is not int or elapsed < 0 or elapsed != row.get("elapsed_since_start_ms")):
            return False
    forwarded = sum(event["forwarded"] for event in events)
    processes = report.get("mcp_processes", [])
    return (forwarded == comparison.get("forwarded_calls") and isinstance(processes, list)
            and len(processes) == int(forwarded > 0)
            and all(isinstance(row, dict) and row.get("binary_sha256") == binaries and row.get("exit_code") == 0
                    for row in processes))


def read_evaluation(path, process_group, wait_for_recorder):
    deadline = time.monotonic() + 15
    while True:
        try:
            raw = path.read_bytes()
        except FileNotFoundError:
            raw = None
        try:
            report = json.loads(raw) if raw else {}
        except (UnicodeDecodeError, ValueError):
            report = {}
        if not isinstance(report, dict):
            report = {}
        comparison = report.get("comparison")
        complete = isinstance(comparison, dict) and comparison.get("complete") is True
        if complete or not wait_for_recorder or time.monotonic() >= deadline:
            return raw, report
        try:
            os.killpg(process_group, 0)
        except ProcessLookupError:
            # 记录器可能正好在上次读取之后原子写完了报告。
            wait_for_recorder = False
        else:
            time.sleep(0.05)


def compare_session(args, model, path, folder, prompt, task, expected):
    folder.mkdir(mode=0o700)
    evaluator = Path(__file__).with_name("evaluate-machine-task.py").resolve()
    evaluator_args = [str(evaluator), "--cli", str(args.cli), "--mcp", str(args.mcp),
                      "--case", task["work_ref"]["kind"], "--goal", task["goal"],
                      "--collaboration-dir", str(args.collaboration_dir), "--root", str(folder / "mcp"),
                      "--comparison-input", str(args.case_file), "--comparison-path", path,
                      "--comparison-stdio", "--model-label", model]
    config = json.dumps({"mcpServers": {SERVER: {"command": sys.executable, "args": evaluator_args}}})
    command = [
        args.claude, "--print", "--output-format", "stream-json", "--verbose", "--restricted",
        "--tools", "", "--allowedTools", TOOL, "--strict-mcp-config", "--mcp-config", config,
        "--setting-sources", "", "--disable-slash-commands", "--no-chrome", "--no-session-persistence",
        "--permission-prompts", "none", "--system-prompt", SYSTEM_PROMPT, "--model", model, "--effort", EFFORT,
        "--max-budget-usd", str(args.budget_usd),
    ]
    with tempfile.TemporaryDirectory(prefix="hetu-comparison-client-") as cwd, tempfile.TemporaryFile() as stdout:
        started = time.monotonic()
        env = {**os.environ, "HETU_COMPARISON_CLIENT_START": str(started),
               "ENABLE_TOOL_SEARCH": "false", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
        with subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True, stdin=subprocess.PIPE,
                              stdout=stdout, stderr=subprocess.DEVNULL) as client:
            timed_out = False
            try:
                client.communicate(prompt, timeout=args.timeout)
            except (subprocess.TimeoutExpired, KeyboardInterrupt) as error:
                try:
                    os.killpg(client.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                client.wait(timeout=5)
                if isinstance(error, KeyboardInterrupt):
                    raise
                timed_out = True
        elapsed_ms = round((time.monotonic() - started) * 1000)
        evidence = read_client_stream(stdout)
    report_path = folder / "mcp" / "evaluation.json"
    report_bytes, report = read_evaluation(report_path, client.pid, not timed_out and evidence["tool_call_count"] > 0)
    comparison = report.get("comparison")
    receipt = evidence["client_result"]
    amount = receipt["total_cost_usd"]
    issues = []
    if timed_out or client.returncode != 0 or receipt["subtype"] != "success" or receipt["is_error"] is not False:
        issues.append("client_failed")
    if evidence["parse_errors"] or not evidence["session_verified"]:
        issues.append("client_receipt_unverified")
    if not evidence["tool_boundary_verified"]:
        issues.append("tool_boundary_unverified")
    if len(evidence["client_reported_models"]) != 1:
        issues.append("model_unverified")
    if (type(amount) not in (int, float) or not math.isfinite(amount) or amount < 0
            or not isinstance(receipt["usage"], dict) or not receipt["usage"]):
        issues.append("usage_unverified")
    if report_bytes is None and evidence["tool_call_count"] == 0:
        outcome = "no_tool_call"
    elif not verified_evaluation(report, evidence, model, path, task, expected):
        issues.append("evaluation_unverified")
        outcome = "unknown"
    else:
        outcome = "matching_result" if (comparison.get("first_matching_preview")
                                        or comparison.get("first_matching_candidate")) else "no_matching_result"
    if "client_failed" in issues:
        outcome = "client_failed"
    eligible = not issues
    result = {"requested_model": model, "path": path, "exit_code": client.returncode,
              "elapsed_ms": elapsed_ms, "timed_out": timed_out, "eligible": eligible,
              "outcome": outcome, "issues": issues, "client": evidence,
              "comparison": comparison, "evaluation_sha256": hashlib.sha256(report_bytes).hexdigest() if report_bytes else None,
              "author_decision": None}
    save(folder / "run.json", result)
    return result


def series_run(root, folder, repetition, result):
    client = result["client"]
    receipt = client["client_result"]
    comparison = result["comparison"] or {}
    timing = None
    if result["outcome"] == "matching_result":
        timing = comparison.get("first_matching_preview") or comparison.get("first_matching_candidate")
    return {"report": str(folder.relative_to(root) / "run.json"), "repetition": repetition,
            "requested_model": result["requested_model"], "path": result["path"],
            "eligible": result["eligible"], "outcome": result["outcome"], "issues": result["issues"],
            "session_id": receipt["session_id"], "session_verified": client["session_verified"],
            "actual_models": client["client_reported_models"], "elapsed_ms": result["elapsed_ms"],
            "first_matching_ms": timing["elapsed_ms"] if timing else None,
            "tool_call_count": client["tool_call_count"], "client_cost_usd": receipt["total_cost_usd"]}


def paired_summary(left, right, repetitions):
    pairs = [(left[number], right[number]) for number in range(1, repetitions + 1)
             if number in left and number in right]
    match = "matching_result"
    both_match = [(a, b) for a, b in pairs if a["outcome"] == b["outcome"] == match]
    deltas = {output: median(b[metric] - a[metric] for a, b in selected) if selected else None
              for output, metric, selected in (
                  ("first_matching_ms", "first_matching_ms", both_match),
                  ("elapsed_ms", "elapsed_ms", pairs),
                  ("tool_call_count", "tool_call_count", pairs),
                  ("client_cost_usd", "client_cost_usd", pairs),
              )}
    return {"planned_pairs": repetitions, "eligible_pairs": len(pairs),
            "left_only_matching": sum(a["outcome"] == match and b["outcome"] != match for a, b in pairs),
            "right_only_matching": sum(b["outcome"] == match and a["outcome"] != match for a, b in pairs),
            "both_matching": len(both_match), "median_right_minus_left": deltas}


def summarize_series(series, models, repetitions):
    runs = series["runs"]
    ids = Counter(run["session_id"] for run in runs if run["session_verified"])
    model_ids = {model: sorted({actual for run in runs if run["requested_model"] == model
                                for actual in run["actual_models"]}) for model in models}
    series["actual_models_by_request"] = model_ids
    series["model_comparison_verified"] = (all(len(values) == 1 for values in model_ids.values())
        and len({actual for values in model_ids.values() for actual in values}) == len(models))
    series["independent_sessions_verified"] = len(ids) == series["planned_runs"] and all(count == 1 for count in ids.values())

    cohorts = []
    comparable = {}
    for model in models:
        for path in PATHS:
            rows = [run for run in runs if run["requested_model"] == model and run["path"] == path]
            eligible = {run["repetition"]: run for run in rows if run["eligible"] and len(model_ids[model]) == 1
                        and run["session_verified"] and ids[run["session_id"]] == 1}
            comparable[model, path] = eligible
            cohorts.append({"requested_model": model, "path": path, "planned_runs": repetitions,
                            "eligible_runs": len(eligible), "unobserved_runs": repetitions - len(rows),
                            "outcomes": dict(Counter(run["outcome"] for run in rows)),
                            "matching_results": sum(run["outcome"] == "matching_result" for run in eligible.values())})
    within_model = [{"requested_model": model, "left_path": PATHS[0], "right_path": PATHS[1],
                     **paired_summary(comparable[model, PATHS[0]], comparable[model, PATHS[1]], repetitions)}
                    for model in models]
    between_models = []
    for left, right in combinations(models, 2):
        verified = len(model_ids[left]) == len(model_ids[right]) == 1 and model_ids[left] != model_ids[right]
        for path in PATHS:
            pairs = paired_summary(comparable[left, path] if verified else {}, comparable[right, path], repetitions)
            between_models.append({"path": path, "left_model": left, "right_model": right,
                                   "distinct_model_identities": verified, **pairs})
    series["comparison_summary"] = {"cohorts": cohorts, "within_model": within_model, "between_models": between_models}


def positive_decimal(value):
    try:
        number = Decimal(value)
    except InvalidOperation:
        raise argparse.ArgumentTypeError("费用上限须为正数") from None
    if not number.is_finite() or number <= 0:
        raise argparse.ArgumentTypeError("费用上限须为正数")
    return number


def comparison_event(args):
    fixed = json.loads(args.case_file.read_bytes())
    evaluation_bytes = args.evaluation.read_bytes()
    evaluation = json.loads(evaluation_bytes)
    comparison = evaluation["comparison"]
    work = fixed["work_ref"]
    if (comparison["input_sha256"] != result_sha256(fixed) or comparison["work_ref"] != work
            or comparison["baseline"] != fixed["baseline"]):
        raise ValueError("对照报告与固定样本不符。")
    if not 0 <= args.event < len(evaluation["events"]):
        raise ValueError("事件序号超出原报告范围。")
    event = evaluation["events"][args.event]
    result = event["result"]
    if (event["forwarded"] is not True or result["status"] != "succeeded"
            or result_sha256(result) != event["result_sha256"]):
        raise ValueError("事件没有可核对的成功回执。")

    candidate = digest = None
    video = fixed.get("comparison_kind") == "video_cut"
    if video:
        plugin = result.get("data", {}).get("result", {})
        candidate = plugin.get("data", {}).get("candidate_ref")
        arguments = event["input"].get("arguments", {})
        if (event["action"] != "hetu.plugins.invoke" or event["input"].get("action") != "put_edit"
                or event["input"].get("prepare_work_change") is not True
                or any(event["input"].get(key) != value for key, value in fixed["plugin"].items())
                or event["input"].get("capabilities_sha256") != fixed["capabilities_sha256"]
                or any(arguments.get(key) != value for key, value in fixed["object"].items())
                or plugin.get("status") != "succeeded" or not isinstance(candidate, dict)):
            raise ValueError("事件没有对应固定工程的专业候选。")
    else:
        preview_action = {"actions": "hetu.work_changes.preview", "transform": "hetu.work_changes.transform"}
        digest = result.get("data", {}).get("preview", {}).get("preview_sha256")
        if (event["action"] != preview_action.get(comparison["path"]) or not isinstance(digest, str)
                or event["input"].get("work_ref") != work or event["input"].get("baseline") != fixed["baseline"]):
            raise ValueError("事件没有对应固定样本的预览摘要。")
    evidence = {"evaluation_sha256": hashlib.sha256(evaluation_bytes).hexdigest(),
                "input_sha256": comparison["input_sha256"], "event": args.event,
                "result_sha256": event["result_sha256"], "comparison_path": comparison["path"],
                "work_ref": work, "candidate_ref": candidate}
    proof = None
    if args.calculation_event is not None:
        proof = comparison_calculation(args.calculation_event, evaluation["events"], event, evidence, fixed)
    return fixed, event, evidence, digest, proof


def comparison_calculation(index, events, candidate_event, evidence, fixed):
    candidate = evidence["candidate_ref"]
    if candidate is None or evidence["comparison_path"] != "transform" or not 0 <= index < evidence["event"]:
        raise ValueError("请选择同次视听转换运行中先于候选的计算事件。")
    event = events[index]
    result = event["result"]
    transform = {key: value for key, value in event["input"].items() if key != "management_ref"}
    if (event["action"] != "hetu.work_changes.calculate" or event["forwarded"] is not True
            or result["status"] != "succeeded" or result_sha256(result) != event["result_sha256"]
            or transform.get("work_ref") != fixed["work_ref"] or transform.get("baseline") != fixed["baseline"]):
        raise ValueError("所选计算没有当前固定工程的成功回执。")

    data = result["data"]
    arguments = {key: value for key, value in candidate_event["input"]["arguments"].items()
                 if key != "operation_key"}
    if data.get("output") != arguments:
        raise ValueError("计算输出与本次候选的完整插件参数不一致。")
    output_digest = data["execution"]["result_sha256"]
    evidence["calculation"] = {"event": index, "receipt_sha256": event["result_sha256"],
                               "result_sha256": output_digest}
    return {"transform": transform, "candidate_ref": candidate, "result_sha256": output_digest}


def comparison_core(args, fixed, action, parameters):
    env = os.environ.copy()
    if fixed.get("comparison_kind") == "video_cut":
        env["HETU_PLUGIN_STATE_DIR"] = str(args.case_file.parent / "profile")
        env["HETU_LOCAL_SETTINGS_DIR"] = str(args.case_file.parent / "settings")
    run = subprocess.run([args.cli, "--client", "codex", "--collaboration-dir", args.collaboration_dir,
                          "call", action, "--input", "-", "--json"],
                         input=json.dumps({**parameters, "management_ref": fixed["management_ref"]}).encode(),
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60, env=env)
    reply = json.loads(run.stdout)
    if run.returncode != 0 or reply["status"] != "succeeded":
        raise CoreError(action, reply.get("error", {}).get("code", "unknown"))
    return reply["data"]


def linked_apply_key(evidence):
    return "comparison-apply-" + result_sha256(evidence)


def prepare_review(args):
    fixed, event, evidence, digest, proof = comparison_event(args)
    prepare_key = "comparison-review-" + result_sha256(evidence)
    try:
        receipt = comparison_core(args, fixed, "hetu.operations.get", {
            "action": "hetu.agent_operations.prepare", "key": prepare_key,
        })
    except CoreError as error:
        if error.code != "not_found":
            raise
    else:
        original = receipt["original_result"]["data"]
        ref = {key: original[key] for key in ("proposal_id", "proposal_sha256")}
        proposal = comparison_core(args, fixed, "hetu.agent_operations.get", ref)
        return review_reference(evidence, proposal)

    candidate = evidence["candidate_ref"]
    if candidate is not None:
        change_input = {"work_ref": fixed["work_ref"], "baseline": fixed["baseline"],
                        "documents": [], "plugin_candidates": [candidate]}
        if proof is not None:
            change_input["professional_calculation"] = proof
        preview = comparison_core(args, fixed, "hetu.work_changes.preview", change_input)
        digest = preview["preview"]["preview_sha256"]
    elif event["action"] == "hetu.work_changes.transform":
        replay = comparison_core(args, fixed, event["action"], event["input"])
        if replay["preview"]["preview_sha256"] != digest:
            raise ValueError("重算预览与原事件不符。")
        change_input = replay["change_input"]
    else:
        change_input = {key: value for key, value in event["input"].items() if key != "management_ref"}
    proposal = comparison_core(args, fixed, "hetu.agent_operations.prepare", {
        "action": "hetu.work_changes.apply",
        "summary": f"审阅对照中的第 {args.event + 1} 次调用结果",
        "input": {**change_input, "preview_sha256": digest, "operation_key": linked_apply_key(evidence)},
        "operation_key": prepare_key,
    })

    return review_reference(evidence, proposal)


def review_reference(evidence, proposal):
    if proposal["input"].get("operation_key") != linked_apply_key(evidence):
        raise ValueError("管理方案未绑定这份对照报告及所选事件。")
    return {**evidence, "preview_sha256": proposal["input"]["preview_sha256"], "proposal_id": proposal["proposal_id"],
            "proposal_sha256": proposal["proposal_sha256"], "proposal_state": proposal["state"]}


def read_decision(args):
    fixed, _, evidence, digest, proof = comparison_event(args)
    work = evidence["work_ref"]
    candidate = evidence["candidate_ref"]

    proposal_ref = {"proposal_id": args.proposal_id, "proposal_sha256": args.proposal_sha256}
    proposal = comparison_core(args, fixed, "hetu.agent_operations.get", proposal_ref)
    if (proposal["action"] != "hetu.work_changes.apply" or proposal["input"].get("work_ref") != work
            or any(proposal.get(key) != value for key, value in proposal_ref.items())):
        raise ValueError("管理方案与对照作品或动作不符。")
    if proposal["input"].get("operation_key") != linked_apply_key(evidence):
        raise ValueError("管理方案未绑定这份对照报告及所选事件。")
    proposal_digest = proposal["input"]["preview_sha256"]
    if candidate is not None:
        if candidate not in proposal["input"].get("plugin_candidates", []):
            raise ValueError("管理方案未包含该运行的专业候选。")
        if proposal["input"].get("professional_calculation") != proof:
            raise ValueError("管理方案的计算凭据与所选事件不符。")
    elif proposal_digest != digest or proposal["input"].get("baseline") != fixed["baseline"]:
        raise ValueError("管理方案的预览或基线与该事件不符。")

    change_ref = None
    if proposal["state"] == "executed":
        change_ref = proposal["result"]["change_ref"]
        saved = comparison_core(args, fixed, "hetu.work_changes.get", {"work_ref": work, "change_ref": change_ref})
        change = saved["change"]
        if (saved["change_ref"] != change_ref or change["preview_sha256"] != proposal_digest
                or change["work_ref"] != work or change["restores"] is not None
                or (candidate is not None and not any(
                    row["candidate_ref"] == candidate for row in change.get("plugin_changes", [])))):
            raise ValueError("正式变更与固定方案或专业候选不符。")
        if proof is not None:
            calculation = change.get("method_calculation", {})
            if (calculation.get("execution", {}).get("result_sha256") != proof["result_sha256"]
                    or calculation.get("professional", {}).get("candidate_ref") != candidate):
                raise ValueError("正式变更未保留所选专业计算。")
    return {**evidence, "proposal_ref": proposal_ref, "proposal_state": proposal["state"],
            "preview_sha256": proposal_digest,
            "author_decision": proposal.get("review_decision"), "change_ref": change_ref}


def decision_main(command, argv):
    reading = command == "read-decision"
    parser = argparse.ArgumentParser(description="回读对照事件的作者决定和正式变更。" if reading else "将对照事件准备为固定管理方案。")
    for name in ("cli", "case-file", "collaboration-dir", "evaluation"):
        parser.add_argument("--" + name, type=lambda value: Path(value).resolve(), required=True)
    parser.add_argument("--event", type=int, required=True)
    parser.add_argument("--calculation-event", type=int, help="同次视听转换中产生候选完整参数的计算事件")
    if reading:
        parser.add_argument("--proposal-id", required=True)
        parser.add_argument("--proposal-sha256", required=True)
    args = parser.parse_args(argv)
    try:
        result = read_decision(args) if reading else prepare_review(args)
    except (KeyError, TypeError, json.JSONDecodeError):
        parser.exit(2, "固定样本、报告或 Core 回执缺少所需结构。\n")
    except (OSError, subprocess.SubprocessError):
        parser.exit(2, "无法读取固定样本、报告或 Core 回执。\n")
    except ValueError as error:
        parser.exit(2, f"{error}\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def main():
    if len(sys.argv) > 1 and sys.argv[1] in ("prepare-review", "read-decision"):
        return decision_main(sys.argv[1], sys.argv[2:])
    parser = argparse.ArgumentParser(description=__doc__)
    parser.epilog = "使用 prepare-review 和 read-decision 接续原报告的审阅。"
    for name in ("claude", "cli", "mcp", "case-file", "collaboration-dir", "root"):
        parser.add_argument("--" + name, type=lambda value: Path(value).resolve(), required=True)
    parser.add_argument("--model", action="append", required=True)
    parser.add_argument("--repetitions", type=int, default=1)
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("--budget-usd", type=positive_decimal, required=True)
    args = parser.parse_args()
    if os.name != "posix":
        parser.error("此对照入口需要 POSIX 进程组")
    if args.repetitions < 1 or args.timeout < 1 or len(set(args.model)) != len(args.model):
        parser.error("请给出不同的模型名称、正的重复次数及超时")
    fixed_bytes = args.case_file.read_bytes()
    fixed = json.loads(fixed_bytes)
    if not isinstance(fixed, dict) or not isinstance(fixed.get("work_ref"), dict):
        parser.error("请提供固定的 MCP 对照样本")
    task = {key: fixed[key] for key in PUBLIC_FIELDS if key in fixed}
    if (not isinstance(task.get("goal"), str) or not task["goal"] or task.get("surface") != "mcp"
            or task["work_ref"].get("kind") not in {"novel", "drama", "video"}):
        parser.error("请提供固定的 MCP 对照样本")
    args.root.mkdir(mode=0o700, parents=True, exist_ok=False)
    prompt = json.dumps(task, ensure_ascii=False, sort_keys=True).encode()
    series = {"public_task_sha256": hashlib.sha256(prompt).hexdigest(),
              "case_file_sha256": hashlib.sha256(fixed_bytes).hexdigest(),
              "evaluation_input_sha256": result_sha256(fixed),
              "mcp_sha256": inspected_sha256(args.mcp), "cli_sha256": inspected_sha256(args.cli),
              "client_sha256": inspected_sha256(args.claude),
              "client_version": subprocess.check_output([args.claude, "--version"], timeout=15).decode().strip(),
              "client_effort": EFFORT, "client_budget_usd_per_run": str(args.budget_usd),
              "planned_runs": len(args.model) * args.repetitions * len(PATHS), "runs": []}
    summarize_series(series, args.model, args.repetitions)
    save(args.root / "series.json", series)
    for repetition in range(args.repetitions):
        models = list(enumerate(args.model))
        if repetition % 2:
            models.reverse()
        for model_index, model in models:
            paths = PATHS if (repetition + model_index) % 2 == 0 else reversed(PATHS)
            for path in paths:
                index = len(series["runs"])
                folder = args.root / f"{index:02d}-{path}"
                result = compare_session(args, model, path, folder, prompt, task, series)
                series["runs"].append(series_run(args.root, folder, repetition + 1, result))
                summarize_series(series, args.model, args.repetitions)
                save(args.root / "series.json", series)
    verified = series["model_comparison_verified"] and series["independent_sessions_verified"]
    return 0 if verified and all(run["eligible"] for run in series["runs"]) else 2


if __name__ == "__main__":
    sys.exit(main())
