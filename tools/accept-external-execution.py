#!/usr/bin/env python3
"""隔离验证公开CLI/MCP、真实PTY、Bot配置与固定协议会话；不调用付费模型。"""
import json
import os
import base64
import hashlib
import plistlib
import select
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE = Path(os.environ.get("HETU_TEST_NODE", "/Users/coso/.nvm/versions/node/v25.0.0/bin/node"))
CLI = Path(os.environ.get("HETU_TEST_CLI", str(ROOT / "target/debug/hetu")))
MCP = Path(os.environ.get("HETU_TEST_MCP", str(ROOT / "target/debug/hetu-mcp")))
FIXTURE = Path(os.environ.get("HETU_ACCEPT_FIXTURE_DIRECTORY", str(ROOT / "target/debug/examples"))) / "external_execution_fixture"
SCRATCH = Path(tempfile.mkdtemp(prefix="hetu-external-accept-"))
COLLAB = SCRATCH / "collaboration"
COLLAB.mkdir()
FIXTURE_NODE = SCRATCH / "node"
FIXTURE_NODE.symlink_to(NODE)
ENV = {**os.environ, "HETU_LOCAL_SETTINGS_DIR": str(SCRATCH / "settings"),
       "HETU_PLUGIN_NODE": str(NODE), "HETU_OPENCODE_BIN": str(SCRATCH / "opencode"),
       "TEST_PROTOCOL_LOG": str(SCRATCH / "wire.jsonl")}
CHECKS = []
OUTPUT = Path(os.environ.get("HETU_TEST_OUTPUT", str(ROOT / "output/verification/external-execution-2026-11-27")))
COMPUTER_MODE = os.environ.get("HETU_TEST_COMPUTER_MODE", "full")
assert COMPUTER_MODE in ("full", "image-only"), "computer test mode must be explicit"


def call(domain, value, client="generic"):
    result = subprocess.run([str(CLI), "--client", client,
                             "--collaboration-dir", str(COLLAB), "call",
                             f"hetu.{domain}.request", "--input", "-"],
                            input=json.dumps(value), capture_output=True, text=True,
                            env=ENV, timeout=50)
    return json.loads(result.stdout)


def ok(result):
    assert result["status"] == "succeeded", result.get("error")
    return result["data"]


def check(name, **details):
    CHECKS.append({"name": name, "passed": True, **details})
    print(name, flush=True)


class Mcp:
    def __init__(self, command=None):
        self.process = subprocess.Popen(command or [str(MCP), "--client", "generic",
                                         "--collaboration-dir", str(COLLAB)], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=ENV)
        self.sequence = 0
        self.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                "clientInfo": {"name": "hetu-isolated-acceptance", "version": "1"}})
        self.process.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
        self.process.stdin.flush()

    def rpc(self, method, params):
        self.sequence += 1
        self.process.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.sequence,
                                            "method": method, "params": params}) + "\n")
        self.process.stdin.flush()
        deadline = time.monotonic() + 50
        while time.monotonic() < deadline:
            ready, _, _ = select.select([self.process.stdout], [], [], max(0, deadline-time.monotonic()))
            assert ready, "MCP timeout"
            line = self.process.stdout.readline()
            assert line, "MCP closed"
            value = json.loads(line)
            if value.get("id") == self.sequence:
                assert "error" not in value, value.get("error")
                return value["result"]
        raise AssertionError("MCP timeout")

    def action(self, domain, value):
        return self.rpc("tools/call", {"name": "hetu_call_action", "arguments": {
            "action": f"hetu.{domain}.request", "input": value}})

    def close(self):
        self.process.stdin.close()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            self.process.wait(timeout=5)


