"""No network calls, uploads or retries against real releases."""
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch
import hashlib
from urllib.error import HTTPError


def load_script(name):
    path = Path(__file__).resolve().parents[1] / (name + ".py")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


publisher = load_script("firebase-release")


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


class PublisherTest(unittest.TestCase):
    def setUp(self):
        self.channel = publisher.ANDROID_CHANNELS["current"]

    def test_no_non_mac_bypass(self):
        with patch.object(publisher.platform, "system", return_value="Linux"), \
                patch.object(publisher.subprocess, "run") as run:
            with self.assertRaises(SystemExit):
                publisher.verify_release()
            run.assert_not_called()

    def test_failed_build_blocks_all_uploads_and_deploys(self):
        with (patch.object(publisher.platform, "system", return_value="Darwin"),
              patch.object(publisher.subprocess, "run", side_effect=subprocess.CalledProcessError(1, "verify")) as run,
              patch.object(publisher, "urlopen") as network):
            for target in ("mac", "android", "both", "check"):
                with self.assertRaises(subprocess.CalledProcessError):
                    publisher.release(target, self.channel, "")
                self.assertEqual(run.call_args.args[0][:3], ["/usr/bin/arch", "-arm64", "/bin/bash"])
                self.assertTrue(run.call_args.args[0][3].endswith("/scripts/check-release.sh"))
                self.assertTrue(run.call_args.kwargs["check"])
            self.assertEqual(run.call_count, 4)
            network.assert_not_called()

    def test_check_only_and_release_order(self):
        for target, expected in {
            "check": [],
            "mac": ["guard", "mac", "deploy", "verify"],
            "android": ["guard", "android", "deploy", "announce"],
            "both": ["guard", "mac", "android", "deploy", "verify", "announce"],
        }.items():
            events = []
            def record(name, value=None):
                def step(*args, **kwargs):
                    events.append(name)
                    return value
                return step

            with (self.subTest(target=target), patch("builtins.print"),
                  patch.object(publisher, "verify_release", record("checks")),
                  patch.object(publisher, "inspect_mac", record("signature", "1.0.1")),
                  patch.object(publisher, "inspect_android", record("cert", ("12", "2.0.0"))),
                  patch.object(publisher, "check_live_config", record("guard")),
                  patch.object(publisher, "macos", record("mac", ("mac-url", "sha"))),
                  patch.object(publisher, "android", record("android", "apk-url")),
                  patch.object(publisher, "write_json") as write,
                  patch.object(publisher.subprocess, "run", side_effect=record("deploy")) as deploy,
                  patch.object(publisher, "verify_download", record("verify")),
                  patch.object(publisher, "announce_android", record("announce"))):
                publisher.release(target, self.channel, "test")
                checks = ["checks", "cert"] if target == "android" else ["checks", "signature", "cert"]
                self.assertEqual(events, checks + expected)
                if target == "check":
                    write.assert_not_called()
                else:
                    self.assertEqual(deploy.call_args.args[0], ["firebase", "deploy", "--only",
                                                               "hosting:landing", "--project", "syncshot-v2", "--non-interactive"])
                    self.assertTrue(deploy.call_args.kwargs["check"])
                    redirects = {a["source"]: a["destination"] for a in write.call_args.args[1]["hosting"]["redirects"]}
                    self.assertEqual(redirects["/download/mac"] == "mac-url", target != "android")
                    self.assertEqual(redirects[self.channel.download] == "apk-url", target != "mac")

    def test_immutable_upload_and_checksum(self):
        with (tempfile.TemporaryDirectory() as directory, patch.object(publisher, "urlopen") as network,
              patch.object(publisher, "access_token", return_value="fixture")):
            file = Path(directory) / "app.zip"
            file.write_bytes(b"test")
            missing = HTTPError("url", 404, "missing", {}, None)
            remote = MagicMock()
            remote.__enter__.return_value.read.side_effect = [b"test", b""]
            network.side_effect = [missing, MagicMock(), remote]
            _, digest = publisher.publish(file, "macos", file.name, "application/zip")
            self.assertEqual(digest, hashlib.sha256(b"test").hexdigest())
            request = network.call_args_list[1].args[0]
            self.assertEqual(request.get_method(), "PUT")
            self.assertEqual(request.get_header("X-goog-if-generation-match"), "0")
            remote.__enter__.return_value.read.side_effect = [b"other", b""]
            network.side_effect = [remote]
            with self.assertRaisesRegex(SystemExit, "different SHA-256"):
                publisher.publish(file, "macos", file.name, "application/zip")

    def test_changed_channel_is_not_silently_overwritten(self):
        with patch.object(publisher, "urlopen") as network:
            network.return_value.__enter__.return_value.read.return_value = b'{"versionCode": 999999}'
            with self.assertRaisesRegex(SystemExit, "Reconcile"):
                publisher.check_live_config({}, "1.0.0")

    def test_mac_verification_waits_only_for_previous_redirect(self):
        with (patch.object(publisher, "urlopen") as network, patch("time.sleep") as sleep):
            previous, current = MagicMock(), MagicMock()
            previous.__enter__.return_value.url = "previous"
            current.__enter__.return_value.url = "new"
            current.__enter__.return_value.read.side_effect = [b"ok", b""]
            network.side_effect = [previous, current]
            digest = hashlib.sha256(b"ok").hexdigest()
            publisher.verify_download("/download/mac", "new", digest, "previous")
            sleep.assert_called_once()
            self.assertEqual([call.args[0].full_url for call in network.call_args_list],
                             [publisher.SITE_URL + "/download/mac"] * 2)
            previous.__enter__.return_value.read.assert_not_called()

            network.side_effect = None
            network.return_value = previous
            with self.assertRaisesRegex(SystemExit, "previous"):
                publisher.verify_download("/download/mac", "new", digest, "previous")
            sleep.reset_mock()
            previous.__enter__.return_value.url = "unexpected"
            with self.assertRaisesRegex(SystemExit, "does not match"):
                publisher.verify_download("/download/mac", "new", digest, "previous")
            sleep.assert_not_called()

    def test_bad_redirect_or_bytes_cannot_pass_verification(self):
        with patch.object(publisher, "urlopen") as network:
            response = network.return_value.__enter__.return_value
            response.url = "wrong"
            with self.assertRaises(SystemExit):
                publisher.verify_download("/download/mac", "url", "sha")
            response.url = "url"
            response.read.side_effect = [b"bad", b""]
            with self.assertRaises(SystemExit):
                publisher.verify_download("/download/mac", "url", "sha")
