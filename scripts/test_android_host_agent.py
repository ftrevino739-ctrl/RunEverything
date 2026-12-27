from __future__ import annotations

import runpy
import unittest
from pathlib import Path


AGENT = runpy.run_path(str(Path(__file__).with_name("android-host-agent.py")))
AndroidRuntime = AGENT["AndroidRuntime"]
validate_api_url = AGENT["validate_api_url"]


class AndroidHostAgentPolicyTests(unittest.TestCase):
    def runtime(self, allow_network: bool):
        runtime = AndroidRuntime.__new__(AndroidRuntime)
        runtime.allow_network = allow_network
        return runtime

    def test_session_capability_is_required_and_compared(self):
        runtime = self.runtime(False)
        runtime.session = {"id": "a" * 32, "token": "secret-token"}
        self.assertIs(runtime._require("a" * 32, "Bearer secret-token"), runtime.session)
        for session_id, authorization in (
            ("b" * 32, "Bearer secret-token"),
            ("a" * 32, "Bearer wrong-token"),
            ("a" * 32, ""),
        ):
            with self.subTest(session_id=session_id, authorization=authorization):
                with self.assertRaises(PermissionError):
                    runtime._require(session_id, authorization)

    def test_api_url_is_loopback_only(self):
        self.assertEqual(validate_api_url("http://127.0.0.1:8000"), "http://127.0.0.1:8000")
        self.assertEqual(validate_api_url("http://localhost:8000"), "http://localhost:8000")
        for value in (
            "https://127.0.0.1:8000",
            "http://example.com:8000",
            "http://127.0.0.1.evil.test:8000",
            "http://user@127.0.0.1:8000",
            "http://127.0.0.1:8000/path",
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_api_url(value)

    def test_default_policy_disables_guest_wifi_and_mobile_data_but_does_not_claim_firewall(self):
        runtime = self.runtime(allow_network=False)
        calls = []
        runtime._adb = lambda *args, **kwargs: calls.append(args)

        status = runtime.configure_guest_network()

        self.assertEqual(
            calls,
            [
                ("shell", "svc", "wifi", "disable"),
                ("shell", "svc", "data", "disable"),
                ("shell", "settings", "put", "global", "airplane_mode_on", "1"),
            ],
        )
        self.assertIn("wifi-mobile-radios-disabled", status)
        self.assertIn("ethernet-egress-unverified", status)
        self.assertIn("no-host-firewall", status)

    def test_network_opt_in_is_explicit_and_reports_unfiltered_egress(self):
        runtime = self.runtime(allow_network=True)
        calls = []
        runtime._adb = lambda *args, **kwargs: calls.append(args)

        status = runtime.configure_guest_network()

        self.assertEqual(
            calls,
            [
                ("shell", "settings", "put", "global", "airplane_mode_on", "0"),
                ("shell", "svc", "wifi", "enable"),
                ("shell", "svc", "data", "enable"),
            ],
        )
        self.assertIn("guest-network-enabled", status)
        self.assertIn("no-egress-filter", status)


if __name__ == "__main__":
    unittest.main()
