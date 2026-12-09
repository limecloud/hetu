#!/usr/bin/env python3
"""用独立 Claude Code 或 MLX LM 会话对照河图的执行路径和模型。"""
import argparse
import hashlib
import io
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
from datetime import datetime
from itertools import combinations
from statistics import median

from machine_comparison_results import (
    COMPARISON_PUBLIC_READS, VIDEO_CANDIDATE, VIDEO_CAPABILITIES, child_object, comparison_actions,
    comparison_read_request, comparison_refusal, summarize_fixed_comparison,
)


SERVER = "hetu_comparison"
TOOL = f"mcp__{SERVER}__hetu_call_action"
PATHS = ("actions", "transform")
PATH_VARIANTS = tuple((path, None) for path in PATHS)
METHOD_VARIANTS = ("omitted", "included")
PUBLIC_FIELDS = (
    "goal", "work_ref", "baseline", "surface", "call_limit",
    "comparison_kind", "plugin", "object", "capabilities_sha256",
)
SYSTEM_PROMPT = (
    "按用户给出的固定任务准备候选。若目录提供 comparison.read_state 和 comparison.read_put_edit，"
    "依次用空 input 执行这两个固定请求。其他任务将 read_request 原样交给 hetu_call_action 读取状态，"
    "有 plugin_read_request 时按原样读取插件能力。后续只使用工具目录允许的动作。"
    "再发现本次允许的动作与参数，按实际状态准备并验证候选。"
    "可以根据真实工具结果修正。完成后概括结果，让使用者能够审阅。"
)
EFFORT = "medium"
CLIENT_TOKEN_FIELDS = ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens")
CLIENT_GENERATION_FIELDS = ("generation_end", "invalid_model_outputs", "recovered_read_requests")
OUTPUT_ERROR_CATEGORIES = {
    "unclosed_tool_call", "multiple_tool_calls", "invalid_tool_json", "invalid_tool_call",
    "unexpected_tool", "invalid_response_json", "invalid_request_shape",
}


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
    output_diagnostics = []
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
        if event.get("type") == "output_diagnostic" and len(output_diagnostics) < 3:
            category = event.get("category")
            if (isinstance(category, str) and category in OUTPUT_ERROR_CATEGORIES
                    and type(event.get("turn")) is int and event["turn"] > 0
                    and type(event.get("length_limited")) is bool):
                output_diagnostics.append({key: event[key] for key in ("turn", "category", "length_limited")})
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
        **{key: result[key] for key in CLIENT_GENERATION_FIELDS if key in result},
        **({"output_diagnostics": output_diagnostics} if output_diagnostics else {}),
        "session_verified": isinstance(session_id, str) and bool(session_id) and session_id == result.get("session_id"),
    }


