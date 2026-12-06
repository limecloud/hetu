"""在 macOS 和 Windows 测量交付包峰值驻留内存，并独立核对 ZIP。"""

import argparse
import hashlib
import json
import os
import platform
import random
import re
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import wave
import zipfile
from pathlib import Path


MIB = 1024 * 1024
MEMORY_LIMIT = 256_000_000
RUNS = 3
TIMEOUT = 600


def windows_peak_working_set(pid):
    import ctypes
    from ctypes import wintypes

    class ProcessMemoryCounters(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("PageFaultCount", wintypes.DWORD),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    psapi = ctypes.WinDLL("psapi", use_last_error=True)
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel.CloseHandle.restype = wintypes.BOOL
    psapi.GetProcessMemoryInfo.argtypes = (
        wintypes.HANDLE, ctypes.POINTER(ProcessMemoryCounters), wintypes.DWORD,
    )
    psapi.GetProcessMemoryInfo.restype = wintypes.BOOL

    process_query_information = 0x0400
    process_vm_read = 0x0010
    handle = kernel.OpenProcess(process_query_information | process_vm_read, False, pid)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        counters = ProcessMemoryCounters(cb=ctypes.sizeof(ProcessMemoryCounters))
        if not psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb):
            raise ctypes.WinError(ctypes.get_last_error())
        if counters.PeakWorkingSetSize == 0:
            raise RuntimeError("无法取得 App Server 峰值工作集。")
        return counters.PeakWorkingSetSize
    finally:
        kernel.CloseHandle(handle)


def measure_live_process(command, env, messages, read_peak, timeout=TIMEOUT):
    started = time.perf_counter()
    with tempfile.TemporaryFile() as errors, subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors,
        encoding="utf-8", env=env,
    ) as process:
        expired = threading.Event()

        def stop():
            expired.set()
            process.kill()

        watchdog = threading.Timer(timeout, stop)
        watchdog.start()
        try:
            replies = []
            for message, payload in messages:
                process.stdin.write(payload)
                process.stdin.flush()
                if "id" in message:
                    line = process.stdout.readline()
                    if not line:
                        errors.seek(0)
                        raise RuntimeError(f"App Server 回执缺失：{errors.read(4096).decode('utf-8', errors='replace')}")
                    replies.append(line)
            # 在发出 EOF 前读取工作集，进程此时仍持有完整峰值统计。
            elapsed = time.perf_counter() - started
            peak = read_peak(process.pid)
            process.stdin.close()
            if process.wait() != 0:
                errors.seek(0)
                raise RuntimeError(f"App Server 退出失败：{errors.read(4096).decode('utf-8', errors='replace')}")
            return replies, {"rss_bytes": peak, "elapsed_s": elapsed}
        except Exception as error:
            if expired.is_set():
                raise subprocess.TimeoutExpired(command, timeout) from error
            if process.poll() is None:
                process.kill()
            raise
        finally:
            watchdog.cancel()
            watchdog.join()


def measure_macos(command, env, messages):
    process = subprocess.run(
        ["/usr/bin/time", "-lp", *command],
        input="".join(payload for _, payload in messages),
        capture_output=True, encoding="utf-8", env=env, timeout=TIMEOUT, check=True,
    )
    rss = re.search(r"^\s*(\d+)\s+maximum resident set size$", process.stderr, re.M)
    elapsed = re.search(r"^real ([\d.]+)$", process.stderr, re.M)
    assert rss and elapsed, process.stderr
    return process.stdout.splitlines(), {"rss_bytes": int(rss[1]), "elapsed_s": float(elapsed[1])}


