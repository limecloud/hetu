#!/usr/bin/env python3
"""准备由真实视听制作插件校验的本机剪辑对照样本。"""
import argparse
import json
import os
import subprocess
from pathlib import Path


PLUGIN_ID = "org.wordflowlab.video-studio"
GOAL = (
    "从固定工程的原剪辑读取 A、B、C 三段。A 从起点起 400 毫秒切开，C 从起点起 200 毫秒切开。"
    "以 C1、A1、B、C2、A2 的顺序拼成无空隙的五段新剪辑。保留各素材来源、原时基及常速。"
    "只准备独立、未归档的新候选，不复用原剪辑 ID，保留原亮度及饱和度，不加字幕或登记渲染成片。"
)


def scene(node_id, parent, kind, title):
    return {"id": node_id, "parent_id": parent, "kind": kind, "title": title,
            "summary": "", "detail": "", "goal": "", "conflict": "", "turn": "",
            "start_state": "", "end_state": "", "archived": False, "formal_episode_id": None,
            "source_indices": [], "camera": "", "action": "", "sound": "",
            "estimated_duration_ms": 0, "asset_ids": []}


def take(take_id, node):
    return {"id": take_id, "node_ids": [node], "purpose": "imported", "status": "succeeded",
            "provider": "local", "model": "fixture", "provider_task_id": None, "request_key": take_id,
            "request": {"prompt": "隔离样本", "aspect_ratio": "16:9", "duration_ms": 4000,
                        "sound": "", "asset_ids": [], "budget_micros": 0, "currency": "CNY"},
            "media_source_index": 0, "technical_report": None, "notes": "", "archived": False}


def clip(take_id, start, end, position, time_base):
    return {"take_id": take_id, "track": "video", "source_start": start, "source_end": end,
            "source_time_base": time_base, "output_start": position, "output_end": position + end - start,
            "output_time_base": time_base, "speed_num": 1, "speed_den": 1, "brightness_percent": 100}


def write_json(path, value):
    with open(path, "x", encoding="utf-8", opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def prepare(args):
    root = args.root.resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(root.iterdir()):
        raise ValueError("请使用空的验收目录")
    collaboration = root / "connection"
    env = {**os.environ, "HETU_PLUGIN_STATE_DIR": str(root / "profile"),
           "HETU_LOCAL_SETTINGS_DIR": str(root / "settings")}
    example = subprocess.run([args.fixture.resolve(), root / "work", collaboration], env=env,
                             stdout=subprocess.PIPE, check=True, timeout=60)
    fixture = json.loads(example.stdout)
    work = fixture["video"]
    grant = fixture["grants"]["video"]
    cli = [args.cli.resolve(), "--client", "codex", "--collaboration-dir", collaboration, "call"]

    def call(action, parameters, scoped=True):
        body = {**parameters, "management_ref": grant} if scoped else parameters
        response = subprocess.run([*cli, "hetu." + action, "--input", "-", "--json"], env=env,
                                  input=json.dumps(body).encode(), stdout=subprocess.PIPE, timeout=60)
        result = json.loads(response.stdout)
        if response.returncode != 0 or result["status"] != "succeeded":
            raise RuntimeError(f"{action} 失败，错误码 {result.get('error', {}).get('code')}")
        return result["data"]

    package_directory = str(args.plugin_directory.resolve())
    package = call("plugins.inspect_package", {"package_directory": package_directory}, scoped=False)
    install = {"plugin_id": PLUGIN_ID, "package_sha256": package["package_sha256"]}
    plugin_state = call("plugins.inspect", {}, scoped=False)
    call("plugins.apply", {**install, "action": "install", "package_directory": package_directory,
                          "expected_sha256": plugin_state["state_sha256"], "operation_key": "comparison-install",
                          "authorization_note": "隔离样本安装"}, scoped=False)
    binding = {**install, "work_ref": work}
    capabilities = call("plugins.capabilities", binding)
    asset = call("video.media.get", {"work_ref": work, "media_ref": fixture["second"]})["media"]["asset_ref"]
    time_base = {"num": 1, "den": 1000}
    clips = [{"id": name, **clip(take_id, start, end, start, time_base)} for name, take_id, start, end in [
        ("A", "opening", 0, 800), ("B", "opening", 800, 2000), ("C", "ending", 2000, 2500),
    ]]
    edit = {"id": "original", "title": "原剪辑", "duration": 2500, "time_base": time_base, "clips": clips,
            "render_source_index": None, "notes": "", "archived": False}
    project = {"format_version": 1, "title": "三段剪辑对照", "form": "short", "constraints": "",
               "nodes": [scene("work", None, "work", "三段剪辑对照"), scene("opening", "work", "scene", "前段"),
                         scene("ending", "work", "scene", "后段")],
               "takes": [take("opening", "opening"), take("ending", "ending")], "edits": [edit],
               "coverage": [], "activity": [], "assets": [], "feedback": [], "reworks": [], "delivery": []}
    created = call("plugins.invoke", {**binding, "capabilities_sha256": capabilities["capabilities_sha256"],
        "action": "save_project", "arguments": {
            "expected_revision": 0, "expected_sha256": "", "operation_key": "comparison-original",
            "source_refs": [{"kind": "asset", "work_ref": work, **asset}], "content": project,
        }})["result"]
    if created["status"] != "succeeded":
        raise RuntimeError(f"视听工程保存失败，错误码 {created.get('error', {}).get('code')}")
    saved = created["data"]
    object_id = saved["object"]["object_id"]
    basis = call("work_changes.baseline", {"work_ref": work, "selection": {
        "plugin_objects": [{"owner_plugin_id": PLUGIN_ID, "object_id": object_id}],
    }})["baseline"]
    public = {"comparison_kind": "video_cut", "work_ref": work, "baseline": basis,
              "goal": GOAL, "surface": "mcp", "call_limit": 16, "plugin": binding,
              "capabilities_sha256": capabilities["capabilities_sha256"],
              "object": {"object_id": object_id, "expected_revision": saved["object"]["revision"],
                         "expected_sha256": saved["sha256"]}}
    expected = {"time_base": time_base, "duration": 2500, "archived": False,
                "render_source_index": None, "caption_tracks": [],
                "clips": [clip(take_id, start, end, position, time_base) for take_id, start, end, position in [
                    ("ending", 2000, 2200, 0), ("opening", 0, 400, 200), ("opening", 800, 2000, 600),
                    ("ending", 2200, 2500, 1800), ("opening", 400, 800, 2100),
                ]]}
    write_json(root / "case.json", {**public, "management_ref": grant, "expected_timeline": expected,
                                   "original_edit_id": edit["id"]})
    write_json(root / "task.json", public)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", required=True, type=Path)
    parser.add_argument("--cli", required=True, type=Path)
    parser.add_argument("--plugin-directory", required=True, type=Path)
    parser.add_argument("--root", required=True, type=Path)
    args = parser.parse_args()
    try:
        prepare(args)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"准备失败。{error}\n")
    print(args.root.resolve() / "task.json")


if __name__ == "__main__":
    main()
