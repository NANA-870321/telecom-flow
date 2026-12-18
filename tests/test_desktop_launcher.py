"""Desktop-launcher contract tests; never start the real app or open its database.

Run with the project's requested Python and unittest discovery. All writable
fixtures live in TemporaryDirectory; HTTP and browser operations are mocked.
"""
from __future__ import annotations

import contextlib
import importlib.machinery
import importlib.util
import json
import logging
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock


LAUNCHER_PATH = Path(__file__).resolve().parents[1] / "desktop_launcher.pyw"
DB_SENTINEL = b"NOT-A-SQLITE-DATABASE: do not open, replace, or initialize\x00\xff"


def load_launcher():
    """Load .pyw explicitly, without bytecode or a usable real app module."""
    fake_app = types.ModuleType("app")
    fake_app.main = mock.Mock(side_effect=AssertionError("real server forbidden"))
    fake_app.Store = mock.Mock(side_effect=AssertionError("Store forbidden"))
    loader = importlib.machinery.SourceFileLoader(
        "_desktop_launcher_under_test", str(LAUNCHER_PATH)
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    # Restore only our own entries, not the entire sys.modules mapping. A full
    # patch.dict restore can evict freshly imported http.client and leave tests
    # patching a different module instance from the one retained by the launcher.
    absent = object()
    substitutes = {"app": fake_app, loader.name: module}
    previous = {key: sys.modules.get(key, absent) for key in substitutes}
    sys.modules.update(substitutes)
    try:
        with mock.patch.object(sys, "dont_write_bytecode", True):
            with mock.patch.object(
                socket, "create_connection", side_effect=AssertionError("network forbidden at import")
            ):
                loader.exec_module(module)
    finally:
        for key, value in previous.items():
            if value is absent:
                sys.modules.pop(key, None)
            else:
                sys.modules[key] = value
    return module


class LauncherTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.launcher = load_launcher()

    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="telecom-launcher-test-")
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name).resolve()
        (self.base / "app.py").write_text(
            "raise AssertionError('fixture app must not execute')\n", encoding="utf-8"
        )
        self.db = self.base / "data" / "flow.sqlite3"
        self.db.parent.mkdir()
        self.db.write_bytes(DB_SENTINEL)
        self.browser = mock.Mock(name="open_browser")
        self.server = mock.Mock(name="run_server", return_value=0)
        # Fail closed even if an HTTP mock accidentally targets another module
        # instance (patch.dict(sys.modules) may remove newly imported modules).
        for name in ("socket", "create_connection"):
            guard = mock.patch.object(
                socket, name, side_effect=AssertionError("network forbidden in launcher tests")
            )
            guard.start()
            self.addCleanup(guard.stop)

    def launch(self, port=8766):
        return self.launcher.launch(
            self.base, port=port, open_browser=self.browser, run_server=self.server
        )

    def assert_database_untouched(self):
        self.assertEqual(self.db.read_bytes(), DB_SENTINEL)