def computer_journey(mcp, permissions):
    if os.environ.get("HETU_TEST_DESKTOP") != "1":
        CHECKS.append({"name": "public native computer journey", "passed": False,
                       "not_run": "desktop use was not explicitly enabled with HETU_TEST_DESKTOP=1"})
        print("native computer journey not run: desktop use is disabled", flush=True)
        return
    image_only = COMPUTER_MODE == "image-only"
    if sys.platform != "darwin" or permissions.get("session_locked") or not permissions.get("screen_capture") or not image_only and not permissions.get("accessibility"):
        CHECKS.append({"name": "public native computer journey", "passed": False,
                       "not_run": "requires an unlocked Mac, helper and existing accessibility/screen capture permissions"})
        return
    bundle = SCRATCH / "ComputerFixture.app"
    binary = bundle / "Contents/MacOS/ComputerFixture"
    binary.parent.mkdir(parents=True)
    (bundle / "Contents/Info.plist").write_bytes(plistlib.dumps({
        "CFBundleIdentifier": "run.limeai.hetu.verification." + uuid.uuid4().hex,
        "CFBundleExecutable": "ComputerFixture", "CFBundleName": "ComputerFixture",
        "CFBundlePackageType": "APPL", "LSUIElement": True,
    }))
    subprocess.run(["xcrun", "swiftc", str(ROOT / "apps/desktop/tests/fixtures/computer-window.swift"),
                    "-o", str(binary)], capture_output=True, check=True, timeout=60)
    subprocess.run(["codesign", "--force", "--sign", "-", str(bundle)], capture_output=True, check=True, timeout=10)
    fixture = subprocess.Popen([str(binary), *(["--screenshot-only"] if image_only else [])], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        assert select.select([fixture.stdout], [], [], 10)[0], "native fixture startup timeout"
        assert fixture.stdout.readline().startswith("READY "), "native fixture not ready"
        target = {"pid": fixture.pid}
        deadline = time.monotonic() + 5
        while True:
            windows = ok(call("computer", {"method": "windows", "app": target, "limit": 128}))["items"]
            matches = [window for window in windows if window.get("title") == "HETU-COMPUTER-FIXTURE"]
            if matches:
                break
            assert time.monotonic() < deadline, "fixture window not found"
            time.sleep(.1)
        session = "computer-public-fixture"
        observe = {"method": "snapshot", "session_id": session, "app": target,
                   "window_id": matches[0]["window_id"], "screenshot": {"max_edge": 800}}
        snapshot = ok(call("computer", observe))
        if image_only:
            assert snapshot["accessibility_status"]["state"] == "unavailable" and snapshot["elements"] == []
        else:
            field = next(row for row in snapshot["elements"] if row.get("identifier") == "hetu-fixture-input")
            assert field["value"] == "SAFE-COMPUTER-FIXTURE"
        pixels = base64.b64decode(snapshot["screenshot"]["data"], validate=True)
        assert pixels.startswith(b"\x89PNG\r\n\x1a\n")
        OUTPUT.mkdir(parents=True, exist_ok=True)
        screenshot = OUTPUT / "native-fixture.png"
        screenshot.write_bytes(pixels)
        subprocess.run(["sips", "-s", "format", "png", str(screenshot), "--out",
                        str(SCRATCH / "decoded.png")], capture_output=True, check=True, timeout=10)
        response = mcp.action("computer", observe)
        assert response.get("isError") is not True, response
        images = [block for block in response["content"] if block["type"] == "image"]
        assert len(images) == 1 and images[0]["mimeType"] == "image/png"
        assert base64.b64decode(images[0]["data"], validate=True).startswith(b"\x89PNG")
        structured = response["structuredContent"]
        assert structured["data"]["screenshot"]["delivered_as"] == "mcp_image"
        assert "data" not in structured["data"]["screenshot"]
        check("public CLI native snapshot and MCP image block decode", nodes=len(snapshot["elements"]),
              png_sha256=hashlib.sha256(pixels).hexdigest(), pixel_width=snapshot["screenshot"]["width"],
              pixel_height=snapshot["screenshot"]["height"])
        if image_only:
            action = {"method": "act", "session_id": session, "snapshot_ref": snapshot["snapshot_ref"],
                      "element_index": 0, "operation_key": "image-only-ax-refused",
                      "action": {"kind": "set_value", "text": "MUST-NOT-BE-WRITTEN"}}
            assert call("computer", action)["status"] != "succeeded"
            latest = ok(call("computer", observe))
            ok(call("computer", {"method": "takeover", "session_id": session,
                                  "snapshot_ref": latest["snapshot_ref"], "operation_key": "image-only-takeover"}))
            owner = ok(call("computer", observe))
            assert owner["control"]["state"] == "taken_over" and owner["control"]["owned"]
            foreign = ok(call("computer", {**observe, "session_id": "foreign-image-only"}, "codex"))
            assert foreign["control"]["state"] == "taken_over" and not foreign["control"]["owned"]
            window_action = {"method": "act", "session_id": "foreign-image-only",
                             "snapshot_ref": foreign["snapshot_ref"], "operation_key": "image-only-frozen",
                             "action": {"kind": "focus_window"}}
            frozen = call("computer", window_action, "codex")
            assert frozen["error"]["code"] == "computer_taken_over", frozen
            ok(call("computer", {"method": "resume", "session_id": session,
                                  "snapshot_ref": owner["snapshot_ref"], "operation_key": "image-only-resume"}))
            stale = call("computer", {**window_action, "session_id": session,
                                       "snapshot_ref": owner["snapshot_ref"], "operation_key": "image-only-stale"})
            assert stale["error"]["code"] == "snapshot_stale", stale
            assert ok(call("computer", observe))["control"]["state"] == "active"
            check("public screenshot-only observation, AX refusal and cross-client takeover/resume", full_ax_verified=False)
            return
        action = {"method": "act", "session_id": session, "snapshot_ref": snapshot["snapshot_ref"],
                  "element_index": field["index"], "operation_key": "computer-set-value",
                  "action": {"kind": "set_value", "text": "SAFE-PUBLIC-AX-VALUE"},
                  "verify": {"value_equals": "SAFE-PUBLIC-AX-VALUE"}}
        receipt = ok(call("computer", action))
        assert receipt["state"] == "succeeded", receipt
        assert receipt["result"]["readback"]["verification"] == "matched_at_original_route", receipt
        assert ok(call("computer", action)) == receipt, "repeat key dispatched instead of reading original receipt"
        assert call("computer", {**action, "action": {"kind": "set_value", "text": "changed"}})["status"] != "succeeded"
        assert call("computer", {**action, "operation_key": "foreign-ref"}, "codex")["status"] != "succeeded"
        latest = ok(call("computer", observe))
        takeover = {"method": "takeover", "session_id": session, "snapshot_ref": latest["snapshot_ref"],
                    "operation_key": "computer-takeover"}
        ok(call("computer", takeover))
        owner_snapshot = ok(call("computer", observe))
        assert owner_snapshot["control"]["state"] == "taken_over" and owner_snapshot["control"]["owned"]
        foreign_observe = {**observe, "session_id": "foreign-computer"}
        foreign = ok(call("computer", foreign_observe, "codex"))
        assert foreign["control"]["state"] == "taken_over" and not foreign["control"]["owned"]
        frozen = {**action, "session_id": "foreign-computer", "snapshot_ref": foreign["snapshot_ref"],
                  "operation_key": "foreign-frozen"}
        assert call("computer", frozen, "codex")["error"]["code"] == "computer_taken_over"
        assert call("computer", {"method": "resume", "session_id": session,
                                  "snapshot_ref": latest["snapshot_ref"], "operation_key": "stale-resume"})["error"]["code"] == "snapshot_stale"
        resume = {"method": "resume", "session_id": session, "snapshot_ref": owner_snapshot["snapshot_ref"],
                  "operation_key": "computer-resume"}
        ok(call("computer", resume))
        assert call("computer", {**action, "snapshot_ref": owner_snapshot["snapshot_ref"],
                                  "operation_key": "stale-after-resume"})["error"]["code"] == "snapshot_stale"
        final = ok(call("computer", observe))
        assert final["control"]["state"] == "active"
        field = next(row for row in final["elements"] if row.get("identifier") == "hetu-fixture-input")
        final_action = {**action, "snapshot_ref": final["snapshot_ref"], "element_index": field["index"],
                        "operation_key": "new-after-resume", "action": {"kind": "set_value", "text": "SAFE-RESUMED-AX"},
                        "verify": {"value_equals": "SAFE-RESUMED-AX"}}
        assert ok(call("computer", final_action))["result"]["readback"]["verification"] == "matched_at_original_route"
        check("public background AX set value, original key, cross-client takeover and fresh-observation resume")
    finally:
        fixture.terminate()
        fixture.wait(timeout=5)


def pending_or_accepted(receipt):
    if receipt['status'] != 'succeeded':
        assert receipt['error']['code'] == 'hetu.outcome_unknown', receipt.get('error')


def verify_delivery(send):
    deadline = time.monotonic() + 5
    while True:
        reply = call('bots', dict(method='operation', operation_key=send['operation_key']))
        if reply['status'] == 'succeeded':
            original = ok(reply)
            assert original['state'] == 'succeeded' and original['result']['session_id'] == send['session_id']
            break
        pending_or_accepted(reply)
        assert time.monotonic() < deadline, '原发送回执未结清'
        time.sleep(.05)
    accepted = ok(call('bots', send))
    assert ok(call('bots', send)) == accepted


def restart_journey(work):
    lease = COLLAB / 'sessions/generic/lease.json'
    log = SCRATCH / 'wire.jsonl'
    def frames():
        return [json.loads(line) for line in log.read_text().splitlines()]

    def request(value):
        return ok(mcp.action('bots', value)['structuredContent'])

    mcp = Mcp()
    try:
        config = {'name': '接续助手', 'purpose': '核对隔离样本', 'execution': {
            'provider_id': 'opencode', 'surface': 'gui', 'model_id': 'test-model'}}
        bot = request(dict(method='create', config=config, work_ref=work, operation_key='create'))
        chat = request(dict(method='session_create', expected_ref=bot['bot_ref'], work_ref=work,
                            operation_key='chat'))['result']
        scope = dict(work_ref=work, session_id=chat['session_id'])
        started = request(dict(scope, method='session_start', generation=chat['generation'],
                               operation_key='start'))['result']
        target = dict(scope, generation=started['generation'])
        send = dict(target, method='session_send', data='核对隔离样本', operation_key='send')
        pending_or_accepted(mcp.action('bots', send)['structuredContent'])
        read = dict(scope, method='session_read')
        for _ in range(100):
            pending = request(read)
            if pending['external']['approvals']:
                break
            time.sleep(.05)
        approval = pending['external']['approvals'][0]['id']
        owner = lease.read_bytes()
        pid = next(row['fixturePid'] for row in frames() if row.get('method') == 'session/prompt')
        for abrupt in (False, True):
            previous = mcp.process.pid
            if abrupt:
                mcp.process.kill()
            mcp.close()
            mcp = Mcp()
            assert mcp.process.pid != previous and lease.read_bytes() == owner
            os.kill(pid, 0)
            current = request(read)
            assert current['thread_id'] == pending['thread_id'] == 'session-fixed'
            assert current['generation'] == target['generation']
            assert current['external']['approvals'][0]['id'] == approval
            original = mcp.action('bots', dict(method='operation', operation_key='send'))['structuredContent']
            if original['status'] == 'succeeded':
                assert original['data']['state'] == 'succeeded'
            else:
                assert original['error']['code'] == 'hetu.outcome_unknown'
        check('MCP normal exit and abrupt exit preserve pending ACP approval and thread')
        if sys.platform in ('darwin', 'linux'):
            host = json.loads(owner)
            command = subprocess.run(['ps', '-p', str(host['pid']), '-o', 'command='],
                                     capture_output=True, text=True, check=True).stdout
            assert 'agent-machine-service.mjs' in command and lease.read_bytes() == owner
            os.kill(host['pid'], signal.SIGKILL)
            for _ in range(100):
                try:
                    os.kill(host['pid'], 0)
                except ProcessLookupError:
                    break
                time.sleep(.05)
            current = request(read)
            assert lease.read_bytes() != owner and current['generation'] > target['generation']
            assert current['thread_id'] == pending['thread_id']
            assert current['external']['approvals'][0]['id'] == approval
            os.kill(pid, 0)
            stale = mcp.action('bots', dict(target, method='session_approve', approval_id=approval,
                                           option_id='allow-once', operation_key='stale'))['structuredContent']
            assert stale['status'] != 'succeeded' and '代次' in json.dumps(stale, ensure_ascii=False)
            target = dict(scope, generation=current['generation'])
            check('machine service restart renews control and keeps ACP approval')
        answer = dict(target, method='session_approve', approval_id=approval,
                      option_id='allow-once', operation_key='answer')
        request(answer)
        mcp.close()
        (SCRATCH / 'release').touch()
        for _ in range(100):
            if (SCRATCH / 'sent').exists():
                break
            time.sleep(.05)
        assert (SCRATCH / 'sent').exists()
        mcp = Mcp()
        request(answer)
        for _ in range(100):
            conversation = request(dict(read, format='conversation'))['conversation']
            messages = conversation['messages']
            if any('ACP运行完成' in row['text'] for row in messages):
                break
            time.sleep(.05)
        assert sum('ACP运行完成' in row['text'] for row in messages) == 1
        edit = next(row for row in conversation['tools'] if row['title'] == 'edit_file')
        assert edit['diffLengths'] == [4, 2, 4] and edit['output'].endswith('傍晚出发')
        original = request(dict(method='operation', operation_key='send'))
        assert original['state'] == 'succeeded', original['state']
        request(send)
        request(dict(target, method='session_stop', operation_key='stop'))
        wire = frames()
        assert [row['fixturePid'] for row in wire if row.get('method') == 'session/prompt'] == [pid]
        assert [row['fixturePid'] for row in wire if row.get('id') == 'permission-fixed'] == [pid]
        assert not any(row.get('method') == 'session/load' for row in wire)
        for _ in range(100):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            time.sleep(.05)
        else:
            raise AssertionError('ACP still running after stop')
        check('same ACP process answers once while MCP offline and exits on stop')
    finally:
        mcp.close()


def close_fixture_host():
    lease = COLLAB / 'sessions/generic/lease.json'
    if not lease.exists():
        return
    host = json.loads(lease.read_text())
    command = subprocess.run(['ps', '-p', str(host['pid']), '-o', 'command='],
                             capture_output=True, text=True).stdout
    assert 'agent-machine-service.mjs' in command and json.loads(lease.read_text()) == host
    os.kill(host['pid'], signal.SIGTERM)
    for _ in range(150):
        if not lease.exists():
            break
        time.sleep(.1)
    assert not lease.exists(), 'isolated host did not release lease'


def main():
    fixture = subprocess.run([str(FIXTURE),
                              str(SCRATCH / "work"), str(COLLAB)], capture_output=True,
                             text=True, env=ENV, check=True, timeout=20)
    work = json.loads(fixture.stdout)["work_ref"]
    materialize = "import {acp} from './apps/desktop/tests/fixtures/external-protocol-fixture.ts';import {writeFileSync} from 'node:fs';writeFileSync(process.argv[1],acp.replace('NODE',process.argv[2]).replace('FIXTURE_VERSION','2.0.14'),{mode:0o700});"
    subprocess.run([str(NODE), "--input-type=module", "-e", materialize, str(SCRATCH / "opencode"), str(FIXTURE_NODE)], cwd=ROOT, check=True)
    (SCRATCH / "wire.jsonl").write_text("")
    if sys.argv[1:] == ['--restart-only']:
        restart_journey(work)
        return
    for domain in ("sessions", "bots", "computer"):
        assert ok(call(domain, {"method": "capabilities"}))["input_schema"]["oneOf"]
    check("CLI schemas discovered")
    mcp = Mcp()
    try:
        names = {tool["name"] for tool in mcp.rpc("tools/list", {})["tools"]}
        assert "hetu_call_action" in names
        for domain in ("sessions", "bots", "computer"):
            response = mcp.action(domain, {"method": "capabilities"})
            assert response.get("isError") is not True, response
            assert response["structuredContent"]["status"] == "succeeded"
        check("stdio MCP executes all three domains through the published action gateway")
        created = ok(call("sessions", {"method": "create", "launch": {"client": "shell", "surface": "tui"}, "operation_key": "shell-create"}))
        started = ok(call("sessions", {"method": "start", "session_id": created["session_id"], "generation": created["generation"], "operation_key": "shell-start"}))
        write = {"method": "input", "session_id": started["session_id"], "generation": started["generation"],
                 "data": "printf 'HETU-PUBLIC-PTY-OK\\n'\r", "operation_key": "shell-input"}
        ok(call("sessions", write))
        time.sleep(.2)
        assert "HETU-PUBLIC-PTY-OK" in ok(call("sessions", {"method": "read", "session_id": started["session_id"]}))["output"]
        ok(call("sessions", write))
        changed = {**write, "data": "different"}
        assert call("sessions", changed)["status"] != "succeeded"
        ok(call("sessions", {"method": "stop", "session_id": started["session_id"], "generation": started["generation"], "operation_key": "shell-stop"}))
        assert call("sessions", {**write, "operation_key": "stale-input"})["status"] != "succeeded"
        check("real PTY survives CLI calls; repeat keys and stale generations fenced")
        config = {"name": "固定协议助手", "purpose": "阅读当前隔离小说，保留作者意见。", "execution": {"provider_id": "opencode", "surface": "gui", "model_id": "test-model"}}
        bot = ok(call("bots", {"method": "create", "work_ref": work, "config": config, "operation_key": "bot-create"}))
        reference = bot["bot_ref"]
        assert ok(call("bots", {"method": "get", "bot_id": reference["bot_id"], "work_ref": work}))["bot"]["config"] == config
        bad = {**work, "object_id": "different-work"}
        assert call("bots", {"method": "get", "bot_id": reference["bot_id"], "work_ref": bad})["status"] != "succeeded"
        assert call("bots", {"method": "get", "bot_id": reference["bot_id"], "work_ref": work}, "codex")["status"] != "succeeded"
        check("Bot configuration fixed to actual Core work and client scope")
        session = ok(call("bots", {"method": "session_create", "expected_ref": reference, "work_ref": work, "operation_key": "bot-session"}))
        identity = session["result"]
        started = ok(call("bots", {"method": "session_start", "session_id": identity["session_id"], "generation": identity["generation"], "work_ref": work, "operation_key": "bot-start"}))["result"]
        send = {"method": "session_send", "session_id": started["session_id"], "generation": started["generation"], "work_ref": work, "data": "核对隔离样本", "operation_key": "bot-send"}
        pending_or_accepted(call("bots", send))
        read = ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work}))
        approval = read["external"]["approvals"][0]
        request = ok(call("bots", {"method": "session_interaction", "session_id": started["session_id"], "request_id": approval["id"], "work_ref": work}))["request"]
        assert any(option["id"] == "allow-once" for option in request["options"])
        ok(call("bots", {"method": "session_approve", "session_id": started["session_id"], "generation": started["generation"], "approval_id": approval["id"], "option_id": "allow-once", "work_ref": work, "operation_key": "bot-approve"}))
        verify_delivery(send)
        wire = [json.loads(line) for line in (SCRATCH / "wire.jsonl").read_text().splitlines()]
        assert sum(value.get("method") == "session/prompt" for value in wire) == 1
        conversation = ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work, "format": "conversation"}))
        assert any(message["role"] == "user" and message["text"] == "核对隔离样本" for message in conversation["conversation"]["messages"])
        answer = next(message for message in conversation["conversation"]["messages"] if message.get("phase") == "final_answer" and message.get("turn_completed"))
        turn = {"method": "session_read", "session_id": started["session_id"], "work_ref": work, "format": "conversation",
                "thread_id": conversation["thread_id"], "turn_id": answer["turn_id"]}
        selected = ok(call("bots", turn))["conversation"]
        assert selected["messages"] == [answer]
        text_page = ok(mcp.action("bots", selected["text_read"])["structuredContent"])
        assert text_page["output"] == answer["text"] and text_page["next_offset"] is None
        check("CLI Bot turn range and MCP text page agree")
        profile = COLLAB / "sessions/generic/profile"
        session_record = json.loads((profile / "agent-sessions" / (started["session_id"] + ".json")).read_text())
        scope_digest = hashlib.sha256(json.dumps([session_record["cwd"], str(COLLAB), session_record["work_ref"], False], ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        sandbox = profile / "external-sessions" / scope_digest / session_record["external_state"]["id"] / "opencode"
        relay_script = MCP.parent.parent / "app/dist/agent-mcp-relay.mjs"
        if not relay_script.is_file():
            assert MCP.parent.name in ("debug", "release"), "packaged relay missing"
            relay_script = ROOT / "apps/desktop/dist/agent-mcp-relay.mjs"
        relay = Mcp([str(NODE), str(relay_script), str(sandbox / "hetu-mcp.json")])
        try:
            response = relay.rpc("tools/call", {"name": "hetu_call_action", "arguments": {"action": "hetu.execution.invoke", "input": {"workspace_path": str(SCRATCH / "work"), "command": {"action": "hetu.documents.create", "contract_revision": "1", "input": {"kind": "novel_chapter", "title": "Bot公开回执稿", "source_format": "markdown", "content": "隔离样本：原Bot的真实MCP保存。🌿", "operation_key": "public-bot-result"}}}}})
            saved = ok(ok(response["structuredContent"])["result"])
            fixed = {"document_id": saved["document"]["document_id"], "revision_id": saved["revision"]["revision_id"], "sha256": saved["revision"]["sha256"]}
            actual = ok(relay.rpc("tools/call", {"name": "hetu_call_action", "arguments": {"action": "hetu.documents.get", "input": {"document_id": fixed["document_id"], "revision_id": fixed["revision_id"]}}})["structuredContent"])
            assert actual["work_ref"] == work and actual["revision"]["sha256"] == fixed["sha256"]
        finally:
            relay.close()
        view = ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work, "format": "conversation"}))
        assert view["conversation"]["receipts_complete"] and any(tool["server"] == "hetu" and fixed["revision_id"] in tool["output"] for tool in view["conversation"]["receipts"])
        check("public Bot conversation retains actual MCP receipts independently verified by Core", fixed_reference=fixed)
        draft = "保留中文长草稿🍃\n" * 1200
        draft_write = {"method": "session_draft", "session_id": started["session_id"], "generation": started["generation"], "work_ref": work, "data": draft, "operation_key": "bot-draft"}
        draft_receipt = ok(call("bots", draft_write))
        view = ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work, "format": "conversation"}))
        assert view["draft_complete"] is False
        restored = ""; offset = 0
        while True:
            part = ok(call("bots", {"method": "session_draft_read", "session_id": started["session_id"], "work_ref": work, "generation": view["generation"], "expected_draft_version": view["draft_version"], "offset": offset, "limit": 4000}))
            restored += part["draft"]
            if part["next_offset"] is None:
                break
            offset = part["next_offset"]
        assert restored == draft
        assert call("bots", draft_write, "codex")["status"] != "succeeded"
        assert call("sessions", {"method": "draft", "session_id": started["session_id"], "generation": started["generation"], "data": "bypass", "operation_key": "draft-bypass"})["status"] != "succeeded"
        check("Bot structured messages and original-version draft paging preserve author text")
        paused = ok(call("bots", {"method": "pause", "expected_ref": reference, "work_ref": work, "operation_key": "bot-pause"}))
        assert call("bots", {**send, "operation_key": "paused-send"})["status"] != "succeeded"
        ok(call("bots", {**draft_write, "data": draft + "停用后保留。", "operation_key": "paused-draft"}))
        assert ok(call("bots", draft_write)) == draft_receipt
        assert call("sessions", {"method": "send", "session_id": started["session_id"], "generation": started["generation"], "work_ref": work, "data": "bypass", "operation_key": "bypass"})["status"] != "succeeded"
        ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work}))
        ok(call("bots", {"method": "session_stop", "session_id": started["session_id"], "generation": started["generation"], "work_ref": work, "operation_key": "bot-stop"}))
        assert call("bots", {"method": "update", "expected_ref": reference, "patch": {"name": "stale"}, "work_ref": work, "operation_key": "stale-update"})["status"] != "succeeded"
        assert paused["bot_ref"]["revision"] > reference["revision"]
        check("fixed Bot model, original approvals, once-only send, pause/CAS and regular-session bypass")
        previous_chat = ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work, "format": "conversation"}))
        rename = {"method": "update", "expected_ref": paused["bot_ref"], "patch": {"name": "原位保存后的助手🌿"}, "work_ref": work, "operation_key": "bot-inline-name"}
        renamed = ok(call("bots", rename))
        assert ok(call("bots", rename)) == renamed
        native_read = mcp.action("bots", {"method": "get", "bot_id": reference["bot_id"], "work_ref": work})
        renamed_read = ok(native_read["structuredContent"])
        assert renamed_read["bot"]["config"] == {**config, "name": "原位保存后的助手🌿"}
        assert renamed_read["bot_ref"] == renamed["bot_ref"]
        assert renamed["bot_ref"]["revision"] == paused["bot_ref"]["revision"] + 1
        assert call("bots", {**rename, "patch": {"name": "不得换内容重用原键"}})["status"] != "succeeded"
        original_operation = ok(mcp.action("bots", {"method": "operation", "operation_key": "bot-inline-name"})["structuredContent"])
        assert original_operation["state"] == "succeeded" and original_operation["bot_ref"] == renamed["bot_ref"]
        current_chat = ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work, "format": "conversation"}))
        for key in ("bot_ref", "thread_id", "generation", "draft", "draft_version"):
            assert current_chat.get(key) == previous_chat.get(key), key
        assert current_chat["state"] == "stopped"
        wire = [json.loads(line) for line in (SCRATCH / "wire.jsonl").read_text().splitlines()]
        assert sum(value.get("method") == "session/prompt" for value in wire) == 1
        check("Bot inline name CAS, CLI/MCP readback and original operation preserve the old chat without new requests", revision=renamed["bot_ref"]["revision"])
        enabled = ok(call("bots", {"method": "resume", "expected_ref": renamed["bot_ref"], "work_ref": work, "operation_key": "bot-enable-original-chat"}))
        future = ok(call("bots", {"method": "update", "expected_ref": enabled["bot_ref"], "work_ref": work,
                                  "patch": {"purpose": "只用于新聊天的身份", "permission_mode": "full-access", "execution": {"provider_id": "claude-code", "surface": "tui", "model_id": "new-default-model"}},
                                  "operation_key": "bot-new-chat-defaults"}))
        assert call("bots", {"method": "session_create", "expected_ref": reference, "work_ref": work, "operation_key": "stale-new-chat"})["status"] != "succeeded"
        continued = ok(call("bots", {"method": "session_restore", "session_id": started["session_id"], "generation": current_chat["generation"], "work_ref": work, "operation_key": "bot-continue-original"}))["result"]
        same = ok(mcp.action("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work, "format": "conversation"})["structuredContent"])
        for key in ("bot_ref", "thread_id", "draft", "draft_version"):
            assert same.get(key) == current_chat.get(key), key
        assert same["client"] == "opencode" and same["model"] == config["execution"]["model_id"]
        continued_send = {**send, "generation": continued["generation"], "data": "使用原身份继续", "operation_key": "bot-continue-fixed-send"}
        pending_or_accepted(call("bots", continued_send))
        pending = ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work}))
        approval = pending["external"]["approvals"][0]
        ok(call("bots", {"method": "session_approve", "session_id": started["session_id"], "generation": continued["generation"],
                          "approval_id": approval["id"], "option_id": "allow-once", "work_ref": work, "operation_key": "bot-continue-original-approval"}))
        deadline = time.monotonic() + 5
        while True:
            same = ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work}))
            if same["state"] == "ready":
                break
            assert time.monotonic() < deadline, "原协议未在预算内返回"
            time.sleep(.05)
        verify_delivery(continued_send)
        again_paused = ok(call("bots", {"method": "pause", "expected_ref": future["bot_ref"], "work_ref": work, "operation_key": "bot-pause-new-defaults"}))
        assert call("bots", {**continued_send, "operation_key": "paused-original-send"})["status"] != "succeeded"
        ok(call("bots", {"method": "resume", "expected_ref": again_paused["bot_ref"], "work_ref": work, "operation_key": "bot-resume-new-defaults"}))
        wire = [json.loads(line) for line in (SCRATCH / "wire.jsonl").read_text().splitlines()]
        prompts = [value for value in wire if value.get("method") == "session/prompt"]
        assert len(prompts) == 2 and config["name"] in prompts[-1]["params"]["prompt"][0]["text"]
        assert "只用于新聊天的身份" not in prompts[-1]["params"]["prompt"][0]["text"]
        ok(call("bots", {"method": "session_stop", "session_id": started["session_id"], "generation": same["generation"], "work_ref": work, "operation_key": "continued-original-stop"}))
        # 仅破坏隔离验收记录，验证派发Owner不重新计算引用后默许损坏快照。
        descriptor = COLLAB / "bots" / "sessions" / (started["session_id"] + ".json")
        original_bytes = descriptor.read_bytes()
        corrupted = json.loads(original_bytes)
        corrupted["bot_ref"]["sha256"] = "0" * 64
        descriptor.write_text(json.dumps(corrupted))
        try:
            assert call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work})["error"]["code"] == "hetu.integrity_failure"
        finally:
            descriptor.write_bytes(original_bytes)
        assert ok(call("bots", {"method": "session_read", "session_id": started["session_id"], "work_ref": work}))["bot_ref"] == reference
        check("changed Bot defaults preserve original client, model, role and thread; pause, stale new-chat CAS and snapshot tampering still reject")
        if sys.argv[1:] == ['--machine-only']:
            return
        permissions = ok(call("computer", {"method": "permissions"}))
        assert permissions["prompt_requested"] is False
        assert ok(call("computer", {"method": "apps", "limit": 128}))["items"]
        check("native computer observation without permission prompts", permissions=permissions)
        computer_journey(mcp, permissions)
    finally:
        mcp.close()
