"""No network calls, uploads or retries against real releases."""
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch


def load_script(name):
    path = Path(__file__).resolve().parents[1] / (name + ".py")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


publisher = load_script("firebase-release")
retry = load_script("retry-native-job")


class PublisherTest(unittest.TestCase):
    def test_native_failure_stops_both_installers_before_any_storage_access(self):
        with (patch.object(publisher.platform, "system", return_value="Darwin"),
              patch.object(publisher.subprocess, "run", side_effect=subprocess.CalledProcessError(1, "verify")) as run,
              patch.object(publisher, "urlopen") as remote, tempfile.TemporaryDirectory() as tmp):
            for folder, name in [("macos", "app.zip"), ("android", "app.apk")]:
                artifact = Path(tmp) / name
                artifact.write_bytes(b"fixture")
                with self.assertRaises(subprocess.CalledProcessError):
                    publisher.publish(artifact, folder, name, "application/octet-stream")
                self.assertEqual(run.call_args.args[0][:3], ["/usr/bin/arch", "-arm64", "/bin/bash"])
                self.assertTrue(run.call_args.args[0][3].endswith("/scripts/check-apple-silicon.sh"))
                self.assertTrue(run.call_args.kwargs["check"])
            self.assertEqual(run.call_count, 2)
            remote.assert_not_called()

    def test_verified_installer_continues_to_normal_digest_check(self):
        with (patch.object(publisher.platform, "system", return_value="Darwin"),
              patch.object(publisher.subprocess, "run") as run,
              patch.object(publisher, "urlopen") as remote, tempfile.TemporaryDirectory() as tmp):
            artifact = Path(tmp) / "app.zip"
            artifact.write_bytes(b"fixture")
            remote.return_value.__enter__.return_value.read.side_effect = [b"fixture", b""]
            publisher.publish(artifact, "macos", artifact.name, "application/zip")
            run.assert_called_once()
            remote.assert_called_once()


class ArchitectureTest(unittest.TestCase):
    def test_rejects_non_native_tools_before_install(self):
        script = Path(__file__).resolve().parents[1] / "check-apple-silicon.sh"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def stub(name, command):
                tool = root / name
                tool.write_text("#!/bin/sh\n" + command + "\n")
                tool.chmod(0o755)

            stub("pnpm", 'touch "$MARKER"')
            stub("cargo", 'touch "$MARKER"')
            marker = root / "started"
            env = dict(os.environ, PATH=f"{root}:/usr/bin:/bin", MARKER=str(marker))
            for machine, rust, node in [("x86_64", "aarch64", "arm64"),
                                        ("arm64", "x86_64", "arm64"),
                                        ("arm64", "aarch64", "x64")]:
                stub("uname", f'if [ "$1" = -s ]; then echo Darwin; else echo {machine}; fi')
                stub("rustc", f"echo host: {rust}-apple-darwin")
                stub("node", f"echo {node}")
                result = subprocess.run(["bash", str(script)], env=env, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(marker.exists())


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        self.run = dict(id=100, run_attempt=1, conclusion="failure", event="release",
                        path=".github/workflows/native-release.yml")
        self.job = dict(id=200, name="native", runner_id=0, runner_name="", labels=["macos-26"],
                        steps=[], conclusion="cancelled")
        self.notice = dict(annotation_level="failure",
                           message="The job was not acquired by Runner of type hosted even after multiple attempts")

    def check(self, expected, *, notice=None, already_retried=False):
        attempt = self.run["run_attempt"]
        records = {
            f"actions/runs/100/attempts/{attempt}/jobs": {"jobs": [self.job]},
            "check-runs/200/annotations": [notice or self.notice],
            "actions/runs/100": {"status": "completed", "run_attempt": attempt + int(already_retried)},
        }
        api = Mock(side_effect=lambda path, post=False: None if post else records[path])
        self.assertEqual(retry.recover(self.run, api), expected)
        writes = [c for c in api.call_args_list if c.kwargs.get("post")]
        self.assertEqual(writes, [call("actions/jobs/200/rerun", post=True)] if expected else [])

    def test_capacity_only_with_a_fixed_budget(self):
        for event in ["push", "release", "workflow_dispatch"]:
            self.run.update(event=event, run_attempt=1)
            self.job.update(labels=["macos-26"])
            self.check(True)
            self.run.update(run_attempt=2)
            self.job.update(labels=["macos-15"])
            self.check(True)
            self.run.update(run_attempt=3)
            self.check(False)

    def test_manual_verify_only(self):
        self.run.update(path=".github/workflows/verify.yml", event="workflow_dispatch")
        self.job.update(name="desktop")
        self.check(True)
        self.run.update(event="push")
        self.check(False)

    def test_no_retry_for_other_failures_or_an_existing_retry(self):
        self.check(False, already_retried=True)
        self.check(False, notice=dict(annotation_level="notice", message="Capacity constraints"))
        self.check(False, notice=dict(annotation_level="failure", message="Checkout failed"))
        for change in [dict(steps=[{"name": "Set up job"}]), dict(runner_id=42),
                       dict(runner_name="GitHub Actions"), dict(conclusion="failure"),
                       dict(labels=["macos-26-intel"]), dict(name="android")]:
            with patch.dict(self.job, change):
                self.check(False)
        for change in [dict(event="pull_request"), dict(conclusion="cancelled"),
                       dict(conclusion="success"), dict(path="unrelated.yml")]:
            with patch.dict(self.run, change):
                self.check(False)