class LaunchContractTests(LauncherTestCase):
    def test_reuse_existing_service_without_starting_server(self):
        with mock.patch.object(self.launcher, "probe_service", return_value=True):
            with mock.patch.object(self.launcher, "startup_gate") as gate:
                self.assertEqual(self.launch(), 0)
        self.browser.assert_called_once_with("http://127.0.0.1:8766")
        self.server.assert_not_called()
        gate.assert_not_called()
        self.assert_database_untouched()

    def test_offline_starts_server_once_after_second_probe(self):
        with mock.patch.object(self.launcher, "probe_service", return_value=False) as probe:
            with mock.patch.object(
                self.launcher, "startup_gate", return_value=contextlib.nullcontext(True)
            ):
                self.assertEqual(self.launch(), 0)
        self.assertEqual(probe.call_count, 2)
        self.server.assert_called_once_with(self.base, 8766)
        self.assert_database_untouched()

    def test_second_probe_reuses_service_that_won_startup_race(self):
        with mock.patch.object(self.launcher, "probe_service", side_effect=[False, True]):
            with mock.patch.object(
                self.launcher, "startup_gate", return_value=contextlib.nullcontext(True)
            ):
                self.assertEqual(self.launch(), 0)
        self.server.assert_not_called()
        self.browser.assert_called_once_with("http://127.0.0.1:8766")
        self.assert_database_untouched()

    def test_losing_gate_waits_then_only_opens_browser(self):
        with mock.patch.object(self.launcher, "probe_service", return_value=False):
            with mock.patch.object(
                self.launcher, "startup_gate", return_value=contextlib.nullcontext(False)
            ):
                with mock.patch.object(
                    self.launcher, "wait_for_service", return_value=None
                ) as wait:
                    self.assertEqual(self.launch(), 0)
        wait.assert_called_once()
        self.server.assert_not_called()
        self.browser.assert_called_once_with("http://127.0.0.1:8766")
        self.assert_database_untouched()

    def test_missing_database_is_refused_without_creating_it(self):
        self.db.unlink()
        with mock.patch.object(self.launcher, "probe_service") as probe:
            with self.assertRaises(self.launcher.LaunchError):
                self.launch()
        self.assertFalse(self.db.exists())
        probe.assert_not_called()
        self.server.assert_not_called()
        self.browser.assert_not_called()

    def test_missing_app_is_refused_without_touching_database(self):
        (self.base / "app.py").unlink()
        with mock.patch.object(self.launcher, "probe_service") as probe:
            with self.assertRaises(self.launcher.LaunchError):
                self.launch()
        probe.assert_not_called()
        self.server.assert_not_called()
        self.browser.assert_not_called()
        self.assert_database_untouched()

    def test_wrong_existing_service_is_not_replaced(self):
        with mock.patch.object(
            self.launcher, "probe_service", side_effect=self.launcher.LaunchError("wrong app")
        ):
            with mock.patch.object(self.launcher, "startup_gate") as gate:
                with self.assertRaises(self.launcher.LaunchError):
                    self.launch()
        gate.assert_not_called()
        self.server.assert_not_called()
        self.browser.assert_not_called()
        self.assert_database_untouched()

    def test_losing_gate_timeout_never_opens_browser_or_starts_server(self):
        with mock.patch.object(self.launcher, "probe_service", return_value=False):
            with mock.patch.object(
                self.launcher, "startup_gate", return_value=contextlib.nullcontext(False)
            ):
                with mock.patch.object(
                    self.launcher, "wait_for_service",
                    side_effect=self.launcher.LaunchError("startup timed out"),
                ):
                    with self.assertRaises(self.launcher.LaunchError):
                        self.launch()
        self.server.assert_not_called()
        self.browser.assert_not_called()
        self.assert_database_untouched()

    def test_second_probe_wrong_service_is_rejected_without_starting_server(self):
        with mock.patch.object(
            self.launcher, "probe_service",
            side_effect=[False, self.launcher.LaunchError("wrong database")],
        ):
            with mock.patch.object(
                self.launcher, "startup_gate", return_value=contextlib.nullcontext(True)
            ):
                with self.assertRaises(self.launcher.LaunchError):
                    self.launch()
        self.server.assert_not_called()
        self.browser.assert_not_called()
        self.assert_database_untouched()

    def test_custom_port_is_used_for_existing_service_url(self):
        with mock.patch.object(self.launcher, "probe_service", return_value=True) as probe:
            self.assertEqual(self.launch(port=18766), 0)
        probe.assert_called_once_with(self.base, 18766)
        self.browser.assert_called_once_with("http://127.0.0.1:18766")
        self.server.assert_not_called()

    def test_missing_data_directory_is_not_created(self):
        self.db.unlink()
        self.db.parent.rmdir()
        with self.assertRaises(self.launcher.LaunchError):
            self.launch()
        self.assertFalse(self.db.parent.exists())
        self.server.assert_not_called()
        self.browser.assert_not_called()

    def test_server_exception_releases_real_startup_gate(self):
        self.server.side_effect = RuntimeError("fake server failed")
        with mock.patch.object(self.launcher, "probe_service", return_value=False):
            with self.assertRaisesRegex(RuntimeError, "fake server failed"):
                self.launch()
        with self.launcher.startup_gate(self.base) as acquired:
            self.assertIs(acquired, True)
        self.assert_database_untouched()


