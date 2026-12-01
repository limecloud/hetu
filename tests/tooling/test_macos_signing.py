"""验证macOS发行凭据边界、签名和公证回执。"""
import base64
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


def load_tool(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "tools" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


release = load_tool("macos-signing")


def credentials():
    return {
        "APPLE_CERTIFICATE": base64.b64encode(b"test-p12").decode(),
        "APPLE_CERTIFICATE_PASSWORD": "test-password",
        "APPLE_SIGNING_IDENTITY": "Developer ID Application: Test (ABCDEFGHIJ)",
        "APPLE_TEAM_ID": "ABCDEFGHIJ", "APPLE_ID": "test-account", "APPLE_PASSWORD": "test-app-password",
    }


class ReleaseBoundaryTests(unittest.TestCase):
    def test_incomplete_credentials_fail_closed(self):
        with self.assertRaisesRegex(SystemExit, "APPLE_CERTIFICATE"):
            release.validate_environment({})
        env = credentials()
        env["APPLE_CERTIFICATE"] = "invalid-base64"
        with self.assertRaisesRegex(SystemExit, "Base64"):
            release.validate_environment(env)

    def test_wrong_certificate_type_or_team_is_rejected(self):
        for identity in ["Apple Distribution: Test (ABCDEFGHIJ)", "Developer ID Application: Test (0123456789)"]:
            env = {**credentials(), "APPLE_SIGNING_IDENTITY": identity}
            with self.assertRaisesRegex(SystemExit, "同团队"):
                release.validate_environment(env)

    def test_subprocess_failure_does_not_disclose_credentials(self):
        env = credentials()
        failed = subprocess.CompletedProcess([], 1, "rejected " + env["APPLE_PASSWORD"])
        with patch.dict(release.os.environ, env), patch.object(release.subprocess, "run", return_value=failed):
            with self.assertRaises(SystemExit) as caught:
                release.run(["test-command", "--password", env["APPLE_PASSWORD"]])
        self.assertNotIn(env["APPLE_PASSWORD"], str(caught.exception))
        self.assertIn("[REDACTED]", str(caught.exception))

    def test_development_or_unhardened_signature_is_rejected(self):
        details = "TeamIdentifier=ABCDEFGHIJ\nAuthority=Developer ID Application: Test\nflags=0x10000(runtime)\nTimestamp=now\n"
        for invalid in [details.replace("ABCDEFGHIJ", "0123456789"), details.replace("Timestamp=now\n", ""),
                        details.replace("flags=0x10000(runtime)", "flags=0x2(adhoc)")]:
            with patch.object(release, "run", side_effect=["", invalid]):
                with self.assertRaisesRegex(SystemExit, "发行签名"):
                    release.verify_signature(Path("Hetu.app"), "ABCDEFGHIJ")

    def test_certificate_fingerprint_resolves_same_name_identities(self):
        name = credentials()["APPLE_SIGNING_IDENTITY"]
        fingerprint = "A" * 40
        row = f'  1) {fingerprint} "{name}"\n'
        with patch.object(release, "run", return_value=row + "     1 valid identities found\n"):
            self.assertEqual(release.signing_identity(Path("keychain"), name), fingerprint)
        for invalid in ["0 valid identities found", row + row]:
            with patch.object(release, "run", return_value=invalid):
                with self.assertRaisesRegex(SystemExit, "唯一"):
                    release.signing_identity(Path("keychain"), name)

    def test_notarization_acceptance_and_timeout_preserve_original_id(self):
        submission = "12345678-1234-1234-1234-123456789abc"
        receipt = {"id": submission, "status": "In Progress"}
        for outcome in [{"id": submission, "status": "Accepted"}, {"id": submission, "status": "Invalid"}, None]:
            with self.subTest(outcome=outcome), tempfile.TemporaryDirectory() as directory:
                evidence = Path(directory) / "evidence"
                outputs = [json.dumps(receipt), json.dumps(outcome) if outcome else SystemExit("等待超时")]
                with patch.object(release, "run", side_effect=outputs) as run, contextlib.redirect_stdout(io.StringIO()):
                    if outcome and outcome["status"] == "Accepted":
                        self.assertEqual(release.notarize(Path("app.zip"), Path("keychain"), evidence), submission)
                    else:
                        with self.assertRaises(SystemExit):
                            release.notarize(Path("app.zip"), Path("keychain"), evidence)
                self.assertEqual(json.loads((evidence / "submission.json").read_text())["id"], submission)
                self.assertEqual(run.call_count, 2)
                self.assertIn("wait", run.call_args.args[0])
                self.assertIn(submission, run.call_args.args[0])

    def test_version_mismatch_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "package.json").write_text('{"version":"1.2.3"}')
            (root / "Cargo.toml").write_text('[workspace.package]\nversion = "1.2.4"\n')
            with self.assertRaisesRegex(SystemExit, "相同"):
                release.release_version(root)

    def test_notarization_network_recovery_only_queries_original_submission(self):
        submission = "12345678-1234-1234-1234-123456789abc"
        for failures in [1, 2, 3]:
            with self.subTest(failures=failures), tempfile.TemporaryDirectory() as directory:
                evidence = Path(directory) / "evidence"
                outputs = [json.dumps({"id": submission})] + [
                    SystemExit('NSURLErrorDomain Code=-1009 "No network route"') for _ in range(failures)
                ]
                if failures < 3:
                    outputs.append(json.dumps({"id": submission, "status": "Accepted"}))
                with patch.object(release, "run", side_effect=outputs) as run, \
                        patch.object(release.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
                    if failures < 3:
                        self.assertEqual(release.notarize(Path("app.zip"), Path("keychain"), evidence), submission)
                    else:
                        with self.assertRaisesRegex(SystemExit, "No network route"):
                            release.notarize(Path("app.zip"), Path("keychain"), evidence)
                commands = [call.args[0] for call in run.call_args_list]
                self.assertEqual(sum("submit" in command for command in commands), 1)
                self.assertTrue(all("wait" in command and submission in command for command in commands[1:]))
                self.assertEqual(json.loads((evidence / "submission.json").read_text())["id"], submission)
                self.assertEqual((evidence / "result.json").exists(), failures < 3)

    def test_ticket_network_failure_retries_same_artifact_without_resubmission(self):
        interrupted = SystemExit('NSURLErrorDomain Code=-1005 "The network connection was lost."')
        command = ["xcrun", "stapler", "validate", "Hetu.dmg"]
        with patch.object(release, "run", side_effect=[interrupted, "validated"]) as run, \
                patch.object(release.time, "sleep") as sleep, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(release.stapler("validate", Path("Hetu.dmg")), "validated")
        self.assertEqual([call.args[0] for call in run.call_args_list], [command, command])
        sleep.assert_called_once_with(2)

    def test_ticket_network_retry_is_bounded_and_other_errors_fail_immediately(self):
        for message, attempts in [("NSURLErrorDomain Code=-1001 timeout", 3), ("The validate action failed! Error 65.", 1)]:
            with self.subTest(message=message), patch.object(release, "run", side_effect=SystemExit(message)) as run, \
                    patch.object(release.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(SystemExit, message):
                    release.stapler("validate", Path("Hetu.dmg"))
                self.assertEqual(run.call_count, attempts)



if __name__ == "__main__":
    unittest.main()