def inspected_sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def result_sha256(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def save(path, value):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def verified_evaluation(report, evidence, model, path, fixed, expected):
    comparison = report.get("comparison", {})
    events = report.get("events", [])
    if (not isinstance(comparison, dict) or comparison.get("complete") is not True
            or comparison.get("client_transport") != "stdio"
            or comparison.get("input_sha256") != expected["evaluation_input_sha256"]
            or comparison.get("model_label") != model or comparison.get("path") != path
            or comparison.get("latency_origin") != "client_launch"
            or any(comparison.get(key) != fixed.get(key) for key in (
                "work_ref", "baseline", "call_limit", "surface", "plugin", "comparison_kind"))
            or comparison.get("goal_sha256") != hashlib.sha256(fixed["goal"].encode()).hexdigest()
            or report.get("pending_operation") is not None
            or not isinstance(events, list) or not events or len(events) != comparison.get("attempted_calls")
            or len(events) != evidence["tool_call_count"]):
        return False
    binaries = expected["mcp_sha256"]
    allowed = comparison_actions(path, fixed.get("comparison_kind") == "video_cut")
    previous_elapsed = 0
    for index, event in enumerate(events):
        if (not isinstance(event, dict) or event.get("surface") != "mcp" or type(event.get("forwarded")) is not bool
                or not isinstance(event.get("action"), str) or not isinstance(event.get("input"), dict)
                or not isinstance(event.get("result"), dict)
                or event.get("binary_sha256") != (binaries if event["forwarded"] else None)
                or event.get("result_sha256") != result_sha256(event["result"])):
            return False
        elapsed = event.get("elapsed_since_start_ms")
        if type(elapsed) is not int or elapsed < previous_elapsed:
            return False
        previous_elapsed = elapsed
        if not event["forwarded"]:
            if event["result"].get("status") != "blocked":
                return False
            continue
        if comparison_refusal(event["action"], event["input"], event["surface"],
                              fixed, allowed, index, event.get("view")):
            return False
        if event["result"].get("status") != "succeeded":
            continue
        if event["result"].get("action") != event["action"]:
            return False
        if event["action"] == VIDEO_CANDIDATE:
            data = child_object(event["result"], "data")
            invocation = child_object(data, "invocation")
            if (data.get("package_sha256") != fixed["plugin"]["package_sha256"]
                    or data.get("plugin_id") != fixed["plugin"]["plugin_id"]
                    or data.get("capabilities_sha256") != fixed["capabilities_sha256"]
                    or invocation.get("action") != "put_edit"
                    or not event.get("operation_key") or invocation.get("operation_key") != event["operation_key"]):
                return False
    try:
        recomputed = summarize_fixed_comparison(events, fixed, path)
    except (AttributeError, KeyError, TypeError):
        return False
    checked = ("first_legal_preview", "first_matching_preview", "first_legal_candidate", "first_matching_candidate",
               "attempted_calls", "forwarded_calls", "rejection_codes", "diagnostics")
    if any(comparison.get(key) != recomputed.get(key) for key in checked):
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


def compare_session(args, model, variant, folder, prompt, fixed, expected, lock_fd, tool_directory):
    path, domain_method = variant
    if inspected_sha256(args.case_file) != expected["case_file_sha256"]:
        raise ValueError("样本字节与原对照计划不符。")
    folder.mkdir(mode=0o700)
    evaluator = tool_directory / "evaluate-machine-task.py"
    evaluator_args = [str(evaluator), "--cli", str(args.cli), "--mcp", str(args.mcp),
                      "--case", fixed["work_ref"]["kind"], "--goal", fixed["goal"],
                      "--collaboration-dir", str(args.collaboration_dir), "--root", str(folder / "mcp"),
                      "--comparison-input", str(args.case_file), "--comparison-path", path,
                      "--comparison-input-sha256", expected["case_file_sha256"], "--mcp-sha256", expected["mcp_sha256"],
                      "--comparison-stdio", "--model-label", model]
    config = json.dumps({"mcpServers": {SERVER: {"command": sys.executable, "args": evaluator_args}}})
    command = [
        args.claude, "--print", "--output-format", "stream-json", "--verbose", "--restricted",
        "--tools", "", "--allowedTools", TOOL, "--strict-mcp-config", "--mcp-config", config,
        "--setting-sources", "", "--disable-slash-commands", "--no-chrome", "--no-session-persistence",
        "--permission-prompts", "none", "--system-prompt", SYSTEM_PROMPT, "--model", model, "--effort", EFFORT,
        "--max-budget-usd", str(args.budget_usd),
    ]
    if args.mlx_python is not None:
        command = [args.mlx_python, tool_directory / "mlx-comparison-client.py",
                   "--model", model, "--directory", args.local_models / model,
                   "--system-prompt", SYSTEM_PROMPT, "--recorder", json.dumps([sys.executable, *evaluator_args])]
    with tempfile.TemporaryDirectory(prefix="hetu-comparison-client-") as cwd, tempfile.TemporaryFile() as stdout:
        started = time.monotonic()
        env = {**os.environ, "HETU_COMPARISON_CLIENT_START": str(started),
               "ENABLE_TOOL_SEARCH": "false", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
        interrupted = False
        with subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True, stdin=subprocess.PIPE, pass_fds=(lock_fd,),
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
                interrupted = isinstance(error, KeyboardInterrupt)
                timed_out = not interrupted
        elapsed_ms = round((time.monotonic() - started) * 1000)
        evidence = read_client_stream(stdout)
    identity = run_identity(model, variant, prompt)
    checkpoint = {**identity, "exit_code": client.returncode, "elapsed_ms": elapsed_ms,
                  "timed_out": timed_out, "interrupted": interrupted, "client": evidence}
    save(folder / "client.json", checkpoint)
    report_path = folder / "mcp" / "evaluation.json"
    report_bytes, report = read_evaluation(report_path, client.pid,
                                          not (timed_out or interrupted) and evidence["tool_call_count"] > 0)
    result = finish_run(checkpoint, report_bytes, report, fixed, expected)
    save(folder / "run.json", result)
    if interrupted:
        raise KeyboardInterrupt
    return result


def run_identity(model, variant, prompt):
    path, domain_method = variant
    return {"requested_model": model, "path": path, "prompt_sha256": hashlib.sha256(prompt).hexdigest(),
            **({"domain_method": domain_method} if domain_method is not None else {})}


def finish_run(checkpoint, report_bytes, report, fixed, expected):
    evidence = checkpoint["client"]
    comparison = report.get("comparison")
    receipt = evidence["client_result"]
    amount = receipt["total_cost_usd"]
    issues = []
    if checkpoint["timed_out"] or checkpoint["exit_code"] != 0 or receipt["subtype"] != "success" or receipt["is_error"] is not False:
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
    elif not verified_evaluation(report, evidence, checkpoint["requested_model"], checkpoint["path"], fixed, expected):
        issues.append("evaluation_unverified")
        outcome = "unknown"
    else:
        outcome = "matching_result" if (comparison.get("first_matching_preview")
                                        or comparison.get("first_matching_candidate")) else "no_matching_result"
    if "client_failed" in issues:
        outcome = "client_failed"
    if checkpoint.get("interrupted"):
        issues.append("client_interrupted")
        outcome = "interrupted"
    return {**checkpoint, "eligible": not issues, "outcome": outcome, "issues": issues,
            "comparison": comparison, "evaluation_sha256": hashlib.sha256(report_bytes).hexdigest() if report_bytes else None,
            "author_decision": None}


def series_run(root, folder, repetition, result, report_sha256=None, *, include_client_generation=True):
    client = result["client"]
    receipt = client["client_result"]
    comparison = result["comparison"] or {}
    usage = receipt["usage"] if isinstance(receipt["usage"], dict) else {}
    tokens = {field: usage[field] for field in CLIENT_TOKEN_FIELDS
              if type(usage.get(field)) is int and usage[field] >= 0}
    timing = None
    if result["outcome"] == "matching_result":
        timing = comparison.get("first_matching_preview") or comparison.get("first_matching_candidate")
    row = {"report": str(folder.relative_to(root) / "run.json"), "repetition": repetition,
            "requested_model": result["requested_model"], "path": result["path"],
            "eligible": result["eligible"], "outcome": result["outcome"], "issues": result["issues"],
            "session_id": receipt["session_id"], "session_verified": client["session_verified"],
            "actual_models": client["client_reported_models"], "elapsed_ms": result["elapsed_ms"],
            "prompt_sha256": result["prompt_sha256"],
            "first_matching_ms": timing["elapsed_ms"] if timing else None,
            "tool_call_count": client["tool_call_count"], "client_cost_usd": receipt["total_cost_usd"],
            "client_tokens": tokens}
    if include_client_generation:
        row.update({key: client[key] for key in CLIENT_GENERATION_FIELDS if key in client})
    if report_sha256 is not None:
        row["report_sha256"] = report_sha256
    if "domain_method" in result:
        row["domain_method"] = result["domain_method"]
    return row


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
    for field in CLIENT_TOKEN_FIELDS:
        counts = [(a.get("client_tokens", {}).get(field), b.get("client_tokens", {}).get(field))
                  for a, b in pairs]
        differences = [right - left for left, right in counts if left is not None and right is not None]
        deltas[field] = median(differences) if differences else None
    return {"planned_pairs": repetitions, "eligible_pairs": len(pairs),
            "left_only_matching": sum(a["outcome"] == match and b["outcome"] != match for a, b in pairs),
            "right_only_matching": sum(b["outcome"] == match and a["outcome"] != match for a, b in pairs),
            "both_matching": len(both_match), "median_right_minus_left": deltas}


def summarize_series(series, models, repetitions, variants=PATH_VARIANTS):
    runs = series["runs"]
    ids = Counter(run["session_id"] for run in runs if run["session_verified"])
    model_ids = {model: sorted({actual for run in runs if run["requested_model"] == model
                                for actual in run["actual_models"]}) for model in models}
    series["actual_models_by_request"] = model_ids
    series["model_comparison_verified"] = (all(len(values) == 1 for values in model_ids.values())
        and len({actual for values in model_ids.values() for actual in values}) == len(models))
    series["independent_sessions_verified"] = len(ids) == series["planned_runs"] and all(count == 1 for count in ids.values())
    budget = series.get("client_budget_usd_per_run")
    if budget is not None:
        costs = [run["client_cost_usd"] for run in runs if type(run.get("client_cost_usd")) in (int, float)
                 and math.isfinite(run["client_cost_usd"]) and run["client_cost_usd"] >= 0]
        series["client_cost_summary"] = {
            "planned_client_budget_usd": str(Decimal(budget) * series["planned_runs"]),
            "client_reported_cost_usd": str(sum((Decimal(str(cost)) for cost in costs), Decimal(0))),
            "runs_with_cost": len(costs), "started_without_cost": len(runs) - len(costs),
            "unstarted_runs": series["planned_runs"] - len(runs),
        }

    cohorts = []
    comparable = {}
    for model in models:
        for variant in variants:
            path, domain_method = variant
            rows = [run for run in runs if run["requested_model"] == model
                    and (run["path"], run.get("domain_method")) == variant]
            eligible = {run["repetition"]: run for run in rows if run["eligible"] and len(model_ids[model]) == 1
                        and run["session_verified"] and ids[run["session_id"]] == 1}
            comparable[model, variant] = eligible
            cohort = {"requested_model": model, "path": path, "planned_runs": repetitions,
                      "eligible_runs": len(eligible), "unobserved_runs": repetitions - len(rows),
                      "outcomes": dict(Counter(run["outcome"] for run in rows)),
                      "matching_results": sum(run["outcome"] == "matching_result" for run in eligible.values())}
            if domain_method is not None:
                cohort["domain_method"] = domain_method
            cohorts.append(cohort)
    left_variant, right_variant = variants
    axis = ({"left_path": left_variant[0], "right_path": right_variant[0]} if left_variant[1] is None
            else {"path": left_variant[0], "left_domain_method": left_variant[1], "right_domain_method": right_variant[1]})
    within_model = [{"requested_model": model, **axis,
                     **paired_summary(comparable[model, left_variant], comparable[model, right_variant], repetitions)}
                    for model in models]
    between_models = []
    for left, right in combinations(models, 2):
        verified = len(model_ids[left]) == len(model_ids[right]) == 1 and model_ids[left] != model_ids[right]
        for variant in variants:
            path, domain_method = variant
            pairs = paired_summary(comparable[left, variant] if verified else {},
                                   comparable[right, variant] if verified else {}, repetitions)
            row = {"path": path, "left_model": left, "right_model": right,
                   "distinct_model_identities": verified, **pairs}
            if domain_method is not None:
                row["domain_method"] = domain_method
            between_models.append(row)
    series["comparison_summary"] = {"cohorts": cohorts, "within_model": within_model, "between_models": between_models}


def planned_runs(models, repetitions, variants):
    for repetition in range(1, repetitions + 1):
        indexed = list(enumerate(models))
        if repetition % 2 == 0:
            indexed.reverse()
        for model_index, model in indexed:
            order = variants if (repetition - 1 + model_index) % 2 == 0 else reversed(variants)
            for variant in order:
                yield repetition, model, variant


def load_run(folder, identity, fixed, series, *, recover):
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError("运行目录与系列计划不符。")
    path = folder / "run.json"
    evidence_path = folder / "mcp" / "evaluation.json"
    if path.is_file():
        raw = path.read_bytes()
        result = json.loads(raw)
        if result["evaluation_sha256"] is not None and inspected_sha256(evidence_path) != result["evaluation_sha256"]:
            raise ValueError("评估报告字节与原运行摘要不符。")
    elif recover:
        checkpoint_path = folder / "client.json"
        if checkpoint_path.is_file():
            checkpoint = json.loads(checkpoint_path.read_bytes())
        else:
            checkpoint = {**identity, "exit_code": None, "elapsed_ms": None, "timed_out": False,
                          "interrupted": True, "client": read_client_stream(io.BytesIO())}
        evaluation_bytes, evaluation = read_evaluation(evidence_path, None, False)
        result = finish_run(checkpoint, evaluation_bytes, evaluation, fixed, series)
        raw = None
    else:
        raise ValueError("原运行报告缺失。")
    if any(result.get(key) != value for key, value in identity.items()) or result.get("domain_method") != identity.get("domain_method"):
        raise ValueError("运行报告与原定模型、路径或提示不符。")
    if raw is None:
        save(path, result)
        raw = path.read_bytes()
    return result, hashlib.sha256(raw).hexdigest()


def run_series(args, series, prompts, fixed, lock_fd, tool_sources):
    series_path = args.root / "series.json"
    variants = tuple(prompts)
    previous = []
    if args.resume:
        stored = json.loads(series_path.read_bytes())
        if any(stored.get(key) != value for key, value in series.items() if key != "runs"):
            raise ValueError("本次参数、输入或运行工具与原对照计划不符。")
        previous = stored["runs"]

    pending = []
    for index, (repetition, model, variant) in enumerate(planned_runs(args.model, args.repetitions, variants)):
        label = "-".join(value for value in variant if value is not None)
        folder = args.root / f"{index:02d}-{label}"
        if not folder.exists() and not folder.is_symlink():
            if index < len(previous):
                raise ValueError("原运行目录缺失。")
            pending.append((repetition, model, variant, folder))
            continue
        if pending:
            raise ValueError("运行目录顺序与原对照计划不符。")
        result, digest = load_run(folder, run_identity(model, variant, prompts[variant]), fixed, series,
                                  recover=index >= len(previous))
        row = series_run(args.root, folder, repetition, result, digest)
        if index < len(previous) and row != previous[index]:
            raise ValueError("系列中的运行摘要与原运行报告不符。")
        series["runs"].append(row)
    if len(previous) > len(series["runs"]):
        raise ValueError("原系列包含计划之外的运行。")
    summarize_series(series, args.model, args.repetitions, variants)
    save(series_path, series)

    with tempfile.TemporaryDirectory(prefix="hetu-comparison-tools-") as frozen:
        tool_directory = Path(frozen)
        for name, contents in tool_sources.items():
            (tool_directory / name).write_bytes(contents)
        for repetition, model, variant, folder in pending:
            result = compare_session(args, model, variant, folder, prompts[variant], fixed, series, lock_fd, tool_directory)
            series["runs"].append(series_run(args.root, folder, repetition, result, inspected_sha256(folder / "run.json")))
            summarize_series(series, args.model, args.repetitions, variants)
            save(series_path, series)
    verified = series["model_comparison_verified"] and series["independent_sessions_verified"]
    return 0 if verified and all(run["eligible"] for run in series["runs"]) else 2


def positive_decimal(value):
    try:
        number = Decimal(value)
    except InvalidOperation:
        raise argparse.ArgumentTypeError("费用上限须为正数") from None
    if not number.is_finite() or number <= 0:
        raise argparse.ArgumentTypeError("费用上限须为正数")
    return number


def inspect_local_models(root, models):
    evidence = {}
    for model in models:
        directory = root / model
        if Path(model).name != model or model in {".", ".."} or directory.resolve().parent != root:
            raise ValueError("本地模型须使用模型根目录下的名称。")
        files = sorted(file for file in directory.iterdir() if file.is_file() and file.name != ".DS_Store")
        if not (directory / "config.json").is_file() or not any(file.suffix == ".safetensors" for file in files):
            raise ValueError("本地模型缺少配置或 safetensors 权重。")
        evidence[model] = {file.name: inspected_sha256(file) for file in files}
    return evidence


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
    body = parameters if action in COMPARISON_PUBLIC_READS else {**parameters, "management_ref": fixed["management_ref"]}
    run = subprocess.run([args.cli, "--client", "codex", "--collaboration-dir", args.collaboration_dir,
                          "call", action, "--input", "-", "--json"],
                         input=json.dumps(body).encode(),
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


def elapsed_between(start, end):
    if not isinstance(start, str) or not isinstance(end, str):
        return None
    try:
        started = datetime.fromisoformat(start.replace("Z", "+00:00"))
        ended = datetime.fromisoformat(end.replace("Z", "+00:00"))
    except ValueError:
        return None
    if started.tzinfo is None or ended.tzinfo is None or ended < started:
        return None
    return round((ended - started).total_seconds() * 1000)


def read_review_proposal(args, fixed, reference):
    proposal = comparison_core(args, fixed, "hetu.agent_operations.get", reference)
    if (proposal["action"] != "hetu.work_changes.apply"
            or proposal["input"].get("work_ref") != fixed["work_ref"]
            or any(proposal.get(key) != value for key, value in reference.items())):
        raise ValueError("管理方案与对照作品、动作或固定引用不符。")
    return proposal


def review_details(args, fixed, proposal, candidate=None, proof=None):
    preview_sha = proposal["input"]["preview_sha256"]
    change_ref = applied_at = None
    if proposal["state"] == "executed":
        change_ref = proposal["result"]["change_ref"]
        work = fixed["work_ref"]
        saved = comparison_core(args, fixed, "hetu.work_changes.get", {"work_ref": work, "change_ref": change_ref})
        change = saved["change"]
        if (saved["change_ref"] != change_ref or change["preview_sha256"] != preview_sha
                or change["work_ref"] != work or change["restores"] is not None
                or (candidate is not None and not any(
                    row["candidate_ref"] == candidate for row in change.get("plugin_changes", [])))):
            raise ValueError("正式变更与固定方案或专业候选不符。")
        if proof is not None:
            calculation = change.get("method_calculation", {})
            if (calculation.get("execution", {}).get("result_sha256") != proof["result_sha256"]
                    or calculation.get("professional", {}).get("candidate_ref") != candidate):
                raise ValueError("正式变更未保留所选专业计算。")
        applied_at = change["created_at"]
    decision = proposal.get("review_decision")
    decision_at = (decision or {}).get("recorded_at")
    return {
        "proposal_ref": {key: proposal[key] for key in ("proposal_id", "proposal_sha256")},
        "proposal_state": proposal["state"],
        "preview_sha256": preview_sha,
        "author_decision": decision,
        "change_ref": change_ref,
        "timing": {
            "proposal_created_at": proposal["created_at"],
            "decision_recorded_at": decision_at,
            "applied_at": applied_at,
            "proposal_to_decision_ms": elapsed_between(proposal["created_at"], decision_at),
            "decision_to_application_ms": elapsed_between(decision_at, applied_at),
        },
    }


def read_decision(args):
    fixed, _, evidence, digest, proof = comparison_event(args)
    candidate = evidence["candidate_ref"]

    proposal_ref = {"proposal_id": args.proposal_id, "proposal_sha256": args.proposal_sha256}
    proposal = read_review_proposal(args, fixed, proposal_ref)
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

    original = review_details(args, fixed, proposal, candidate, proof)
    reworks = []
    seen = {proposal_ref["proposal_id"]}
    previous = proposal_ref
    for reference in args.rework_refs:
        if not isinstance(reference, dict) or set(reference) != set(proposal_ref):
            raise ValueError("返工引用需要确切方案 ID 和摘要。")
        proposal_id = reference["proposal_id"]
        if not isinstance(proposal_id, str) or not isinstance(reference["proposal_sha256"], str):
            raise ValueError("返工引用需要确切方案 ID 和摘要。")
        if proposal_id in seen:
            raise ValueError("同一方案只能纳入返工链一次。")
        revision = read_review_proposal(args, fixed, reference)
        revises = revision.get("revises") or {}
        if any(revises.get(key) != value for key, value in previous.items()):
            raise ValueError("返工未指向这次运行所选的前一份方案。")
        details = review_details(args, fixed, revision)
        reworks.append(details)
        previous = reference
        seen.add(proposal_id)

    latest = reworks[-1] if reworks else original
    origin_time = original["timing"]["proposal_created_at"]
    return {
        **evidence, **original, "reworks": reworks, "latest_review_outcome": review_outcome(latest),
        "review_chain_timing": {
            "initial_proposal_to_latest_decision_ms":
                elapsed_between(origin_time, latest["timing"]["decision_recorded_at"]),
            "initial_proposal_to_latest_rework_ms":
                elapsed_between(origin_time, latest["timing"]["proposal_created_at"]) if reworks else None,
        },
    }


def review_outcome(decision):
    author = (decision["author_decision"] or {}).get("decision")
    if decision["change_ref"] is not None:
        return "applied_after_approval" if author == "approve" else "applied_without_recorded_decision"
    if author == "approve":
        return "approved_pending_execution"
    if author == "reject":
        return "rejected"
    return "pending"


def review_series(args):
    series_bytes = args.series.read_bytes()
    series = json.loads(series_bytes)
    if inspected_sha256(args.case_file) != series["case_file_sha256"]:
        raise ValueError("系列与固定样本文件不符。")
    root = args.series.parent
    include_client_generation = series.get("run_plan", {}).get("include_client_generation", False)
    by_digest = {}
    rows = []
    for run in series["runs"]:
        report_path = (root / run["report"]).resolve()
        if report_path.parent.parent != root or report_path.name != "run.json":
            raise ValueError("运行报告路径须属于当前对照系列。")
        report_bytes = report_path.read_bytes()
        result = json.loads(report_bytes)
        digest = hashlib.sha256(report_bytes).hexdigest() if "report_sha256" in run else None
        if run != series_run(root, report_path.parent, run["repetition"], result, digest,
                             include_client_generation=include_client_generation):
            raise ValueError("系列中的运行摘要与原运行报告不符。")
        row = {**run, "review_outcome": "no_review_reference", "latest_review_outcome": "no_review_reference",
               "review": None}
        rows.append(row)
        digest = result["evaluation_sha256"]
        if digest is not None:
            if digest in by_digest:
                raise ValueError("系列中有重复的评估报告。")
            by_digest[digest] = (report_path.parent / "mcp" / "evaluation.json", row)

    for reference_path in args.review:
        reference = json.loads(reference_path.read_bytes())
        fixed_digest = reference["evaluation_sha256"]
        if fixed_digest not in by_digest:
            raise ValueError("审阅引用不属于当前对照系列。")
        evaluation, row = by_digest[fixed_digest]
        if row["review"] is not None:
            raise ValueError("每次运行只选择一份审阅成果。")
        if inspected_sha256(evaluation) != fixed_digest:
            raise ValueError("评估报告字节与原运行摘要不符。")
        request = argparse.Namespace(cli=args.cli, case_file=args.case_file, collaboration_dir=args.collaboration_dir,
            evaluation=evaluation, event=reference["event"], calculation_event=reference.get("calculation", {}).get("event"),
            proposal_id=reference["proposal_id"], proposal_sha256=reference["proposal_sha256"],
            rework_refs=reference.get("rework_refs", []))
        if not isinstance(request.rework_refs, list):
            raise ValueError("返工引用须按方案顺序组成数组。")
        decision = read_decision(request)
        if (decision["evaluation_sha256"] != fixed_digest or decision["comparison_path"] != row["path"]
                or decision["input_sha256"] != series["evaluation_input_sha256"]
                or any(decision[key] != reference[key] for key in ("result_sha256", "preview_sha256"))):
            raise ValueError("原事件、运行报告和管理方案的摘要不一致。")
        row["review"] = decision
        row["review_outcome"] = review_outcome(decision)
        row["latest_review_outcome"] = decision["latest_review_outcome"]

    cohorts = []
    for cohort in series["comparison_summary"]["cohorts"]:
        identity = {key: cohort[key] for key in ("requested_model", "path", "domain_method") if key in cohort}
        matching = [row for row in rows if all(row.get(key) == value for key, value in identity.items())]
        measured = [row["review"] for row in matching if row["review"] is not None and row["eligible"]]
        timing = {}
        for field in ("initial_proposal_to_latest_decision_ms", "initial_proposal_to_latest_rework_ms"):
            times = [review["review_chain_timing"][field] for review in measured
                     if review["review_chain_timing"][field] is not None]
            timing[field] = {"samples": len(times), "median": median(times) if times else None}
        cohorts.append({**identity, "planned_runs": cohort["planned_runs"],
                        "review_outcomes": dict(Counter(row["review_outcome"] for row in matching)),
                        "latest_review_outcomes": dict(Counter(row["latest_review_outcome"] for row in matching)),
                        "reworked_runs": sum(bool(review["reworks"]) for review in measured),
                        "review_chain_timing": timing})
    return {"series_sha256": hashlib.sha256(series_bytes).hexdigest(),
            "runs": rows, "cohorts": cohorts}


def decision_main(command, argv):
    commands = {"prepare-review": ("将对照事件准备为固定管理方案。", prepare_review),
                "read-decision": ("回读对照事件的作者决定和正式变更。", read_decision),
                "review-series": ("按对照系列回读作者决定和实际应用。", review_series)}
    description, execute = commands[command]
    parser = argparse.ArgumentParser(description=description)
    resolved = lambda value: Path(value).resolve()
    for name in ("cli", "case-file", "collaboration-dir"):
        parser.add_argument("--" + name, type=resolved, required=True)
    if command == "review-series":
        parser.add_argument("--series", type=resolved, required=True)
        parser.add_argument("--review", type=resolved, action="append", required=True)
    else:
        parser.add_argument("--evaluation", type=resolved, required=True)
        parser.add_argument("--event", type=int, required=True)
        parser.add_argument("--calculation-event", type=int, help="同次视听转换中产生候选完整参数的计算事件")
    if command == "read-decision":
        parser.add_argument("--proposal-id", required=True)
        parser.add_argument("--proposal-sha256", required=True)
        parser.add_argument("--rework-proposal", nargs=2, action="append", default=[],
                            metavar=("PROPOSAL_ID", "SHA256"), help="按顺序追加固定返工方案")
    args = parser.parse_args(argv)
    if command == "read-decision":
        args.rework_refs = [{"proposal_id": proposal_id, "proposal_sha256": digest}
                            for proposal_id, digest in args.rework_proposal]
    try:
        result = execute(args)
    except (KeyError, TypeError, json.JSONDecodeError):
        parser.exit(2, "固定样本、报告或 Core 回执缺少所需结构。\n")
    except (OSError, subprocess.SubprocessError):
        parser.exit(2, "无法读取固定样本、报告或 Core 回执。\n")
    except ValueError as error:
        parser.exit(2, f"{error}\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def main():
    if len(sys.argv) > 1 and sys.argv[1] in ("prepare-review", "read-decision", "review-series"):
        return decision_main(sys.argv[1], sys.argv[2:])
    parser = argparse.ArgumentParser(description=__doc__)
    parser.epilog = "使用 prepare-review、read-decision 和 review-series 接续原报告的审阅。"
    for name in ("cli", "mcp", "case-file", "collaboration-dir", "root"):
        parser.add_argument("--" + name, type=lambda value: Path(value).resolve(), required=True)
    engine = parser.add_mutually_exclusive_group(required=True)
    engine.add_argument("--claude", type=lambda value: Path(value).resolve())
    engine.add_argument("--mlx-python", type=lambda value: Path(value).absolute(), help="本地 MLX LM 环境的 Python")
    parser.add_argument("--local-models", type=lambda value: Path(value).resolve(), help="已下载权重所在目录")
    parser.add_argument("--domain-method", type=Path, help="领域方法对照使用的 UTF-8 文件")
    parser.add_argument("--fixed-path", choices=PATHS, help="领域方法对照双方使用的执行路径")
    parser.add_argument("--model", action="append", required=True)
    parser.add_argument("--repetitions", type=int, default=1)
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("--budget-usd", type=positive_decimal, help="Claude Code 单轮费用上限")
    parser.add_argument("--resume", action="store_true", help="按原参数接续原系列，仅启动未运行的轮次")
    args = parser.parse_args()
    if os.name != "posix":
        parser.error("此对照入口需要 POSIX 进程组")
    if args.claude and (args.budget_usd is None or args.local_models is not None):
        parser.error("Claude Code 需要 --budget-usd")
    if args.mlx_python and (args.local_models is None or args.budget_usd is not None):
        parser.error("本地 MLX LM 需要 --local-models")
    if args.repetitions < 1 or args.timeout < 1 or len(set(args.model)) != len(args.model):
        parser.error("请给出不同的模型名称、正的重复次数及超时")
    if (args.domain_method is None) != (args.fixed_path is None):
        parser.error("--domain-method 与 --fixed-path 须一起指定")
    fixed_bytes = args.case_file.read_bytes()
    fixed = json.loads(fixed_bytes)
    if not isinstance(fixed, dict) or not isinstance(fixed.get("work_ref"), dict):
        parser.error("请提供固定的 MCP 对照样本")
    task = {key: fixed[key] for key in PUBLIC_FIELDS if key in fixed}
    if (not isinstance(task.get("goal"), str) or not task["goal"] or task.get("surface") != "mcp"
            or task["work_ref"].get("kind") not in {"novel", "drama", "video"}
            or not isinstance(task.get("baseline"), dict)):
        parser.error("请提供固定的 MCP 对照样本")
    task["read_request"] = comparison_read_request(task)
    if task.get("comparison_kind") == "video_cut":
        if not isinstance(task.get("plugin"), dict) or task["plugin"].get("work_ref") != task["work_ref"]:
            parser.error("视听对照须提供与作品绑定的插件引用")
        try:
            catalog = comparison_core(args, fixed, "hetu.collaboration.inspect", {
                "action": VIDEO_CAPABILITIES, "include_schema": True, "limit": 1,
            })
            [capabilities] = catalog["actions"]
            if capabilities["name"] != VIDEO_CAPABILITIES:
                raise ValueError("插件能力动作不符。")
            properties = capabilities["input_schema"]["properties"]
        except (KeyError, OSError, ValueError, subprocess.SubprocessError):
            parser.exit(2, "无法读取当前 CLI 的插件发现 Schema。\n")
        request = comparison_read_request(task, VIDEO_CAPABILITIES)
        if "action_id" in properties:
            request = {**request, "input": {**request["input"], "action_id": "put_edit"}}
        try:
            active = comparison_core(args, fixed, VIDEO_CAPABILITIES, request["input"])
        except (KeyError, OSError, ValueError, subprocess.SubprocessError):
            parser.exit(2, "无法校验固定样本的视听插件能力。\n")
        if active.get("capabilities_sha256") != task.get("capabilities_sha256"):
            parser.exit(2, "视听插件能力摘要与固定样本不符，请使用当前制品重新准备隔离样本。\n")
        task["plugin_read_request"] = request
    prompt = json.dumps(task, ensure_ascii=False, sort_keys=True).encode()
    variants = PATH_VARIANTS
    prompts = dict.fromkeys(variants, prompt)
    method_evidence = {}
    if args.domain_method is not None:
        try:
            method_bytes = args.domain_method.read_bytes()
            method = method_bytes.decode("utf-8")
        except (OSError, UnicodeDecodeError):
            parser.error("无法读取 UTF-8 领域方法文件")
        if not method.strip():
            parser.error("领域方法文件须包含正文")
        variants = tuple((args.fixed_path, condition) for condition in METHOD_VARIANTS)
        prompts = {
            variants[0]: prompt,
            variants[1]: json.dumps({**task, "domain_method": method}, ensure_ascii=False, sort_keys=True).encode(),
        }
        method_evidence = {"domain_method_sha256": hashlib.sha256(method_bytes).hexdigest(),
                           "fixed_path": args.fixed_path}
    tool_sources = {name: Path(__file__).with_name(name).read_bytes()
                    for name in ("evaluate-machine-task.py", "machine_comparison_results.py")}
    tool_digests = {name: hashlib.sha256(contents).hexdigest() for name, contents in tool_sources.items()}
    tool_digests["run-machine-comparison.py"] = inspected_sha256(Path(__file__))
    if args.mlx_python:
        try:
            models_evidence = inspect_local_models(args.local_models, args.model)
            version = subprocess.check_output([args.mlx_python, "-c", "from importlib.metadata import version; "
                "print(' '.join(name+'=='+version(name) for name in ('mlx-lm','mlx','transformers','tokenizers')))"],
                timeout=15).decode().strip()
        except (OSError, subprocess.SubprocessError, ValueError) as error:
            parser.exit(2, f"无法核对本地模型环境。{error}\n")
        local_client_name = "mlx-comparison-client.py"
        tool_sources[local_client_name] = Path(__file__).with_name(local_client_name).read_bytes()
        client = {"model_client": "mlx_local", "client_version": version, "client_effort": "greedy",
                  "client_sha256": inspected_sha256(args.mlx_python), "client_budget_usd_per_run": "0",
                  "local_model_files": models_evidence,
                  "local_client_sha256": hashlib.sha256(tool_sources[local_client_name]).hexdigest()}
    else:
        client = {"client_sha256": inspected_sha256(args.claude),
                  "client_version": subprocess.check_output([args.claude, "--version"], timeout=15).decode().strip(),
                  "client_effort": EFFORT, "client_budget_usd_per_run": str(args.budget_usd)}
    series = {"public_task_sha256": hashlib.sha256(prompt).hexdigest(),
              "case_file_sha256": hashlib.sha256(fixed_bytes).hexdigest(),
              "evaluation_input_sha256": result_sha256(fixed),
              "mcp_sha256": inspected_sha256(args.mcp), "cli_sha256": inspected_sha256(args.cli),
              **client,
              "planned_runs": len(args.model) * args.repetitions * len(variants), "runs": [],
              "run_plan": {"models": args.model, "repetitions": args.repetitions, "timeout_seconds": args.timeout,
                           "include_client_generation": True,
                           "connection_sha256": hashlib.sha256(os.fsencode(args.collaboration_dir)).hexdigest(),
                           "variants": [{"path": path, "domain_method": method,
                                         "prompt_sha256": hashlib.sha256(prompts[path, method]).hexdigest()}
                                        for path, method in variants],
                           "comparison_tools": tool_digests},
              **method_evidence}
    import fcntl

    try:
        if not args.resume:
            args.root.mkdir(mode=0o700, parents=True, exist_ok=False)
        lock_fd = os.open(args.root / ".series.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError("原系列仍在执行。") from None
            return run_series(args, series, prompts, fixed, lock_fd, tool_sources)
        finally:
            # 客户端继承同一锁。父进程中断后由仍持有它的客户端释放。
            os.close(lock_fd)
    except KeyboardInterrupt:
        print("对照已中断。可沿原参数和目录接续。", file=sys.stderr)
        return 130
    except (KeyError, OSError, TypeError, json.JSONDecodeError):
        parser.exit(2, "无法读取或写入固定系列计划及运行证据。\n")
    except ValueError as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    sys.exit(main())