class ProbeContractTests(LauncherTestCase):
    def healthy_responses(self):
        return [
            (200, {"ok": True, "app": "telecom-flow"}),
            (200, {"meta": {"db_path": str(self.db.resolve())}}),
        ]

    @contextlib.contextmanager
    def http_responses(self, responses):
        """Fake http.client itself: no sockets, proxy lookup, redirects, or app."""
        pending = iter(responses)
        connections = []
        requests = []

        def connect(*args, **kwargs):
            connection = mock.MagicMock(name="HTTPConnection")
            connection.__enter__.return_value = connection
            connection.request.side_effect = lambda *a, **kw: requests.append((a, kw))

            def getresponse():
                status, payload = next(pending)
                response = mock.MagicMock(name="HTTPResponse")
                response.status = status
                body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
                response.read.return_value = body
                response.__enter__.return_value = response
                return response

            connection.getresponse.side_effect = getresponse
            connections.append(connection)
            return connection

        with mock.patch.object(self.launcher.http.client, "HTTPConnection", side_effect=connect) as factory:
            yield factory, connections, requests

    def test_healthy_service_requires_health_and_exact_database(self):
        with self.http_responses(self.healthy_responses()) as (factory, _, requests):
            self.assertIs(self.launcher.probe_service(self.base), True)
        self.assertEqual(
            [(args[0], args[1]) for args, _ in requests],
            [("GET", "/api/health"), ("GET", "/api/bootstrap")],
        )
        for call in factory.call_args_list:
            host = call.args[0] if call.args else call.kwargs.get("host")
            self.assertEqual(host, "127.0.0.1")
        self.assert_database_untouched()

    def test_custom_port_and_timeout_are_passed_directly_to_http_client(self):
        with self.http_responses(self.healthy_responses()) as (factory, _, _):
            self.assertIs(self.launcher.probe_service(self.base, port=18766, timeout=0.25), True)
        for call in factory.call_args_list:
            port = call.args[1] if len(call.args) > 1 else call.kwargs.get("port")
            timeout = call.args[2] if len(call.args) > 2 else call.kwargs.get("timeout")
            self.assertEqual(port, 18766)
            self.assertEqual(timeout, 0.25)

    def test_rejects_wrong_application(self):
        responses = self.healthy_responses()
        responses[0] = (200, {"ok": True, "app": "unrelated-service"})
        with self.http_responses(responses):
            with self.assertRaises(self.launcher.LaunchError):
                self.launcher.probe_service(self.base)

    def test_rejects_different_database_even_with_same_basename(self):
        responses = self.healthy_responses()
        responses[1] = (200, {"meta": {"db_path": str(self.base / "elsewhere" / "flow.sqlite3")}})
        with self.http_responses(responses):
            with self.assertRaises(self.launcher.LaunchError):
                self.launcher.probe_service(self.base)
        self.assert_database_untouched()

    def test_rejects_invalid_database_paths_as_launch_errors(self):
        for path in ("relative/flow.sqlite3", "bad\x00path", 123, [str(self.db)]):
            with self.subTest(path=path):
                responses = self.healthy_responses()
                responses[1] = (200, {"meta": {"db_path": path}})
                with self.http_responses(responses):
                    with self.assertRaises(self.launcher.LaunchError):
                        self.launcher.probe_service(self.base)

    def test_accepts_equivalent_absolute_resolved_database_path(self):
        responses = self.healthy_responses()
        responses[1] = (200, {"meta": {"db_path": str(self.db.parent / ".." / "data" / "flow.sqlite3")}})
        with self.http_responses(responses):
            self.assertIs(self.launcher.probe_service(self.base), True)

    def test_rejects_redirect_or_non_200_at_either_endpoint(self):
        for endpoint in range(2):
            for status in (301, 302, 307, 404, 500):
                with self.subTest(endpoint=endpoint, status=status):
                    responses = self.healthy_responses()
                    responses[endpoint] = (status, {"app": "telecom-flow"})
                    with self.http_responses(responses) as (_, _, requests):
                        with self.assertRaises(self.launcher.LaunchError):
                            self.launcher.probe_service(self.base)
                    self.assertEqual(len(requests), endpoint + 1, "must not follow redirects")

    def test_rejects_invalid_json_at_either_endpoint(self):
        for endpoint in range(2):
            for body in (b"<html>not JSON</html>", b"{broken", b"\xff\xfe"):
                with self.subTest(endpoint=endpoint, body=body):
                    responses = self.healthy_responses()
                    responses[endpoint] = (200, body)
                    with self.http_responses(responses):
                        with self.assertRaises(self.launcher.LaunchError):
                            self.launcher.probe_service(self.base)

    def test_rejects_non_object_or_missing_identity_fields(self):
        for endpoint, payload in (
            (0, []), (0, None), (0, {}), (0, {"app": 123}),
            (1, []), (1, None), (1, {}), (1, {"meta": None}),
            (1, {"meta": []}), (1, {"meta": {}}),
            (1, {"meta": {"db_path": None}}),
            (1, {"meta": {"db_path": ""}}),
        ):
            with self.subTest(endpoint=endpoint, payload=payload):
                responses = self.healthy_responses()
                responses[endpoint] = (200, payload)
                with self.http_responses(responses):
                    with self.assertRaises(self.launcher.LaunchError):
                        self.launcher.probe_service(self.base)

    def test_connection_refused_and_timeout_mean_offline(self):
        for error in (ConnectionRefusedError("refused"), socket.timeout("timeout")):
            with self.subTest(error=type(error).__name__):
                connection = mock.MagicMock()
                connection.request.side_effect = error
                with mock.patch.object(self.launcher.http.client, "HTTPConnection", return_value=connection):
                    self.assertIs(self.launcher.probe_service(self.base), False)
                connection.close.assert_called_once()

    def test_timeout_reading_response_means_offline_and_closes_connection(self):
        connection = mock.MagicMock()
        response = connection.getresponse.return_value
        response.status = 200
        response.read.side_effect = socket.timeout("read timeout")
        with mock.patch.object(self.launcher.http.client, "HTTPConnection", return_value=connection):
            self.assertIs(self.launcher.probe_service(self.base), False)
        connection.close.assert_called_once()

    def test_connection_is_closed_on_success_and_wrong_application(self):
        for app_name in ("telecom-flow", "wrong-app"):
            with self.subTest(app=app_name):
                responses = self.healthy_responses()
                responses[0] = (200, {"app": app_name})
                with self.http_responses(responses) as (_, connections, _):
                    if app_name == "telecom-flow":
                        self.assertTrue(self.launcher.probe_service(self.base))
                    else:
                        with self.assertRaises(self.launcher.LaunchError):
                            self.launcher.probe_service(self.base)
                for connection in connections:
                    connection.close.assert_called_once()

    def test_proxy_environment_does_not_change_loopback_destination(self):
        proxy_env = {
            "HTTP_PROXY": "http://proxy.invalid:1",
            "HTTPS_PROXY": "http://proxy.invalid:1",
            "ALL_PROXY": "http://proxy.invalid:1",
            "http_proxy": "http://proxy.invalid:1",
            "NO_PROXY": "",
        }
        with mock.patch.dict(os.environ, proxy_env):
            with self.http_responses(self.healthy_responses()) as (factory, _, _):
                self.assertTrue(self.launcher.probe_service(self.base))
        for call in factory.call_args_list:
            self.assertEqual(call.args[0], "127.0.0.1")


