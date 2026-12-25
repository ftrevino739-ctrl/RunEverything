from __future__ import annotations

import importlib.util
import json
import threading
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"


def load_script(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load {filename}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


android = load_script("runeverything_android_host_agent", "android-host-agent.py")
darling = load_script("runeverything_darling_host_agent", "dmg-host-agent.py")


@pytest.mark.parametrize(
    "value",
    [
        "http://127.0.0.1:8000",
        "http://localhost:8000",
    ],
)
def test_host_agents_accept_only_loopback_api_origins(value):
    assert android.validate_api_url(value) == value
    assert darling.validate_api_url(value) == value


@pytest.mark.parametrize(
    "value",
    [
        "https://api.example.com",
        "http://192.168.1.10:8000",
        "http://127.0.0.1.evil.example:8000",
        "http://user:pass@127.0.0.1:8000",
        "http://127.0.0.1:8000/path",
        "http://127.0.0.1:8000/?target=example.com",
    ],
)
def test_host_agents_reject_non_loopback_api_origins(value):
    with pytest.raises(ValueError):
        android.validate_api_url(value)
    with pytest.raises(ValueError):
        darling.validate_api_url(value)


def android_runtime():
    runtime = android.AndroidRuntime.__new__(android.AndroidRuntime)
    runtime.lock = threading.RLock()
    runtime.session = {
        "id": "a" * 32,
        "token": "android-session-secret-1234567890",
        "package": "com.example.app",
        "component": "com.example.app/.MainActivity",
        "pointer": None,
        "created": 1,
        "last_activity": 1,
    }
    calls = []
    runtime._adb = lambda *args, **kwargs: calls.append((args, kwargs)) or ""
    return runtime, calls


def test_android_agent_converts_pointer_drag_to_bounded_adb_swipe():
    runtime, calls = android_runtime()
    auth = "Bearer android-session-secret-1234567890"
    session_id = "a" * 32

    runtime.input(session_id, auth, "button", {"x": 10, "y": 20, "action": "down"})
    runtime.input(session_id, auth, "move", {"x": 110, "y": 120})
    result = runtime.input(session_id, auth, "button", {"x": 110, "y": 120, "action": "up"})

    assert result == {"accepted": True}
    assert calls[-1][0] == (
        "shell", "input", "swipe", "10", "20", "110", "120", "300"
    )


def test_android_agent_rejects_out_of_bounds_touch_and_invalid_session_token():
    runtime, calls = android_runtime()
    with pytest.raises(ValueError, match="outside the Android viewport"):
        runtime.input(
            "a" * 32,
            "Bearer android-session-secret-1234567890",
            "button",
            {"x": 720, "y": 10, "action": "down"},
        )
    with pytest.raises(PermissionError):
        runtime.input(
            "a" * 32,
            "Bearer wrong-token",
            "button",
            {"x": 10, "y": 10, "action": "down"},
        )
    assert calls == []


def darling_runtime(monkeypatch):
    runtime = darling.DarlingRuntime.__new__(darling.DarlingRuntime)
    runtime.display = ":88"
    runtime.xdotool = "/usr/bin/xdotool"
    runtime.lock = threading.RLock()
    runtime.session = {
        "id": "b" * 32,
        "token": "darling-session-secret-123456",
        "apps": [{"id": "/Volumes/Install/Trusted.app", "name": "Trusted"}],
        "created": 1,
        "last_activity": 1,
    }
    calls = []
    monkeypatch.setattr(
        darling,
        "checked_run",
        lambda args, **kwargs: calls.append((args, kwargs)) or "",
    )
    return runtime, calls


def test_darling_agent_forwards_mouse_events_without_shell_interpretation(monkeypatch):
    runtime, calls = darling_runtime(monkeypatch)
    auth = "Bearer darling-session-secret-123456"
    session_id = "b" * 32

    result = runtime.input(
        session_id, auth, "button",
        {"x": 700, "y": 500, "button": "left", "action": "down"},
    )

    assert result == {"accepted": True}
    assert calls[0][0] == [
        "/usr/bin/xdotool", "mousemove", "700", "500", "mousedown", "1"
    ]


def test_darling_agent_rejects_unsafe_input_and_unapproved_launch(monkeypatch):
    runtime, calls = darling_runtime(monkeypatch)
    auth = "Bearer darling-session-secret-123456"
    session_id = "b" * 32

    with pytest.raises(ValueError, match="not supported"):
        runtime.input(session_id, auth, "key", {"key": "exec rm -rf /"})
    with pytest.raises(PermissionError, match="Explicit confirmation"):
        runtime.launch(
            session_id, auth, "/Volumes/Install/Trusted.app", approved=False
        )
    assert calls == []


def test_darling_agent_only_accepts_catalogued_applications(monkeypatch):
    runtime, calls = darling_runtime(monkeypatch)
    with pytest.raises(ValueError, match="not part of this mounted DMG"):
        runtime.launch(
            "b" * 32,
            "Bearer darling-session-secret-123456",
            "/tmp/other.app",
            approved=True,
        )
    assert calls == []


class OnePassShutdown:
    def __init__(self):
        self.calls = 0

    def wait(self, _interval):
        self.calls += 1
        return self.calls > 1

    def set(self):
        return None


def test_android_watchdog_stops_idle_session(monkeypatch):
    runtime, _calls = android_runtime()
    runtime.shutdown_event = OnePassShutdown()
    stopped = []
    runtime.stop = lambda session_id, authorization: stopped.append((session_id, authorization))
    monkeypatch.setattr(android.time, "time", lambda: 10_000)
    runtime.reap_expired_sessions(idle_timeout=900, max_age=3600, interval=0)
    assert stopped == [
        ("a" * 32, "Bearer android-session-secret-1234567890")
    ]


def test_darling_watchdog_stops_idle_session(monkeypatch):
    runtime, _calls = darling_runtime(monkeypatch)
    runtime.shutdown_event = OnePassShutdown()
    stopped = []
    runtime.stop = lambda session_id, authorization: stopped.append((session_id, authorization))
    monkeypatch.setattr(darling.time, "time", lambda: 10_000)
    runtime.reap_expired_sessions(idle_timeout=900, max_age=3600, interval=0)
    assert stopped == [
        ("b" * 32, "Bearer darling-session-secret-123456")
    ]


def test_android_watchdog_enforces_maximum_session_age(monkeypatch):
    runtime, _calls = android_runtime()
    runtime.session["last_activity"] = 9_999
    runtime.shutdown_event = OnePassShutdown()
    stopped = []
    runtime.stop = lambda session_id, authorization: stopped.append(session_id)
    monkeypatch.setattr(android.time, "time", lambda: 10_000)
    runtime.reap_expired_sessions(idle_timeout=900, max_age=3600, interval=0)
    assert stopped == ["a" * 32]


def test_darling_watchdog_enforces_maximum_session_age(monkeypatch):
    runtime, _calls = darling_runtime(monkeypatch)
    runtime.session["last_activity"] = 9_999
    runtime.shutdown_event = OnePassShutdown()
    stopped = []
    runtime.stop = lambda session_id, authorization: stopped.append(session_id)
    monkeypatch.setattr(darling.time, "time", lambda: 10_000)
    runtime.reap_expired_sessions(idle_timeout=900, max_age=3600, interval=0)
    assert stopped == ["b" * 32]



def test_android_create_session_boots_single_avd_disables_radios_and_installs_apk(tmp_path, monkeypatch):
    runtime = android.AndroidRuntime.__new__(android.AndroidRuntime)
    runtime.api_url = "http://127.0.0.1:8000"
    runtime.avd_name = "RunEverything_API_37"
    runtime.boot_timeout = 30
    runtime.emulator = tmp_path / "emulator"
    runtime.adb = tmp_path / "adb"
    runtime.lock = threading.RLock()
    runtime.session = None

    commands = []
    def fake_checked_run(args, **kwargs):
        commands.append(tuple(str(part) for part in args))
        if args[-1:] == ["devices"]:
            return "List of devices attached"
        if args[-1:] == ["get-state"]:
            return "device"
        if args[-2:] == ["getprop", "sys.boot_completed"]:
            return "1"
        if "resolve-activity" in args:
            return "com.example.app/.MainActivity"
        return b"" if kwargs.get("binary") else ""

    class FakeProcess:
        def __init__(self):
            self.terminated = False
            self.killed = False
        def poll(self):
            return None
        def wait(self, timeout=None):
            return 0
        def terminate(self):
            self.terminated = True
        def kill(self):
            self.killed = True

    process = FakeProcess()
    process_commands = []
    def fake_popen(args, **kwargs):
        process_commands.append(tuple(str(part) for part in args))
        return process
    monkeypatch.setattr(android, "checked_run", fake_checked_run)
    monkeypatch.setattr(android.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(android.subprocess, "run", lambda *args, **kwargs: type("Result", (), {"returncode": 0})())
    monkeypatch.setattr(android.time, "sleep", lambda _seconds: None)
    def fake_download(_file_id, _token, destination):
        destination.write_bytes(b"validated-apk")
    monkeypatch.setattr(runtime, "_download_apk", fake_download)

    session = runtime.create_session(
        "a" * 32, "upload-capability-token-123456789012", "com.example.app"
    )

    assert session["runtime"] == "Android Emulator"
    assert session["applications"] == [{"id": "com.example.app", "name": "com.example.app"}]
    assert session["session_token"]
    emulator_command = next(command for command in process_commands if str(runtime.emulator) in command)
    assert "-memory" in emulator_command and emulator_command[emulator_command.index("-memory") + 1] == "1536"
    assert "-cores" in emulator_command and emulator_command[emulator_command.index("-cores") + 1] == "2"
    assert ("-no-window" in emulator_command) and ("-wipe-data" in emulator_command)
    assert any(command[-4:] == ("shell", "svc", "wifi", "disable") for command in commands)
    assert any(command[-4:] == ("shell", "svc", "data", "disable") for command in commands)
    assert any(command[-6:] == ("shell", "settings", "put", "global", "airplane_mode_on", "1") for command in commands)
    assert any("install" in command and "-r" in command for command in commands)

    runtime.stop(session["id"], "Bearer " + runtime.session["token"])
    assert runtime.session is None



def test_darling_create_session_mounts_read_only_catalogues_apps_and_cleans_up(tmp_path, monkeypatch):
    runtime = darling.DarlingRuntime.__new__(darling.DarlingRuntime)
    runtime.api_url = "http://127.0.0.1:8000"
    runtime.display = ":88"
    runtime.darling = "/usr/bin/darling"
    runtime.xvfb = "/usr/bin/Xvfb"
    runtime.xdotool = "/usr/bin/xdotool"
    runtime.xwd = "/usr/bin/xwd"
    runtime.convert = "/usr/bin/convert"
    runtime.xauth = "/usr/bin/xauth"
    runtime.lock = threading.RLock()
    runtime.session = None

    commands = []
    def fake_checked_run(args, **kwargs):
        commands.append((tuple(str(part) for part in args), kwargs))
        if args[0] == runtime.xauth:
            Path(args[2]).write_text("private-cookie", encoding="ascii")
            return ""
        if "hdiutil" in args and "attach" in args:
            return darling.plistlib.dumps({
                "system-entities": [{"mount-point": "/Volumes/Demo"}],
            })
        if "find" in args:
            return "/Volumes/Demo/Demo.app\n"
        return ""

    class FakeXvfb:
        def __init__(self):
            self.terminated = False
        def poll(self):
            return None
        def terminate(self):
            self.terminated = True
        def wait(self, timeout=None):
            return 0
        def kill(self):
            self.terminated = True

    xvfb = FakeXvfb()
    monkeypatch.setattr(darling, "checked_run", fake_checked_run)
    popen_calls = []
    def fake_popen(*args, **kwargs):
        popen_calls.append((args, kwargs))
        return xvfb
    monkeypatch.setattr(darling.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(darling.time, "sleep", lambda _seconds: None)
    def fake_download(_file_id, _token, destination):
        destination.write_bytes(b"validated-dmg")
    monkeypatch.setattr(runtime, "_download_dmg", fake_download)

    session = runtime.create_session("c" * 32, "dmg-capability-token-123456789012")
    assert session["runtime"] == "Darling"
    assert session["mount"] == "read-only"
    assert session["applications"] == [{"id": "/Volumes/Demo/Demo.app", "name": "Demo"}]
    assert session["session_token"]
    attach = next(command for command, _kwargs in commands if "attach" in command)
    assert "-readonly" in attach and "-nobrowse" in attach
    assert runtime.session["mount"] == "/Volumes/Demo"
    assert runtime.session["xauthority"].stat().st_mode & 0o777 == 0o600
    xvfb_args, xvfb_kwargs = popen_calls[0]
    assert "-auth" in xvfb_args[0]
    assert "-ac" not in xvfb_args[0]
    assert xvfb_kwargs["env"]["XAUTHORITY"] == str(runtime.session["xauthority"])
    assert any(command[0] == runtime.xauth and "MIT-MAGIC-COOKIE-1" in command for command, _ in commands)

    class FakeAppProcess:
        def __init__(self):
            self.terminated = False
            self.killed = False
        def poll(self):
            return None
        def terminate(self):
            self.terminated = True
        def wait(self, timeout=None):
            return 0
        def kill(self):
            self.killed = True

    app_process = FakeAppProcess()
    runtime.session["app_process"] = app_process
    result = runtime.stop(session["id"], "Bearer " + runtime.session["token"])
    assert result == {"stopped": True, "detached": True, "cleaned": True}
    assert runtime.session is None
    assert xvfb.terminated
    assert app_process.terminated and not app_process.killed
    assert any("detach" in command for command, _kwargs in commands)



@pytest.mark.parametrize("module", [android, darling], ids=["android", "darling"])
def test_host_agent_http_api_requires_exact_pages_origin_and_allows_private_network_preflight(module):
    import http.client

    class Runtime:
        def health(self):
            return {"available": True, "runtime": "test"}

        def create_session(self, *args):
            self.create_args = args
            return {"id": "e" * 32, "session_token": "session-token-test-123456789012345"}

        def applications(self, session_id, authorization):
            assert session_id == "e" * 32
            assert authorization == "Bearer session-token-test-123456789012345"
            return {"applications": [{"id": "com.example.app", "name": "Demo"}]}

        def launch(self, *args):
            return {"started": True}

        def screen(self, session_id, authorization):
            return b"\x89PNG\r\n\x1a\nsmoke"

        def input(self, session_id, authorization, kind, payload):
            return {"accepted": kind == "button" and payload.get("action") == "down"}

        def stop(self, session_id, authorization):
            return {"stopped": True, "cleaned": True}

    server = module.ThreadingHTTPServer(("127.0.0.1", 0), module.Handler)
    server.runtime = Runtime()
    server.allowed_origin = module.DEFAULT_ORIGIN
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address

    def request(method, path, headers=None, body=None):
        connection = http.client.HTTPConnection(host, port, timeout=5)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    try:
        denied, denied_headers, _ = request("GET", "/health")
        assert denied == 403
        assert "Access-Control-Allow-Origin" not in denied_headers

        denied_origin, _, _ = request(
            "GET", "/health", {"Origin": "https://untrusted.example"}
        )
        assert denied_origin == 403

        denied_host, _, _ = request(
            "GET", "/health",
            {"Origin": module.DEFAULT_ORIGIN, "Host": "attacker.example"},
        )
        assert denied_host == 403

        allowed, allowed_headers, body = request(
            "GET", "/health", {"Origin": module.DEFAULT_ORIGIN}
        )
        assert allowed == 200
        assert allowed_headers["Access-Control-Allow-Origin"] == module.DEFAULT_ORIGIN
        assert b'"available":true' in body

        preflight, preflight_headers, _ = request(
            "OPTIONS",
            "/sessions",
            {
                "Origin": module.DEFAULT_ORIGIN,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Private-Network": "true",
            },
        )
        assert preflight == 204
        assert preflight_headers["Access-Control-Allow-Private-Network"] == "true"
        assert "POST" in preflight_headers["Access-Control-Allow-Methods"]

        malformed, _, malformed_body = request(
            "POST", "/sessions",
            {"Origin": module.DEFAULT_ORIGIN, "Content-Type": "application/json"},
            "{",
        )
        assert malformed == 400
        assert json.loads(malformed_body)["detail"] == "Malformed JSON request."

        upload_payload = {
            "file_id": "a" * 32,
            "upload_token": "upload-token-test-123456789012345",
        }
        if module is android:
            upload_payload["package_name"] = "com.example.app"
        created, created_headers, created_body = request(
            "POST", "/sessions",
            {"Origin": module.DEFAULT_ORIGIN, "Content-Type": "application/json"},
            json.dumps(upload_payload),
        )
        assert created == 201
        assert created_headers["Access-Control-Allow-Origin"] == module.DEFAULT_ORIGIN
        session = json.loads(created_body)
        auth = "Bearer " + session["session_token"]
        assert session["id"] == "e" * 32

        listed, _, listed_body = request(
            "GET", f'/sessions/{session["id"]}/applications',
            {"Origin": module.DEFAULT_ORIGIN, "Authorization": auth},
        )
        assert listed == 200
        assert json.loads(listed_body)["applications"][0]["id"] == "com.example.app"

        launched, _, launched_body = request(
            "POST", f'/sessions/{session["id"]}/launch',
            {"Origin": module.DEFAULT_ORIGIN, "Authorization": auth, "Content-Type": "application/json"},
            json.dumps({"application_id": "com.example.app", "approved": True}),
        )
        assert launched == 200 and json.loads(launched_body)["started"] is True

        captured, capture_headers, capture_body = request(
            "GET", f'/sessions/{session["id"]}/screen',
            {"Origin": module.DEFAULT_ORIGIN, "Authorization": auth},
        )
        assert captured == 200
        assert capture_headers["Content-Type"] == "image/png"
        assert capture_body.startswith(b"\x89PNG")

        entered, _, entered_body = request(
            "POST", f'/sessions/{session["id"]}/input/button',
            {"Origin": module.DEFAULT_ORIGIN, "Authorization": auth, "Content-Type": "application/json"},
            json.dumps({"x": 10, "y": 20, "action": "down"}),
        )
        assert entered == 200 and json.loads(entered_body)["accepted"] is True

        stopped, _, stopped_body = request(
            "DELETE", f'/sessions/{session["id"]}',
            {"Origin": module.DEFAULT_ORIGIN, "Authorization": auth},
        )
        assert stopped == 200 and json.loads(stopped_body)["cleaned"] is True
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_android_agent_keeps_guest_network_disabled_by_default():
    runtime, calls = android_runtime()

    status = runtime.configure_guest_network()

    assert status == "wifi-mobile-radios-disabled; guest-network-blocked"
    assert calls == [
        (("shell", "svc", "wifi", "disable"), {}),
        (("shell", "svc", "data", "disable"), {}),
        (("shell", "settings", "put", "global", "airplane_mode_on", "1"), {}),
    ]


def test_android_agent_enables_guest_network_only_after_explicit_opt_in():
    runtime, calls = android_runtime()
    runtime.allow_network = True

    status = runtime.configure_guest_network()

    assert status == "internet-enabled; no-egress-filter; trusted-apks-only"
    assert calls == [
        (("shell", "settings", "put", "global", "airplane_mode_on", "0"), {}),
        (("shell", "svc", "wifi", "enable"), {}),
        (("shell", "svc", "data", "enable"), {}),
    ]