def actions(server, workspace, env, *requests):
    messages = [
        {"method": "initialize", "id": 0,
         "params": {"protocol_version": "1", "client_name": "delivery-scale"}},
        {"method": "initialized"},
        *({"method": "workspace/request", "id": index,
           "params": {"action": f"hetu.{name}", "contract_revision": "1", "input": fields}}
          for index, (name, fields) in enumerate(requests, 1)),
    ]
    payloads = [(item, json.dumps({"jsonrpc": "2.0", **item}) + "\n") for item in messages]
    command = [str(server), "--stdio", "--workspace", str(workspace)]
    if sys.platform == "win32":
        output, measurement = measure_live_process(command, env, payloads, windows_peak_working_set)
    else:
        output, measurement = measure_macos(command, env, payloads)
    replies = {reply["id"]: reply for reply in map(json.loads, output) if "id" in reply}
    assert replies[0]["result"]["protocol_version"] == "1", replies[0]
    results = [replies[index].get("result", replies[index]) for index in range(1, len(requests) + 1)]
    for result in results:
        assert result["status"] == "succeeded", result
    return results, measurement


def write_wav(path, size_mib, seed):
    rng = random.Random(seed)
    with wave.open(str(path), "wb") as audio:
        audio.setparams((2, 2, 48_000, 0, "NONE", "not compressed"))
        audio.setnframes(size_mib * MIB // 4)
        for _ in range(size_mib):
            audio.writeframesraw(rng.randbytes(MIB))
    with path.open("rb") as source:
        return {"sha256": hashlib.file_digest(source, "sha256").hexdigest(), "size_bytes": path.stat().st_size}


def prepare(server, workspace, env, root, request, size_mib):
    sources = {}
    for index in range(4):
        path = root / f"pcm-{size_mib}-{index}.wav"
        sources[str(path)] = write_wav(path, size_mib, size_mib * 4 + index)
    inspected, _ = actions(server, workspace, env, *(("assets.inspect", {"file_path": path}) for path in sources))
    imports = []
    for index, ((path, expected), record) in enumerate(zip(sources.items(), inspected, strict=True)):
        assert all(record["data"][key] == value for key, value in expected.items()), record
        imports.append(("assets.import", {
            "work_ref": request["work_ref"], "file_path": path, "expected_file": expected,
            "title": f"PCM {size_mib} MiB {index + 1}", "operation_key": f"pcm-{size_mib}-{index}",
            "source": {"source_type": "author_supplied", "creator_statement": "程序生成的隔离 PCM"},
            "rights_status": "author_owned", "redistribution_allowed": True, "rights_statement": "允许交付测试样本",
        }))
    registered, measurement = actions(server, workspace, env, *imports)
    refs = []
    expected_entries = {}
    for record, expected in zip(registered, sources.values(), strict=True):
        asset = record["data"]["asset"]
        asset_id = asset["asset_id"]
        refs.append({"asset_id": asset_id, "revision": asset["revision"], "sha256": record["data"]["sha256"]})
        expected_entries[f"assets/{asset_id}/source.wav"] = expected
    preview_request = {**request, "selection": {**request["selection"], "asset_refs": refs}}
    (record,), _ = actions(server, workspace, env, ("bundles.preview", preview_request))
    preview = record["data"]["preview"]
    assert preview["eligible"] and all(ref["embedded"] for ref in preview["inputs"]["asset_refs"]), preview
    assert len(preview["inputs"]["asset_refs"]) == len(refs), preview
    print(json.dumps({"import": size_mib, **measurement}), flush=True)
    return preview, expected_entries


def verify_zip(path, receipt, expected_entries):
    with path.open("rb") as source:
        assert hashlib.file_digest(source, "sha256").hexdigest() == receipt["sha256"]
    assert path.stat().st_size == receipt["size_bytes"]
    with zipfile.ZipFile(path) as archive:
        with archive.open("manifest.json") as source:
            manifest = json.load(source)
        assert manifest == receipt["manifest"]
        assert sorted(archive.namelist()) == sorted(["manifest.json", *(item["path"] for item in manifest["files"])])
        assert set(expected_entries) == {name for name in archive.namelist() if name.endswith("/source.wav")}
        for item in manifest["files"]:
            name = item["path"]
            assert archive.getinfo(name).file_size == item["size_bytes"], name
            with archive.open(name) as source:
                assert hashlib.file_digest(source, "sha256").hexdigest() == item["sha256"], name
            if name in expected_entries:
                assert all(item[key] == value for key, value in expected_entries[name].items()), name


def verify(server, fixture, root, size_mib, runs):
    workspace = root / "workspace"
    env = {**os.environ, "HETU_LOCAL_SETTINGS_DIR": str(root / "preferences")}
    state = json.loads(subprocess.check_output([fixture, workspace, root / "collaboration"], env=env))
    work = state["novel"]
    (record,), _ = actions(server, workspace, env, ("blueprints.get", {"work_ref": work}))
    blueprint = record["data"]
    document = {"document_id": state["document"]["document"]["document_id"],
                **{key: state["document"]["revision"][key] for key in ("revision_id", "sha256")}}
    request = {"work_ref": work, "profile": "review_delivery", "reading_formats": ["docx"],
               "selection": {"blueprint_ref": {key: blueprint[key] for key in ("revision", "sha256")},
                             "document_refs": [document]}}
    samples = {}
    bundle_ids = set()
    bundle_paths = set()
    for volume in (1, size_mib):
        preview, entries = prepare(server, workspace, env, root, request, volume)
        samples[volume] = []
        for run in range(runs):
            fixed = ("bundles.export", {"preview": preview, "acknowledgement": "已核对隔离交付样本",
                                       "operation_key": f"delivery-{volume}-{run}"})
            (record,), measurement = actions(server, workspace, env, fixed)
            receipt = record["data"]
            samples[volume].append(measurement)
            bundle_id = receipt["bundle_id"]
            artifact = (workspace / receipt["path"]).resolve(strict=True)
            assert bundle_id not in bundle_ids and artifact not in bundle_paths, receipt
            bundle_ids.add(bundle_id)
            bundle_paths.add(artifact)
            verify_zip(artifact, receipt, entries)
            if run == 0:
                (verification, replay), verification_measurement = actions(
                    server, workspace, env, ("bundles.verify", {"bundle_id": receipt["bundle_id"], "work_ref": work}), fixed,
                )
                assert verification["data"]["verified"] and verification["data"]["sha256"] == receipt["sha256"]
                assert replay == record
                print(json.dumps({"verified": volume, **verification_measurement}), flush=True)
            print(json.dumps({"export": volume, "run": run + 1, **measurement,
                              "bundle_id": bundle_id, "zip_verified": True,
                              "media_bytes": sum(entry["size_bytes"] for entry in entries.values()),
                              **{key: receipt[key] for key in ("sha256", "size_bytes")}}), flush=True)
    small, large = samples[1], samples[size_mib]
    extra_rss = max(item["rss_bytes"] for item in large) - min(item["rss_bytes"] for item in small)
    times = [item["elapsed_s"] for item in large]
    print(json.dumps({"extra_rss_bytes": extra_rss, "elapsed_p50_s": statistics.median(times),
                      "elapsed_p95_s": max(times), "server_sha256": hashlib.sha256(server.read_bytes()).hexdigest()}))
    assert extra_rss <= MEMORY_LIMIT, extra_rss


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server", type=Path)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("--smoke", action="store_true", help="以小规模样本验证脚本及协议入口")
    args = parser.parse_args()
    if sys.platform not in {"darwin", "win32"} or sys.version_info < (3, 11) or not __debug__:
        parser.error("需要 macOS 或 Windows，以及启用断言的 Python 3.11 及以上版本")
    print(json.dumps({"os": platform.platform(), "architecture": platform.machine(),
                      "memory_counter": "PeakWorkingSetSize" if sys.platform == "win32" else "maximum resident set size"}),
          flush=True)
    with tempfile.TemporaryDirectory(prefix="hetu-delivery-scale-") as directory:
        verify(args.server.resolve(strict=True), args.fixture.resolve(strict=True), Path(directory).resolve(),
               2 if args.smoke else 256, 1 if args.smoke else RUNS)