# This child executes ONLY startup_gate. It cannot import a real app or create a
# server; stdout is the lock result, and every write is inside the temp fixture.
LOCK_CHILD = r"""
import importlib.machinery, importlib.util, json, os, sys, types
from pathlib import Path
sys.dont_write_bytecode = True
fake = types.ModuleType('app')
def forbidden(*args, **kwargs):
    raise AssertionError('real app forbidden in lock child')
fake.Store = fake.main = forbidden
sys.modules['app'] = fake
loader = importlib.machinery.SourceFileLoader('_lock_child_launcher', sys.argv[1])
spec = importlib.util.spec_from_loader(loader.name, loader)
module = importlib.util.module_from_spec(spec)
sys.modules[loader.name] = module
loader.exec_module(module)
with module.startup_gate(Path(sys.argv[2])) as acquired:
    print(json.dumps(acquired), flush=True)
    if sys.argv[3] == 'exit-inside':
        os._exit(0)
"""


@unittest.skipUnless(sys.platform == "win32", "requires real Windows msvcrt locks")
class WindowsStartupGateTests(LauncherTestCase):
    def child_attempt(self, mode="normal"):
        completed = subprocess.run(
            [sys.executable, "-B", "-c", LOCK_CHILD, str(LAUNCHER_PATH), str(self.base), mode],
            capture_output=True, text=True, encoding="utf-8", timeout=15,
            cwd=self.base, check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return json.loads(completed.stdout.strip())

    def test_two_handles_in_same_process_are_exclusive_then_reusable(self):
        with self.launcher.startup_gate(self.base) as first:
            self.assertIs(first, True)
            with self.launcher.startup_gate(self.base) as second:
                self.assertIs(second, False)
            with self.launcher.startup_gate(self.base) as third:
                self.assertIs(third, False, "losing handle must not unlock winner")
        with self.launcher.startup_gate(self.base) as after_release:
            self.assertIs(after_release, True)
        self.assert_database_untouched()

    def test_competing_process_cannot_acquire_until_owner_releases(self):
        with self.launcher.startup_gate(self.base) as acquired:
            self.assertIs(acquired, True)
            self.assertIs(self.child_attempt(), False)
        self.assertIs(self.child_attempt(), True)
        with self.launcher.startup_gate(self.base) as acquired:
            self.assertIs(acquired, True)

    def test_exception_releases_lock(self):
        with self.assertRaisesRegex(RuntimeError, "leave gate"):
            with self.launcher.startup_gate(self.base) as acquired:
                self.assertIs(acquired, True)
                raise RuntimeError("leave gate")
        with self.launcher.startup_gate(self.base) as acquired:
            self.assertIs(acquired, True)
        self.assertIs(self.child_attempt(), True)

    def test_stale_lock_file_does_not_block_or_get_truncated(self):
        lock = self.db.parent / "background-start.lock"
        sentinel = b"stale lock file is not ownership"
        lock.write_bytes(sentinel)
        with self.launcher.startup_gate(self.base) as acquired:
            self.assertIs(acquired, True)
        self.assertEqual(lock.read_bytes(), sentinel)
        self.assertIs(self.child_attempt(), True)

    def test_process_exit_releases_os_lock_without_context_cleanup(self):
        self.assertIs(self.child_attempt(mode="exit-inside"), True)
        with self.launcher.startup_gate(self.base) as acquired:
            self.assertIs(acquired, True, "OS must release abandoned lock")
        self.assertIs(self.child_attempt(), True)

    def test_uses_nonblocking_one_byte_lock_and_unlock(self):
        locking = self.launcher.msvcrt.locking
        with mock.patch.object(self.launcher.msvcrt, "locking", wraps=locking) as calls:
            with self.launcher.startup_gate(self.base) as acquired:
                self.assertIs(acquired, True)
        self.assertEqual(len(calls.call_args_list), 2)
        self.assertEqual(
            [call.args[1:] for call in calls.call_args_list],
            [(self.launcher.msvcrt.LK_NBLCK, 1), (self.launcher.msvcrt.LK_UNLCK, 1)],
        )
        self.assertEqual(calls.call_args_list[0].args[0], calls.call_args_list[1].args[0])


class WaitForServiceTests(LauncherTestCase):
    def test_wait_polls_until_service_is_ready(self):
        with mock.patch.object(self.launcher, "probe_service", side_effect=[False, True]) as probe:
            with mock.patch.object(self.launcher.time, "monotonic", side_effect=[0, 0, 0.2]):
                with mock.patch.object(self.launcher.time, "sleep") as sleep:
                    self.assertIsNone(self.launcher.wait_for_service(self.base, 18766, timeout=1))
        self.assertEqual(probe.call_args_list, [mock.call(self.base, 18766)] * 2)
        sleep.assert_called_once()

    def test_wait_timeout_is_launch_error_not_another_server_start(self):
        with mock.patch.object(self.launcher, "probe_service", return_value=False) as probe:
            with mock.patch.object(self.launcher.time, "monotonic", side_effect=[0, 0, 2]):
                with mock.patch.object(self.launcher.time, "sleep"):
                    with self.assertRaises(self.launcher.LaunchError):
                        self.launcher.wait_for_service(self.base, timeout=1)
        probe.assert_called_once()

    def test_wrong_service_during_wait_is_immediately_rejected(self):
        with mock.patch.object(
            self.launcher, "probe_service", side_effect=self.launcher.LaunchError("wrong app")
        ):
            with mock.patch.object(self.launcher.time, "sleep") as sleep:
                with self.assertRaises(self.launcher.LaunchError):
                    self.launcher.wait_for_service(self.base)
        sleep.assert_not_called()


class DefaultServerAndMainTests(LauncherTestCase):
    def fake_app(self, main):
        fake = types.ModuleType("app")
        fake.__file__ = str(self.base / "app.py")
        fake.main = main
        fake.Store = mock.Mock(side_effect=AssertionError("Store forbidden"))
        return fake

    def test_default_server_calls_only_mock_app_with_original_db_and_open_flag(self):
        root = logging.getLogger()
        before = (sys.stdout, sys.stderr, sys.argv[:], sys.path[:], root.handlers[:], root.level)

        def fake_main():
            self.assertEqual(
                sys.argv,
                [str(self.base / "app.py"), "--port", "18766", "--data-dir",
                 str(self.base / "data"), "--open"],
            )
            self.assertIsNot(sys.stdout, before[0])
            self.assertIs(sys.stdout, sys.stderr)
            print("stdout redirected: 中文")
            print("stderr redirected", file=sys.stderr)
            logging.warning("mock app log redirected")
            return 0

        app = self.fake_app(mock.Mock(side_effect=fake_main))
        with mock.patch.object(self.launcher.importlib, "import_module", return_value=app) as load:
            self.assertEqual(self.launcher._run_server(self.base, 18766), 0)
        load.assert_called_once_with("app")
        app.main.assert_called_once_with()
        app.Store.assert_not_called()
        self.assertIs(sys.stdout, before[0])
        self.assertIs(sys.stderr, before[1])
        self.assertEqual(sys.argv, before[2])
        self.assertEqual(sys.path, before[3])
        self.assertEqual(root.handlers, before[4])
        self.assertEqual(root.level, before[5])
        folder = self.db.parent / "logs"
        console = (folder / "platform-console.log").read_text(encoding="utf-8")
        self.assertIn("stdout redirected: 中文", console)
        self.assertIn("stderr redirected", console)
        self.assertIn("mock app log redirected", (folder / "platform.log").read_text(encoding="utf-8"))
        self.assert_database_untouched()

    def test_default_server_restores_state_and_logs_mock_app_failure(self):
        before = (sys.stdout, sys.stderr, sys.argv[:], sys.path[:])
        app = self.fake_app(mock.Mock(side_effect=RuntimeError("mock failure")))
        with mock.patch.object(self.launcher.importlib, "import_module", return_value=app):
            with self.assertRaisesRegex(RuntimeError, "mock failure"):
                self.launcher._run_server(self.base, 8766)
        self.assertEqual((sys.stdout, sys.stderr, sys.argv, sys.path), before)
        log = (self.db.parent / "logs" / "platform.log").read_text(encoding="utf-8")
        self.assertIn("mock failure", log)
        self.assert_database_untouched()

    def test_default_server_nonzero_result_becomes_launch_error(self):
        app = self.fake_app(mock.Mock(return_value=1))
        with mock.patch.object(self.launcher.importlib, "import_module", return_value=app):
            with self.assertRaises(self.launcher.LaunchError):
                self.launcher._run_server(self.base, 8766)
        app.main.assert_called_once_with()
        app.Store.assert_not_called()
        self.assert_database_untouched()

    def test_default_server_treats_none_return_as_success(self):
        app = self.fake_app(mock.Mock(return_value=None))
        with mock.patch.object(self.launcher.importlib, "import_module", return_value=app):
            self.assertEqual(self.launcher._run_server(self.base, 8766), 0)
        app.Store.assert_not_called()
        self.assert_database_untouched()

    def test_default_server_rejects_wrong_app_module_before_main(self):
        app = self.fake_app(mock.Mock(return_value=0))
        app.__file__ = str(self.base / "different" / "app.py")
        with mock.patch.object(self.launcher.importlib, "import_module", return_value=app):
            with self.assertRaises(self.launcher.LaunchError):
                self.launcher._run_server(self.base, 8766)
        app.main.assert_not_called()
        self.assert_database_untouched()

    def test_main_notifies_launch_errors_and_unexpected_errors(self):
        for error in (self.launcher.LaunchError("missing database"), RuntimeError("unexpected")):
            with self.subTest(error=type(error).__name__):
                with mock.patch.object(self.launcher, "launch", side_effect=error):
                    with mock.patch.object(self.launcher, "notify_error") as notify:
                        self.assertEqual(self.launcher.main(), 1)
                notify.assert_called_once()
                self.assertIn(str(error), notify.call_args.args[0])

    def test_main_success_does_not_show_error_dialog(self):
        with mock.patch.object(self.launcher, "launch", return_value=0):
            with mock.patch.object(self.launcher, "notify_error") as notify:
                self.assertEqual(self.launcher.main(), 0)
        notify.assert_not_called()

    @unittest.skipUnless(sys.platform == "win32", "native Windows message box")
    def test_notify_error_uses_native_message_box_without_displaying_it(self):
        import ctypes
        with mock.patch.object(ctypes.windll.user32, "MessageBoxW", return_value=1) as box:
            self.launcher.notify_error("test failure")
        box.assert_called_once()
        self.assertEqual(box.call_args.args[0], 0)
        self.assertIn("test failure", box.call_args.args[1])
        self.assertEqual(box.call_args.args[3] & 0x10, 0x10)


if __name__ == "__main__":
    unittest.main()
