from __future__ import annotations

import io
import runpy
import threading
import unittest
from pathlib import Path
from unittest.mock import patch


AGENT = runpy.run_path(str(Path(__file__).with_name("dmg-host-agent.py")))
DarlingRuntime = AGENT["DarlingRuntime"]


class DarlingLaunchPolicyTests(unittest.TestCase):
    def setUp(self):
        self.runtime = DarlingRuntime.__new__(DarlingRuntime)
        self.runtime.lock = threading.RLock()
        self.runtime.darling = "/usr/bin/darling"
        self.runtime.session = {
            "id": "a" * 32,
            "token": "session-secret",
            "apps": [{"id": "/Volumes/Trusted/Test.app", "name": "Test"}],
            "last_activity": 0,
            "log": io.BytesIO(),
        }
        self.runtime._env = lambda *_args, **_kwargs: {}

    def test_session_capability_rejects_wrong_id_and_wrong_token(self):
        self.assertIs(
            self.runtime._require("a" * 32, "Bearer session-secret"),
            self.runtime.session,
        )
        for session_id, authorization in (
            ("b" * 32, "Bearer session-secret"),
            ("a" * 32, "Bearer wrong-secret"),
            ("a" * 32, ""),
        ):
            with self.subTest(session_id=session_id, authorization=authorization):
                with self.assertRaises(PermissionError):
                    self.runtime._require(session_id, authorization)

    def test_launch_requires_explicit_approval_before_starting_process(self):
        with patch.object(AGENT["subprocess"], "Popen") as popen:
            with self.assertRaises(PermissionError):
                self.runtime.launch(
                    "a" * 32,
                    "Bearer session-secret",
                    "/Volumes/Trusted/Test.app",
                    approved=False,
                )
            popen.assert_not_called()

    def test_launch_rejects_bundle_not_in_mounted_image(self):
        with patch.object(AGENT["subprocess"], "Popen") as popen:
            with self.assertRaises(ValueError):
                self.runtime.launch(
                    "a" * 32,
                    "Bearer session-secret",
                    "/Volumes/Other/Unlisted.app",
                    approved=True,
                )
            popen.assert_not_called()

    def test_approved_launch_uses_only_the_selected_mounted_bundle(self):
        process = AGENT["subprocess"].CompletedProcess(args=[], returncode=0)
        process.poll = lambda: None
        with patch.object(AGENT["subprocess"], "Popen", return_value=process) as popen:
            with patch.object(AGENT["time"], "sleep"):
                result = self.runtime.launch(
                    "a" * 32,
                    "Bearer session-secret",
                    "/Volumes/Trusted/Test.app",
                    approved=True,
                )

        self.assertTrue(result["started"])
        self.assertEqual(result["application_id"], "/Volumes/Trusted/Test.app")
        self.assertEqual(popen.call_args.args[0], ["/usr/bin/darling", "open", "/Volumes/Trusted/Test.app"])


if __name__ == "__main__":
    unittest.main()
