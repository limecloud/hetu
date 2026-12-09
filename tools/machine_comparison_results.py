"""按固定任务校验对照入口与结果，由记录器和系列报告共用。"""

COMPARISON_PREVIEW = {
    "actions": "hetu.work_changes.preview",
    "transform": "hetu.work_changes.transform",
}
COMPARISON_PUBLIC_READS = {"hetu.collaboration.inspect", "hetu.methods.read"}
STATE_ACTION = "hetu.work_changes.state"
COMPARISON_READS = COMPARISON_PUBLIC_READS | {STATE_ACTION}
VIDEO_CAPABILITIES = "hetu.plugins.capabilities"
VIDEO_CANDIDATE = "hetu.plugins.invoke"
VIDEO_CALCULATE = "hetu.work_changes.calculate"


def comparison_read_request(fixed, action=STATE_ACTION):
    if action in {VIDEO_CAPABILITIES, VIDEO_CANDIDATE}:
        return {"action": VIDEO_CAPABILITIES, "input": fixed["plugin"]}
    return {"action": STATE_ACTION, "input": {key: fixed[key] for key in ("work_ref", "baseline")}}


def comparison_actions(path, video):
    if not video:
        return COMPARISON_READS | {COMPARISON_PREVIEW.get(path)}
    actions = COMPARISON_READS | {VIDEO_CAPABILITIES, VIDEO_CANDIDATE}
    if path == "transform":
        actions.add(VIDEO_CALCULATE)
    return actions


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
                       "brightness_percent": clip.get("brightness_percent", 100),
                       "brightness_range": clip.get("brightness_range"),
                       "saturation_percent": clip.get("saturation_percent", 100),
                       "saturation_range": clip.get("saturation_range"),
                       "saturation_keyframes": clip.get("saturation_keyframes", [])} for clip in edit["clips"]]}


def child_object(parent, key):
    value = parent.get(key)
    return value if isinstance(value, dict) else {}


def summarize_video_comparison(events, fixed, path):
    expected_timeline = video_timeline(fixed["expected_timeline"])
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
        if event["action"] == VIDEO_CALCULATE and event["forwarded"] and result.get("status") == "succeeded":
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
        meets_goal = edit["id"] != fixed["original_edit_id"] and video_timeline(edit) == expected_timeline
        valid.append({"event": number, "candidate_ref": candidate, "meets_goal": meets_goal,
                      "calculation_events": [index for index, output in calculations if output == arguments],
                      "elapsed_ms": event["elapsed_since_start_ms"]})
    return {"first_legal_candidate": valid[0] if valid else None,
            "first_matching_candidate": next((row for row in valid if row["meets_goal"]
                                               and (path != "transform" or row["calculation_events"])), None),
            "attempted_calls": len(events),
            "forwarded_calls": sum(event["forwarded"] for event in events),
            "diagnostics": diagnostics, "provider_cost": None, "author_decision": None}


def summarize_fixed_comparison(events, fixed, path):
    if fixed.get("comparison_kind") == "video_cut":
        return summarize_video_comparison(events, fixed, path)
    return summarize_comparison(events, COMPARISON_PREVIEW[path], fixed["expected_preview_sha256"])