if __name__ == "__main__":
    if sys.argv[1:] not in ([], ['--restart-only'], ['--machine-only']):
        raise SystemExit('usage: accept-external-execution.py [--restart-only | --machine-only]')
    if sys.argv[1:] == ['--restart-only']:
        ENV['TEST_RESTART_DIR'] = str(SCRATCH)
    if sys.argv[1:]:
        OUTPUT = SCRATCH
    failure = None
    try:
        try:
            main()
        finally:
            if sys.argv[1:]:
                close_fixture_host()
    except BaseException as error:
        failure = type(error).__name__ + ": " + str(error)
        raise
    finally:
        OUTPUT.mkdir(parents=True, exist_ok=True)
        runtime = {name: {"path": str(binary.resolve()), "sha256": hashlib.sha256(binary.read_bytes()).hexdigest()}
                   for name, binary in (("cli", CLI), ("mcp", MCP), ("node", NODE), ("fixture", FIXTURE))}
        service = CLI.parent.parent / "app/dist/agent-machine-service.mjs"
        if not service.is_file() and CLI.parent.name in ("debug", "release"):
            service = ROOT / "apps/desktop/dist/agent-machine-service.mjs"
        if service.is_file():
            runtime["agent_machine_service"] = {"path": str(service.resolve()), "sha256": hashlib.sha256(service.read_bytes()).hexdigest()}
        (OUTPUT / "machine-acceptance.json").write_text(json.dumps({"passed": failure is None and all(row["passed"] for row in CHECKS), "checks": CHECKS, "runtime": runtime, "isolation":{"directory":str(SCRATCH),"collaboration":str(COLLAB)}, "computer_mode": COMPUTER_MODE, "full_ax_verified": COMPUTER_MODE == "full" and failure is None and any(row["name"].startswith("public background AX") for row in CHECKS), "paid_model_calls": 0, "error": failure}, ensure_ascii=False, indent=2) + "\n")
